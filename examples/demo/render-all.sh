#!/usr/bin/env bash
# 一次輸出兩張資料卡與六張 HTML 圖層範例。
# 用法:從 repo 根目錄執行  bash examples/demo/render-all.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
CLI="$ROOT/dist/cli/index.js"
DEMO="$ROOT/examples/demo"
OUT="$DEMO/out"
mkdir -p "$OUT"

if [ ! -f "$CLI" ]; then
  echo "找不到 $CLI — 請先在 repo 根目錄執行: npm run build" >&2
  exit 1
fi

# card 專案 × 兩份資料(render <專案夾> <資料檔>)
for data in a b; do
  png="$OUT/card-$data.png"
  node "$CLI" render "$DEMO/card" "$DEMO/card/$data.yaml" -o "$png"
  echo "→ $png"
done

# HTML 範例沒有綁定變數，可省略資料檔。
for tpl in html-card html-badge html-stats html-pricing html-quote html-photo; do
  png="$OUT/$tpl.png"
  node "$CLI" render "$DEMO/$tpl" -o "$png"
  echo "→ $png"
done

echo "完成，見 $OUT/"
