import * as cheerio from 'cheerio';

// 属性値に > が含まれていても正しく区切れるよう、引用符の中は読み飛ばす
const TAG = String.raw`<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>`;
const TAG_PATTERN = new RegExp(TAG, 'g');
const COMMENT_OR_TAG_PATTERN = new RegExp(String.raw`<!--[\s\S]*?-->|${TAG}`, 'g');
const COMPACT_PATTERN = /<ph x="(\d+)">[\s\S]*?<\/ph>|<[a-zA-Z][\w-]* x="(\d+)">/g;
const COMPACT_PLACEHOLDER_PATTERN = /<ph x="(\d+)">([\s\S]*?)<\/ph>/g;
const MAX_HINT_LENGTH = 80;

export interface CompactMarkup {
  text: string;
  tags: string[];
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * 属性とコメント（保護部分を含む）を番号に置き換える（例: <a href="/x"> → <a x="0">）。
 * 改変を防ぎ、送信量を減らし、リンク先だけが違う文でキャッシュを共有できるようにする。
 * 保護したコードは、文の意味が伝わるよう中の文字を添える（例: <ph x="1">LINE</ph>）。
 */
export function compactMarkup(html: string, placeholders?: ReadonlyMap<string, string>): CompactMarkup {
  const tags: string[] = [];
  const text = html.replace(
    COMMENT_OR_TAG_PATTERN,
    (match, slash: string | undefined, name: string | undefined, attributes: string | undefined) => {
      if (name === undefined) {
        tags.push(match);
        const hint = (placeholders?.get(match) ?? '').slice(0, MAX_HINT_LENGTH);
        return `<ph x="${tags.length - 1}">${escapeHtml(hint)}</ph>`;
      }
      if (slash || !attributes?.trim()) return match;
      tags.push(match);
      return `<${name} x="${tags.length - 1}">`;
    }
  );
  return { text, tags };
}

export function restoreMarkup(text: string, tags: string[]): string {
  return text.replace(COMPACT_PATTERN, (match, placeholder?: string, tag?: string) =>
    tags[Number(placeholder ?? tag)] ?? match);
}

/**
 * 訳文のHTMLが、原文と過不足なく同じ要素でできているかを調べる。語順の変化は許す。
 * 入れ子の崩れは、解析し直すと要素が増減することで検出する。
 */
export function hasSameMarkup(translation: string, source: string): boolean {
  // タグを除いても残る「<」は、閉じていないタグやコメント。後続の内容を飲み込むので採用しない
  if (/<[a-zA-Z/!?]/.test(translation.replace(TAG_PATTERN, ''))) return false;
  if (createSignature(translation) !== createSignature(source)) return false;
  return createTreeSignature(translation) === createTreeSignature(source);
}

/** 解析後の要素と、その親の組み合わせ。入れ子の逆転や、解析時の補修による増減を見分ける */
function createTreeSignature(html: string): string {
  const $ = cheerio.load(html, null, false);
  const describe = (node: any): string => (node?.name ? `${node.name}${node.attribs?.x ?? ''}` : '');
  return $('*').toArray().map(element => `${describe(element.parent)}>${describe(element)}`).sort().join();
}

/** 改行（<br>）の数や位置の違いを除いて比べる。語順が変わると、訳文では改行が不要になることがある */
export function hasSameMarkupExceptLineBreaks(translation: string, source: string): boolean {
  const withoutLineBreaks = (html: string): string => html.replace(/<br\b[^>]*>/gi, '');
  return hasSameMarkup(withoutLineBreaks(translation), withoutLineBreaks(source));
}

/** 空の保護部分（アイコン）に文字が入ったことも区別できるようにする */
const createSignature = (html: string): string => [
  ...(html.match(TAG_PATTERN) ?? []),
  ...Array.from(html.matchAll(COMPACT_PLACEHOLDER_PATTERN), ([, index, hint]) => `${index}:${hint ? 'text' : ''}`),
].sort().join();
