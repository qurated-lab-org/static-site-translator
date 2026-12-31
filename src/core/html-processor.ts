import * as cheerio from 'cheerio';
import { randomBytes } from 'crypto';
import { minimatch } from 'minimatch';
import { PageContext, TranslatorConfig } from '../types';
import { BlockExtractor, applyBlockTranslations, hasLetters } from './block-extractor';
import { mapJsonLdTexts, serializeJsonLd } from './json-ld';
import { rebaseRelativeUrls } from './relative-urls';
import { detectLanguage, isSameLanguage } from '../utils/language';

const TRANSLATABLE_ATTRIBUTES = [
  { name: 'alt', selector: 'img[alt],area[alt],input[type="image"][alt]' },
  { name: 'title', selector: '[title]' },
  { name: 'placeholder', selector: '[placeholder]' },
  { name: 'aria-label', selector: '[aria-label]' },
  { name: 'value', selector: 'input[type="submit"][value],input[type="button"][value],input[type="reset"][value]' },
];

export class HtmlProcessor {
  private config: TranslatorConfig;
  private placeholderMap: Map<string, string>;
  private placeholderIndex: number;
  // 原文に同じ文字列のコメントがあっても区別できるよう、毎回変える
  private readonly placeholderPrefix = `__SKIP_PLACEHOLDER_${randomBytes(8).toString('hex')}_`;
  // RSC payload strings to translate: key -> original text
  private rscStrings: Map<string, string>;
  // Dynamic translation texts: original -> key
  private dynamicTexts: Map<string, string>;
  // 処理中のページの原文の言語（設定が無ければHTMLから判定）
  private pageSourceLanguage: string | undefined;
  // <html data-no-translate> のページは、元のHTMLをそのまま出力する
  private excludedPage: string | undefined;

  constructor(config: TranslatorConfig) {
    this.config = config;
    this.placeholderMap = new Map();
    this.placeholderIndex = 0;
    this.rscStrings = new Map();
    this.dynamicTexts = new Map();
    this.pageSourceLanguage = config.sourceLanguage;
  }

  private createPlaceholder(content: string): string {
    // コメントなら <head> や <table> の中でも、再パース時に位置が動かない
    const placeholder = `<!--${this.placeholderPrefix}${this.placeholderIndex++}__-->`;
    this.placeholderMap.set(placeholder, content);
    return placeholder;
  }

  /** 訳すときの手がかりになる、保護部分の中の文字を集める（スクリプトやアイコンは除く） */
  private collectPlaceholderTexts($: cheerio.CheerioAPI): Map<string, string> {
    const texts = new Map<string, string>();
    for (const [placeholder, original] of this.placeholderMap) {
      if (/^<(script|style|svg|pre)\b/i.test(original)) continue;
      const text = $(original).text().trim();
      if (text) texts.set(placeholder, text);
    }
    return texts;
  }

  // 保護した要素の中に別の保護要素が入れ子になる場合があるため、再帰的に復元する
  private restorePlaceholders(content: string): string {
    return content.replace(/<!--__SKIP_PLACEHOLDER_\w+-->/g, placeholder => {
      const original = this.placeholderMap.get(placeholder);
      return original === undefined ? placeholder : this.restorePlaceholders(original);
    });
  }

  // ソース言語がCJK系かどうか（RSCペイロード処理の要否判定に使用）
  private get isCjkSource(): boolean {
    const src = (this.config.sourceLanguage || 'ja').split('-')[0] ?? '';
    return ['ja', 'zh', 'ko'].includes(src);
  }

