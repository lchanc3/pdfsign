// MuPDF 很吃 CPU，放在 worker 裡跑，算圖、存檔時畫面才不會卡住
import * as mupdf from './vendor/mupdf.js';
import { makeEngine } from './engine.js';
import { makeFormfill } from './formfill.js';
import { makeRetype } from './retype.js';

const engine = makeEngine(mupdf);
const formfill = makeFormfill(engine);
const retype = makeRetype(mupdf, engine);
engine.addBeforeSign(retype.beforeSign);

// 頁面那邊能呼叫的操作（對應原本伺服器上的 /api/…）
const ops = {
  open: engine.open, render: engine.render, setFont: engine.setFont, sign: engine.sign,
  formfillScan: formfill.formfillScan, formfillCheck: formfill.formfillCheck,
  retypeRuns: retype.retypeRuns, retypeFonts: retype.retypeFonts, retypeRender: retype.retypeRender,
};

onmessage = ({ data: { id, op, args } }) => {
  try {
    if (!ops[op]) throw new Error(`沒有這個操作：${op}`);
    const result = ops[op](...args);
    const transfer = result instanceof Uint8Array ? [result.buffer] : [];
    postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    // status：原本伺服器回的 HTTP 狀態碼（409 文件對不上、400 資料不對…），頁面照樣轉給前端
    postMessage({ id, ok: false, error: err?.message || String(err), status: err?.status || 400 });
  }
};

postMessage({ ready: true });
