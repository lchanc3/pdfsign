# 靜態版（實驗）

不需要 Python 伺服器的版本：PDF 用 [MuPDF.js](https://www.npmjs.com/package/mupdf)（WASM）在瀏覽器裡處理，
檔案不會上傳。字型用這台電腦已安裝的字型，可以像 Word 一樣分別選中文字型和英數字型。

```
cd web
npm install
npm run build        # 輸出到 web/dist/，整個資料夾丟到任何靜態網站即可
```

本機試用：`python -m http.server 8766 --bind 127.0.0.1 -d web/dist`，再開 http://localhost:8766

線上版：https://lchanc3.github.io/pdfsign/ 。main 上的 `web/`、`pdfsign.py`、`plugins/` 有改動時，
`.github/workflows/pages.yml` 會自動重建發佈（倉庫的 Settings → Pages，Source 要選「GitHub Actions」）。

- 介面直接取自 `pdfsign.py` 的前端，`build.mjs` 只換掉幾個呼叫伺服器的地方
- 列出本機字型要 Chrome 或 Edge（Local Font Access API），而且要 https 或 localhost；
  其他瀏覽器可以改選字型檔（.ttf / .otf / .ttc）
- 授權標示「不允許嵌入」的字型會被擋下

## 外掛

填表、修正原文都有。前端（`CLIENT_JS`）建置時從 `plugins/*.py` 原封不動照抄；
後端重寫成 `static/formfill.js`、`static/retype.js`，逐段對應 Python 版，
拿同一份 PDF、同一組修改跑兩邊，輸出逐像素相同。

跟伺服器版不一樣的地方：

- **填表規則**：預設是隨網站發佈的 `dist/formfill.rules.jsonc`（建置時從 `plugins/` 複製）。
  使用者可以在「設定 → 填表規則」直接改，存在自己的瀏覽器；改成跟預設一樣就等於沒改，
  之後網站更新預設規則會跟著更新。
- **修正原文的替代字型**：伺服器掃系統字型資料夾，這裡改問瀏覽器（已經允許讀取本機字型
  才會用，不會另外跳出詢問）；「核心的楷體」換成設定裡選的中文字型。沒有允許讀取本機字型時，
  缺字只會用設定裡的中文字型和 PDF 內建字型補。

## MuPDF 版本

`mupdf` 固定在 1.28.1。1.28.6 的 redaction 重寫頁面內容時會漏掉文字描邊的線寬（`w`），
Word 的假粗體被改過之後會變得太粗。要升級前先用一份有粗體的 Word PDF 試修正原文。
