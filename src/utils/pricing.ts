export interface TokenUsage {
  /** キャッシュ済みを含む入力トークン数 */
  input: number;
  cachedInput: number;
  output: number;
}

// 100万トークンあたりの米ドル単価
// https://developers.openai.com/api/docs/pricing （2026-12-31 確認）
const PRICES: Record<string, TokenUsage> = {
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'gpt-6.1-terra': { input: 1, cachedInput: 0.05, output: 5 },
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, output: 10 },
  'gpt-6.3-astra': { input: 8, cachedInput: 0.4, output: 40 },
};

const BATCH_SIZE = 15;
// 1リクエストごとの指示文と、1項目ごとのJSONの記述に使う分の概算
const PROMPT_TOKENS = 700;
const ITEM_TOKENS = 20;

/** 費用（米ドル）。単価が不明なモデルでは null */
export function calculateCost(model: string, usage: TokenUsage): number | null {
  const price = PRICES[model];
  if (!price) return null;
  const freshInput = usage.input - usage.cachedInput;
  return (freshInput * price.input + usage.cachedInput * price.cachedInput + usage.output * price.output) / 1_000_000;
}

/** 日中韓の文字は1文字1トークン、それ以外は4文字1トークンとみなす概算 */
export function estimateTokens(text: string): number {
  const cjk = text.match(/[\u3000-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/g)?.length ?? 0;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

/** 1ページを1言語に翻訳するときの概算（推論に使うトークンは含まない） */
export function estimateUsage(texts: string[]): TokenUsage {
  const unique = Array.from(new Set(texts));
  const textTokens = unique.reduce((sum, text) => sum + estimateTokens(text), 0);
  const itemTokens = unique.length * ITEM_TOKENS;
  return {
    input: Math.ceil(unique.length / BATCH_SIZE) * PROMPT_TOKENS + textTokens + itemTokens,
    cachedInput: 0,
    output: Math.ceil(textTokens * 1.5) + itemTokens,
  };
}

export function formatCost(cost: number | null, digits = 4): string {
  return cost === null ? 'unknown (no price data for this model)' : `$${cost.toFixed(digits)}`;
}
