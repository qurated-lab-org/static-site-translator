const { test } = require('node:test');
const assert = require('node:assert/strict');
const cheerio = require('cheerio');
const { processPage, wrap } = require('./helpers');

test('headのdata-no-translateでheadが重複しない', async () => {
  const out = await processPage('<html lang="ja"><head data-no-translate><title>題</title></head><body><p>文</p></body></html>');
  assert.equal(out.match(/<head/g).length, 1);
  const $ = cheerio.load(out);
  assert.equal($('head > title').text(), '題');
  assert.equal($('head > link[hreflang="en"]').length, 1);
  assert.equal($('p').text(), 'TR');
});

test('htmlのdata-no-translateでは、ページを一切変更しない', async () => {
  const html = '<!DOCTYPE html><html lang="ja" data-no-translate><head><title>題</title></head><body><p data-translate>文<img alt="絵"></p><a href="/about/">次</a></body></html>';
  assert.equal(await processPage(html), html);
});

test('bodyのdata-no-translateでは、body自身の属性も訳さない', async () => {
  const out = await processPage('<html lang="ja"><head></head><body data-no-translate title="説明"><a href="/about/">次</a></body></html>');
  assert.ok(out.includes('<body data-no-translate="" title="説明"><a href="/about/">次</a>'));
});

test('表記が違っても、自サイトのURLなら言語別のURLにする', async () => {
  const hrefs = ['https://ex.com:443/about/', '//ex.com/about/?a=1#b', 'HTTPS://EX.com/about/', '//ex.com/a.pdf', '//other.com/about/', 'https://ex.com:8443/about/', 'https://', 'mailto:a@ex.com'];
  const out = await processPage(wrap(hrefs.map(h => `<a href="${h}">文</a>`).join('')));
  assert.deepEqual(cheerio.load(out)('a').toArray().map(e => e.attribs.href), [
    'https://ex.com/en/about/', 'https://ex.com/en/about/?a=1#b', 'https://ex.com/en/about/',
    '//ex.com/a.pdf', '//other.com/about/', 'https://ex.com:8443/about/', 'https://', 'mailto:a@ex.com',
  ]);
});
