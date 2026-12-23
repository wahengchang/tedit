# tedit 範例專案

每個子資料夾都是一個獨立專案，內含一份 `template.json` 和所需的素材。請在儲存庫根目錄執行以下指令。

## 開啟範例

首次使用先安裝相依套件與 Chromium，並建置本機 CLI。

```bash
npm ci
npx playwright install chromium
npm run build
```

在編輯器開啟價目卡，或直接輸出 PNG。已全域安裝 tedit 的話，可以用 `tedit` 取代 `node dist/cli/index.js`。

```bash
node dist/cli/index.js ui examples/demo/html-pricing
# 另開終端機執行
node dist/cli/index.js render examples/demo/html-pricing -o out.png
```

執行 `bash examples/demo/render-all.sh` 會把兩張資料卡和下列六張 HTML 範例輸出到 `examples/demo/out/`。

## HTML 圖層怎麼用

| 專案 | 來源 | 示範 |
| --- | --- | --- |
| [html-badge](html-badge/template.json) | 內嵌 `html` | 在透明背景上用放射漸層和圓角畫出 50% OFF 徽章 |
| [html-stats](html-stats/html/stats.html) | 本地 `src` | 用 Flexbox 排列三欄指標，將漸層裁切成數字字形 |
| [html-pricing](html-pricing/html/pricing.html) | 本地 `src` | 在圖層內留出陰影空間，排出價目、勾選清單和按鈕 |
| [html-quote](html-quote/template.json) | 內嵌 `html` | 用 `@font-face` 載入內建中文字體，在漸層卡片上排引言 |
| [html-photo](html-photo/html/photo-overlay.html) | 本地 `src` | 將底圖、漸層遮罩和標題放在同一層 |
| [html-card](html-card/template.json) | 本地 `src` | 在原生矩形和文字之間插入一層 HTML |

在 `template.json` 的 `elements` 裡，為 `"type": "html"` 的圖層選擇一種來源。

- `html` 直接寫入 HTML 字串，透過 iframe 的 `srcdoc` 顯示。
- `src` 指向專案內的檔案，例如 `"src": "html/pricing.html"`。路徑從該專案的 `template.json` 所在資料夾算起。

在編輯器選取圖層，按 **Edit HTML…** 即可邊改邊預覽。按 **Done** 會將圖層改為內嵌的 `html`，原本的 `src` 檔案會保留，但圖層不再連結它。關閉編輯器或用 CLI 出圖前，請再按 **Save**，將變更寫入 `template.json`。若要保留連結，請直接修改檔案，再按 **⟳** 更新預覽。

這些範例只使用本地 HTML 和 CSS。tedit 的 iframe 允許 JavaScript，請只開啟可信任的內容。輸出的 PNG 是靜態圖片。

在 HTML 內用 `/` 從專案根目錄引用素材。例如 `html-photo` 的 `/images/test-photo.png` 是幾何測試圖，可換成自己的照片。內建字體則由 tedit 提供，網址為 `/__tedit/fonts/NotoSansTC-Regular.woff2`。需要露出下方圖層時，讓頁面背景保持透明，把底色和圓角放在內層元素上。

## 用資料替換內容

[card](card/template.json) 綁定標題 `title` 和圖片 `photo`。[multibind](multibind/template.json) 還會把同一個 `title` 套用到兩處文字。

```bash
node dist/cli/index.js vars examples/demo/card
node dist/cli/index.js render examples/demo/card examples/demo/card/a.yaml -o out.png
node dist/cli/index.js render examples/demo/card examples/demo/card/b.yaml -o out.png

# partial.yaml 只提供標題，預設會警告並沿用模板圖片
node dist/cli/index.js render examples/demo/card examples/demo/card/partial.yaml -o out.png
# 加上 --strict 後，缺少變數會以結束碼 4 停止
node dist/cli/index.js render examples/demo/card examples/demo/card/partial.yaml --strict
```
