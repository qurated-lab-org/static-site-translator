const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig, getModelWarning } = require('../dist/utils/config');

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

