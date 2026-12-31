import { posix } from 'path';
import * as cheerio from 'cheerio';

// ページへのリンク。翻訳版があれば相対位置は変わらないので、そのままでよい
const PAGE_LINKS: Array<[string, string]> = [['a,area', 'href'], ['iframe', 'src']];

// ファイルへの参照。翻訳先のフォルダには置かれないので、必ず原文側を指すようにする
const FILE_LINKS: Array<[string, string]> = [
  ['link:not([rel="canonical"])', 'href'],
  ['script,img,source,video,audio,track,embed,input', 'src'],
  ['video', 'poster'],
  ['object', 'data'],
  ['form', 'action'],
  ['use,image', 'href'],
  ['use,image', 'xlink:href'],
];

const CSS_URL_PATTERN = /(url)\(\s*(["']?)([^"')]+)\2\s*\)/gi;
const SRCSET_CANDIDATE_PATTERN = /\s*(\S*[^\s,])(?:\s+([^,]+))?\s*(?:,|$)/g;

export interface SiteContext {
  /** サイト直下からのページのパス（例: docs/index.html） */
  pagePath: string;
  /** サイトがサブフォルダで公開されているときの、その場所（例: /site）。直下なら空 */
  siteRoot: string;
  /** サイトのオリジン（例: https://example.com）。設定が無ければ undefined */
  siteOrigin?: string;
  /** サイト直下から見たパス（例: /about/）に、翻訳版があるか */
  isTranslatedPage: (sitePath: string) => boolean;
}

/**
 * 翻訳ページは /{言語}/ の分だけ1階層深く置かれるため、相対パスが指す先がずれる。
 * 公開URLに依存しないよう、相対パスのまま原文側を指す形に直す。
 */
export function rebaseRelativeUrls($: cheerio.CheerioAPI, site: SiteContext): void {
  const directory = posix.dirname(site.pagePath.replace(/\\/g, '/'));
  const depth = directory === '.' ? 0 : directory.split('/').length;
  const toSourceDirectory = posix.join('../'.repeat(depth + 1), encodeURI(directory), '/');

  const rebase = (url: string): string => {
    const { target, suffix } = splitRelativeUrl(url) ?? {};
    return target ? posix.join(toSourceDirectory, target) + suffix : url;
  };
  const update = (selector: string, name: string, convert: (value: string) => string): void => {
    $(selector).each((_, elem) => {
      const value = $(elem).attr(name);
      if (value !== undefined) $(elem).attr(name, convert(value));
    });
  };

  const base = $('base[href]').first().attr('href')?.trim();
  if (base !== undefined) {
    // <base> 自体が原文側を指せば、ファイルへの相対パスはそのままで正しい。
    // ページへのリンクは、後で言語プレフィックスを付けられるよう、サイト直下からのパスにする
    const pageUrl = new URL(`http://site${site.siteRoot}/${encodeURI(site.pagePath.replace(/\\/g, '/'))}`);
    if (!URL.canParse(base, pageUrl)) return;
    const baseUrl = new URL(base, pageUrl);
    // 外部サイトを基準にしたページでは、相対パスはすべて外部を指す
    if (site.siteOrigin && baseUrl.origin !== pageUrl.origin && baseUrl.origin !== site.siteOrigin) return;
    PAGE_LINKS.forEach(([selector, name]) => update(selector, name, url => {
      if (!splitRelativeUrl(url)) return url;
      const resolved = new URL(url.trim(), baseUrl);
      if (!resolved.pathname.startsWith(`${site.siteRoot}/`)) return url;
      return site.isTranslatedPage(resolved.pathname.slice(site.siteRoot.length))
        ? resolved.pathname + resolved.search + resolved.hash
        : url;
    }));
    update('base', 'href', rebase);
    return;
  }

  const rebasePageLink = (url: string): string => {
    const target = splitRelativeUrl(url)?.target;
    if (!target) return url;
    const sitePath = posix.join('/', directory, target);
    const isInsideSite = !posix.join(directory, target).startsWith('..');
    return isInsideSite && site.isTranslatedPage(sitePath) ? url : rebase(url);
  };
  const rebaseCss = (css: string): string =>
    css.replace(CSS_URL_PATTERN, (_, name: string, quote: string, url: string) => `${name}(${quote}${rebase(url)}${quote})`);

  PAGE_LINKS.forEach(([selector, name]) => update(selector, name, rebasePageLink));
  FILE_LINKS.forEach(([selector, name]) => update(selector, name, rebase));
  update('img,source', 'srcset', srcset =>
    Array.from(srcset.matchAll(SRCSET_CANDIDATE_PATTERN), ([, url = '', descriptor]) =>
      [rebase(url), descriptor?.trim()].filter(Boolean).join(' ')).join(', '));
  update('[style]', 'style', rebaseCss);
  $('style').each((_, elem) => {
    const css = $(elem).text();
    const rebased = rebaseCss(css);
    if (rebased !== css) $(elem).text(rebased);
  });
}

/** 相対URLをパスと、クエリ以降に分ける。サイト直下から、またはスキーム付きのURLなら undefined */
function splitRelativeUrl(url: string): { target: string; suffix: string } | undefined {
  const trimmed = url.trim();
  if (!trimmed || /^(\/|[a-z][a-z\d+.-]*:)/i.test(trimmed)) return undefined;
  const [, target = '', suffix = ''] = trimmed.match(/^([^?#]*)(.*)$/s) ?? [];
  return { target, suffix };
}
