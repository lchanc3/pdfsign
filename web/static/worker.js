// MuPDF 很吃 CPU，放在 worker 裡跑，算圖、存檔時畫面才不會卡住
import * as mupdf from './vendor/mupdf.js';
import { makeEngine } from './engine.js';

const engine = makeEngine(mupdf);

onmessage = ({ data: { id, op, args } }) => {
  try {
    const result = engine[op](...args);
    const transfer = result instanceof Uint8Array ? [result.buffer] : [];
    postMessage({ id, ok: true, result }, transfer);
  } catch (err) {
    postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};

postMessage({ ready: true });
