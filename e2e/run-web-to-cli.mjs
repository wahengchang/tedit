// 從空白專案開始，在編輯器建立文字綁定，再用 CLI 驗證存檔後的實際像素。
// 前置：npm run build。測試只在臨時專案內寫檔。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SERVER = path.join(ROOT, 'dist', 'web', 'server.js');
const CLI = path.join(ROOT, 'dist', 'cli', 'index.js');
const designText = 'WEB-EDITED-TEXT';
const suppliedText = 'FROM-CLI-DATA';

function waitForServer(server, port, project) {
  const expected = `tedit server: http://localhost:${port}(專案夾 ${path.resolve(project)})`;
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: server.stderr, crlfDelay: Infinity });
    const timer = setTimeout(() => finish(new Error(`等待伺服器啟動逾時：${expected}`)), 10000);
    function onExit(code, signal) {
      finish(new Error(`伺服器啟動前結束：code=${code}, signal=${signal}`));
    }
    function finish(error) {
      clearTimeout(timer);
      server.off('error', finish);
      server.off('exit', onExit);
      lines.close();
      server.stderr.resume(); // 繼續排空除錯訊息，避免阻塞子程序。
      if (error) reject(error);
      else resolve();
    }
    server.once('error', finish);
    server.once('exit', onExit);
    lines.on('line', line => {
      if (line === expected) finish();
    });
  });
}

async function editAndSave(project) {
  // 避免借用已在執行的編輯器。等自己的 server 確認監聽後，才開啟專案。
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const server = spawn(process.execPath, [SERVER, '--port', String(port), '--dir', project],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  const stopped = new Promise(resolve => server.once('close', resolve));
  let browser;
  try {
    await waitForServer(server, port, project);
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1400, height: 800 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.locator('#layers-list .empty').waitFor();
    await page.getByRole('button', { name: 'Add text', exact: true }).click();

    const content = page.locator('#props-body textarea[data-k="content"]');
    await content.fill(designText);
    await content.blur();
    // Content 即時同步，不再重建屬性面板。檢查離開欄位後的實際值。
    assert.equal(await content.inputValue(), designText);
    await page.locator('#props-body input[data-bind-toggle]').click();
    const variable = page.locator('#props-body input[data-bind-var]');
    await variable.fill('msg');
    await variable.blur();
    await page.locator('#badge-layer .badge', { hasText: '{msg}' }).waitFor();
    await page.locator('#save-btn').click();
    await page.locator('#save-btn', { hasText: '✓' }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    server.kill();
    await Promise.all([stopped, browser?.close()]);
  }
}

const work = mkdtempSync(path.join(tmpdir(), 'tedit-web2cli-'));
try {
  await editAndSave(work);
  const saved = JSON.parse(readFileSync(path.join(work, 'template.json'), 'utf8'));
  assert.equal(saved.elements.length, 1);
  const [text] = saved.elements;
  assert.equal(text.type, 'text');
  assert.equal(text.content, designText);
  assert.deepEqual(saved.bindings, [{ var: 'msg', element: text.id, prop: 'content', type: 'text' }]);

  function render(name, ...inputs) {
    const out = path.join(work, name + '.png');
    execFileSync(process.execPath, [CLI, 'render', ...inputs, '-o', out], { timeout: 30000, stdio: 'pipe' });
    const png = PNG.sync.read(readFileSync(out));
    assert.equal(png.width, saved.canvas.width);
    assert.equal(png.height, saved.canvas.height);
    assert.ok(png.data.some((value, i) => value !== png.data[i % 4]), `${name} 圖片只有單一顏色`);
    return png.data;
  }

  function renderBound(name, yaml) {
    const data = path.join(work, name + '.yaml');
    writeFileSync(data, yaml);
    return render(name, work, data);
  }

  // 對照組沿用相同版面，直接寫入完整文字，不經變數替換。
  function renderLiteral(name, content) {
    const file = path.join(work, name + '.json');
    const scene = { ...saved, elements: [{ ...text, content }], bindings: [] };
    writeFileSync(file, JSON.stringify(scene));
    return render(name, file);
  }

  // 比較解碼後的 RGBA，排除 PNG 編碼或中繼資料差異。
  const fallback = renderBound('fallback', '{}\n');
  const changed = renderBound('changed', `msg: ${suppliedText}\n`);
  assert.ok(fallback.equals(renderLiteral('design', designText)), '缺少 msg 時應顯示完整設計值');
  assert.ok(changed.equals(renderLiteral('supplied', suppliedText)), '替換 msg 後應顯示完整輸入值');
  assert.ok(!fallback.equals(changed), '替換 msg 後應改變輸出像素');
  console.log(`ok    網頁新增文字、綁定、存檔 → CLI 出圖 ${saved.canvas.width}×${saved.canvas.height}，設計值與變數替換皆通過`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