  // CJK文字（日本語・中国語・韓国語）を含む文字列かどうかを判定
  private hasCjk(text: string): boolean {
    return /[\u3000-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/.test(text);
  }

  // 値を再帰的に走査してCJK文字列を収集する
  private collectCjkStrings(value: unknown, result: Set<string>): void {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 1 && this.hasCjk(trimmed)) {
        result.add(trimmed);
      }
    } else if (Array.isArray(value)) {
      for (const item of value) {
        this.collectCjkStrings(item, result);
      }
    } else if (value !== null && typeof value === 'object') {
      for (const v of Object.values(value as Record<string, unknown>)) {
        this.collectCjkStrings(v, result);
      }
    }
  }

  // Extract translatable text strings from Next.js RSC payload scripts
  // RSCペイロードの形式: self.__next_f.push([type, data])
  // type=1: dataはRSCフライトデータ文字列（行ごとに "id:json\n" の形式）
  // type=0や他: dataはJSONオブジェクト
  private extractRscPayloadStrings(
    $: cheerio.CheerioAPI,
    translatable: string[],
    mapping: Map<string, string>
  ): void {
    $('script[data-rsc-payload]').each((scriptIndex, elem) => {
      const content = $(elem).html() || '';
      const cjkStrings = new Set<string>();

      // self.__next_f.push([type, data]) の引数部分を抽出
      // self.__next_f.push([...]) の引数を抽出（最後の ) まで greedy でマッチ）
      const pushMatch = content.match(/self\.__next_f\.push\(([\s\S]*)\)\s*$/);
      if (!pushMatch) return;

      let args: unknown;
      try {
        args = JSON.parse(pushMatch[1] ?? '');
      } catch {
        return;
      }

      if (!Array.isArray(args) || args.length < 2) return;

      const type = args[0];
      const data = args[1];

      if (type === 1 && typeof data === 'string') {
        // RSCフライトデータ文字列: 各行が "id:json\n" の形式
        // 各行をパースしてJSONオブジェクト内のCJK文字列を収集
        const lines = data.split('\n');
        for (const line of lines) {
          // "id:json" の形式
          const colonIdx = line.indexOf(':');
          if (colonIdx === -1) continue;
          const jsonPart = line.slice(colonIdx + 1).trim();
          if (!jsonPart || !this.hasCjk(jsonPart)) continue;

          try {
            const parsed = JSON.parse(jsonPart);
            this.collectCjkStrings(parsed, cjkStrings);
          } catch {
            // JSONでない場合は文字列そのものをチェック
            if (this.hasCjk(jsonPart)) {
              cjkStrings.add(jsonPart.trim());
            }
          }
        }
      } else {
        // type=0など: data自体がJSON値
        this.collectCjkStrings(data, cjkStrings);
      }

      // 収集した文字列を翻訳リストに追加
      let i = 0;
      for (const text of cjkStrings) {
        if (!this.rscStrings.has(text)) {
          const key = `__RSC_STR_${scriptIndex}_${i}__`;
          this.rscStrings.set(text, key);
          translatable.push(text);
          mapping.set(key, text);
          i++;
        }
      }
    });
  }

  // data-translate-dynamic属性を持つ要素のテキストを収集する
  private extractDynamicTranslations(
    $: cheerio.CheerioAPI,
    translatable: string[],
    mapping: Map<string, string>
  ): void {
    $('[data-translate-dynamic]').each((index, elem) => {
      const text = $(elem).text().trim();
      if (!text || this.dynamicTexts.has(text)) return;
      const key = `__DYNAMIC_${index}__`;
      this.dynamicTexts.set(text, key);
      translatable.push(text);
      mapping.set(key, text);
    });
  }

  // data-no-translate属性を持つ要素をプレースホルダーに置換する
  private protectNoTranslateElements($: cheerio.CheerioAPI): void {
    $('[data-no-translate]').each((_, elem) => {
      const $elem = $(elem);
      // 文書の骨組みを置き換えると、再パース時に補われて二重になるため、中身だけを保護する。
      // <head> の canonical と hreflang は更新が必要なので、文章の抽出だけを後で取り消す
      if ($elem.is('head')) return;
      if ($elem.is('body')) {
        $elem.html(this.createPlaceholder($elem.html() ?? ''));
        return;
      }
      const outerHtml = $.html($elem);
      const placeholder = this.createPlaceholder(outerHtml);
      $elem.replaceWith(placeholder);
    });
  }

  async extractTranslatableContent(html: string, pagePath: string): Promise<{
    translatable: string[];
    mapping: Map<string, string>;
    processedHtml: string;
    page: PageContext;
  }> {
    const $ = cheerio.load(html, { decodeEntities: false } as any);
    const translatable: string[] = [];
    const mapping = new Map<string, string>();

    // Reset for each HTML file
    this.placeholderMap.clear();
    this.placeholderIndex = 0;
    this.rscStrings.clear();
    this.dynamicTexts.clear();
    this.pageSourceLanguage = this.config.sourceLanguage
      || detectLanguage($('html').attr('lang'), $('body').clone().find('script,style').remove().end().text());

    this.excludedPage = $('html').is('[data-no-translate]') ? html : undefined;
    if (this.excludedPage !== undefined) {
      return { translatable, mapping, processedHtml: html, page: {} };
    }

    // スクリプトやアイコンを保護する前に、その中の参照も含めて直す
    rebaseRelativeUrls($, {
      pagePath,
      siteRoot: this.baseUrl ? new URL(this.baseUrl).pathname.replace(/\/$/, '') : '',
      siteOrigin: this.baseUrl ? new URL(this.baseUrl).origin : undefined,
      isTranslatedPage: sitePath => this.isRewritablePath(sitePath),
    });

    // Must run before scripts are protected
    this.extractJsonLd($, translatable, mapping);

    // Replace elements that should not be translated with placeholders
    // Note: Next.js RSC payload scripts (self.__next_f.push) are handled separately
    if (this.config.safety?.preserveScripts !== false) {
      $('script').each((_, elem) => {
        const $elem = $(elem);
        if ($elem.attr('data-json-ld') !== undefined) return;
        const content = $elem.html() || '';
        // RSC payload scripts need special handling - mark them but don't protect yet
        if (content.includes('self.__next_f.push') && $elem.closest('[data-no-translate]').length === 0) {
          $elem.attr('data-rsc-payload', 'true');
          return; // skip placeholder for now
        }
        const placeholder = this.createPlaceholder($.html($elem));
        $elem.replaceWith(placeholder);
      });
    }

    if (this.config.safety?.preserveStyles !== false) {
      $('style').each((_, elem) => {
        const $elem = $(elem);
        const placeholder = this.createPlaceholder($.html($elem));
        $elem.replaceWith(placeholder);
      });
    }

    // Replace SVG elements with placeholders so they don't interfere with translation
    // (SVG content is never translatable and confuses the AI when mixed with text)
    $('svg').each((_, elem) => {
      const $elem = $(elem);
      const outer = $.html($elem);
      const placeholder = this.createPlaceholder(outer);
      $elem.replaceWith(placeholder);
    });

    if (this.config.safety?.preserveCodeBlocks !== false) {
      $('pre, code').each((_, elem) => {
        const $elem = $(elem);
        const placeholder = this.createPlaceholder($.html($elem));
        $elem.replaceWith(placeholder);
      });
    }

    // Protect elements marked with data-no-translate attribute
    this.protectNoTranslateElements($);

    // Extract translatable text from title
    const title = $('title').text();
    if (title) {
      const key = `__TITLE__`;
      translatable.push(title);
      mapping.set(key, title);
    }

    // Extract translatable text from meta description
    const metaDescription = $('meta[name="description"]').attr('content');
    if (metaDescription) {
      const key = `__META_DESC__`;
      translatable.push(metaDescription);
      mapping.set(key, metaDescription);
    }

    // Extract translatable text from meta keywords
    const metaKeywords = $('meta[name="keywords"]').attr('content');
    if (metaKeywords) {
      const key = `__META_KEYWORDS__`;
      translatable.push(metaKeywords);
      mapping.set(key, metaKeywords);
    }

    // Extract translatable text from Open Graph meta tags
    const ogTitle = $('meta[property="og:title"]').attr('content');
    if (ogTitle) {
      const key = `__OG_TITLE__`;
      translatable.push(ogTitle);
      mapping.set(key, ogTitle);
    }

    const ogDescription = $('meta[property="og:description"]').attr('content');
    if (ogDescription) {
      const key = `__OG_DESC__`;
      translatable.push(ogDescription);
      mapping.set(key, ogDescription);
    }

    const ogSiteName = $('meta[property="og:site_name"]').attr('content');
    if (ogSiteName) {
      const key = `__OG_SITE_NAME__`;
      translatable.push(ogSiteName);
      mapping.set(key, ogSiteName);
    }

    const ogImageAlt = $('meta[property="og:image:alt"]').attr('content');
    if (ogImageAlt) {
      const key = `__OG_IMAGE_ALT__`;
      translatable.push(ogImageAlt);
      mapping.set(key, ogImageAlt);
    }

    // Extract translatable text from Twitter Card meta tags
    const twitterTitle = $('meta[name="twitter:title"]').attr('content');
    if (twitterTitle) {
      const key = `__TWITTER_TITLE__`;
      translatable.push(twitterTitle);
      mapping.set(key, twitterTitle);
    }

    const twitterDescription = $('meta[name="twitter:description"]').attr('content');
    if (twitterDescription) {
      const key = `__TWITTER_DESC__`;
      translatable.push(twitterDescription);
      mapping.set(key, twitterDescription);
    }

    const twitterImageAlt = $('meta[name="twitter:image:alt"]').attr('content');
    if (twitterImageAlt) {
      const key = `__TWITTER_IMAGE_ALT__`;
      translatable.push(twitterImageAlt);
      mapping.set(key, twitterImageAlt);
    }

    if ($('head').is('[data-no-translate]')) {
      for (const key of Array.from(mapping.keys())) {
        if (/^__(TITLE|META|OG|TWITTER)_/.test(key)) mapping.delete(key);
      }
      translatable.splice(0, translatable.length, ...mapping.values());
    }

    this.extractAttributes($, translatable, mapping);

    new BlockExtractor($, this.placeholderMap, html => {
      const key = `__BLOCK_${translatable.length}__`;
      translatable.push(html);
      mapping.set(key, html);
      return key;
    }).extract();

    // Extract text strings from Next.js RSC payload scripts (CJK source only)
    if (this.isCjkSource) {
      this.extractRscPayloadStrings($, translatable, mapping);
    }

    // Extract texts from data-translate-dynamic elements for runtime translation map
    this.extractDynamicTranslations($, translatable, mapping);

    const page: PageContext = {
      title,
      description: metaDescription,
      sourceLanguage: this.pageSourceLanguage,
      placeholders: this.collectPlaceholderTexts($),
    };

    // Return processed HTML with placeholders
    const processedHtml = $.html();

    return { translatable, mapping, processedHtml, page };
  }

  /** 翻訳する文字列を登録し、適用時に見分けられるよう <script> に印を付ける */
  private extractJsonLd($: cheerio.CheerioAPI, translatable: string[], mapping: Map<string, string>): void {
    $('script[type="application/ld+json"]').each((scriptIndex, elem) => {
      const $elem = $(elem);
      if ($elem.closest('[data-no-translate]').length > 0) return;
      let data: unknown;
      try {
        data = JSON.parse($elem.html() || '');
      } catch {
        return; // 不正なJSONは通常のスクリプトとして保護する
      }
      let index = 0;
      mapJsonLdTexts(data, text => {
        translatable.push(text);
        mapping.set(`__JSON_LD_${scriptIndex}_${index++}__`, text);
        return text;
      });
      if (index > 0) $elem.attr('data-json-ld', String(scriptIndex));
    });
  }

  private applyJsonLd($: cheerio.CheerioAPI, translations: Record<string, string>): void {
    $('script[data-json-ld]').each((_, elem) => {
      const $elem = $(elem);
      const scriptIndex = $elem.attr('data-json-ld');
      let index = 0;
      const translated = mapJsonLdTexts(
        JSON.parse($elem.html() || ''),
        text => translations[`__JSON_LD_${scriptIndex}_${index++}__`] || text
      );
      $elem.html(serializeJsonLd(translated));
      $elem.removeAttr('data-json-ld');
    });
  }

  private extractAttributes($: cheerio.CheerioAPI, translatable: string[], mapping: Map<string, string>): void {
    for (const { name, selector } of TRANSLATABLE_ATTRIBUTES) {
      $(selector).each((_, elem) => {
        const value = $(elem).attr(name) ?? '';
        if (!hasLetters(value) || $(elem).closest('[data-no-translate]').length > 0) return;
        const key = `__ATTR_${translatable.length}__`;
        translatable.push(value);
        mapping.set(key, value);
        $(elem).attr(`data-translate-attr-${name}`, key);
      });
    }

    $('textarea').each((_, elem) => {
      const text = $(elem).text();
      if (!hasLetters(text)) return;
      const key = `__ATTR_${translatable.length}__`;
      translatable.push(text);
      mapping.set(key, text);
      $(elem).attr('data-translate-textarea', key);
    });
  }

  private applyAttributes($: cheerio.CheerioAPI, translations: Record<string, string>): void {
    for (const { name } of TRANSLATABLE_ATTRIBUTES) {
      const marker = `data-translate-attr-${name}`;
      $(`[${marker}]`).each((_, elem) => {
        const translation = translations[$(elem).attr(marker) ?? ''];
        if (translation) $(elem).attr(name, translation);
        $(elem).removeAttr(marker);
      });
    }

    $('[data-translate-textarea]').each((_, elem) => {
      const translation = translations[$(elem).attr('data-translate-textarea') ?? ''];
      if (translation) $(elem).text(translation);
      $(elem).removeAttr('data-translate-textarea');
    });
  }

  async applyTranslations(
    processedHtml: string,
    translations: Record<string, string>,
    targetLanguage: string,
    pagePath: string
  ): Promise<string> {
    if (this.excludedPage !== undefined) return this.excludedPage;

    const $ = cheerio.load(processedHtml, { decodeEntities: false } as any);

    // Apply title translation
    if (translations['__TITLE__']) {
      $('title').text(translations['__TITLE__']);
    }

    // Apply meta description translation
    if (translations['__META_DESC__']) {
      $('meta[name="description"]').attr('content', translations['__META_DESC__']);
    }

    // Apply meta keywords translation
    if (translations['__META_KEYWORDS__']) {
      $('meta[name="keywords"]').attr('content', translations['__META_KEYWORDS__']);
    }

    // Apply Open Graph meta tag translations
    if (translations['__OG_TITLE__']) {
      $('meta[property="og:title"]').attr('content', translations['__OG_TITLE__']);
    }

    if (translations['__OG_DESC__']) {
      $('meta[property="og:description"]').attr('content', translations['__OG_DESC__']);
    }

    if (translations['__OG_SITE_NAME__']) {
      $('meta[property="og:site_name"]').attr('content', translations['__OG_SITE_NAME__']);
    }

    if (translations['__OG_IMAGE_ALT__']) {
      $('meta[property="og:image:alt"]').attr('content', translations['__OG_IMAGE_ALT__']);
    }

    // Apply Twitter Card meta tag translations
    if (translations['__TWITTER_TITLE__']) {
      $('meta[name="twitter:title"]').attr('content', translations['__TWITTER_TITLE__']);
    }

    if (translations['__TWITTER_DESC__']) {
      $('meta[name="twitter:description"]').attr('content', translations['__TWITTER_DESC__']);
    }

    if (translations['__TWITTER_IMAGE_ALT__']) {
      $('meta[name="twitter:image:alt"]').attr('content', translations['__TWITTER_IMAGE_ALT__']);
    }

    this.applyJsonLd($, translations);

    // Blocks first: translated blocks may contain elements with translatable attributes
    applyBlockTranslations($, translations);
    this.applyAttributes($, translations);

    // Apply translations to Next.js RSC payload scripts
    this.applyRscPayloadTranslations($, translations);

    // Inject dynamic translations map for runtime use
    this.injectDynamicTranslationsScript($, translations);

    const sitePath = this.getSitePath($, pagePath);

    // Rewrite internal links for translated pages (e.g. /spots/ -> /en/spots/)
    if (!this.isSourceLanguage(targetLanguage)) {
      this.rewriteInternalLinks($, targetLanguage);
      this.rewriteCanonical($, targetLanguage, sitePath);
    }

    // Add hreflang tags if enabled
    if (this.config.seo?.injectHreflang !== false) {
      this.injectHreflangTags($, sitePath);
    }

    // Add language attribute to html tag
    $('html').attr('lang', targetLanguage);

    let result = $.html();

    // Restore placeholders
    result = this.restorePlaceholders(result);

    return result;
  }

  // 値を再帰的に走査して翻訳を適用する
  private translateValue(value: unknown, translations: Record<string, string>): unknown {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      // rscStringsのmapからkeyを逆引きして翻訳を取得
      const key = this.rscStrings.get(trimmed);
      if (key && translations[key] && translations[key] !== trimmed) {
        // 前後の空白を保持しつつ翻訳を適用
        return value.replace(trimmed, translations[key]);
      }
      return value;
    } else if (Array.isArray(value)) {
      return value.map(item => this.translateValue(item, translations));
    } else if (value !== null && typeof value === 'object') {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        result[k] = this.translateValue(v, translations);
      }
      return result;
    }
    return value;
  }

  private applyRscPayloadTranslations(
    $: cheerio.CheerioAPI,
    translations: Record<string, string>
  ): void {
    // 翻訳対象の文字列がなければ属性だけ除去してスキップ
    if (this.rscStrings.size === 0) {
      $('script[data-rsc-payload]').each((_, elem) => {
        $(elem).removeAttr('data-rsc-payload');
      });
      return;
    }

    // すべてのRSCスクリプトを配列で取得（順序が重要）
    const rscElems: any[] = [];
    $('script[data-rsc-payload]').each((_, elem) => {
      rscElems.push(elem);
    });

    // Tプレフィックスで参照されるデータスクリプトの新しいバイト長を記録するmap
    // key: データID (例: "12"), value: 翻訳後のバイト長
    const updatedBlobSizes = new Map<string, number>();

    // まず各スクリプトの翻訳を行い、Tプレフィックス参照のデータサイズを収集
    const translatedContents = new Map<number, string>();

    for (let i = 0; i < rscElems.length; i++) {
      const $elem = $(rscElems[i]);
      const content = $elem.html() || '';

      const pushMatch = content.match(/self\.__next_f\.push\(([\s\S]*)\)\s*$/);
      if (!pushMatch) continue;

      let args: unknown;
      try {
        args = JSON.parse(pushMatch[1] ?? '');
      } catch {
        continue;
      }

      if (!Array.isArray(args) || args.length < 2) continue;

      const type = args[0];
      const data = args[1];

      if (type !== 1 || typeof data !== 'string') {
        // type=0など: data全体を翻訳
        const translated = this.translateValue(data, translations);
        translatedContents.set(i, `self.__next_f.push(${JSON.stringify([type, translated])})`);
        continue;
      }

      // RSCフライトデータ: 各行をパース→翻訳→再シリアライズ
      const lines = data.split('\n');
      const translatedLines = lines.map(line => {
        const colonIdx = line.indexOf(':');
        if (colonIdx === -1) return line;
        const id = line.slice(0, colonIdx);
        const rest = line.slice(colonIdx + 1);

        // Tプレフィックス行: バイナリブロブのサイズ指定（後で更新）
        if (rest.startsWith('T')) {
          // "Thex,..." の形式 - このラウンドではそのまま残し、後で更新
          return line;
        }

        const jsonPart = rest.trim();
        if (!jsonPart || !this.hasCjk(jsonPart)) return line;

        try {
          const parsed = JSON.parse(jsonPart);
          const translated = this.translateValue(parsed, translations);
          return `${id}:${JSON.stringify(translated)}`;
        } catch {
          // JSONでない行はそのまま文字列置換
          let result = jsonPart;
          for (const [originalText, key] of this.rscStrings.entries()) {
            const tr = translations[key];
            if (tr && tr !== originalText) {
              result = result.split(originalText).join(tr);
            }
          }
          return `${id}:${result}`;
        }
      });

      const translatedData = translatedLines.join('\n');

      // このスクリプトがTプレフィックス行を含む場合、対応するデータIDを記録
      for (const line of translatedLines) {
        const colonIdx = line.indexOf(':');
        if (colonIdx === -1) continue;
        const id = line.slice(0, colonIdx);
        const rest = line.slice(colonIdx + 1);
        if (rest.startsWith('T')) {
          // "Thex,..." の形式からIDを抽出
          const hexMatch = rest.match(/^T([0-9a-fA-F]+),/);
          if (hexMatch) {
            // このIDのデータは別スクリプトに含まれる - 後で更新が必要
            updatedBlobSizes.set(id, -1); // プレースホルダー
          }
        }
      }

      translatedContents.set(i, `self.__next_f.push(${JSON.stringify([type, translatedData])})`);
    }

    // Tプレフィックスで参照される「生データスクリプト」のバイト長を計算して更新
    // 生データスクリプトは単一の文字列データを持ち、"id:json" 形式の行を含まないもの
    for (let i = 0; i < rscElems.length; i++) {
      const $elem = $(rscElems[i]);
      const content = $elem.html() || '';

      const pushMatch = content.match(/self\.__next_f\.push\(([\s\S]*)\)\s*$/);
      if (!pushMatch) continue;

      let args: unknown;
      try {
        args = JSON.parse(pushMatch[1] ?? '');
      } catch {
        continue;
      }

      if (!Array.isArray(args) || args.length < 2) continue;
      if (args[0] !== 1 || typeof args[1] !== 'string') continue;

      const data = args[1] as string;
      // "id:content" 形式の行を含まず、単一の生コンテンツ（HTMLなど）の場合
      const isRawContent = !data.split('\n').some(l => {
        const col = l.indexOf(':');
        if (col === -1) return false;
        const id = l.slice(0, col);
        return /^\w+$/.test(id);
      });

      if (!isRawContent) continue;

      // このスクリプトは生データ - 翻訳してバイト長を計算
      let translatedData = data;
      if (this.hasCjk(data)) {
        for (const [originalText, key] of this.rscStrings.entries()) {
          const tr = translations[key];
          if (tr && tr !== originalText) {
            translatedData = translatedData.split(originalText).join(tr);
          }
        }
      }

      const newByteLen = Buffer.byteLength(translatedData, 'utf8');
      translatedContents.set(i, `self.__next_f.push(${JSON.stringify([1, translatedData])})`);

      // 前のスクリプトのTプレフィックス行を更新する必要がある
      // Tプレフィックスで参照されるIDを特定するために前のスクリプトを調べる
      // 生データの前のスクリプトのTプレフィックスを更新
      for (let j = i - 1; j >= 0; j--) {
        const prevContent = translatedContents.get(j);
        if (!prevContent) continue;

        // このスクリプトがTプレフィックスを持つ行を含むか確認
        const prevPushMatch = prevContent.match(/self\.__next_f\.push\(([\s\S]*)\)\s*$/);
        if (!prevPushMatch) continue;

        let prevArgs: unknown;
        try {
          prevArgs = JSON.parse(prevPushMatch[1] ?? '');
        } catch {
          continue;
        }

        if (!Array.isArray(prevArgs) || prevArgs.length < 2) continue;
        if (prevArgs[0] !== 1 || typeof prevArgs[1] !== 'string') continue;

        const prevData = prevArgs[1] as string;
        let updated = false;
        const updatedLines = prevData.split('\n').map(line => {
          const colonIdx = line.indexOf(':');
          if (colonIdx === -1) return line;
          const id = line.slice(0, colonIdx);
          const rest = line.slice(colonIdx + 1);
          if (!rest.startsWith('T')) return line;

          const hexMatch = rest.match(/^T([0-9a-fA-F]+),(.*)/);
          if (!hexMatch) return line;

          const oldSize = parseInt(hexMatch[1] ?? '0', 16);
          // 元のデータのバイト長と比較
          const originalByteLen = Buffer.byteLength(data, 'utf8');
          if (oldSize === originalByteLen) {
            // このTプレフィックスが今の生データを参照している
            const newHex = newByteLen.toString(16);
            updated = true;
            return `${id}:T${newHex},${hexMatch[2]}`;
          }
          return line;
        });

        if (updated) {
          const newPrevData = updatedLines.join('\n');
          translatedContents.set(j, `self.__next_f.push(${JSON.stringify([1, newPrevData])})`);
          break;
        }
      }
    }

    // すべての翻訳済みコンテンツを適用
    for (let i = 0; i < rscElems.length; i++) {
      const $elem = $(rscElems[i]);
      $elem.removeAttr('data-rsc-payload');
      const newContent = translatedContents.get(i);
      if (newContent) {
        $elem.html(newContent);
      }
    }
  }

  private injectDynamicTranslationsScript(
    $: cheerio.CheerioAPI,
    translations: Record<string, string>
  ): void {
    if (this.dynamicTexts.size === 0) return;

    const map: Record<string, string> = {};
    for (const [originalText, key] of this.dynamicTexts.entries()) {
      const translated = translations[key];
      if (translated && translated !== originalText) {
        map[originalText] = translated;
      }
    }

    if (Object.keys(map).length === 0) return;

    const script = `<script id="__dynamic_translations__">window.__dynamicTranslations=window.__dynamicTranslations||{};Object.assign(window.__dynamicTranslations,${JSON.stringify(map)});</script>`;
    $('body').append(script);
  }

  private rewriteInternalLinks($: cheerio.CheerioAPI, targetLanguage: string): void {
    const prefix = `/${targetLanguage}`;
    const { baseUrl } = this;

    // Rewrite href attributes on <a> tags
    $('a[href],area[href]').each((_, elem) => {
      const $elem = $(elem);
      const href = $elem.attr('href') || '';

      $elem.attr('href', this.localizeHref(href, prefix));
    });

    // Rewrite og:url meta tag
    const ogUrl = $('meta[property="og:url"]').attr('content');
    if (ogUrl && baseUrl && URL.canParse(ogUrl) && new URL(ogUrl).origin === new URL(baseUrl).origin) {
      $('meta[property="og:url"]').attr('content', this.localizeHref(ogUrl, prefix));
    } else if (ogUrl) {
      try {
        const url = new URL(ogUrl);
        if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) {
          url.pathname = prefix + url.pathname;
          $('meta[property="og:url"]').attr('content', url.toString());
        }
      } catch {
        // skip invalid URLs
      }
    }
  }

  /** 自サイトのページへのリンクなら、サイトの起点の直後に言語プレフィックスを入れる */
  private localizeHref(href: string, prefix: string): string {
    const { baseUrl } = this;
    if (!baseUrl) return this.isRewritablePath(href) ? prefix + href : href;

    const base = new URL(baseUrl);
    const basePath = base.pathname.replace(/\/$/, '');
    let path = href;
    let root = basePath;
    if (/^(https?:)?\/\//i.test(href)) {
      // 既定のポート番号や大文字小文字など、表記の違いをそろえて比べる
      if (!URL.canParse(href, base)) return href;
      const url = new URL(href, base);
      if (url.origin !== base.origin) return href;
      path = `${url.pathname}${url.search}${url.hash}`;
      root = `${base.origin}${basePath}`;
    }
    // サブフォルダで公開しているとき、その外へのリンクは別のサイトとみなす
    if (!path.startsWith(basePath) || !/^([/?#]|$)/.test(path.slice(basePath.length))) return href;
    const rest = path.slice(basePath.length);
    if (basePath === '' && !rest.startsWith('/')) return href;
    const sitePath = rest.startsWith('/') ? rest : `/${rest}`;
    return this.isRewritablePath(sitePath) ? `${root}${prefix}${sitePath}` : href;
  }

  /** ページへの内部リンクだけを対象にし、PDFなどのファイル・言語別URL・翻訳対象外のページは除く */
  private isRewritablePath(href: string): boolean {
    if (!href.startsWith('/') || href.startsWith('//')) return false;
    const pathname = href.split(/[?#]/)[0] ?? '';
    const segments = pathname.split('/');
    if (segments[1] === 'assets') return false;
    if (this.config.targetLanguages.includes(segments[1] ?? '')) return false;
    const extension = segments[segments.length - 1]?.match(/\.([a-z0-9]*[a-z][a-z0-9]*)$/i)?.[1];
    // 翻訳するのは .html だけ（translate コマンドの収集条件と同じ）
    if (extension && extension !== 'html') return false;
    return !this.isIgnoredPage(pathname);
  }

  /** ignorePathsで翻訳対象から外したページは、言語別のURLに存在しない */
  private isIgnoredPage(pathname: string): boolean {
    // ignorePaths はファイル名と照合するので、URLのエンコードを戻す
    let page = pathname.replace(/^\/|\/$/g, '');
    try {
      page = decodeURI(page);
    } catch {
      // デコードできない % はそのまま扱う
    }
    const candidates = [page, `${page}.html`, page ? `${page}/index.html` : 'index.html'];
    return (this.config.ignorePaths ?? []).some(pattern =>
      candidates.some(candidate => minimatch(candidate, pattern, { dot: true })));
  }

  private isSourceLanguage(language: string): boolean {
    return this.pageSourceLanguage !== undefined && isSameLanguage(language, this.pageSourceLanguage);
  }

  private get baseUrl(): string {
    return (this.config.seo?.baseUrl ?? '').replace(/\/$/, '');
  }

  /**
   * サイト内でのページの位置（先頭の / を除く）。
   * canonicalがあれば公開URLの形式（拡張子や末尾スラッシュの有無）に合わせる。
   */
  private getSitePath($: cheerio.CheerioAPI, pagePath: string): string {
    const canonical = $('link[rel="canonical"]').attr('href');
    if (canonical && this.baseUrl) {
      try {
        const base = new URL(`${this.baseUrl}/`);
        const url = new URL(canonical, base);
        if (url.origin === base.origin && url.pathname.startsWith(base.pathname)) {
          return url.pathname.slice(base.pathname.length);
        }
      } catch {
        // skip invalid URLs
      }
    }
    return encodeURI(pagePath.replace(/\\/g, '/').replace(/(^|\/)index\.html$/, '$1'));
  }

  /** 原文はサイト直下、翻訳は /{言語}/ 以下に置かれる前提でURLを組み立てる */
  private getPageUrl(language: string, sitePath: string): string {
    const prefix = this.isSourceLanguage(language) ? '/' : `/${language}/`;
    return `${this.baseUrl}${prefix}${sitePath}`;
  }

  // canonicalが原文を指したままだと、翻訳ページが検索結果に載らない
  private rewriteCanonical($: cheerio.CheerioAPI, targetLanguage: string, sitePath: string): void {
    if (!this.baseUrl) return;
    $('link[rel="canonical"]').attr('href', this.getPageUrl(targetLanguage, sitePath));
  }

  private injectHreflangTags($: cheerio.CheerioAPI, sitePath: string): void {
    // Remove existing hreflang tags
    $('link[rel="alternate"][hreflang]').remove();

    // Warn if baseUrl is not configured
    if (!this.baseUrl) {
      console.warn('⚠️  seo.baseUrl is not configured. Hreflang tags will use relative paths, which may not be ideal for SEO.');
    }

    // 原文の言語が分からないときは、誤った言語を示さず x-default だけにする
    const source = this.pageSourceLanguage;
    const languages = this.config.targetLanguages.filter(lang => !this.isSourceLanguage(lang));
    const sourceUrl = `${this.baseUrl}/${sitePath}`;
    const links = [
      ...(source ? [[source, sourceUrl]] : []),
      ...languages.map(lang => [lang, this.getPageUrl(lang, sitePath)]),
      ['x-default', sourceUrl],
    ];

    for (const [hreflang, href] of links) {
      $('head').append(`<link rel="alternate" hreflang="${hreflang}" href="${href}">\n`);
    }
  }
}
