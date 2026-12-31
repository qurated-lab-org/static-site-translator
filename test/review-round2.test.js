const { test } = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const { HtmlProcessor } = require('../dist/core/html-processor');
const { hasSameMarkup, compactMarkup } = require('../dist/core/markup');
const { Translator } = require('../dist/core/translator');
const { detectLanguage } = require('../dist/utils/language');
const { processPage, wrap } = require('./helpers');

console.warn = () => {};
const extract = (html, config = {}) =>
  new HtmlProcessor({ sourceDir: '.', outputDir: 'o', targetLanguages: ['en'], ...config }).extractTranslatableContent(html, 'index.html');

test('bodyやhtmlのdata-no-translateで要素が重複しない', async () => {
  const body = await processPage('<html lang="ja"><head><title>題</title></head><body class="c" data-no-translate><p>文</p></body></html>');
  assert.equal(body.match(/<body/g).length, 1);
  assert.match(body, /<title>TR<\/title>[\s\S]*<body class="c" data-no-translate=""><p>文<\/p>/);
  const html = await processPage('<html lang="ja" data-no-translate><head><title>題</title></head><body><p>文</p><img alt="絵"></body></html>');
  assert.equal(html.match(/<html/g).length, 1);
  assert.match(html, /<title>題<\/title>[\s\S]*<body><p>文<\/p><img alt="絵">/);
});

test('textareaの初期値と、画像ボタン・画像マップのaltを翻訳する', async () => {
  const out = await processPage(wrap('<textarea name="q">本文 &lt;例&gt;</textarea><input type="image" alt="送信"><map><area alt="地図"></map>'));
  const $ = cheerio.load(out);
  assert.equal($('textarea').text(), 'TR <TR>');
  assert.equal($('input').attr('alt'), 'TR');
  assert.equal($('area').attr('alt'), 'TR');
  assert.ok(!out.includes('data-translate'));
});

test('地域付きの言語コードでもRSCペイロードを翻訳する', async () => {
  const html = wrap('<script>self.__next_f.push([1,"1:{\\"t\\":\\"日本語\\"}\\n"])</script>');
  for (const sourceLanguage of ['ja', 'ja-JP', undefined]) {
    assert.deepEqual((await extract(html, { sourceLanguage })).translatable, ['日本語'], sourceLanguage);
  }
  assert.deepEqual((await extract(html, { sourceLanguage: 'en-US' })).translatable, []);
});

test('判定できない言語を日本語と決めつけない', async () => {
  assert.equal(detectLanguage(undefined, 'Hello world'), undefined);
  assert.equal(detectLanguage(undefined, 'これは文です'), 'ja');
  assert.equal(detectLanguage(undefined, '안녕하세요'), 'ko');
  assert.equal(detectLanguage('en-US', 'Hello world'), 'en-US');
  const out = await processPage('<html><head></head><body><p>Hello</p><a href="/x/">Go</a></body></html>',
    { config: { sourceLanguage: undefined, targetLanguages: ['ja'] }, lang: 'ja' });
  const langs = cheerio.load(out)('link[hreflang]').toArray().map(e => `${e.attribs.hreflang} ${e.attribs.href}`);
  assert.deepEqual(langs, ['ja https://ex.com/ja/', 'x-default https://ex.com/']);
  assert.ok(out.includes('href="/ja/x/"'));
});

test('同じidの訳が複数返ったら、どちらも採用せず訳し直す', async () => {
  const translator = new Translator({ openaiApiKey: 'x', targetLanguages: ['en'] });
  translator.retryBaseMs = 0;
  let calls = 0;
  translator.openai = { chat: { completions: { create: async () => {
    calls++;
    const translations = calls === 1 ? [{ id: 0, text: 'First' }, { id: 0, text: 'Second' }] : [{ id: 0, text: 'A' }, { id: 1, text: 'B' }];
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ translations }) } }] };
  } } } };
  const { translations } = await translator.translateTexts(['甲', '乙'], 'en', new Map([['__BLOCK_0__', '甲'], ['__BLOCK_1__', '乙']]));
  assert.deepEqual(Object.values(translations), ['A', 'B']);
});

test('要素の親子関係が変わった訳を採用しない', () => {
  assert.equal(hasSameMarkup('<i><b>Text</b></i>', '<b><i>文</i></b>'), false);
  const source = compactMarkup('<a href="/x"><b>甲</b></a>と<i>乙</i>').text;
  assert.equal(hasSameMarkup('<i>B</i> and <a x="0"><b>A</b></a>', source), true);
  assert.equal(hasSameMarkup('<b>A</b><a x="0"></a> and <i>B</i>', source), false);
});

test('自サイトへの絶対URLのリンクも言語別のURLにする', async () => {
  const hrefs = ['https://ex.com', 'https://ex.com/about/?a=1', 'https://ex.com/a.pdf', 'https://ex.com/fr/x/', 'https://ex.com.evil.test/', 'https://other.com/about/'];
  const out = await processPage(wrap(hrefs.map(h => `<a href="${h}">文</a>`).join('')));
  assert.deepEqual(cheerio.load(out)('a').toArray().map(e => e.attribs.href),
    ['https://ex.com/en/', 'https://ex.com/en/about/?a=1', 'https://ex.com/a.pdf', 'https://ex.com/fr/x/', 'https://ex.com.evil.test/', 'https://other.com/about/']);
});

test('baseUrlがサブフォルダなら、リンクもhreflangと同じ場所を指す', async () => {
  const head = '<meta property="og:url" content="https://ex.com/site/about/">';
  const out = await processPage(wrap('<a href="/site/about/">甲</a><a href="/other/">乙</a>', head),
    { config: { seo: { baseUrl: 'https://ex.com/site/' } }, page: 'about/index.html' });
  const $ = cheerio.load(out);
  assert.deepEqual($('a').toArray().map(e => e.attribs.href), ['/site/en/about/', '/other/']);
  assert.equal($('link[hreflang="en"]').attr('href'), 'https://ex.com/site/en/about/');
  assert.equal($('meta[property="og:url"]').attr('content'), 'https://ex.com/site/en/about/');
});
