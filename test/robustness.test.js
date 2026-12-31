const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { compactMarkup, hasSameMarkup } = require('../dist/core/markup');
const { SegmentCache } = require('../dist/utils/cache');
const { Translator } = require('../dist/core/translator');
const { processPage, wrap } = require('./helpers');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ast-'));
const compact = html => compactMarkup(html).text;

test('入れ子が崩れた訳や、閉じていないタグ・コメントを含む訳を採用しない', () => {
  assert.equal(hasSameMarkup('<b><i>Hi</b> there</i>', compact('<b><i>文</i></b>')), false);
  for (const broken of ['Hi<!--', 'Hi <a href=', 'Hi </', 'Hi <!DOCTYPE', '<script>x</script>Hi']) {
    assert.equal(hasSameMarkup(broken, '文'), false, broken);
  }
});

test('正しい訳は採用する', () => {
  assert.ok(hasSameMarkup('5 &lt; 6 and 1 < 2', '五は六より小さい'));
  assert.ok(hasSameMarkup('<i>B</i> of <b>A</b><br>', '<b>甲</b>の<i>乙</i><br>'));
  assert.ok(hasSameMarkup('<td>A</td><td>B</td>', '<td>甲</td><td>乙</td>'));
  assert.ok(hasSameMarkup('Total <ph x="0"></ph>5', compact('合計<!-- -->5')));
});

test('原文に内部の目印と同じコメントがあっても壊れない', async () => {
  const mark = '<!--__SKIP_PLACEHOLDER_0__-->';
  const body = async html => (await processPage(wrap(html))).match(/<body>([\s\S]*)<\/body>/)[1];
  assert.equal(await body(`${mark}<script>x()</script>`), `${mark}<script>x()</script>`);
  assert.equal(await body(`<code>${mark}</code>`), `<code>${mark}</code>`);
});

test('通常のコメントも訳文に残る', async () => {
  const out = await processPage(wrap('<p>合計<!-- -->5</p>'));
  assert.ok(out.includes('<p>TR<!-- -->5</p>'));
});

test('保存に失敗しても、既存のキャッシュを失わない', t => {
  const config = { openaiModel: 'm', cache: { enabled: true, directory: tmp() } };
  const open = () => { const c = new SegmentCache(config); c.initialize(); return c; };
  const first = open();
  first.set('en', 'body', '文', 'Text');
  first.save();
  t.mock.method(fs, 'renameSync', () => { throw new Error('中断'); });
  t.mock.method(console, 'warn', () => {});
  const second = open();
  second.set('en', 'body', '新', 'New');
  second.save();
  t.mock.restoreAll();
  assert.equal(open().get('en', 'body', '文'), 'Text');
  assert.deepEqual(fs.readdirSync(config.cache.directory), ['segments-en.json']);
});

/** 応答を遅らせる模擬API */
function createTranslator(config = {}, onCall = () => {}) {
  const full = { openaiApiKey: 'x', openaiModel: 'm', targetLanguages: ['fr'], cache: { enabled: true, directory: tmp() }, ...config };
  const cache = new SegmentCache(full);
  cache.initialize();
  const translator = new Translator(full, cache);
  translator.retryBaseMs = 0;
  const sent = [];
  translator.openai = { chat: { completions: { create: async req => {
    const user = req.messages[1].content;
    const items = JSON.parse(user.slice(user.indexOf('[')));
    sent.push(items.map(i => i.text));
    const call = sent.length;
    await new Promise(resolve => setTimeout(resolve, 10));
    onCall(call);
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ translations: items.map(i => ({ id: i.id, text: `${i.text.replace(/[ぁ-んァ-ヶ一-龠]+/g, 'X')}#${call}` })) }) } }] };
  } } } };
  const run = (texts, page) => translator.translateTexts(texts, 'fr', new Map(texts.map((t, i) => [`__BLOCK_${i}__`, t])), page);
  return { run, sent };
}

test('自動判定した原文の言語が違えば、同じ綴りの文でも訳を共有しない', async () => {
  const { run, sent } = createTranslator();
  await run(['Gift'], { sourceLanguage: 'en' });
  await run(['Gift'], { sourceLanguage: 'de' });
  await run(['Gift'], { sourceLanguage: 'de' });
  assert.equal(sent.length, 2);
});

for (const enabled of [true, false]) {
  test(`並行するページで同じ文を二重に送らない（キャッシュ${enabled ? '有効' : '無効'}）`, async () => {
    const { run, sent } = createTranslator({ cache: { enabled, directory: tmp() } });
    const [a, b] = await Promise.all([run(['共通', '甲']), run(['共通', '乙'])]);
    assert.deepEqual(sent, [['共通', '甲'], ['乙']]);
    assert.equal(a.translations.__BLOCK_0__, b.translations.__BLOCK_0__);
    assert.deepEqual(b.untranslated, []);
  });
}

test('先に送ったページが失敗しても、待っていたページは自分で翻訳する', async () => {
  const { run } = createTranslator({}, call => {
    if (call === 1) throw Object.assign(new Error('bad'), { status: 400 });
  });
  const [a, b] = await Promise.allSettled([run(['共通']), run(['共通'])]);
  assert.equal(a.status, 'rejected');
  assert.equal(b.value.translations.__BLOCK_0__, 'X#2');
});

test('翻訳先に含めない言語のURLは、ignorePathsで除外できる', async () => {
  const out = await processPage(wrap('<a href="/de/about/">文</a>'), { config: { ignorePaths: ['de/**'] } });
  assert.ok(out.includes('href="/de/about/"'));
});
