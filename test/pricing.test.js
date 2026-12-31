const { test } = require('node:test');
const assert = require('node:assert/strict');
const { calculateCost, estimateTokens } = require('../dist/utils/pricing');

test('入力・キャッシュ済み入力・出力を別単価で計算する', () => {
  const cost = calculateCost('gpt-6-luna', { input: 2_000_000, cachedInput: 1_000_000, output: 1_000_000 });
  assert.ok(Math.abs(cost - (0.10 + 0.01 + 0.50)) < 1e-9);
});

test('単価が不明なモデルはnullを返す', () => {
  assert.equal(calculateCost('unknown-model', { input: 1, cachedInput: 0, output: 1 }), null);
});

test('日本語は英語より1文字あたりのトークンを多く見積もる', () => {
  assert.equal(estimateTokens('日本語文'), 4);
  assert.equal(estimateTokens('abcdefgh'), 2);
});
