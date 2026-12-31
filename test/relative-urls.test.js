const { test } = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const { processPage, wrap } = require('./helpers');

/** 出力先のページから見たURLを、公開時の絶対URLに直す */
const resolve = (page, url) => new URL(url, `https://ex.com/${page}`).pathname;

test('相対リンクは、翻訳ページがあれば翻訳先、無ければ原文側を指す', async () => {
  const cases = {
    '../about/': '/en/about/', 'sub/page.html': '/en/docs/sub/page.html', './': '/en/docs/',
    '../admin/': '/admin/', '../files/guide.pdf': '/files/guide.pdf', '../fr/': '/fr/', 'a b.pdf': '/docs/a%20b.pdf',
  };
  const out = await processPage(wrap(Object.keys(cases).map(h => `<a href="${h}">文</a>`).join('')),
    { page: 'docs/index.html', config: { ignorePaths: ['admin/**'] } });
  const actual = cheerio.load(out)('a').toArray().map(e => resolve('en/docs/index.html', e.attribs.href));
  assert.deepEqual(actual, Object.values(cases));
});

test('クエリとフラグメントを保ち、ページ内リンクや外部リンクは変えない', async () => {
  const hrefs = ['g.pdf?v=1#p2', '#top', '?q=1', 'mailto:a@ex.com', 'tel:1', 'https://o.com/a.pdf', '//o.com/a.pdf', '/a.pdf', ''];
  const out = await processPage(wrap(hrefs.map(h => `<a href="${h}">文</a>`).join('')), { page: 'index.html' });
  assert.deepEqual(cheerio.load(out)('a').toArray().map(e => e.attribs.href),
    ['../g.pdf?v=1#p2', '#top', '?q=1', 'mailto:a@ex.com', 'tel:1', 'https://o.com/a.pdf', '//o.com/a.pdf', '/a.pdf', '']);
});

test('画像・CSS・スクリプトなどの相対パスは原文側を指す', async () => {
  const out = await processPage(wrap(
    '<img src="img/a.png" srcset="img/a.png 1x, img/b.png 2x"><picture><source srcset="img/c.webp"></picture>'
    + '<video src="v.mp4" poster="p.jpg"></video><div style="background:url(\'img/d.png\')">文</div>'
    + '<svg><use href="s.svg#i"></use></svg><div data-no-translate><img src="img/e.png"></div><form action="send.php"></form>'
    + '<img src="data:image/png;base64,AA=="><img src="/img/f.png">',
    '<link rel="stylesheet" href="../style.css"><script src="../app.js"></script><style>a{background:url(../g.png)}</style>'),
  { page: 'docs/index.html' });
  const $ = cheerio.load(out);
  assert.deepEqual($('img').toArray().map(e => e.attribs.src),
    ['../../docs/img/a.png', '../../docs/img/e.png', 'data:image/png;base64,AA==', '/img/f.png']);
  assert.equal($('img').first().attr('srcset'), '../../docs/img/a.png 1x, ../../docs/img/b.png 2x');
  assert.equal($('source').attr('srcset'), '../../docs/img/c.webp');
  assert.equal($('video').attr('src'), '../../docs/v.mp4');
  assert.equal($('video').attr('poster'), '../../docs/p.jpg');
  assert.equal($('div').first().attr('style'), "background:url('../../docs/img/d.png')");
  assert.equal($('use').attr('href'), '../../docs/s.svg#i');
  assert.equal($('form').attr('action'), '../../docs/send.php');
  assert.equal($('head > link[rel="stylesheet"]').attr('href'), '../../style.css');
  assert.equal($('head > script').attr('src'), '../../app.js');
  assert.equal($('head > style').html(), 'a{background:url(../../g.png)}');
});

// ページの位置・<base>・公開場所・リンクの書き方の全組み合わせで、ブラウザが解決するURLを照合する
const PAGES = ['index.html', 'about.html', 'docs/index.html', 'docs/a/b.html', '日本 語/index.html'];
const BASES = [undefined, './', '../', '/', '/docs/', 'https://ex.com/', 'https://ex.com/docs/x.html'];
const HREFS = [
  'about.html', './', '../', 'a/', '../about/?q=1#h', 'g.pdf?v=1', '../private/x.html', 'private/', '../fr/',
  '/about/', '/g.pdf', '/private/', '/日本 語/private/', '/%E6%97%A5%E6%9C%AC%20%E8%AA%9E/private/', '#top', 'https://o.com/x/',
];
const IGNORE = ['private/**', 'docs/private/**', '日本 語/private/**'];

