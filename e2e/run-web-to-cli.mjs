// 從空白專案開始，在編輯器建立文字綁定，再用 CLI 驗證存檔後的實際像素。
// 前置：npm run build。測試只在臨時專案內寫檔。
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SERVER = path.join(ROOT, 'dist', 'web', 'server.js');
const CLI = path.join(ROOT, 'dist', 'cli', 'index.js');
const designText = 'WEB-EDITED-TEXT';

async function editAndSave(project) {
  // 避免借用已在執行的編輯器。等自己的 server 確認監聽後，才開啟專案。
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const server = spawn(process.execPath, [SERVER, '--port', String(port), '--dir', project],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let browser;
  try {
    const [message] = await once(server.stderr, 'data', { signal: AbortSignal.timeout(10000) });
    assert.ok(message.toString().includes(`http://localhost:${port}`), message.toString());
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
    // 屬性修改會重新建立面板，等新欄位帶入設計值再綁定。
    await content.filter({ hasText: designText }).waitFor();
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
    await browser?.close();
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

  function render(name, yaml) {
    const data = path.join(work, name + '.yaml');
    const out = path.join(work, name + '.png');
    writeFileSync(data, yaml);
    execFileSync(process.execPath, [CLI, 'render', work, data, '-o', out], { timeout: 30000, stdio: 'pipe' });
    const png = PNG.sync.read(readFileSync(out));
    assert.equal(png.width, saved.canvas.width);
    assert.equal(png.height, saved.canvas.height);
    assert.ok(png.data.some((value, i) => value !== png.data[i % 4]), `${name} 圖片只有單一顏色`);
    return png.data;
  }

  // 比較解碼後的 RGBA，排除 PNG 編碼或中繼資料差異。
  const fallback = render('fallback', '{}\n');
  const explicit = render('design', `msg: ${designText}\n`);
  const changed = render('changed', 'msg: FROM-CLI-DATA\n');
  assert.ok(fallback.equals(explicit), '缺少 msg 時應沿用編輯器的設計值');
  assert.ok(!fallback.equals(changed), '替換 msg 後應改變輸出像素');
  console.log(`ok    網頁新增文字、綁定、存檔 → CLI 出圖 ${saved.canvas.width}×${saved.canvas.height}，設計值與變數替換皆通過`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
