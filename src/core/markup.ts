// 属性値に > が含まれていても正しく区切れるよう、引用符の中は読み飛ばす
const TAG_PATTERN = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
const COMPACT_TAG_PATTERN = /<[a-zA-Z][\w-]* x="(\d+)">/g;
const PLACEHOLDER_PATTERN = /<!--__SKIP_PLACEHOLDER_\d+__-->/g;

export interface CompactMarkup {
  text: string;
  tags: string[];
}

/** 属性を番号に置き換える（例: <a href="/x"> → <a x="0">）。属性の改変を防ぎ、送信量も減らす */
export function compactMarkup(html: string): CompactMarkup {
  const tags: string[] = [];
  const text = html.replace(TAG_PATTERN, (tag, slash: string, name: string, attributes: string) => {
    if (slash || !attributes.trim()) return tag;
    tags.push(tag);
    return `<${name} x="${tags.length - 1}">`;
  });
  return { text, tags };
}

export function restoreMarkup(text: string, tags: string[]): string {
  return text.replace(COMPACT_TAG_PATTERN, (tag, index: string) => tags[Number(index)] ?? tag);
}

/** 語順の変化は許し、タグの過不足だけを検出する */
export function hasSameMarkup(a: string, b: string): boolean {
  const signature = (text: string) =>
    [...(text.match(TAG_PATTERN) ?? []), ...(text.match(PLACEHOLDER_PATTERN) ?? [])].sort().join();
  return signature(a) === signature(b);
}
