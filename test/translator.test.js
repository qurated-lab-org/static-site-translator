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
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10, prompt_tokens_details: { cached_tokens: 3 } },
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

test('保護部分が消えた訳や、アイコンの中に文字を入れた訳は採用しない', async () => {
  const mark = '<!--__SKIP_PLACEHOLDER_7__-->';
  const replies = ['Settings', '<ph x="0">Settings</ph>', '<ph x="0"></ph>Settings'];
  const { translator, requests } = setup((items, n) => ({ items: items.map(i => ({ id: i.id, text: replies[n - 1] })) }));
  const { translations } = await run(translator, [mark + '設定']);
  assert.deepEqual(Object.values(translations), [mark + 'Settings']);
  assert.equal(requests.length, 3);
});

test('保護したコードの中身を伝え、訳文では元の要素に戻す', async () => {
  const mark = '<!--__SKIP_PLACEHOLDER_3__-->';
  const { translator, requests } = setup(items => ({ items: items.map(i => ({ id: i.id, text: 'Book via <ph x="0">LINE</ph>.' })) }));
  const text = `ご予約は${mark}から`;
  const { translations } = await translator.translateTexts([text], 'en', new Map([['__BLOCK_0__', text]]),
    { placeholders: new Map([[mark, 'LINE']]) });
  assert.ok(requests[0].messages[1].content.includes('LINE'));
  assert.equal(translations.__BLOCK_0__, `Book via ${mark}.`);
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

test('タグが欠けた訳は採用せず再翻訳する', async () => {
  const { translator, requests } = setup((items, n) => ({ items: items.map(i => ({ id: i.id, text: n === 1 ? 'Click here' : i.text.replace('こちら', 'here') })) }));
  const { translations } = await run(translator, ['<a href="/x?a=1&amp;b=2" class="btn">こちら</a>']);
  assert.deepEqual(Object.values(translations), ['<a href="/x?a=1&amp;b=2" class="btn">here</a>']);
  assert.equal(requests.length, 2);
});

test('属性はAPIに送らず、語順が変わっても正しいタグに戻す', async () => {
  const { translator, requests } = setup(items => ({ items: items.map(i => {
    const [a, b] = i.text.match(/<a [^>]*>.<\/a>/g);
    return { id: i.id, text: `${b} and ${a}` };
  }) }));
  const { translations } = await run(translator, ['<a href="/1">甲</a>と<a href="/2">乙</a>']);
  assert.deepEqual(Object.values(translations), ['<a href="/2">乙</a> and <a href="/1">甲</a>']);
  assert.ok(!requests[0].messages[1].content.includes('href'));
});

test('題名など素のテキスト中の < はタグとして扱わない', async () => {
  const { translator } = setup(items => ({ items: items.map(i => ({ id: i.id, text: '確認 <実体>' })) }));
  const { translations } = await translator.translateTexts(['Check <Entities>'], 'ja', new Map([['__TITLE__', 'Check <Entities>']]));
  assert.equal(translations.__TITLE__, '確認 <実体>');
});

test('ページの文脈と、項目ごとの種類を伝える', async () => {
  const { translator, requests } = setup(all);
  await translator.translateTexts(['題', '文'], 'en', new Map([['__TITLE__', '題'], ['__BLOCK_1__', '文']]), { title: '題名X', description: '説明Y' });
  assert.match(requests[0].messages[0].content, /題名X[\s\S]*説明Y/);
  const user = requests[0].messages[1].content;
  assert.deepEqual(JSON.parse(user.slice(user.indexOf('['))).map(i => i.kind), ['page title', 'body']);
});

test('トークン数を呼び出しごとに集計し、重複して数えない', async () => {
  const { translator } = setup(all, { openaiModel: 'gpt-6-luna' });
  assert.equal((await run(translator, ['一'])).tokensUsed, 10);
  assert.equal((await run(translator, ['二'])).tokensUsed, 10);
  assert.equal(translator.getTokensUsed(), 20);
  // 入力10・キャッシュ済み6・出力4
  assert.ok(Math.abs(translator.estimateCost() - (10 * 0.10 + 6 * 0.01 + 4 * 0.50) / 1e6) < 1e-12);
});

test('改行の数だけが違う訳は、再試行しても直らなければ採用する', async () => {
  const source = '<em class="k">運転</em>は疲れるし、<br class="sp">お酒も飲めない';
  const { translator, requests } = setup(items => ({ items: items.map(i => ({ id: i.id, text: '<em x="0">Driving</em> is tiring, with no drinks' })) }));
  const { translations, untranslated } = await run(translator, [source]);
  assert.deepEqual(Object.values(translations), ['<em class="k">Driving</em> is tiring, with no drinks']);
  assert.deepEqual(untranslated, []);
  assert.equal(requests.length, 3);
});

test('改行もそろった訳が後で得られれば、そちらを採用する', async () => {
  const { translator, requests } = setup((items, n) => ({ items: items.map(i => ({ id: i.id, text: n === 1 ? 'A B' : 'A<br>B' })) }));
  const { translations } = await run(translator, ['甲<br>乙']);
  assert.deepEqual(Object.values(translations), ['A<br>B']);
  assert.equal(requests.length, 2);
});

test('改行以外のタグが欠けた訳は、最後まで採用しない', async () => {
  const { translator } = setup(items => ({ items: items.map(i => ({ id: i.id, text: 'Driving<br>is tiring' })) }));
  const { untranslated } = await run(translator, ['<em>運転</em>は<br>疲れる']);
  assert.equal(untranslated.length, 1);
});
