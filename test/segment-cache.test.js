const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { SegmentCache } = require('../dist/utils/cache');
const { Translator } = require('../dist/core/translator');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ast-'));
const DAY = 24 * 60 * 60 * 1000;
const open = (dir, config = {}, now) => {
  const cache = new SegmentCache({ openaiModel: 'm1', cache: { enabled: true, directory: dir }, ...config }, now);
  cache.initialize();
  return cache;
};

test('保存した訳を次回の実行で使う', () => {
  const dir = tmp();
  const cache = open(dir);
  cache.set('en', 'body', '文', 'Text');
  cache.save();
  assert.equal(open(dir).get('en', 'body', '文'), 'Text');
  assert.equal(open(dir).get('fr', 'body', '文'), undefined);
  assert.equal(open(dir).get('en', 'page title', '文'), undefined);
});

test('モデルや原文の言語が変わると使わない', () => {
  const dir = tmp();
  const cache = open(dir);
  cache.set('en', 'body', '文', 'Text');
  cache.save();
  assert.equal(open(dir, { openaiModel: 'm2' }).get('en', 'body', '文'), undefined);
  assert.equal(open(dir, { sourceLanguage: 'ja' }).get('en', 'body', '文'), undefined);
});

test('用語集の変更は、その用語を含む文だけに影響する', () => {
  const dir = tmp();
  const cache = open(dir);
  cache.set('en', 'body', '会津の旅', 'Trip to Aizu');
  cache.set('en', 'body', '福島の旅', 'Trip to Fukushima');
  cache.save();
  const changed = open(dir, { glossary: { en: { 会津: 'AIZU' } } });
  assert.equal(changed.get('en', 'body', '会津の旅'), undefined);
  assert.equal(changed.get('en', 'body', '福島の旅'), 'Trip to Fukushima');
});

test('90日使われていない訳だけを消す', () => {
  const dir = tmp();
  const start = 1_800_000_000_000;
  const first = open(dir, {}, start);
  first.set('en', 'body', '使う', 'used');
  first.set('en', 'body', '使わない', 'unused');
  first.save();
  const later = open(dir, {}, start + 60 * DAY);
  later.get('en', 'body', '使う');
  later.save();
  open(dir, {}, start + 100 * DAY).save();
  const last = open(dir, {}, start + 100 * DAY);
  last.set('en', 'body', '新', 'new');
  last.save();
  const result = open(dir, {}, start + 100 * DAY);
  assert.equal(result.get('en', 'body', '使う'), 'used');
  assert.equal(result.get('en', 'body', '使わない'), undefined);
});

test('壊れたファイルは無視し、旧形式のファイルは片付ける', () => {
  const dir = tmp();
  const legacy = path.join(dir, `${'a'.repeat(32)}.json`);
  fs.writeFileSync(legacy, '{}');
  fs.writeFileSync(path.join(dir, 'segments-en.json'), '{broken');
  assert.equal(open(dir).get('en', 'body', '文'), undefined);
  assert.equal(fs.existsSync(legacy), false);
});

test('無効なら読み書きしない', () => {
  const dir = tmp();
  const cache = open(dir, { cache: { enabled: false, directory: dir } });
  cache.set('en', 'body', '文', 'Text');
  cache.save();
  assert.equal(cache.get('en', 'body', '文'), undefined);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('翻訳済みの文と、用語集に完全一致する文はAPIに送らない', async () => {
  const config = { openaiApiKey: 'x', openaiModel: 'm1', targetLanguages: ['en'], glossary: { en: { 予約: 'Book' } }, cache: { enabled: true, directory: tmp() } };
  const cache = new SegmentCache(config);
  cache.initialize();
  const translator = new Translator(config, cache);
  const sent = [];
  translator.openai = { chat: { completions: { create: async req => {
    const user = req.messages[1].content;
    const items = JSON.parse(user.slice(user.indexOf('[')));
    sent.push(...items.map(i => i.text));
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ translations: items.map(i => ({ id: i.id, text: `T(${i.text})` })) }) } }] };
  } } } };
  const run = texts => translator.translateTexts(texts, 'en', new Map(texts.map((t, i) => [`__BLOCK_${i}__`, t])));
  await run(['甲', '予約']);
  const { translations, untranslated } = await run(['甲', '乙', '予約']);
  assert.deepEqual(sent, ['甲', '乙']);
  assert.deepEqual(Object.values(translations), ['T(甲)', 'T(乙)', 'Book']);
  assert.deepEqual(untranslated, []);
});

test('リンク先や保護部分の番号だけが違う文は、訳を使い回す', async () => {
  const config = { openaiApiKey: 'x', openaiModel: 'm1', targetLanguages: ['en'], cache: { enabled: true, directory: tmp() } };
  const cache = new SegmentCache(config);
  cache.initialize();
  const translator = new Translator(config, cache);
  let calls = 0;
  translator.openai = { chat: { completions: { create: async req => {
    calls++;
    const user = req.messages[1].content;
    const items = JSON.parse(user.slice(user.indexOf('[')));
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ translations: items.map(i => ({ id: i.id, text: i.text.replace('連絡', 'Contact') })) }) } }] };
  } } } };
  const run = async text => (await translator.translateTexts([text], 'en', new Map([['__BLOCK_0__', text]]))).translations.__BLOCK_0__;
  await run('<!--__SKIP_PLACEHOLDER_1__--><a href="/a">連絡</a>');
  assert.equal(await run('<!--__SKIP_PLACEHOLDER_9__--><a href="/b">連絡</a>'), '<!--__SKIP_PLACEHOLDER_9__--><a href="/b">Contact</a>');
  assert.equal(calls, 1);
});
