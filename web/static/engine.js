// 靜態版的「後端」：原本 pdfsign.py 在伺服器上做的事，改用 MuPDF 的 WASM 版在瀏覽器裡做。
// 瀏覽器（worker.js）和 Node（測試）共用這一支，mupdf 模組由呼叫端傳進來。
//
// 對應關係：
//   open()   ← /api/upload   讀檔、量每頁大小（跟 PyMuPDF 的 page.rect 同一套座標）
//   render() ← /api/page     算一頁的 PNG
//   sign()   ← /api/sign     蓋上文字、只嵌用到的字、存檔
//   字型      ← 伺服器上的 TW-Kai / Liberation Serif 改成使用者自己選的系統字型

export const LINE_FACTOR = 1.3;       // 跟 pdfsign.py、前端的 LINE_FACTOR 一致
export const LATIN_MAX = 0x024F;      // 跟 pdfsign.py 一致：這以內、英數字型有的字才換英數字型
export const RENDER_ZOOM = 2.0;

export function makeEngine(mupdf) {
  let bytes = null;        // 原始檔案：每次簽都從原檔重開，重簽不會疊兩層
  let view = null;         // 給畫面算圖用的那份，開著重複使用
  const fonts = { kai: null, latin: null };   // { font: mupdf.Font, data: Uint8Array, name, label }
  const beforeSign = [];   // 外掛：fn(doc, extra) 在蓋章前改文件，回傳要一起縮的字型
  let serial = 0;          // 每開一份新文件就加一，外掛用來判斷快取還能不能用

  function open(data) {
    if (view) view.destroy?.();
    bytes = new Uint8Array(data);
    let doc;
    try {
      doc = new mupdf.PDFDocument(bytes);
    } catch {
      throw new Error('這不是可讀取的 PDF');
    }
    const n = doc.countPages();
    if (!n) throw new Error('這份 PDF 沒有任何頁面');
    const pages = [];
    for (let i = 0; i < n; i++) {
      const [x0, y0, x1, y1] = doc.loadPage(i).getBounds();
      pages.push({ width: round2(x1 - x0), height: round2(y1 - y0) });
    }
    view = doc;
    serial++;
    return pages;
  }

  function render(index) {
    if (!view) throw new Error('還沒有開啟文件');
    const page = view.loadPage(index);
    const pix = page.toPixmap(mupdf.Matrix.scale(RENDER_ZOOM, RENDER_ZOOM),
                              mupdf.ColorSpace.DeviceRGB, false, true);
    const png = pix.asPNG();
    pix.destroy?.();
    return png;
  }

  function setFont(slot, data, name, label) {
    if (!data) { fonts[slot] = null; return; }
    const buf = new Uint8Array(data);
    fonts[slot] = { font: new mupdf.Font(name || slot, buf), data: buf, name, label: label || name };
  }

  function hasGlyph(f, ch) {
    return f.font.encodeCharacter(ch.codePointAt(0)) > 0;
  }

  // 這個字用哪一支字型。英數字型沒選就全部用中文字型。
  function isLatin(ch) {
    return !!fonts.latin && ch.codePointAt(0) <= LATIN_MAX && hasGlyph(fonts.latin, ch);
  }

  function runs(text) {
    const out = [];
    for (const ch of text) {
      const lat = isLatin(ch);
      const last = out[out.length - 1];
      if (last && last.lat === lat) last.text += ch;
      else out.push({ text: ch, lat });
    }
    return out;
  }

  function runWidth(text, lat, size) {
    const f = (lat ? fonts.latin : fonts.kai).font;
    let w = 0;
    for (const ch of text) w += f.advanceGlyph(f.encodeCharacter(ch.codePointAt(0)));
    return w * size;
  }

  const width = (text, size) =>
    text ? runs(text).reduce((s, r) => s + runWidth(r.text, r.lat, size), 0) : 0;

  function sign(placements, extra = {}) {
    if (!bytes) throw new Error('還沒有開啟文件');
    extra = extra && typeof extra === 'object' ? extra : {};
    if (!placements.length && !Object.keys(extra).length) throw new Error('還沒有放上任何簽章');
    if (placements.length && !fonts.kai) throw new Error('還沒有選字型');

    const used = new Set();
    for (const p of placements) for (const ch of p.name + p.dateText) if (ch !== '\n' && ch !== '\r') used.add(ch);
    const missing = [...used].filter(ch => !isLatin(ch) && !hasGlyph(fonts.kai, ch) && ch.trim());
    if (missing.length) throw new Error(`字型「${fonts.kai.label}」沒有這些字：${missing.join('')}`);

    const doc = new mupdf.PDFDocument(bytes);
    // 外掛先動原文（例如修正原文），戳章最後才蓋，才會疊在最上面
    const trims = [];
    for (const hook of beforeSign) trims.push(...(hook(doc, extra) || []));

    const tag = Math.random().toString(36).slice(2, 8);
    const refs = {};                      // 'kai' | 'latin' → 這份文件裡的字型物件
    const glyphs = { kai: new Map(), latin: new Map() };   // 用到的 gid → 對應的字
    const fontRef = lat => {
      const slot = lat ? 'latin' : 'kai';
      return refs[slot] ||= doc.addFont(fonts[slot].font);
    };

    const ops = new Map();                // 頁碼 → 要附加的內容指令
    const startAt = (total, left, align) =>
      align === 'left' ? left : align === 'center' ? left - total / 2 : left - total;

    for (const p of placements) {
      if (!(p.page >= 0 && p.page < doc.countPages())) continue;
      const page = doc.loadPage(p.page);
      const [bx0, by0, bx1, by1] = page.getBounds();
      const w = bx1 - bx0, h = by1 - by0;
      const toPdf = mupdf.Matrix.invert(page.getTransform());
      const out = ops.get(p.page) || { page, list: [] };
      ops.set(p.page, out);

      const px = bx0 + p.x * w, py = by0 + p.y * h;
      const lines = p.name.split('\n');
      const step = p.nameSize * LINE_FACTOR;
      const base = py + step * (lines.length - 1);

      const put = (text, x, y, size) => {
        for (const r of runs(text)) {
          const f = (r.lat ? fonts.latin : fonts.kai).font;
          let hex = '';
          for (const ch of r.text) {
            const gid = f.encodeCharacter(ch.codePointAt(0));
            glyphs[r.lat ? 'latin' : 'kai'].set(gid, ch);
            hex += gid.toString(16).padStart(4, '0');
          }
          // 字在畫面座標裡是 [size 0 0 -size x y]（y 朝下），換回這一頁的 PDF 座標。
          // 旋轉過的頁面也是這一條式子，字會跟著轉正。
          const tm = mupdf.Matrix.concat([size, 0, 0, -size, x, y], toPdf);
          const name = (r.lat ? 'PSlat' : 'PSkai') + tag;
          out.list.push(`BT /${name} 1 Tf ${tm.map(fmt).join(' ')} Tm <${hex}> Tj ET`);
          out.fonts ||= new Set();
          out.fonts.add(r.lat);
          x += runWidth(r.text, r.lat, size);
        }
      };
      const putLine = (text, y) => {
        if (text.trim()) put(text, startAt(width(text, p.nameSize), px, p.align), y, p.nameSize);
      };

      lines.slice(0, -1).forEach((ln, i) => putLine(ln, py + step * i));
      const last = lines[lines.length - 1];
      const dated = (p.dateText || '').trim();
      if (p.layout === 'inline') {
        const wn = width(last, p.nameSize);
        const x0 = startAt(wn + width(p.dateText, p.dateSize), px, p.align);
        if (last.trim()) put(last, x0, base, p.nameSize);
        if (dated) put(p.dateText, x0 + wn, base, p.dateSize);
      } else {
        putLine(last, base);
        if (dated) put(p.dateText, startAt(width(p.dateText, p.dateSize), px, p.align),
                       base + p.dateSize + p.gap, p.dateSize);
      }
    }

    for (const { page, list, fonts: kinds } of ops.values()) {
      if (!list.length) continue;
      const obj = page.getObject();
      // 繼承來的 Resources 先複製一份到這一頁自己身上，免得改到別頁
      let res = obj.get('Resources');
      if (res.isNull()) {
        const inherited = obj.getInheritable('Resources');
        res = doc.newDictionary();
        if (!inherited.isNull()) inherited.forEach((v, k) => res.put(k, v));
        obj.put('Resources', res);
      }
      let fd = res.get('Font');
      if (fd.isNull()) { fd = doc.newDictionary(); res.put('Font', fd); }
      for (const lat of kinds) fd.put((lat ? 'PSlat' : 'PSkai') + tag, fontRef(lat));

      // 原本的內容包在 q … Q 裡，它留下來的座標變換、顏色才不會影響到新蓋的字
      const pre = doc.addStream('q\n', {});
      const post = doc.addStream('Q\nq 0 g\n' + list.join('\n') + '\nQ\n', {});
      const old = obj.get('Contents');
      const arr = doc.newArray();
      arr.push(pre);
      if (old.isArray()) old.forEach(v => arr.push(v));
      else if (!old.isNull()) arr.push(old);
      arr.push(post);
      obj.put('Contents', arr);
    }

    // 只留下用到的字，不然整支系統字型（標楷體 5 MB）會被塞進檔案
    doc.subsetFonts();
    // subsetFonts 只縮字型本體。addFont 替整套字寫的 ToUnicode 和字寬表（W）還是
    // 全字集的，光標楷體就將近 100 KB，換成只有用到的字
    // 外掛嵌的字型可能跟戳章是同一支（addFont 會重用同一個字型物件），同一個物件只縮一次，
    // 用到的字要合併，不然後縮的會蓋掉先縮的
    const byObj = new Map();
    const want = (ref, used, font) => {
      const k = ref.asIndirect();
      if (!byObj.has(k)) byObj.set(k, { ref, used: new Map(), font });
      for (const [g, ch] of used) byObj.get(k).used.set(g, ch);
    };
    for (const slot in refs) want(refs[slot], glyphs[slot], fonts[slot].font);
    for (const t of trims) want(t.ref, t.used, t.font);
    for (const t of byObj.values()) trimFont(doc, t.ref, t.used, t.font);
    const buf = doc.saveToBuffer('garbage=compact,compress=yes,objstms=yes');
    const result = buf.asUint8Array().slice();
    doc.destroy?.();
    return result;
  }

  return {
    open, render, setFont, sign, width,
    // 給外掛用
    serial: () => serial,
    getView: () => view,
    getBytes: () => bytes,
    getFont: slot => fonts[slot],
    addBeforeSign: fn => beforeSign.push(fn),
  };
}

