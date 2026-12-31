const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig, getModelWarning } = require('../dist/utils/config');
const { CacheManager, cacheFingerprint } = require('../dist/utils/cache');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ast-'));
const base = { sourceDir: 'a', outputDir: 'b', targetLanguages: ['en'] };

test('sourceLanguageが読み込みで消えず、既定モデルはgpt-6-luna', async () => {
  const file = path.join(tmp(), 'c.json');
  fs.writeFileSync(file, JSON.stringify({ ...base, sourceLanguage: 'ko' }));
  const config = await loadConfig(file);
  assert.equal(config.sourceLanguage, 'ko');
  assert.equal(config.openaiModel, 'gpt-6-luna');
});

test('停止するモデルを警告する', () => {
  assert.match(getModelWarning('gpt-4o-mini', new Date('2026-12-31')), /2027-01-14/);
  assert.match(getModelWarning('gpt-4o-2024-08-06', new Date('2027-02-01')), /2027-01-14/);
  assert.match(getModelWarning('gpt-4-turbo'), /2026-10-23/);
  assert.equal(getModelWarning('gpt-6-luna'), null);
});

test('モデル・用語集が変わるとキャッシュを使わない', async () => {
  const dir = tmp();
  const make = config => new CacheManager(dir, true, lang => cacheFingerprint({ ...base, ...config }, lang));
  await make({ openaiModel: 'm1' }).set('i.html', 'src', 'en', 'out');
  const get = config => make(config).get('i.html', 'src', 'en');
  assert.equal(await get({ openaiModel: 'm1' }), 'out');
  assert.equal(await get({ openaiModel: 'm2' }), null);
  assert.equal(await get({ openaiModel: 'm1', glossary: { en: { 甲: 'A' } } }), null);
  assert.equal(await get({ openaiModel: 'm1', ignorePaths: ['booking/**'] }), null);
  // 他言語の用語集や並列数の変更では無効にしない
  assert.equal(await get({ openaiModel: 'm1', glossary: { fr: { 甲: 'A' } }, parallel: { limit: 9 } }), 'out');
});