/** サイト直下より上へ出る相対リンクか。公開場所によって行き先が変わり、正解を決められない */
function escapesRoot(page, base, href) {
  if (/^(\/|https?:)/.test(href)) return false;
  const pageUrl = `https://ex.com/ROOT/${page}`;
  const documentUrl = base === undefined ? pageUrl : new URL(base.replace(/^(https:\/\/ex\.com)?\//, '/ROOT/'), pageUrl);
  return !new URL(href, documentUrl).pathname.startsWith('/ROOT/');
}

for (const root of ['', '/site']) {
  test(`リンクと画像は、どの組み合わせでも正しいURLに解決される（公開場所: ${root || '/'}）`, async () => {
    const origin = 'https://ex.com';
    let checked = 0;
    for (const page of PAGES) {
      for (const base of BASES) {
        const baseHref = base?.replace(/^(https:\/\/ex\.com)?\//, (_, host = '') => `${host}${root}/`);
        const hrefs = HREFS.map(h => (h.startsWith('/') ? root + h : h));
        const html = wrap(
          hrefs.map(h => `<a href="${h}">文</a>`).join('') + '<img src="i.png"><img src="../i.png"><img src="/i.png">',
          baseHref === undefined ? '' : `<base href="${baseHref}">`);
        const out = await processPage(html, { page, config: { ignorePaths: IGNORE, seo: { baseUrl: origin + root } } });
        const open = (source, url) => {
          const $ = cheerio.load(source);
          const documentUrl = new URL($('base').attr('href') ?? url, url);
          return {
            links: $('a').toArray().map(e => new URL(e.attribs.href, documentUrl)),
            images: $('img').toArray().map(e => new URL(e.attribs.src, documentUrl).href),
          };
        };
        const before = open(html, `${origin}${root}/${page}`);
        const after = open(out, `${origin}${root}/en/${page}`);
        assert.deepEqual(after.images, before.images, `画像 page=${page} base=${baseHref}`);
        before.links.forEach((url, index) => {
          const path = decodeURI(url.pathname);
          const inSite = url.origin === origin && path.startsWith(`${root}/`);
          const sitePath = path.slice(root.length);
          const translated = inSite && !/\.pdf$|^\/fr\/|(^|\/)private\//.test(sitePath);
          const isIgnoredElsewhere = /private\//.test(sitePath) && !/^\/(docs\/|日本 語\/)?private\//.test(sitePath);
          if (isIgnoredElsewhere) return; // ignorePathsの対象ではない場所のprivate
          if (!root && escapesRoot(page, base, hrefs[index])) return;
          const expected = translated ? `${origin}${root}/en${url.pathname.slice(root.length)}${url.search}${url.hash}` : url.href;
          assert.equal(after.links[index].href, expected, `page=${page} base=${baseHref} href=${hrefs[index]}`);
          checked++;
        });
      }
    }
    assert.ok(checked > 400, `照合した件数 ${checked}`);
  });
}

test('data URLの混ざったsrcsetや、大文字のURL()も直す', async () => {
  const out = await processPage(wrap(
    '<img srcset="data:image/svg+xml,%3Csvg,x 1x, img/b.png 2x"><img srcset="a.png 1x,b.png 2x"><img srcset="a.png, b.png 2x"><i style="background:URL(c.png)"></i>'));
  const $ = cheerio.load(out);
  assert.deepEqual($('img').toArray().map(e => e.attribs.srcset),
    ['data:image/svg+xml,%3Csvg,x 1x, ../img/b.png 2x', '../a.png 1x, ../b.png 2x', '../a.png, ../b.png 2x']);
  assert.equal($('i').attr('style'), 'background:URL(../c.png)');
});

test('headのdata-no-translateでは、中のRSCペイロードを変更しない', async () => {
  const script = '<script>self.__next_f.push([1,"1:{\\"t\\":\\"日本語\\"}\\n"])</script>';
  const out = await processPage(`<html lang="ja"><head data-no-translate>${script}</head><body>${script}<p>文</p></body></html>`);
  assert.ok(out.includes(`<head data-no-translate="">${script}`));
  assert.ok(out.includes('TR'));
});

test('headのdata-no-translateでも、canonicalとhreflangは更新する', async () => {
  const out = await processPage('<html lang="ja"><head data-no-translate><title>題</title><meta name="description" content="説明"><link rel="canonical" href="https://ex.com/a/"><link rel="alternate" hreflang="en" href="https://ex.com/old/"></head><body><p>文</p></body></html>', { page: 'a/index.html' });
  const $ = cheerio.load(out);
  assert.equal($('head').length, 1);
  assert.equal($('title').text(), '題');
  assert.equal($('meta[name="description"]').attr('content'), '説明');
  assert.equal($('link[rel="canonical"]').attr('href'), 'https://ex.com/en/a/');
  assert.deepEqual($('link[hreflang="en"]').toArray().map(e => e.attribs.href), ['https://ex.com/en/a/']);
  assert.equal($('p').text(), 'TR');
});
