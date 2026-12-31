const { test } = require('node:test');
const assert = require('node:assert/strict');
const { HtmlProcessor } = require('../dist/core/html-processor');
const { processPage, wrap } = require('./helpers');

const body = async (html, options) =>
  (await processPage(wrap(html), options)).match(/<body>([\s\S]*)<\/body>/)[1];
const extract = async html => {
  const p = new HtmlProcessor({ sourceDir: '.', outputDir: 'o', targetLanguages: ['en'], sourceLanguage: 'ja' });
  return p.extractTranslatableContent(html, 'index.html');
};

test('div・span・section直下の文を翻訳する', async () => {
  assert.equal(await body('<div>直書き</div><span>文</span><section><h2>見出し</h2>地の文<p>段落</p></section>'),
    '<div>TR</div><span>TR</span><section><h2>TR</h2>TR<p>TR</p></section>');
});

test('入れ子リストの親項目を翻訳する', async () => {
  assert.equal(await body('<ul><li>親<b>強調</b><ul><li>子</li></ul></li></ul>'),
    '<ul><li>TR<b>TR</b><ul><li>TR</li></ul></li></ul>');
});

test('文中のインライン要素は分断せず1単位で翻訳する', async () => {
  const { translatable } = await extract(wrap('<div>続きは<a href="/x">こちら</a>から<p>別</p></div>'));
  assert.deepEqual(translatable, ['続きは<a href="/x">こちら</a>から', '別']);
});

test('ブロック要素の後ろにある地の文も、元の位置で翻訳する', async () => {
  assert.equal(await body('<div>営業 <!-- -->9時<p>定休日</p>連絡は<a href="/c/"><svg></svg>こちら</a><p>末尾</p>終わり</div>地の文'),
    '<div>TR <!-- -->9TR<p>TR</p>TR<a href="/en/c/"><svg></svg>TR</a><p>TR</p>TR</div>TR');
});

test('並んだリンクは別々に翻訳する', async () => {
  const { translatable } = await extract(wrap('<nav><a href="/a">甲</a> <a href="/b"><svg></svg><span>乙</span></a></nav>'));
  assert.deepEqual(translatable, ['甲', '乙']);
});

test('文字を含まない要素は送らない', async () => {
  const { translatable } = await extract(wrap('<p>2024</p><div>¥1,000</div><p>→</p>'));
  assert.deepEqual(translatable, []);
});

test('前後の空白を保つ', async () => {
  assert.equal(await body('<div>\n  文\n</div><b>甲 </b><b>乙</b>'), '<div>\n  TR\n</div><b>TR </b><b>TR</b>');
});

test('属性を翻訳し、翻訳ブロック内の画像altも訳す', async () => {
  assert.equal(
    await body('<p>文<img src="/a.png" alt="代替"></p><button aria-label="閉じる">×</button><input type="submit" value="送信"><input type="hidden" value="秘密"><input placeholder="名前" title="説明">'),
    '<p>TR<img src="/a.png" alt="TR"></p><button aria-label="TR">×</button><input type="submit" value="TR"><input type="hidden" value="秘密"><input placeholder="TR" title="TR">');
});

test('JSON-LDは文章の項目だけを翻訳する', async () => {
  const data = { '@type': 'Article', name: '記事', url: 'https://ex.com/記事', author: { '@type': 'Person', name: '著者' }, faq: [{ text: '答え' }], sku: '型番' };
  const out = await processPage(wrap('<p>文</p>', `<script type="application/ld+json">${JSON.stringify(data)}</script>`));
  const json = JSON.parse(out.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.deepEqual(json, { ...data, name: 'TR', author: { '@type': 'Person', name: 'TR' }, faq: [{ text: 'TR' }] });
});

test('壊れたJSON-LDやdata-no-translate内は変更しない', async () => {
  const broken = '<script type="application/ld+json">{"name": 会社}</script>';
  const kept = '<div data-no-translate=""><script type="application/ld+json">{"name":"会社"}</script>名前</div>';
  assert.equal(await body(broken + kept), broken + kept);
});

test('data-translateは全体を1単位で翻訳し、目印を残さない', async () => {
  const out = await body('<div data-translate=""><p>甲</p><p>乙</p></div><p>文<span data-translate="">中</span></p>');
  assert.equal(out, '<div><p>TR</p><p>TR</p></div><p>TR<span>TR</span></p>');
});

test('保護したコードの文字だけを手がかりとして返す', async () => {
  const { page } = await extract(wrap('<p><svg><title>絵</title></svg><code>LINE</code>から</p><script>x</script>'));
  assert.deepEqual(Array.from(page.placeholders.values()), ['LINE']);
});

test('ページの題名と説明を文脈として返す', async () => {
  const { page } = await extract(wrap('<p>文</p>', '<title>題名</title><meta name="description" content="説明">'));
  assert.equal(page.title, '題名');
  assert.equal(page.description, '説明');
});
