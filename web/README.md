# 靜態版（實驗）

不需要 Python 伺服器的版本：PDF 用 [MuPDF.js](https://www.npmjs.com/package/mupdf)（WASM）在瀏覽器裡處理，
檔案不會上傳。字型用這台電腦已安裝的字型，可以像 Word 一樣分別選中文字型和英數字型。

```
cd web
npm install
npm run build        # 輸出到 web/dist/，整個資料夾丟到任何靜態網站即可
```

本機試用：`python -m http.server 8766 --bind 127.0.0.1 -d web/dist`，再開 http://localhost:8766

- 介面直接取自 `pdfsign.py` 的前端，`build.mjs` 只換掉幾個呼叫伺服器的地方
- 列出本機字型要 Chrome 或 Edge（Local Font Access API），而且要 https 或 localhost；
  其他瀏覽器可以改選字型檔（.ttf / .otf / .ttc）
- 授權標示「不允許嵌入」的字型會被擋下
- 外掛（修正原文、填表）還沒有搬過來
