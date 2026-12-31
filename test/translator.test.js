const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Translator } = require('../dist/core/translator');

console.warn = () => {};

/** respond(items, 呼び出し回数) の戻り値をAPI応答として返す */
function setup(respond, config = {}) {
  const translator = new Translator({ openaiApiKey: 'test', targetLanguages: ['en'], ...config });
  const requests = [];
  translator.retryBaseMs = 0;
  translator.openai = { chat: { completions: { create: async req => {
    requests.push(req);
    const user = req.messages[1].content;
    const result = respond(JSON.parse(user.slice(user.indexOf('['))), requests.length);
    if (result instanceof Error) throw result;
    return {
      choices: [{ finish_reason: result.finish ?? 'stop', message: { content: JSON.stringify({ translations: result.items }) } }],
      usage: { total_tokens: 1 },
    };
  } } } };
  return { translator, requests };
}
const tr = i => ({ id: i.id, text: `T(${i.text})` });
const all = items => ({ items: items.map(tr) });
const run = (t, texts) => t.translateTexts(texts, 'en', new Map(texts.map((x, i) => [`__BLOCK_${i}__`, x])));

test('順序が入れ替わってもidで正しく対応づける', async () => {
  const { translator } = setup(items => ({ items: items.map(tr).reverse() }));
  const { translations, untranslated } = await run(translator, ['一', '二', '三']);
  assert.deepEqual(Object.values(translations), ['T(一)', 'T(二)', 'T(三)']);
  assert.deepEqual(untranslated, []);
});

test('欠けた項目だけを再翻訳し、訳をずらさない', async () => {
  const { translator, requests } = setup((items, n) => all(n === 1 ? items.filter(i => i.text !== '二') : items));
  const { translations } = await run(translator, ['一', '二', '三']);
  assert.deepEqual(Object.values(translations), ['T(一)', 'T(二)', 'T(三)']);
  assert.equal(requests.length, 2);
  assert.ok(!requests[1].messages[1].content.includes('三'));
});

test('最後まで欠けた項目は原文のままにして報告する', async () => {
  const { translator } = setup(items => all(items.filter(i => i.text !== '二')));
  const { translations, untranslated } = await run(translator, ['一', '二']);
  assert.deepEqual(Object.values(translations), ['T(一)', '二']);
  assert.deepEqual(untranslated, ['二']);
});

test('プレースホルダーが消えた訳は採用しない', async () => {
  const mark = '<!--__SKIP_PLACEHOLDER_0__-->';
  const { translator } = setup((items, n) => ({ items: items.map(i => ({ id: i.id, text: (n === 1 ? '' : mark) + 'Settings' })) }));
  const { translations } = await run(translator, [mark + '設定']);
  assert.deepEqual(Object.values(translations), [mark + 'Settings']);
});

test('出力が途中で切れたら分割して翻訳する', async () => {
  const { translator } = setup(items => (items.length > 1 ? { items: [], finish: 'length' } : all(items)));
  const { translations } = await run(translator, ['一', '二', '三']);
  assert.deepEqual(Object.values(translations), ['T(一)', 'T(二)', 'T(三)']);
});

test('一時的なエラーは再試行し、認証エラーは再試行しない', async () => {
  const busy = setup((items, n) => (n === 1 ? Object.assign(new Error('busy'), { status: 503 }) : all(items)));
  assert.deepEqual(Object.values((await run(busy.translator, ['一'])).translations), ['T(一)']);
  const denied = setup(() => Object.assign(new Error('bad key'), { status: 401 }));
  await assert.rejects(run(denied.translator, ['一']), /bad key/);
  assert.equal(denied.requests.length, 1);
});

test('原文の言語をプロンプトで伝える', async () => {
  const { translator, requests } = setup(all, { sourceLanguage: 'ja' });
  await run(translator, ['一']);
  assert.match(requests[0].messages[0].content, /Japanese \(ja\)/);
});

test('モデルの世代に合ったパラメータを送る', async () => {
  const next = setup(all, { openaiModel: 'gpt-6-luna' });
  await run(next.translator, ['一']);
  assert.equal(next.requests[0].temperature, undefined);
  assert.equal(next.requests[0].max_tokens, undefined);
  const legacy = setup(all, { openaiModel: 'gpt-4.1-mini' });
  await run(legacy.translator, ['一']);
  assert.equal(legacy.requests[0].temperature, 0.3);
  assert.equal(legacy.requests[0].reasoning_effort, undefined);
});
