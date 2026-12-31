const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { hasSourceResidue } = require('../dist/core/residue');
const { SegmentCache } = require('../dist/utils/cache');
const { Translator } = require('../dist/core/translator');

console.warn = () => {};

test('英語の訳に混ざった日本語を見つける', () => {
  for (const text of ['Ono川 Fudo Falls', 'License No. 地-27', 'an okinaり koboshi', 'at the遥拝殿', '【お願い to Our Guests】', 'Fridays (予約 required by the day before)']) {
    assert.equal(hasSourceResidue(text, 'en'), true, text);
  }
});

test('読みがなや漢字の説明、保護部分は混入とみなさない', () => {
  for (const text of ['Aonuma (あおぬま) is vivid', 'Hachiyōji Temple (八葉寺)', 'gorintō (五輪塔, five-element stupa)', 'bettōji（べっとうじ）', 'the character “正,” which', 'written as "天守"',
    'Book via <ph x="0">予約フォーム</ph>.', 'A <a x="0">link</a>', 'Plain text']) {
    assert.equal(hasSourceResidue(text, 'en'), false, text);
  }
});

test('漢字やかなを使う言語への翻訳では検査しない', () => {
  for (const language of ['ja', 'zh', 'zh-TW', 'ko']) assert.equal(hasSourceResidue('東京', language), false);
});

function setup(replies, directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-'))) {
  const config = { openaiApiKey: 'x', openaiModel: 'm', targetLanguages: ['en'], cache: { enabled: true, directory } };
  const cache = new SegmentCache(config);
  cache.initialize();
  const translator = new Translator(config, cache);
  translator.retryBaseMs = 0;
  const prompts = [];
  translator.openai = { chat: { completions: { create: async req => {
    prompts.push(req.messages[1].content);
    const user = req.messages[1].content;
    const items = JSON.parse(user.slice(user.indexOf('[')));
    const text = replies[Math.min(prompts.length, replies.length) - 1];
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ translations: items.map(i => ({ id: i.id, text })) }) } }] };
  } } } };
  const run = async (text, key = '__BLOCK_0__') => {
    const outcome = await translator.translateTexts([text], 'en', new Map([[key, text]]));
    cache.save();
    return { text: outcome.translations[key], untranslated: outcome.untranslated };
  };
  return { run, prompts, directory };
}

test('日本語が混ざった訳は訳し直し、理由をAIに伝える', async () => {
  const { run, prompts } = setup(['Ono川 Falls', 'Onogawa Falls']);
  assert.equal((await run('小野川滝', '__TITLE__')).text, 'Onogawa Falls');
  assert.equal(prompts.length, 2);
  assert.ok(!/rejected/.test(prompts[0]) && /rejected/.test(prompts[1]));
});

test('訳し直しても混入が残れば、原文のままにせず採用し、次回は送らない', async () => {
  const first = setup(['No. 地-27']);
  assert.deepEqual(await first.run('地-27号'), { text: 'No. 地-27', untranslated: [] });
  assert.equal(first.prompts.length, 3);
  const second = setup(['unused'], first.directory);
  assert.equal((await second.run('地-27号')).text, 'No. 地-27');
  assert.equal(second.prompts.length, 0);
});

test('混入より、改行の違いだけの訳を優先する', async () => {
  const { run } = setup(['A川<br>B', 'A B', 'A川<br>B']);
  assert.equal((await run('甲<br>乙')).text, 'A B');
});

test('以前の版が保存した混入のある訳は、一度だけ訳し直す', async () => {
  const seed = setup(['Ono川 Falls']);
  await seed.run('小野川滝');
  const file = path.join(seed.directory, 'segments-en.json');
  // 0.3.0 の形式には、混入を確認済みという印がない
  const old = Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(file))).map(([k, { text, usedOn }]) => [k, { text, usedOn }]));
  fs.writeFileSync(file, JSON.stringify(old));
  const next = setup(['Onogawa Falls'], seed.directory);
  assert.equal((await next.run('小野川滝')).text, 'Onogawa Falls');
  assert.equal(next.prompts.length, 1);
});
