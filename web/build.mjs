// 把 pdfsign.py 裡的前端拿出來，接上 static/ 裡的瀏覽器版後端，輸出到 dist/。
// dist/ 整個丟到任何靜態網站（GitHub Pages、nginx…）就能用，不需要 Python。
//
// 前端只改少數幾個呼叫點（見 PATCHES），每一個都必須在原始碼裡剛好出現一次，
// 對不上就直接失敗：pdfsign.py 的前端改了，這裡要跟著看一下。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'dist');
const py = fs.readFileSync(path.join(here, '..', 'pdfsign.py'), 'utf8').replace(/\r\n/g, '\n');

const start = py.indexOf('INDEX = r"""');
const end = py.indexOf('\n"""', start);
if (start < 0 || end < 0) throw new Error('pdfsign.py 裡找不到 INDEX');
let html = py.slice(start + 'INDEX = r"""'.length, end + 1);

// SEED_CHARS：介面本身用到的字。靜態版字型整支都在，其實用不到，但前端仍會讀它
const seedBlock = py.match(/SEED_CHARS = \(([\s\S]*?)\n\)/);
const seed = [...seedBlock[1].matchAll(/"([^"]*)"/g)].map(m => m[1]).join('');

const PATCHES = [
  ['__SEED__', JSON.stringify(seed)],
  ['__FONTTAG__', '"static"'],
  ['__HASLATIN__', 'false'],           // 英數字型改由 static.js 依使用者的選擇載入
  ['__PLUGINS__', ''],                 // 外掛（修正原文、填表）還沒搬過來
  ['function upload(file, onProgress) {',
   'function upload(file, onProgress) {\n  return STATIC.upload(file, onProgress);'],
  ["sheet.querySelector('img').src =\n      `/api/page/${doc}/${sheet.dataset.page}` + (n ? `?retry=${n}` : '');",
   "STATIC.page(sheet.querySelector('img'), +sheet.dataset.page);"],
  ['function loadFont() {', 'function loadFont() {\n  if (STATIC.loadFont(KAI)) return;'],
  ['<script>\nconst $ = ', '<script src="static.js"></script>\n<script>\nconst $ = '],
];

for (const [from, to] of PATCHES) {
  const n = html.split(from).length - 1;
  if (n !== 1) throw new Error(`前端裡「${from.split('\n')[0]}」出現 ${n} 次，應該剛好 1 次`);
  html = html.replace(from, () => to);
}

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'vendor'), { recursive: true });
fs.writeFileSync(path.join(out, 'index.html'), html);
for (const f of ['static.js', 'worker.js', 'engine.js'])
  fs.copyFileSync(path.join(here, 'static', f), path.join(out, f));
const mupdf = path.join(here, 'node_modules', 'mupdf', 'dist');
for (const f of ['mupdf.js', 'mupdf-wasm.js', 'mupdf-wasm.wasm'])
  fs.copyFileSync(path.join(mupdf, f), path.join(out, 'vendor', f));
fs.writeFileSync(path.join(out, '.nojekyll'), '');   // GitHub Pages 別拿 Jekyll 處理

const size = fs.readdirSync(out, { recursive: true })
  .map(f => path.join(out, f)).filter(f => fs.statSync(f).isFile())
  .reduce((s, f) => s + fs.statSync(f).size, 0);
console.log(`dist/ 完成，共 ${(size / 2 ** 20).toFixed(1)} MB`);
