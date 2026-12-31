const { test } = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const { processPage, wrap } = require('./helpers');

test('head内のscript/styleがあってもtitleやmetaがheadに残る', async () => {
  const out = await processPage(wrap('<p>本文</p>',
    '<script>var a=1</script><style>b{}</style><title>題名</title><meta name="description" content="説明"><link rel="canonical" href="https://ex.com/">'));
  const $ = cheerio.load(out);
  assert.equal($('head > script').html(), 'var a=1');
  assert.equal($('head > style').html(), 'b{}');
  assert.equal($('head > title').text(), 'TR');
  assert.equal($('head > meta[name="description"]').attr('content'), 'TR');
  assert.equal($('head > link[rel="canonical"]').length, 1);
  assert.equal($('body').html(), '<p>TR</p>');
});

test('table内のscriptが表の外へ移動しない', async () => {
  const out = await processPage(wrap('<table><tbody><script>x=1</script><tr><td>値</td></tr></tbody></table>'));
  assert.match(out, /<table><tbody><script>x=1<\/script><tr><td>TR<\/td><\/tr><\/tbody><\/table>/);
});

test('script内の $& や $1 を壊さない', async () => {
  const script = '<script>s.replace(/x/,"$&$$1$\'");</script>';
  assert.ok((await processPage(wrap('<p>本文</p>' + script))).includes(script));
});

test('引用符を含む属性を壊さない', async () => {
  const out = await processPage(wrap(`<script data-c='{"a":1}'>x</script>`));
  assert.equal(cheerio.load(out)('script').attr('data-c'), '{"a":1}');
});

test('入れ子の保護要素をすべて復元する', async () => {
  const block = '<div data-no-translate=""><svg><path></path></svg><script>x=1</script></div>';
  const out = await processPage(wrap(block + '<pre><code>c=1</code></pre>'));
  assert.ok(out.includes(block));
  assert.ok(out.includes('<pre><code>c=1</code></pre>'));
  assert.ok(!out.includes('SKIP_PLACEHOLDER'));
});

test('翻訳ブロック内のアイコンとコードを保つ', async () => {
  const out = await processPage(wrap('<p><svg><path></path></svg>設定は<code>x = 2</code>です</p>'));
  assert.ok(out.includes('<p><svg><path></path></svg>TR<code>x = 2</code>TR</p>'));
});

test('内部ページだけに言語プレフィックスを付ける', async () => {
  const hrefs = ['/', '/about/', '/a.html?x=1#y', '/files/a.pdf', '/fr/about/', '/en/x/', '//cdn.com/', 'https://o.com/', '#top'];
  const out = await processPage(wrap(hrefs.map(h => `<a href="${h}">文</a>`).join('')));
  const $ = cheerio.load(out);
  assert.deepEqual($('a').map((_, e) => $(e).attr('href')).get(),
    ['/en/', '/en/about/', '/en/a.html?x=1#y', '/files/a.pdf', '/fr/about/', '/en/x/', '//cdn.com/', 'https://o.com/', '#top']);
});

const alternates = html => {
  const $ = cheerio.load(html);
  return Object.fromEntries($('head > link[hreflang]').toArray().map(e => [$(e).attr('hreflang'), $(e).attr('href')]));
};

test('hreflangがページごとのURLを指し、x-defaultは原文を指す', async () => {
  const out = await processPage(wrap('<p>文</p>'), { page: 'blog/post.html' });
  assert.deepEqual(alternates(out), {
    ja: 'https://ex.com/blog/post.html',
    en: 'https://ex.com/en/blog/post.html',
    fr: 'https://ex.com/fr/blog/post.html',
    'x-default': 'https://ex.com/blog/post.html',
  });
});

test('index.htmlはディレクトリURLになる', async () => {
  const out = await processPage(wrap('<p>文</p>'), { page: 'about/index.html' });
  assert.equal(alternates(out).en, 'https://ex.com/en/about/');
});

test('canonicalのURL形式に合わせ、翻訳ページ自身を指すよう直す', async () => {
  const out = await processPage(wrap('<p>文</p>', '<link rel="canonical" href="https://ex.com/about">'), { page: 'about.html' });
  assert.equal(cheerio.load(out)('link[rel="canonical"]').attr('href'), 'https://ex.com/en/about');
  assert.equal(alternates(out).fr, 'https://ex.com/fr/about');
});

test('sourceLanguage未設定ならHTMLから原文の言語を判定する', async () => {
  const config = { sourceLanguage: undefined, targetLanguages: ['ja', 'en'] };
  const en = await processPage(
    '<html lang="en"><head></head><body><p>Hello world</p><a href="/x/">x</a></body></html>', { config, lang: 'ja' });
  assert.equal(alternates(en).en, 'https://ex.com/');
  assert.ok(en.includes('href="/ja/x/"'));
  // Next.jsの雛形のまま lang="en" になっている日本語サイト
  const ja = await processPage(
    '<html lang="en"><head></head><body><p>これは日本語のページです</p><a href="/x/">次へ</a></body></html>', { config, lang: 'en' });
  assert.equal(alternates(ja).ja, 'https://ex.com/');
  assert.ok(ja.includes('href="/en/x/"'));
});

test('翻訳対象外のページへのリンクには言語プレフィックスを付けない', async () => {
  const config = { ignorePaths: ['booking/**', '**/admin/**', 'legal.html'] };
  const hrefs = ['/booking/', '/booking/new?x=1', '/shop/admin/a.html', '/legal', '/legal.html', '/bookings/', '/about/'];
  const out = await processPage(wrap(hrefs.map(h => `<a href="${h}">文</a>`).join('')), { config });
  const $ = cheerio.load(out);
  assert.deepEqual($('a').map((_, e) => $(e).attr('href')).get(),
    ['/booking/', '/booking/new?x=1', '/shop/admin/a.html', '/legal', '/legal.html', '/en/bookings/', '/en/about/']);
});
