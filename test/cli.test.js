const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const CLI = path.join(__dirname, '../dist/cli.js');

/** 模擬APIサーバーを立ててCLIを実行する */
async function runCli(args, respond, prepare = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ast-'));
  fs.mkdirSync(path.join(dir, 'site'));
  fs.writeFileSync(path.join(dir, 'site/ok.html'), '<html><head></head><body><p>成功</p></body></html>');
  fs.writeFileSync(path.join(dir, 'site/ng.html'), '<html><head></head><body><p>失敗</p></body></html>');
  fs.writeFileSync(path.join(dir, 'translator.config.json'),
    JSON.stringify({ sourceDir: 'site', outputDir: 'out', targetLanguages: ['en'], seo: { baseUrl: 'https://ex.com' } }));
  prepare(dir);
  let calls = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; }).on('end', () => {
      calls++;
      const user = JSON.parse(body).messages[1].content;
      const { status = 200, json } = respond(JSON.parse(user.slice(user.indexOf('['))));
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  // ターミナルから実行すると出力に色の制御文字が入り、文字列を照合できなくなるため、色を止める
  const env = { ...process.env, FORCE_COLOR: '0', OPENAI_API_KEY: 'dummy', OPENAI_BASE_URL: `http://127.0.0.1:${server.address().port}/v1` };
  const child = spawn(process.execPath, [CLI, 'translate', ...args], { cwd: dir, env });
  let output = '';
  child.stdout.on('data', d => { output += d; });
  child.stderr.on('data', d => { output += d; });
  const code = await new Promise(resolve => child.on('close', resolve));
  server.close();
  return { code, output, calls, exists: file => fs.existsSync(path.join(dir, file)) };
}

const translated = items => ({
  json: { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ translations: items.map(i => ({ id: i.id, text: 'T' })) }) } }] },
});

test('すべて成功すれば終了コード0', async () => {
  const { code, exists } = await runCli([], translated);
  assert.equal(code, 0);
  assert.ok(exists('out/en/ok.html') && exists('out/en/ng.html'));
});

test('一部のページが失敗すると、残りを処理したうえで終了コード1', async () => {
  const { code, exists } = await runCli([], items =>
    (items[0].text === '失敗' ? { status: 400, json: { error: { message: 'bad request' } } } : translated(items)));
  assert.equal(code, 1);
  assert.ok(exists('out/en/ok.html'));
  assert.ok(exists('out/translation-report.json'));
});

test('残高切れは再試行せず、原因を示して終了コード1', async () => {
  const { code, calls, output } = await runCli([], () =>
    ({ status: 429, json: { error: { message: 'You have no credits remaining.', code: 'credit_balance_exhausted', type: 'insufficient_quota' } } }));
  assert.equal(code, 1);
  assert.equal(calls, 2);
  assert.match(output, /no credits remaining/);
});

test('--dry-runはAPIを呼ばず終了コード0', async () => {
  const { code, calls } = await runCli(['--dry-run'], translated);
  assert.equal(code, 0);
  assert.equal(calls, 0);
});

test('読み込めないファイルがあっても、残りを処理したうえで終了コード1', async () => {
  // 名前だけがHTMLの、リンク先の無いシンボリックリンク
  const { code, exists } = await runCli([], translated, dir => fs.symlinkSync('missing', path.join(dir, 'site/broken.html')));
  assert.equal(code, 1);
  assert.ok(exists('out/en/ok.html') && exists('out/en/ng.html') && exists('out/translation-report.json'));
});

test('--dry-runの見積もりに、送信しない属性の長さを含めない', async () => {
  const estimate = async href => {
    const { output } = await runCli(['--dry-run'], translated, dir =>
      fs.writeFileSync(path.join(dir, 'site/link.html'), `<p>文と<a href="${href}">リンク</a></p>`));
    return output.match(/Estimated tokens: ~([\d,]+)/)[1];
  };
  assert.equal(await estimate('/a'), await estimate(`/${'a'.repeat(4000)}`));
});

for (const [outputDir, english] of [['site', 'site/en'], ['site/i18n', 'site/i18n/en'], ['./site/', 'site/en']]) {
  test(`出力先が原文のフォルダの中でも、前回の出力を翻訳しない（${outputDir}）`, async () => {
    const { code, output, exists } = await runCli([], translated, dir => {
      const file = path.join(dir, 'translator.config.json');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), outputDir }));
      fs.mkdirSync(path.join(dir, english, 'sub'), { recursive: true });
      fs.writeFileSync(path.join(dir, english, 'sub/old.html'), '<p>前回の出力</p>');
      // 出力先と名前が似ているだけのフォルダは、原文として翻訳する
      fs.mkdirSync(path.join(dir, 'site/entry'));
      fs.writeFileSync(path.join(dir, 'site/entry/index.html'), '<p>原文</p>');
    });
    assert.equal(code, 0);
    assert.match(output, /Found 3 HTML files/);
    assert.ok(exists(`${english}/ok.html`) && exists(`${english}/entry/index.html`));
    assert.ok(!exists(`${english}/en/sub/old.html`) && !exists(`${english}/${path.relative('site', english)}/sub/old.html`));
  });
}
