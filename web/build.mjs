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
let seed = [...seedBlock[1].matchAll(/"([^"]*)"/g)].map(m => m[1]).join('');

// 外掛：前端（CLIENT_JS）原封不動照抄，後端在 static/formfill.js、static/retype.js 重寫了一份。
// 跟 pdfsign.py 的 load_plugins 一樣照檔名排序
const pluginDir = path.join(here, '..', 'plugins');
const PORTED = ['formfill', 'retype'];
const scripts = [];
for (const name of PORTED) {
  const src = fs.readFileSync(path.join(pluginDir, name + '.py'), 'utf8').replace(/\r\n/g, '\n');
  const m = src.match(/\nCLIENT_JS = r"""([\s\S]*?)\n"""/);
  if (!m) throw new Error(`plugins/${name}.py 裡找不到 CLIENT_JS`);
  scripts.push(`<script>${m[1]}\n</script>`);
  const s = src.match(/\nSEED_CHARS = \(([\s\S]*?)\)\n/);
  if (s) seed += [...s[1].matchAll(/"([^"]*)"/g)].map(x => x[1]).join('');
}
const extra = fs.readdirSync(pluginDir).filter(f => f.endsWith('.py') && !f.startsWith('_') &&
                                                     !PORTED.includes(f.slice(0, -3)));
if (extra.length) console.warn(`這些外掛沒有靜態版，略過：${extra.join('、')}`);

const PATCHES = [
  ['__SEED__', JSON.stringify(seed)],
  ['__FONTTAG__', '"static"'],
  ['__HASLATIN__', 'false'],           // 英數字型改由 static.js 依使用者的選擇載入
  ['__PLUGINS__', scripts.join('\n')],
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
for (const f of ['static.js', 'worker.js', 'engine.js', 'formfill.js', 'retype.js'])
  fs.copyFileSync(path.join(here, 'static', f), path.join(out, f));
// 填表的預設規則：部署的人可以直接改 dist/ 裡這份；使用者在設定裡改的存在自己的瀏覽器
fs.copyFileSync(path.join(pluginDir, 'formfill.rules.jsonc'), path.join(out, 'formfill.rules.jsonc'));
const mupdf = path.join(here, 'node_modules', 'mupdf', 'dist');
for (const f of ['mupdf.js', 'mupdf-wasm.js', 'mupdf-wasm.wasm'])
  fs.copyFileSync(path.join(mupdf, f), path.join(out, 'vendor', f));
fs.writeFileSync(path.join(out, '.nojekyll'), '');   // GitHub Pages 別拿 Jekyll 處理

const size = fs.readdirSync(out, { recursive: true })
  .map(f => path.join(out, f)).filter(f => fs.statSync(f).isFile())
  .reduce((s, f) => s + fs.statSync(f).size, 0);
console.log(`dist/ 完成，共 ${(size / 2 ** 20).toFixed(1)} MB`);
