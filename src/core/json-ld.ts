// 人が読む文章が入る項目。URLや識別子、列挙値を壊さないよう、ここに挙げたものだけを訳す
const TEXT_PROPERTIES = new Set([
  'name', 'headline', 'alternativeHeadline', 'alternateName', 'description', 'disambiguatingDescription',
  'text', 'caption', 'abstract', 'articleBody', 'articleSection', 'slogan', 'jobTitle', 'reviewBody',
]);

/** 翻訳対象の文字列だけを translate の戻り値に置き換えた、新しい値を返す */
export function mapJsonLdTexts(value: unknown, translate: (text: string) => string, property = ''): unknown {
  if (typeof value === 'string') {
    const isText = TEXT_PROPERTIES.has(property) && /\p{L}/u.test(value) && !/^https?:\/\//.test(value);
    return isText ? translate(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => mapJsonLdTexts(item, translate, property));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapJsonLdTexts(item, translate, key)])
    );
  }
  return value;
}

/** <script> を途中で閉じてしまわないよう < をエスケープする */
export function serializeJsonLd(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}
