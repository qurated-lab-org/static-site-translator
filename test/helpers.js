const { HtmlProcessor } = require('../dist/core/html-processor');

const JA = /[ぁ-んァ-ヶ一-龠ー]+/g;

/** APIを呼ばず、日本語を「TR」に置き換える疑似翻訳でHTMLを1ページ処理する */
async function processPage(html, { config = {}, lang = 'en', page = 'index.html' } = {}) {
  const processor = new HtmlProcessor({
    sourceDir: '.', outputDir: 'out', targetLanguages: ['en', 'fr'], sourceLanguage: 'ja',
    seo: { baseUrl: 'https://ex.com' }, ...config,
  });
  const { mapping, processedHtml } = await processor.extractTranslatableContent(html, page);
  const translations = {};
  for (const [key, text] of mapping) translations[key] = text.replace(JA, 'TR');
  return processor.applyTranslations(processedHtml, translations, lang, page);
}

const wrap = (body, head = '') =>
  `<!DOCTYPE html><html lang="ja"><head>${head}</head><body>${body}</body></html>`;

module.exports = { processPage, wrap };