function trimFont(doc, ref, used, font) {
  const gids = [...used.keys()].sort((a, b) => a - b);
  const hex4 = n => '<' + n.toString(16).padStart(4, '0') + '>';
  const utf16 = ch => {
    let out = '';
    for (let i = 0; i < ch.length; i++) out += ch.charCodeAt(i).toString(16).padStart(4, '0');
    return '<' + out + '>';
  };
  const lines = [];
  for (let i = 0; i < gids.length; i += 100) {        // bfchar 一段最多 100 筆
    const part = gids.slice(i, i + 100);
    lines.push(`${part.length} beginbfchar`,
               ...part.map(g => `${hex4(g)} ${utf16(used.get(g))}`), 'endbfchar');
  }
  const cmap = [
    '/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
    '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange',
    ...lines, 'endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end', ''
  ].join('\n');
  const tu = ref.get('ToUnicode');
  if (!tu.isNull()) tu.writeStream(cmap);
  else ref.put('ToUnicode', doc.addStream(cmap, {}));

  const desc = ref.get('DescendantFonts').get(0);
  if (desc.isNull()) return;
  const w = doc.newArray();
  for (const g of gids) {
    const arr = doc.newArray();
    arr.push(Math.round(font.advanceGlyph(g) * 1000));
    w.push(g);
    w.push(arr);
  }
  desc.put('W', w);
}

function round2(n) { return Math.round(n * 100) / 100; }
function fmt(n) { return Math.abs(n) < 1e-9 ? '0' : (+n.toFixed(4)).toString(); }
