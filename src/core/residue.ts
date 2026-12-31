const CJK_LANGUAGES = ['ja', 'zh', 'ko'];
const CJK = String.raw`\u3041-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF`;
const CJK_PATTERN = new RegExp(`[${CJK}]`);
// 「Aonuma (あおぬま)」「五輪塔, five-element stupa」のように、原語を添えて説明している部分。
// 「(予約 required …)」のような訳し漏れと区別するため、原語の直後は区切りか閉じかっこに限る
const EXPLANATION_PATTERN = new RegExp(
  String.raw`[(（"“‘「『][${CJK}\s・･～〜、。ー]+(?:[,，;:：/／][^)）"”’」』]*)?[)）"”’」』]`, 'g');

/** 漢字やかなを使わない言語への訳に、原文の文字が訳されずに混ざっているか */
export function hasSourceResidue(translation: string, targetLanguage: string): boolean {
  if (CJK_LANGUAGES.includes(targetLanguage.split('-')[0]?.toLowerCase() ?? '')) return false;
  const visibleText = translation
    .replace(/<ph x="\d+">[\s\S]*?<\/ph>/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(EXPLANATION_PATTERN, '');
  return CJK_PATTERN.test(visibleText);
}
