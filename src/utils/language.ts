/** "ja" と "ja-JP" のように、地域指定の有無だけが違う場合も同じ言語とみなす */
export function isSameLanguage(a: string, b: string): boolean {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  if (x === y) return true;
  const [baseX, regionX] = x.split('-');
  const [baseY, regionY] = y.split('-');
  return baseX === baseY && (!regionX || !regionY);
}

/** 例: "ja" → "Japanese (ja)" */
export function describeLanguage(code: string): string {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
    return name && name !== code ? `${name} (${code})` : code;
  } catch {
    return code;
  }
}

/**
 * 原文の言語を推定する。雛形のまま lang="en" になっている日本語サイトが多いため、
 * lang属性より先に、かなの割合で日本語かどうかを判定する。分からなければ undefined を返す。
 */
export function detectLanguage(htmlLang: string | undefined, text: string): string | undefined {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const kana = text.match(/[\u3041-\u30FA]/g)?.length ?? 0;
  if (letters > 0 && kana / letters > 0.2) return 'ja';
  if (htmlLang?.trim()) return htmlLang.trim();
  const hangul = text.match(/[\uAC00-\uD7AF]/g)?.length ?? 0;
  return letters > 0 && hangul / letters > 0.5 ? 'ko' : undefined;
}
