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

const CSS_URL_PATTERN = /url\(\s*(["']?)([^"')]+)\1\s*\)/g;

/**
 * 翻訳ページは /{言語}/ の分だけ1階層深く置かれるため、相対パスが指す先がずれる。
 * 公開URLに依存しないよう、相対パスのまま原文側を指す形に直す。
 */
export function rebaseRelativeUrls(
  $: cheerio.CheerioAPI,
  pagePath: string,
  isTranslatedPage: (sitePath: string) => boolean
): void {
  if ($('base[href]').length > 0) return;

  const directory = encodeURI(posix.dirname(pagePath.replace(/\\/g, '/')));
  const depth = directory === '.' ? 0 : directory.split('/').length;
  const toSourceSite = '../'.repeat(depth + 1);

  const rebase = (url: string, isPageLink = false): string => {
    const trimmed = url.trim();
    // 空、ページ内、サイト直下から、またはスキーム付きのURLは、置き場所の影響を受けない
    if (!trimmed || /^([/#?]|[a-z][a-z\d+.-]*:)/i.test(trimmed)) return url;
    const [, target = '', suffix = ''] = trimmed.match(/^([^?#]*)(.*)$/s) ?? [];
    const sitePath = posix.join(directory, target);
    if (isPageLink && !sitePath.startsWith('..') && isTranslatedPage(posix.join('/', sitePath))) return url;
    return posix.join(toSourceSite, sitePath) + suffix;
  };
  const rebaseCss = (css: string): string =>
    css.replace(CSS_URL_PATTERN, (_, quote: string, url: string) => `url(${quote}${rebase(url)}${quote})`);
  const update = (selector: string, name: string, convert: (value: string) => string): void => {
    $(selector).each((_, elem) => {
      const value = $(elem).attr(name);
      if (value !== undefined) $(elem).attr(name, convert(value));
    });
  };

  PAGE_LINKS.forEach(([selector, name]) => update(selector, name, url => rebase(url, true)));
  FILE_LINKS.forEach(([selector, name]) => update(selector, name, url => rebase(url)));
  update('img,source', 'srcset', srcset => rebaseSrcset(srcset, rebase));
  update('[style]', 'style', rebaseCss);
  $('style').each((_, elem) => {
    const css = $(elem).text();
    const rebased = rebaseCss(css);
    if (rebased !== css) $(elem).text(rebased);
  });
}

function rebaseSrcset(srcset: string, rebase: (url: string) => string): string {
  if (srcset.includes('data:')) return srcset;
  return srcset
    .split(/,\s+|(?<=\s[\d.]+[wxh]),/)
    .map(candidate => candidate.trim().replace(/^\S+/, url => rebase(url)))
    .join(', ');
}
