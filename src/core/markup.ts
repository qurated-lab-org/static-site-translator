// 属性値に > が含まれていても正しく区切れるよう、引用符の中は読み飛ばす
const TAG_PATTERN = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const COMPACT_TAG_PATTERN = /<[a-zA-Z][\w-]* x="(\d+)">/g;
const PLACEHOLDER_PATTERN = /<!--__SKIP_PLACEHOLDER_\d+__-->/g;
const COMPACT_PLACEHOLDER_PATTERN = /<ph x="(\d+)">([\s\S]*?)<\/ph>/g;
const MAX_HINT_LENGTH = 80;

export interface CompactMarkup {
  text: string;
  tags: string[];
}

const escapeHtml = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * 属性と保護部分を番号に置き換える（例: <a href="/x"> → <a x="0">）。
 * 改変を防ぎ、送信量を減らし、リンク先だけが違う文でキャッシュを共有できるようにする。
 * 保護したコードは、文の意味が伝わるよう中の文字を添える（例: <ph x="1">LINE</ph>）。
 */
export function compactMarkup(html: string, placeholders?: ReadonlyMap<string, string>): CompactMarkup {
  const tags: string[] = [];
  const text = html
    .replace(TAG_PATTERN, (tag, slash: string, name: string, attributes: string) => {
      if (slash || !attributes.trim()) return tag;
      tags.push(tag);
      return `<${name} x="${tags.length - 1}">`;
    })
    .replace(PLACEHOLDER_PATTERN, placeholder => {
      tags.push(placeholder);
      const hint = (placeholders?.get(placeholder) ?? '').slice(0, MAX_HINT_LENGTH);
      return `<ph x="${tags.length - 1}">${escapeHtml(hint)}</ph>`;
    });
  return { text, tags };
}

export function restoreMarkup(text: string, tags: string[]): string {
  return text
    .replace(COMPACT_PLACEHOLDER_PATTERN, (match, index: string) => tags[Number(index)] ?? match)
    .replace(COMPACT_TAG_PATTERN, (match, index: string) => tags[Number(index)] ?? match);
}

/** 語順の変化は許し、タグの過不足と、空の保護部分（アイコン）への文字の混入を検出する */
export function hasSameMarkup(a: string, b: string): boolean {
  const signature = (text: string) => [
    ...(text.match(TAG_PATTERN) ?? []),
    ...Array.from(text.matchAll(COMPACT_PLACEHOLDER_PATTERN), ([, index, hint]) => `${index}:${hint ? 'text' : ''}`),
  ].sort().join();
  return signature(a) === signature(b);
}
