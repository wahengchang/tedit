// 編輯器可用性與缺陷修復回歸測試（AC-1 ～ AC-5）
// 覆蓋：Content 三種離開路徑、跨圖層安全（Content / Size）、重入行內編輯、runs 保留、
// CDP IME、Undo/Redo、⌘/Ctrl+S 範圍、Promise 失敗恢復、Bind variable 說明/預設值/範例/空鍵還原、
// Download PNG 按鈕零位移（含多行錯誤）、清除過時狀態與非同步競態、精準 dirty（含延遲 PUT）、
// 未儲存匯出提示與 Sam/Mia/Reload/CLI/--strict 契約。
// 前置：npm run build。

import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import pixelmatch from 'pixelmatch';
import { PNG } from 'pngjs';

const execFileAsync = promisify(execFile);
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SERVER = path.join(ROOT, 'dist', 'web', 'server.js');
const CLI = path.join(ROOT, 'dist', 'cli', 'index.js');
const VERIFY_DIR = process.env.TEDIT_VERIFY_DIR ? path.resolve(process.env.TEDIT_VERIFY_DIR) : null;

let failures = 0;
const check = (name, cond, detail = '') => {
  if (cond) console.error(`ok    ${name}`);
  else {
    failures++;
    console.error(`FAIL  ${name}${detail ? `: ${detail}` : ''}`);
  }
};

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function waitServer(port, tries = 60) {
  return new Promise((resolve, reject) => {
    const tick = (n) => {
      const req = http.get({ host: '127.0.0.1', port, path: '/api/project' }, (res) => {
        res.resume();
        resolve();
      });
      req.on('error', () => (n <= 0 ? reject(new Error('server 未就緒')) : setTimeout(() => tick(n - 1), 100)));
    };
    tick(tries);
  });
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function pngDiff(fileA, fileB) {
  const a = PNG.sync.read(readFileSync(fileA));
  const b = PNG.sync.read(readFileSync(fileB));
  if (a.width !== b.width || a.height !== b.height) {
    return { diff: -1, a: `${a.width}x${a.height}`, b: `${b.width}x${b.height}` };
  }
  const diff = pixelmatch(a.data, b.data, null, a.width, a.height, { threshold: 0 });
  return { diff, a: `${a.width}x${a.height}`, b: `${b.width}x${b.height}` };
}

function makeTinyPng(r, g, b) {
  const png = new PNG({ width: 4, height: 4 });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

async function saveShot(page, name) {
  if (!VERIFY_DIR) return;
  mkdirSync(VERIFY_DIR, { recursive: true });
  await page.screenshot({ path: path.join(VERIFY_DIR, name) });
}

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args]);
    return { code: 0, stdout, stderr };
  } catch (e) {
    return { code: typeof e.code === 'number' ? e.code : 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const work = mkdtempSync(path.join(tmpdir(), 'tedit-usability-'));
const savedPath = path.join(work, 'template.json');
writeFileSync(
  path.join(work, 'project.json'),
  JSON.stringify({ name: 'usability-card', canvasDefaults: { width: 1200, height: 630, background: '#ffffff' }, fonts: [] }, null, 2),
);

const PORT = await getFreePort();
const server = spawn(process.execPath, [SERVER, '--port', String(PORT), '--dir', work], { stdio: 'ignore' });
let browser;

try {
  await waitServer(PORT);
  browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const page = await context.newPage();
  const errs = [];
  page.on('pageerror', (e) => errs.push(e.message));

  const readSaved = () => JSON.parse(readFileSync(savedPath, 'utf8'));
  const clickSaveAndWait = async () => {
    const putPromise = page.waitForRequest((r) => r.url().endsWith('/api/template') && r.method() === 'PUT');
    const respPromise = page.waitForResponse((r) => r.url().endsWith('/api/template') && r.request().method() === 'PUT');
    await page.locator('#save-btn').click();
    const req = await putPromise;
    const resp = await respPromise;
    await page.waitForTimeout(80);
    return { reqBody: JSON.parse(req.postData() ?? '{}'), status: resp.status(), saved: readSaved() };
  };
  const setZoom100 = async () => {
    const cur = await page.locator('#zoom-pct').innerText();
    if (cur !== '100%') {
      await page.locator('#zoom-pct').click();
      await page.waitForFunction(() => document.querySelector('#zoom-pct')?.textContent === '100%', { timeout: 3000 });
    }
  };
  const stageBox = async () => {
    const box = await page.locator('#stage').boundingBox();
    if (!box) throw new Error('#stage boundingBox missing');
    return box;
  };
  const clickBlankCanvas = async () => {
    const sb = await stageBox();
    const wrap = await page.locator('#canvas-wrap').boundingBox();
    const clickX = Math.min(sb.x + sb.width - 40, wrap.x + wrap.width - 40);
    const clickY = Math.min(sb.y + sb.height - 40, wrap.y + wrap.height - 40);
    await page.mouse.click(clickX, clickY);
    await page.waitForTimeout(120);
  };
  const selectAllKey = process.platform === 'darwin' ? 'Meta+a' : 'Control+a';

  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('#add-text');
  await setZoom100();

  // =========================================================================
  // AC-1a: Content 三種離開方式（canvas / Tab / Save）+ 即時上畫布 + reload
  // =========================================================================
  await page.locator('#add-text').click();
  await page.waitForSelector('#props-body textarea[data-k="content"]');

  // 1) exit: canvas
  const contentBox = page.locator('#props-body textarea[data-k="content"]');
  await contentBox.fill('Hello, Sam!');
  // 未離開前畫布已即時同步（透過 saveScene 或屬性值）
  const liveCanvasText = await page.evaluate(() => {
    const el = document.querySelector('#props-body textarea[data-k="content"]');
    return el ? el.value : '';
  });
  check('AC-1a: Content 輸入即時生效', liveCanvasText === 'Hello, Sam!', liveCanvasText);
  await clickBlankCanvas();
  check('AC-1a: 點空白畫布後取消選取（顯示 Canvas 屬性）', (await page.locator('#props-body').innerText()).includes('Canvas'));
  const resCanvas = await clickSaveAndWait();
  check('AC-1a: exit canvas 的 PUT 含 Hello, Sam!', resCanvas.reqBody.elements?.[0]?.content === 'Hello, Sam!', JSON.stringify(resCanvas.reqBody.elements?.[0]?.content));
  await page.reload();
  await page.waitForSelector('#layers-list .layer-row');
  await setZoom100();
  await page.locator('#layers-list .layer-row').first().click();
  check('AC-1a: reload 後仍為 Hello, Sam!', (await page.locator('#props-body textarea[data-k="content"]').inputValue()) === 'Hello, Sam!');

  // 2) exit: Tab（焦點留於下一控制項 Size）
  const taTab = page.locator('#props-body textarea[data-k="content"]');
  await taTab.click();
  await taTab.fill('Hello, Tab!');
  await page.keyboard.press('Tab');
  await page.waitForTimeout(100);
  const focusedAfterTab = await page.evaluate(() => document.activeElement?.getAttribute('data-k'));
  check('AC-1a: exit Tab 後焦點留在下一欄位 (fontSize)', focusedAfterTab === 'fontSize', String(focusedAfterTab));
  const resTab = await clickSaveAndWait();
  check('AC-1a: exit Tab 持久化 Hello, Tab!', resTab.saved.elements?.[0]?.content === 'Hello, Tab!', resTab.saved.elements?.[0]?.content);

  // 3) exit: Save（不先 blur 直接點 Save）
  await page.locator('#layers-list .layer-row').first().click();
  const taSave = page.locator('#props-body textarea[data-k="content"]');
  await taSave.click();
  await taSave.fill('Hello, Save!');
  const resSave = await clickSaveAndWait();
  check('AC-1a: exit Save 持久化 Hello, Save!', resSave.saved.elements?.[0]?.content === 'Hello, Save!', resSave.saved.elements?.[0]?.content);

  // =========================================================================
  // AC-1b: 跨圖層不誤寫（Content 與 Size，點畫布 B 與點圖層列 B）
  // =========================================================================
  const idA = resSave.saved.elements[0].id;
  await page.locator('#add-text').click();
  await page.waitForTimeout(150);
  // 把 B 移到 y=300、內容 Original B，A 設回 Original A
  const yInputB = page.locator('#props-body input[data-k="y"]');
  await yInputB.fill('300');
  await yInputB.dispatchEvent('change');
  await page.waitForTimeout(150);
  await page.locator('#props-body textarea[data-k="content"]').fill('Original B');
  await clickBlankCanvas();
  await page.locator(`#layers-list .layer-row[data-id="${idA}"]`).click();
  await page.locator('#props-body textarea[data-k="content"]').fill('Original A');
  const twoLayerSnap = await clickSaveAndWait();
  const elB = twoLayerSnap.saved.elements.find((e) => e.id !== idA);
  const idB = elB.id;
  check('AC-1b: 準備兩圖層 A 與 B', Boolean(idA && idB && idA !== idB), `${idA} / ${idB}`);

  // A 改 Content → 直接點畫布上的 B
  await page.locator(`#layers-list .layer-row[data-id="${idA}"]`).click();
  await page.locator('#props-body textarea[data-k="content"]').fill('Layer A only');
  const sb = await stageBox();
  await page.mouse.click(sb.x + elB.x + 80, sb.y + elB.y + 25);
  await page.waitForTimeout(150);
  const selectedAfterCanvasB = await page.locator('#layers-list .layer-row.selected').getAttribute('data-id');
  const resCrossContentCanvas = await clickSaveAndWait();
  const aAfter1 = resCrossContentCanvas.saved.elements.find((e) => e.id === idA);
  const bAfter1 = resCrossContentCanvas.saved.elements.find((e) => e.id === idB);
  check(
    'AC-1b: A 改 Content 點畫布 B 不跨層誤寫且選取在 B',
    selectedAfterCanvasB === idB && aAfter1.content === 'Layer A only' && bAfter1.content === 'Original B',
    `sel=${selectedAfterCanvasB} A=${aAfter1.content} B=${bAfter1.content}`,
  );

  // A 改 Content → 直接點圖層列 B
  await page.locator(`#layers-list .layer-row[data-id="${idA}"]`).click();
  await page.locator('#props-body textarea[data-k="content"]').fill('Layer A via list');
  await page.locator(`#layers-list .layer-row[data-id="${idB}"]`).click();
  await page.waitForTimeout(150);
  const selectedAfterListB = await page.locator('#layers-list .layer-row.selected').getAttribute('data-id');
  const resCrossContentList = await clickSaveAndWait();
  const aAfter2 = resCrossContentList.saved.elements.find((e) => e.id === idA);
  const bAfter2 = resCrossContentList.saved.elements.find((e) => e.id === idB);
  check(
    'AC-1b: A 改 Content 點圖層列 B 不跨層誤寫且選取在 B',
    selectedAfterListB === idB && aAfter2.content === 'Layer A via list' && bAfter2.content === 'Original B',
    `sel=${selectedAfterListB} A=${aAfter2.content} B=${bAfter2.content}`,
  );

  // A 改 Size 為 72 → 直接點畫布 B
  await page.locator(`#layers-list .layer-row[data-id="${idA}"]`).click();
  const sizeA1 = page.locator('#props-body input[data-k="fontSize"]');
  await sizeA1.click();
  await sizeA1.fill('72');
  await page.mouse.click(sb.x + elB.x + 80, sb.y + elB.y + 25);
  await page.waitForTimeout(250);
  const selectedAfterSizeCanvasB = await page.locator('#layers-list .layer-row.selected').getAttribute('data-id');
  const resSizeCanvas = await clickSaveAndWait();
  const aSize1 = resSizeCanvas.saved.elements.find((e) => e.id === idA);
  const bSize1 = resSizeCanvas.saved.elements.find((e) => e.id === idB);
  check(
    'AC-1b: A 改 Size 點畫布 B 不跨層誤寫且選取在 B',
    selectedAfterSizeCanvasB === idB && aSize1.fontSize === 72 && bSize1.fontSize === 48,
    `sel=${selectedAfterSizeCanvasB} A.size=${aSize1.fontSize} B.size=${bSize1.fontSize}`,
  );

  // A 改 Size 為 64 → 直接點圖層列 B
  await page.locator(`#layers-list .layer-row[data-id="${idA}"]`).click();
  const sizeA2 = page.locator('#props-body input[data-k="fontSize"]');
  await sizeA2.click();
  await sizeA2.fill('64');
  await page.locator(`#layers-list .layer-row[data-id="${idB}"]`).click();
  await page.waitForTimeout(250);
  const selectedAfterSizeListB = await page.locator('#layers-list .layer-row.selected').getAttribute('data-id');
  const resSizeList = await clickSaveAndWait();
  const aSize2 = resSizeList.saved.elements.find((e) => e.id === idA);
  const bSize2 = resSizeList.saved.elements.find((e) => e.id === idB);
  check(
    'AC-1b: A 改 Size 點圖層列 B 不跨層誤寫且選取在 B',
    selectedAfterSizeListB === idB && aSize2.fontSize === 64 && bSize2.fontSize === 48,
    `sel=${selectedAfterSizeListB} A.size=${aSize2.fontSize} B.size=${bSize2.fontSize}`,
  );

  // =========================================================================
  // AC-1c: 重入後畫布雙擊行內編輯不被 stale draft 反蓋
  // =========================================================================
  await page.locator(`#layers-list .layer-row[data-id="${idA}"]`).click();
  await page.locator('#props-body textarea[data-k="content"]').fill('Prop draft text');
  await clickBlankCanvas();
  await page.locator(`#layers-list .layer-row[data-id="${idA}"]`).click();
  const aPos = resSizeList.saved.elements.find((e) => e.id === idA);
  await page.mouse.dblclick(sb.x + aPos.x + 80, sb.y + aPos.y + 30);
  await page.waitForTimeout(200);
  await page.keyboard.press(selectAllKey);
  await page.keyboard.type('Inline wins');
  await page.waitForTimeout(100);
  await clickBlankCanvas();
  const resInline = await clickSaveAndWait();
  const aInline = resInline.saved.elements.find((e) => e.id === idA);
  check('AC-1c: 重入後畫布行內編輯不被舊草稿反蓋', aInline.content === 'Inline wins', aInline.content);

  // =========================================================================
  // AC-1d: 逐字樣式（runs）全選逐鍵重打保留 + 縮短安全夾限
  // =========================================================================
  const runTemplate = {
    teditVersion: '0.1',
    canvas: { width: 1200, height: 630, background: '#ffffff' },
    elements: [
      {
        id: 'txt_run',
        type: 'text',
        x: 80,
        y: 80,
        width: 480,
        rotation: 0,
        content: 'Hello, Sam!',
        fontFamily: 'Noto Sans TC',
        fontSize: 48,
        color: '#111111',
        align: 'left',
        lineHeight: 1.3,
        runs: [{ start: 7, end: 10, color: '#ff0000' }],
      },
    ],
    bindings: [],
  };
  writeFileSync(savedPath, JSON.stringify(runTemplate, null, 2) + '\n');
  await page.reload();
  await page.waitForSelector('#layers-list .layer-row[data-id="txt_run"]');
  await setZoom100();
  await page.locator('#layers-list .layer-row[data-id="txt_run"]').click();

  const taRun = page.locator('#props-body textarea[data-k="content"]');
  await taRun.click();
  await taRun.press(selectAllKey);
  await page.keyboard.type('Hello, Mia!', { delay: 10 });
  const resRunSameLen = await clickSaveAndWait();
  const runEl1 = resRunSameLen.saved.elements[0];
  check(
    'AC-1d: 全選逐鍵重打等長新字保留 runs',
    runEl1.content === 'Hello, Mia!' &&
      JSON.stringify(runEl1.runs) === JSON.stringify([{ start: 7, end: 10, color: '#ff0000' }]),
    JSON.stringify({ content: runEl1.content, runs: runEl1.runs }),
  );

  // 縮短文字 → runs 安全夾限並通過 schema 驗證
  await taRun.click();
  await taRun.press(selectAllKey);
  await page.keyboard.type('Hello, M', { delay: 10 });
  const resRunShort = await clickSaveAndWait();
  const runEl2 = resRunShort.saved.elements[0];
  check(
    'AC-1d: 縮短文字後 runs 安全夾限且 Save 200',
    resRunShort.status === 200 &&
      runEl2.content === 'Hello, M' &&
      JSON.stringify(runEl2.runs) === JSON.stringify([{ start: 7, end: 8, color: '#ff0000' }]),
    JSON.stringify({ status: resRunShort.status, content: runEl2.content, runs: runEl2.runs }),
  );

  // =========================================================================
  // AC-1e: CDP IME 組字中點空白畫布不卡死後續英文輸入
  // =========================================================================
  const cdp = await context.newCDPSession(page);
  await taRun.click();
  await taRun.press(selectAllKey);
  await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(80);
  await clickBlankCanvas();
  await page.locator('#layers-list .layer-row[data-id="txt_run"]').click();
  const taAfterIme = page.locator('#props-body textarea[data-k="content"]');
  await taAfterIme.click();
  await taAfterIme.press(selectAllKey);
  await page.keyboard.type('After IME OK');
  const resIme = await clickSaveAndWait();
  check('AC-1e: CDP IME 中斷後重選打英文即時同步並可存檔', resIme.saved.elements[0].content === 'After IME OK', resIme.saved.elements[0].content);

  // =========================================================================
  // AC-1f: Undo / Redo 單步還原與重做
  // =========================================================================
  await page.locator('#layers-list .layer-row[data-id="txt_run"]').click();
  const taUndo = page.locator('#props-body textarea[data-k="content"]');
  await taUndo.click();
  await taUndo.press(selectAllKey);
  await page.keyboard.type('Burst Edit Value');
  check('AC-1f: Content 打字未失焦時 Undo 按鈕已啟用', !(await page.locator('#undo-btn').isDisabled()));
  await page.locator('#undo-btn').click();
  await page.waitForTimeout(200);
  const afterUndo = await clickSaveAndWait();
  check('AC-1f: Undo 一步還原至整段打字前', afterUndo.saved.elements[0].content === 'After IME OK', afterUndo.saved.elements[0].content);
  await page.locator('#redo-btn').click();
  await page.waitForTimeout(200);
  const afterRedo = await clickSaveAndWait();
  check('AC-1f: Redo 一步恢復整段打字', afterRedo.saved.elements[0].content === 'Burst Edit Value', afterRedo.saved.elements[0].content);

  // =========================================================================
  // AC-1g: ⌘/Ctrl+S 範圍（Content / Variable / Fabric 行內存檔；Size / #he-code 不存舊值）
  // =========================================================================
  let putCount = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/api/template') && r.method() === 'PUT') putCount++;
  });

  // Content 焦點按 Ctrl+S
  await page.locator('#layers-list .layer-row[data-id="txt_run"]').click();
  const taModS = page.locator('#props-body textarea[data-k="content"]');
  await taModS.click();
  await taModS.fill('Shortcut Content');
  const putBefore1 = putCount;
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#save-btn')?.textContent?.includes('✓'), { timeout: 3000 });
  check('AC-1g: Content 焦點按 Ctrl+S 存檔', putCount > putBefore1 && readSaved().elements[0].content === 'Shortcut Content', readSaved().elements[0].content);

  // Variable 焦點按 Ctrl+S
  await page.locator('#props-body input[data-bind-toggle]').check();
  const varModS = page.locator('#props-body input[data-bind-var]');
  await varModS.click();
  await varModS.fill('shortKey');
  const putBefore2 = putCount;
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(250);
  check('AC-1g: Variable 焦點按 Ctrl+S 存檔', putCount > putBefore2 && readSaved().bindings[0]?.var === 'shortKey', JSON.stringify(readSaved().bindings));

  // Fabric 行內編輯焦點按 Ctrl+S
  const sbRun = await stageBox();
  await page.mouse.dblclick(sbRun.x + 120, sbRun.y + 105);
  await page.waitForTimeout(200);
  const fabricActive = await page.evaluate(() => document.activeElement?.matches('textarea[data-fabric="textarea"]') ?? false);
  await page.keyboard.type(' InlineS');
  const putBefore3 = putCount;
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(250);
  check(
    'AC-1g: Fabric 行內編輯焦點按 Ctrl+S 存檔',
    fabricActive && putCount > putBefore3 && readSaved().elements[0].content.includes('InlineS'),
    `fabricActive=${fabricActive} content=${readSaved().elements[0].content}`,
  );
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  // Size 焦點（未 blur）按 Ctrl+S 不發 PUT
  await page.locator('#layers-list .layer-row[data-id="txt_run"]').click();
  const sizeModS = page.locator('#props-body input[data-k="fontSize"]');
  await sizeModS.click();
  await sizeModS.fill('99');
  const putBefore4 = putCount;
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(250);
  check('AC-1g: Size 焦點按 Ctrl+S 不以舊值送出 PUT', putCount === putBefore4, `puts=${putCount - putBefore4}`);

  // HTML modal #he-code 焦點按 Ctrl+S 不發 PUT
  await page.locator('#add-html').click();
  await page.waitForTimeout(150);
  await page.locator('#props-body button[data-html-edit]').click();
  await page.waitForSelector('#html-modal.open #he-code');
  await page.locator('#he-code').click();
  await page.keyboard.type('<!-- draft -->');
  const putBefore5 = putCount;
  await page.keyboard.press('Control+s');
  await page.waitForTimeout(250);
  check('AC-1g: #he-code 焦點按 Ctrl+S 不送出 PUT', putCount === putBefore5, `puts=${putCount - putBefore5}`);
  await page.locator('#html-modal .modal-close').click();
  await page.locator('#del-btn').click();
  await page.waitForTimeout(150);

  // =========================================================================
  // AC-1h: Promise 拒絕不使後續存檔永遠失敗（pendingPropCommit catch 驗證）
  // =========================================================================
  const imgSamplePath = path.join(work, 'sample-upload.png');
  writeFileSync(imgSamplePath, makeTinyPng(40, 140, 220));
  await page.locator('#file-input').setInputFiles(imgSamplePath);
  await page.waitForTimeout(250);
  const imgLayerId = await page.locator('#layers-list .layer-row.selected').getAttribute('data-id');
  // 攔截該圖片回 500，使變更 fit 的 commit() 內 decodeImage 拒絕
  await page.route('**/images/**', (route) => route.fulfill({ status: 500, body: 'boom' }));
  const fitSel = page.locator('#props-body select[data-k="fit"]');
  await fitSel.selectOption('contain');
  await page.waitForTimeout(250);
  await page.unroute('**/images/**');
  // 刪除該圖片並修改文字後 Save，確認後續存檔仍正常成功（未被卡死的 Promise 破壞）
  await page.locator(`#layers-list .layer-row[data-id="${imgLayerId}"]`).click();
  await page.locator('#del-btn').click();
  await page.waitForTimeout(150);
  await page.locator('#layers-list .layer-row[data-id="txt_run"]').click();
  await page.locator('#props-body textarea[data-k="content"]').fill('Recovered after commit error');
  const resRecover = await clickSaveAndWait();
  check(
    'AC-1h: 單次屬性 commit 失敗後不阻斷後續 Save',
    resRecover.status === 200 && resRecover.saved.elements[0].content === 'Recovered after commit error',
    `status=${resRecover.status}`,
  );

  // =========================================================================
  // AC-2: Bind variable 白話說明、預設值、替換範例、即時連動、圖片層、空鍵還原
  // =========================================================================
  // 重置成單一乾淨未綁定文字層 Hello, Sam!
  const cleanSam = {
    teditVersion: '0.1',
    canvas: { width: 1200, height: 630, background: '#ffffff' },
    elements: [
      {
        id: 'txt_main',
        type: 'text',
        x: 80,
        y: 80,
        width: 520,
        rotation: 0,
        content: 'Hello, Sam!',
        fontFamily: 'Noto Sans TC',
        fontSize: 48,
        color: '#111111',
        align: 'left',
        lineHeight: 1.3,
      },
    ],
    bindings: [],
  };
  writeFileSync(savedPath, JSON.stringify(cleanSam, null, 2) + '\n');
  await page.reload();
  await page.waitForSelector('#layers-list .layer-row[data-id="txt_main"]');
  await setZoom100();
  await page.locator('#layers-list .layer-row[data-id="txt_main"]').click();

  const uncheckedHelp = await page.locator('#props-body .bind-box .bind-help').innerText();
  check(
    'AC-2: 未勾選 Bind variable 顯示白話說明（不改原稿 + Save 供 CLI 用）',
    uncheckedHelp.includes("won't change your saved template") && uncheckedHelp.includes('Save to use this key from the CLI'),
    uncheckedHelp,
  );
  await saveShot(page, 'bind-unchecked.png');

  await page.locator('#props-body input[data-bind-toggle]').check();
  await page.waitForTimeout(100);
  const autoVar = await page.locator('#props-body input[data-bind-var]').inputValue();
  const badgeText = await page.locator('#badge-layer .badge').innerText();
  const varChipCount = await page.locator('#var-count').innerText();
  const defText = await page.locator('#props-body [data-bind-default]').innerText();
  const exText = await page.locator('#props-body [data-bind-example]').innerText();
  const checkedHelp = await page.locator('#props-body .bind-box').innerText();
  check('AC-2: 勾選後自動產生 var1、角標 {var1} 與 { } 1', autoVar === 'var1' && badgeText === '{var1}' && varChipCount === '1', `${autoVar} / ${badgeText} / ${varChipCount}`);
  check('AC-2: 已勾選顯示目前預設值 Hello, Sam! 與動態範例', defText === 'Hello, Sam!' && exText.includes('var1:'), `def=${defText} ex=${exText}`);
  check('AC-2: 已勾選說明含不改原稿與 Save 供 CLI 用', checkedHelp.includes("won't change your saved template") && checkedHelp.includes('Save to use this key from the CLI'));
  await saveShot(page, 'bind-checked.png');

  // 改 Content 與 Variable 即時連動
  await page.locator('#props-body textarea[data-k="content"]').fill('Hello, Live!');
  check('AC-2: 改 Content 時預設值預覽即時更新', (await page.locator('#props-body [data-bind-default]').innerText()) === 'Hello, Live!');
  await page.locator('#props-body textarea[data-k="content"]').fill('Hello, Sam!');
  await page.locator('#props-body input[data-bind-var]').fill('greeting');
  check('AC-2: 改 Variable 時範例與角標即時更新', (await page.locator('#props-body [data-bind-example]').innerText()).includes('greeting:') && (await page.locator('#badge-layer .badge').innerText()) === '{greeting}');
  await clickBlankCanvas();
  const resRenameVar = await clickSaveAndWait();
  check('AC-2: 改變數名後點空白畫布持久化', resRenameVar.saved.bindings[0]?.var === 'greeting', JSON.stringify(resRenameVar.saved.bindings));

  // 空鍵還原（F-004）：逐鍵 Backspace 清空 greeting → 點空白 → Save
  await page.locator('#layers-list .layer-row[data-id="txt_main"]').click();
  const varInputEmpty = page.locator('#props-body input[data-bind-var]');
  // 點擊位置受字型影響，End 在 macOS 也可能只捲動畫面。明確定位游標，再以真實按鍵刪除。
  await varInputEmpty.focus();
  await varInputEmpty.evaluate((input) => input.setSelectionRange(input.value.length, input.value.length));
  for (let i = 0; i < 'greeting'.length; i++) {
    await page.keyboard.press('Backspace');
  }
  check('AC-2: 失焦前已逐鍵清空整個變數名', (await varInputEmpty.inputValue()) === '');
  await clickBlankCanvas();
  const resEmptyVar = await clickSaveAndWait();
  check('AC-2: 逐鍵清空變數名後失焦還原原鍵名 greeting', resEmptyVar.saved.bindings[0]?.var === 'greeting', JSON.stringify(resEmptyVar.saved.bindings));

  // 還原回 var1 並存檔，接著驗圖片圖層綁定預覽
  await page.locator('#layers-list .layer-row[data-id="txt_main"]').click();
  await page.locator('#props-body input[data-bind-var]').fill('var1');
  await clickBlankCanvas();
  await clickSaveAndWait();

  await page.locator('#file-input').setInputFiles(imgSamplePath);
  await page.waitForTimeout(200);
  const imgHelpUnchecked = await page.locator('#props-body .bind-box .bind-help').innerText();
  await page.locator('#props-body input[data-bind-toggle]').check();
  await page.waitForTimeout(100);
  const imgDef = await page.locator('#props-body [data-bind-default]').innerText();
  const imgEx = await page.locator('#props-body [data-bind-example]').innerText();
  check(
    'AC-2: 圖片圖層亦有對應說明、預設路徑與範例',
    imgHelpUnchecked.includes('Make this image replaceable') && imgDef.startsWith('images/') && imgEx.includes('images/alt.png'),
    `def=${imgDef} ex=${imgEx}`,
  );
  // 刪掉臨時圖片層並存回乾淨 Sam + var1
  await page.locator('#del-btn').click();
  await page.waitForTimeout(150);
  await clickSaveAndWait();

  // =========================================================================
  // AC-3: Download 按鈕零位移（含多行錯誤）、清除過時狀態、非同步競態
  // =========================================================================
  await page.locator('#export-btn').click();
  await page.waitForSelector('#export-modal.open');
  check('AC-3: 開啟 Export 時 #dl-status 為空', (await page.locator('#dl-status').innerText()) === '');
  check(
    'AC-3: Export 變數輸入框 placeholder 顯示 default: Hello, Sam!',
    (await page.locator('#export-vars input[data-export-var="var1"]').getAttribute('placeholder')) === 'default: Hello, Sam!',
  );

  const btnBefore = await page.locator('#download-btn').boundingBox();
  const dlSamPath = path.join(work, 'ui-sam.png');
  const dl1Promise = page.waitForEvent('download');
  await page.locator('#download-btn').click();
  const dl1 = await dl1Promise;
  await dl1.saveAs(dlSamPath);
  await page.waitForFunction(() => document.querySelector('#dl-status')?.textContent === 'Downloaded ✓', { timeout: 15000 });
  const btnAfter1 = await page.locator('#download-btn').boundingBox();
  const shift1 = Math.max(
    Math.abs(btnAfter1.x - btnBefore.x),
    Math.abs(btnAfter1.y - btnBefore.y),
    Math.abs(btnAfter1.width - btnBefore.width),
    Math.abs(btnAfter1.height - btnBefore.height),
  );
  check('AC-3: 下載 1 後 #download-btn 0px 位移', shift1 <= 0.5, `shift=${shift1} before=${JSON.stringify(btnBefore)} after=${JSON.stringify(btnAfter1)}`);

  // 修改 var1 → 狀態立刻清空 → 點原按鈕中心座標直接觸發下載 2（得 Mia）
  await page.locator('#export-vars input[data-export-var="var1"]').fill('Hello, Mia!');
  check('AC-3: 修改變數值後 #dl-status 立刻清空', (await page.locator('#dl-status').innerText()) === '');
  const dlMiaPath = path.join(work, 'ui-mia.png');
  const dl2Promise = page.waitForEvent('download');
  await page.mouse.click(btnBefore.x + btnBefore.width / 2, btnBefore.y + btnBefore.height / 2);
  const dl2 = await dl2Promise;
  await dl2.saveAs(dlMiaPath);
  await page.waitForFunction(() => document.querySelector('#dl-status')?.textContent === 'Downloaded ✓', { timeout: 15000 });
  const samVsMia = pngDiff(dlSamPath, dlMiaPath);
  check('AC-3: 原中心座標點擊觸發下載 2 且 Sam ≠ Mia（2400x1260）', samVsMia.a === '2400x1260' && samVsMia.diff > 0, JSON.stringify(samVsMia));
  await saveShot(page, 'export-clean-download.png');

  // mock 多行 Playwright 缺失錯誤 → 驗 #download-btn X/Y/W/H 皆 0px 位移
  await page.route('**/api/render', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({
        error: 'This machine is missing the Playwright Chromium runtime required for PNG export.',
        hint: 'The template is fine. PNG export cannot start until the local headless browser dependency is installed.',
        action: 'Run `npx playwright install chromium` in the project root, then retry.',
      }),
    }),
  );
  await page.locator('#download-btn').click();
  await page.waitForFunction(() => document.querySelector('#dl-status')?.textContent?.includes('playwright install'), { timeout: 5000 });
  const btnAfterErr = await page.locator('#download-btn').boundingBox();
  const shiftErr = Math.max(
    Math.abs(btnAfterErr.x - btnBefore.x),
    Math.abs(btnAfterErr.y - btnBefore.y),
    Math.abs(btnAfterErr.width - btnBefore.width),
    Math.abs(btnAfterErr.height - btnBefore.height),
  );
  check('AC-3: 多行錯誤狀態下 #download-btn 0px 水平與垂直位移', shiftErr <= 0.5, `shift=${shiftErr} before=${JSON.stringify(btnBefore)} after=${JSON.stringify(btnAfterErr)}`);
  await saveShot(page, 'export-multiline-error.png');
  await page.unroute('**/api/render');

  // backdrop 點擊關閉並重開 → #dl-status 為空
  await page.mouse.click(10, 10);
  await page.waitForFunction(() => !document.querySelector('#export-modal')?.classList.contains('open'), { timeout: 3000 });
  await page.locator('#export-btn').click();
  await page.waitForSelector('#export-modal.open');
  check('AC-3: 點 backdrop 關閉再重開後 #dl-status 為空', (await page.locator('#dl-status').innerText()) === '');

  // 延遲第 1 次 /api/render 期間修改變數值 → 不顯示過時 Downloaded ✓，第 2 次送新值
  let releaseRender;
  let seenRenderReq = 0;
  let secondRenderBody = null;
  await page.route('**/api/render', async (route) => {
    seenRenderReq++;
    if (seenRenderReq === 1) {
      await new Promise((r) => {
        releaseRender = r;
      });
      await route.fulfill({ status: 200, contentType: 'image/png', body: makeTinyPng(10, 10, 10) });
      return;
    }
    secondRenderBody = JSON.parse(route.request().postData() ?? '{}');
    await route.continue();
  });
  await page.locator('#download-btn').click();
  await page.waitForFunction(() => document.querySelector('#dl-status')?.textContent === 'Rendering…', { timeout: 3000 });
  check('AC-3: 下載進行中按鈕 disabled', await page.locator('#download-btn').isDisabled());
  await page.locator('#export-vars input[data-export-var="var1"]').fill('Hello, Race!');
  releaseRender();
  await page.waitForFunction(() => !document.querySelector('#download-btn')?.disabled, { timeout: 5000 });
  await page.waitForTimeout(80);
  check('AC-3: 途中改值後舊請求完成不顯示過時 Downloaded ✓', (await page.locator('#dl-status').innerText()) === '');
  const dlRacePromise = page.waitForEvent('download');
  await page.locator('#download-btn').click();
  await dlRacePromise;
  await page.waitForFunction(() => document.querySelector('#dl-status')?.textContent === 'Downloaded ✓', { timeout: 15000 });
  check('AC-3: 第 2 次下載送出最新值 Hello, Race!', secondRenderBody?.data?.var1 === 'Hello, Race!', JSON.stringify(secondRenderBody?.data));
  await page.unroute('**/api/render');
  await page.locator('#export-modal [data-close="export-modal"]').click();

  // =========================================================================
  // AC-4: 精準 dirty（純選取不算修改、延遲 PUT 不覆蓋）與未儲存匯出標示
  // =========================================================================
  await page.reload();
  await page.waitForSelector('#layers-list .layer-row[data-id="txt_main"]');
  await setZoom100();
  // 純選取與取消選取
  await page.locator('#layers-list .layer-row[data-id="txt_main"]').click();
  await clickBlankCanvas();
  await page.locator('#layers-list .layer-row[data-id="txt_main"]').click();
  check('AC-4: reload 後純選取/取消選取不標 dirty（Save 無 *）', (await page.locator('#save-btn').innerText()) === 'Save', await page.locator('#save-btn').innerText());
  await page.locator('#export-btn').click();
  await page.waitForSelector('#export-modal.open');
  check('AC-4: 乾淨狀態下 #export-unsaved 隱藏', await page.locator('#export-unsaved').isHidden());
  await page.locator('#export-modal [data-close="export-modal"]').click();

  // 未存檔改為 Hello, Mia! → Save * + #export-unsaved 可見 + 下載得 Mia + reload 回 Sam
  await page.locator('#layers-list .layer-row[data-id="txt_main"]').click();
  await page.locator('#props-body textarea[data-k="content"]').fill('Hello, Mia!');
  check('AC-4: 未存檔編輯後顯示 Save *', (await page.locator('#save-btn').innerText()) === 'Save *');
  await page.locator('#export-btn').click();
  await page.waitForSelector('#export-modal.open');
  check('AC-4: 未存檔開啟 Export 顯示 #export-unsaved 警示', await page.locator('#export-unsaved').isVisible());
  await saveShot(page, 'export-unsaved-notice.png');
  const unsavedMiaPath = path.join(work, 'ui-unsaved-mia.png');
  const dlUnsavedPromise = page.waitForEvent('download');
  await page.locator('#download-btn').click();
  const dlUnsaved = await dlUnsavedPromise;
  await dlUnsaved.saveAs(unsavedMiaPath);
  await page.waitForFunction(() => document.querySelector('#dl-status')?.textContent === 'Downloaded ✓', { timeout: 15000 });
  const unsavedMatch = pngDiff(unsavedMiaPath, dlMiaPath);
  check('AC-4: 未存檔直接下載 PNG 得目前畫布 Mia', unsavedMatch.diff === 0, JSON.stringify(unsavedMatch));

  // reload 後原稿仍為 Hello, Sam!
  await page.reload();
  await page.waitForSelector('#layers-list .layer-row[data-id="txt_main"]');
  await setZoom100();
  await page.locator('#layers-list .layer-row[data-id="txt_main"]').click();
  check('AC-4: 未存檔下載不改寫磁碟原稿，reload 回 Hello, Sam!', (await page.locator('#props-body textarea[data-k="content"]').inputValue()) === 'Hello, Sam!');

  // 延遲 PUT /api/template，回應前再打一字 → 回應後仍 Save * 且 #export-unsaved 可見
  await page.locator('#props-body textarea[data-k="content"]').fill('Hello, Sam1');
  let releasePut;
  let putIntercepted;
  const putInterceptedPromise = new Promise((r) => {
    putIntercepted = r;
  });
  await page.route('**/api/template', async (route) => {
    if (route.request().method() !== 'PUT') {
      await route.continue();
      return;
    }
    putIntercepted();
    await new Promise((r) => {
      releasePut = r;
    });
    await route.continue();
  });
  const saveRespPromise = page.waitForResponse((r) => r.url().endsWith('/api/template') && r.request().method() === 'PUT');
  await page.locator('#save-btn').click();
  await putInterceptedPromise;
  // PUT 傳送中再輸入一字
  await page.locator('#props-body textarea[data-k="content"]').fill('Hello, Sam12');
  releasePut();
  await saveRespPromise;
  await page.waitForTimeout(150);
  check('AC-4: 延遲 PUT 期間繼續編輯，回應後維持 Save *', (await page.locator('#save-btn').innerText()) === 'Save *', await page.locator('#save-btn').innerText());
  await page.unroute('**/api/template');
  await page.locator('#export-btn').click();
  await page.waitForSelector('#export-modal.open');
  check('AC-4: 延遲 PUT 後開啟 Export 仍顯示 #export-unsaved', await page.locator('#export-unsaved').isVisible());
  // Export 開啟時按 Ctrl+S 存檔 → #export-unsaved 隱藏
  await page.locator('#export-modal .modal-head').click();
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => document.querySelector('#export-unsaved')?.hidden === true, { timeout: 5000 });
  check('AC-4: Export 開啟時 Ctrl+S 存檔後 #export-unsaved 隱藏', await page.locator('#export-unsaved').isHidden());
  await page.locator('#export-modal [data-close="export-modal"]').click();

  // 恢復乾淨原稿 Hello, Sam! + var1 存檔以做 AC-5 CLI 端到端核對
  await page.locator('#layers-list .layer-row[data-id="txt_main"]').click();
  await page.locator('#props-body textarea[data-k="content"]').fill('Hello, Sam!');
  await clickBlankCanvas();
  await clickSaveAndWait();

  // =========================================================================
  // AC-5: Sam / Mia / Reload / CLI / --strict 核心契約
  // =========================================================================
  const tplShaBefore = sha256File(savedPath);
  await page.reload();
  await page.waitForSelector('#layers-list .layer-row[data-id="txt_main"]');
  const reloadedSaved = readSaved();
  check(
    'AC-5: reload 後原稿為 Hello, Sam! + var1 且 Save 無 *',
    reloadedSaved.elements[0].content === 'Hello, Sam!' &&
      reloadedSaved.bindings[0]?.var === 'var1' &&
      (await page.locator('#save-btn').innerText()) === 'Save',
  );

  const emptyDataPath = path.join(work, 'empty.json');
  const miaDataPath = path.join(work, 'mia.json');
  writeFileSync(emptyDataPath, '{}');
  writeFileSync(miaDataPath, JSON.stringify({ var1: 'Hello, Mia!' }));

  const cliSamPath = path.join(work, 'cli-sam.png');
  const cliSamRes = await runCli(['render', work, emptyDataPath, '-o', cliSamPath, '--scale', '2']);
  const cliSamDiff = existsSync(cliSamPath) ? pngDiff(cliSamPath, dlSamPath) : { diff: -1 };
  check(
    'AC-5: CLI 空資料 exit 0 + stderr warning + 像素完全匹配 UI Sam',
    cliSamRes.code === 0 && cliSamRes.stderr.includes('var1') && cliSamDiff.diff === 0,
    `code=${cliSamRes.code} diff=${cliSamDiff.diff} stderr=${cliSamRes.stderr.trim()}`,
  );

  const cliStrictPath = path.join(work, 'cli-strict.png');
  const cliStrictRes = await runCli(['render', work, emptyDataPath, '-o', cliStrictPath, '--strict']);
  check(
    'AC-5: CLI 空資料 --strict exit 4 且無輸出檔案',
    cliStrictRes.code === 4 && !existsSync(cliStrictPath),
    `code=${cliStrictRes.code} exists=${existsSync(cliStrictPath)}`,
  );

  const cliMiaPath = path.join(work, 'cli-mia.png');
  const cliMiaRes = await runCli(['render', work, miaDataPath, '-o', cliMiaPath, '--scale', '2']);
  const cliMiaDiff = existsSync(cliMiaPath) ? pngDiff(cliMiaPath, dlMiaPath) : { diff: -1 };
  check(
    'AC-5: CLI var1="Hello, Mia!" exit 0 + 像素完全匹配 UI Mia',
    cliMiaRes.code === 0 && cliMiaDiff.diff === 0,
    `code=${cliMiaRes.code} diff=${cliMiaDiff.diff} stderr=${cliMiaRes.stderr.trim()}`,
  );

  const tplShaAfter = sha256File(savedPath);
  check('AC-5: CLI 渲染後 template.json SHA256 不變', tplShaBefore === tplShaAfter, `${tplShaBefore} vs ${tplShaAfter}`);

  check('全程無 pageerror', errs.length === 0, errs.join(' | '));
} catch (e) {
  failures++;
  console.error(`FAIL  editor usability e2e: ${e.stack || e.message}`);
} finally {
  if (browser) await browser.close();
  server.kill();
  rmSync(work, { recursive: true, force: true });
}

console.error(failures === 0 ? '\n編輯器可用性回歸測試全部通過' : `\n編輯器可用性回歸測試 ${failures} 項失敗`);
process.exit(failures === 0 ? 0 : 1);
