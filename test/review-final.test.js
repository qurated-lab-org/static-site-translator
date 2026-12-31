const { test } = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const { HtmlProcessor } = require('../dist/core/html-processor');
const { Translator } = require('../dist/core/translator');
const { processPage, wrap } = require('./helpers');

console.warn = () => {};

test('同じ文が本文と題名・属性にあっても、訳の記号が文字化けしない', async () => {
  const config = { openaiApiKey: 'x', sourceDir: '.', outputDir: 'o', targetLanguages: ['en'], sourceLanguage: 'ja' };
  const translator = new Translator(config);
  translator.openai = { chat: { completions: { create: async req => {
    const user = req.messages[1].content;
    const items = JSON.parse(user.slice(user.indexOf('[')));
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ translations: items.map(i => ({ id: i.id, text: i.kind === 'body' ? 'Food &amp; Drink &lt;3' : 'Food & Drink <3' })) }) } }] };
  } } } };
  const processor = new HtmlProcessor(config);
  const { translatable, mapping, processedHtml, page } = await processor.extractTranslatableContent(
    wrap('<h1>飲食</h1><img alt="飲食"><textarea>飲食</textarea><script>self.__next_f.push([1,"1:{\\"t\\":\\"飲食\\"}\\n"])</script>',
      '<title>飲食</title><meta property="og:title" content="飲食"><script type="application/ld+json">{"name":"飲食"}</script>'), 'index.html');
  const { translations } = await translator.translateTexts(translatable, 'en', mapping, page);
  const $ = cheerio.load(await processor.applyTranslations(processedHtml, translations, 'en', 'index.html'));
  const expected = 'Food & Drink <3';
  assert.equal($('h1').text(), expected);
  assert.equal($('title').text(), expected);
  assert.equal($('meta[property="og:title"]').attr('content'), expected);
  assert.equal($('img').attr('alt'), expected);
  assert.equal($('textarea').text(), expected);
  assert.equal(JSON.parse($('script[type="application/ld+json"]').html()).name, expected);
  assert.ok($('body script').html().includes('Food & Drink <3'));
});

test('翻訳対象にならない.htmページへのリンクは原文側を指す', async () => {
  const out = await processPage(wrap('<a href="info.htm">甲</a><a href="/info.htm">乙</a>'), { page: 'docs/index.html' });
  const urls = cheerio.load(out)('a').toArray().map(e => new URL(e.attribs.href, 'https://ex.com/en/docs/').pathname);
  assert.deepEqual(urls, ['/docs/info.htm', '/info.htm']);
});

for (const error of [{ status: 401 }, { status: 429, type: 'insufficient_quota' }]) {
  test(`認証エラーや残高切れのあとは、残りのページも送信しない（${error.status}）`, async () => {
    const translator = new Translator({ openaiApiKey: 'x', targetLanguages: ['en'] });
    let calls = 0;
    translator.openai = { chat: { completions: { create: async () => {
      calls++;
      throw Object.assign(new Error('停止'), error);
    } } } };
    const run = text => translator.translateTexts([text], 'en', new Map([['__BLOCK_0__', text]]));
    const results = await Promise.allSettled([run('共通'), run('共通'), run('共通')]);
    results.push(...await Promise.allSettled([run('別の文')]));
    assert.ok(results.every(r => r.status === 'rejected' && /停止/.test(r.reason.message)));
    assert.equal(calls, 1);
  });
}

test('baseが外部サイトを指すなら、相対リンクは書き換えない', async () => {
  const out = await processPage(wrap('<a href="about/">文</a>', '<base href="https://outside.example/">'));
  assert.ok(out.includes('<a href="about/">') && out.includes('<base href="https://outside.example/">'));
});

test('HTMLを含むJSON-LDの文が本文と同じでも、タグや実体参照を保つ', async () => {
  const translator = new Translator({ openaiApiKey: 'x', targetLanguages: ['en'] });
  translator.openai = { chat: { completions: { create: async req => {
    const user = req.messages[1].content;
    const items = JSON.parse(user.slice(user.indexOf('[')));
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ translations: items.map(i => ({ id: i.id, text: i.text.replace(/甲|乙/g, 'T') })) }) } }] };
  } } } };
  for (const text of ['甲<br>乙', '甲 &amp; 乙']) {
    const { translations } = await translator.translateTexts([text], 'en', new Map([['__JSON_LD_0_0__', text], ['__BLOCK_1__', text]]));
    assert.equal(translations.__JSON_LD_0_0__, text.replace(/甲|乙/g, 'T'));
  }
});
