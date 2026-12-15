// 修正原文外掛（plugins/retype.py）的瀏覽器版：改寫 PDF 上原本印好的字，盡量沿用原本的字型。
// 逐段照著 Python 版搬過來，類別、函式名稱與註解盡量一一對應，改一邊時好對照另一邊。
//
// 跟伺服器版不一樣的地方：
//   - PyMuPDF 的 page.get_texttrace() 在這裡由 trace() 自己算（MuPDF 的 Device 加上 stext），
//     座標用畫面上看到的方向（旋轉過的頁面也一樣），跟介面、戳章同一套。
//   - 替代字型的「系統字型」由頁面那邊用 queryLocalFonts 找好、把字型檔送進來（worker 裡
//     讀不到本機字型）；「核心的楷體」換成使用者在設定裡選的中文字型。
//   - 輸出時不另外做子集：先整支嵌入，最後跟戳章一起交給 MuPDF 的 subsetFonts，
//     再把 ToUnicode、字寬表縮成只有用到的字（見 engine.js 的 trimFont）。

const PREVIEW_ZOOM = 3.0;
const MAX_TEXT = 500;
const ALIGNS = new Set(['left', 'center', 'right']);

// 同風格的中文字型，依序找第一個裝了的
export const STYLE_FONTS = {
  kai: ['DFKaiShu-SB-Estd-BF', '標楷體', 'TW-Kai', '全字庫正楷體', 'AR PL UKai TW'],
  ming: ['PMingLiU', '新細明體', 'MingLiU', '細明體', 'TW-Sung', '全字庫正宋體', 'AR PL UMing TW'],
  hei: ['Microsoft JhengHei', '微軟正黑體', 'Noto Sans TC', 'WenQuanYi Zen Hei'],
};

const BASE14 = {
  'Helvetica': 'helv', 'Helvetica-Bold': 'hebo', 'Helvetica-Oblique': 'heit',
  'Helvetica-BoldOblique': 'hebi', 'Times-Roman': 'tiro', 'Times-Bold': 'tibo',
  'Times-Italic': 'tiit', 'Times-BoldItalic': 'tibi', 'Courier': 'cour',
  'Courier-Bold': 'cobo', 'Courier-Oblique': 'coit', 'Courier-BoldOblique': 'cobi',
};
const BASE14_NAME = Object.fromEntries(Object.entries(BASE14).map(([k, v]) => [v, k]));
const BASE14_LABEL = {
  tiro: 'Times', tibo: 'Times 粗體', tiit: 'Times 斜體', tibi: 'Times 粗斜體',
  helv: 'Helvetica', hebo: 'Helvetica 粗體', heit: 'Helvetica 斜體', hebi: 'Helvetica 粗斜體',
  cour: 'Courier', cobo: 'Courier 粗體', coit: 'Courier 斜體', cobi: 'Courier 粗斜體',
};

// PyMuPDF texttrace 的 flags
const FLAG_ITALIC = 2, FLAG_SERIF = 4, FLAG_MONO = 8, FLAG_BOLD = 16;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------------------------------------------------------------- 名稱與字元

const SUBSET = /^[A-Z]{6}\+/;
export const familyOf = base => (base || '').replace(SUBSET, '');

/** 字型名稱給人看的樣子。中文字型名常是 Big5 位元組被當成 latin-1（¼Ð·¢Åé = 標楷體） */
function readable(name) {
  const codes = [...name].map(c => c.codePointAt(0));
  if (codes.some(c => c > 0xFF)) return name;
  if (codes.every(c => c < 0x80)) return name;
  const raw = Uint8Array.from(codes);
  for (const enc of ['utf-8', 'big5', 'gbk', 'shift_jis']) {
    try { return new TextDecoder(enc, { fatal: true }).decode(raw); } catch {}
  }
  return name;
}

export const squash = name => name.replace(/[\s\-_,]/g, '').toLowerCase();

/** 相容字（U+F900 區）轉回常用碼位，一對多的不動 */
const nfc = ch => {
  const one = ch.normalize('NFC');
  return [...one].length === 1 ? one : ch;
};

const isCjk = ch => ch.codePointAt(0) >= 0x2E80;
const isascii = s => /^[\x00-\x7f]*$/.test(s);

// str.isspace() 與 str.isprintable()
const isspace = ch => {
  if ([...ch].length !== 1) return false;
  const c = ch.codePointAt(0);
  return (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x20) || c === 0x85 || c === 0xa0 ||
         c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
         c === 0x202f || c === 0x205f || c === 0x3000;
};
const isprintable = ch => ch === ' ' || !/^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Z}]$/u.test(ch);
const chr = n => (n >= 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : '�');

// cp1252（WinAnsi）的 0x80–0x9F；其他位置跟 Unicode 一樣，0x81 等五格沒有字
const CP1252 = {
  0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E, 0x85: 0x2026, 0x86: 0x2020,
  0x87: 0x2021, 0x88: 0x02C6, 0x89: 0x2030, 0x8A: 0x0160, 0x8B: 0x2039, 0x8C: 0x0152,
  0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201C, 0x94: 0x201D, 0x95: 0x2022,
  0x96: 0x2013, 0x97: 0x2014, 0x98: 0x02DC, 0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A,
  0x9C: 0x0153, 0x9E: 0x017E, 0x9F: 0x0178,
};
const CP1252_BACK = Object.fromEntries(Object.entries(CP1252).map(([k, v]) => [v, +k]));
const cp1252Decode = c => (c < 0x80 || c >= 0xA0 ? String.fromCharCode(c)
                         : CP1252[c] ? String.fromCharCode(CP1252[c]) : null);
function cp1252Encode(ch) {
  const u = ch.codePointAt(0);
  if ([...ch].length !== 1) return null;
  if (u < 0x80 || (u >= 0xA0 && u <= 0xFF)) return u;
  return CP1252_BACK[u] ?? null;
}

const median = list => {
  const s = [...list].sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
};
const r1 = n => Math.round(n * 10) / 10;
const hex = (n, w) => n.toString(16).toUpperCase().padStart(w, '0');

// ---------------------------------------------------------------- 矩陣

const concat = (a, b) => [
  a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3],
  a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5],
];
const apply2 = (m, x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
function transformRect(r, m) {
  const pts = [apply2(m, r[0], r[1]), apply2(m, r[2], r[1]), apply2(m, r[0], r[3]), apply2(m, r[2], r[3])];
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

// ---------------------------------------------------------------- texttrace

/**
 * 頁面上每一段字：跟 PyMuPDF 的 page.get_texttrace() 同樣的欄位與算法。
 * chars 是 [字碼, 字符, [原點], [字框]]；type 0 填色、1 描邊、3 隱形。
 *
 * 字框的上下緣要用字型的 ascender / descender，MuPDF.js 沒有給，改從 stext 反推：
 * stext 的字框跟 texttrace 用的是同一組數字（實測一致）。
 */
export function trace(page) {
  const ratio = new Map();     // 字型名稱 → ascender / (ascender - descender)
  const st = page.toStructuredText('preserve-whitespace,preserve-ligatures,preserve-spans');
  st.walk({
    onChar(c, origin, font, size, q) {
      const name = font.getName();
      if (ratio.has(name) || !(size > 0)) return;
      if (Math.abs(q[1] - q[3]) > 1e-3 || !(q[2] > q[0])) return;   // 只看正立、橫寫的字
      const h = q[5] - q[1];
      if (h > 1e-6) ratio.set(name, (origin[1] - q[1]) / h);
    },
  });
  st.destroy?.();

  const out = [];
  const span = (sp, type, ctm, cs, color, alpha, stroke) => {
    const font = sp.font;
    const raw = font.getName();
    const plus = raw.indexOf('+');
    const fontname = plus === 6 ? raw.slice(7) : raw;
    const mat = concat(sp.trm, ctm);
    let dx = mat[0], dy = mat[1];
    const fsize = Math.hypot(dx, dy);
    if (fsize) { dx /= fsize; dy /= fsize; }

    const r = ratio.get(raw) ?? 0.8;
    const ascsize = r * fsize;
    const dscsize = (r - 1) * fsize;
    const flags = (font.isMono() ? FLAG_MONO : 0) + (font.isItalic() ? FLAG_ITALIC : 0) +
                  (font.isSerif() ? FLAG_SERIF : 0) + (font.isBold() ? FLAG_BOLD : 0);

    const rot = [dx, dy, -dy, dx, 0, 0];
    if (dx === -1) rot[3] = 1;   // 左右翻轉
    const flip = (mat[3] > 0 && (dx === 1 || dx === -1)) || (mat[1] !== 0 && mat[1] === -mat[2]);

    const chars = [];
    let bbox = null;
    for (const [gid, ucs, x, y] of sp.items) {
      const adv = gid >= 0 ? font.advanceGlyph(gid, sp.wmode) * fsize : 0;
      const [ox, oy] = apply2(ctm, x, y);
      const m1 = concat(concat([1, 0, 0, 1, -ox, -oy], rot), [1, 0, 0, 1, ox, oy]);
      const box = flip ? [ox, oy + dscsize, ox + adv, oy + ascsize]
                       : [ox, oy - ascsize, ox + adv, oy - dscsize];
      const cb = transformRect(box, m1);
      chars.push([ucs, gid, [ox, oy], cb]);
      bbox = bbox ? union(bbox, cb) : cb;
    }

    let rgb = [0, 0, 0];
    if (cs && color) {
      if (cs.isGray()) rgb = [color[0], color[0], color[0]];
      else if (cs.isRGB()) rgb = color.slice(0, 3);
      else if (cs.isCMYK()) {
        const k = color[3];
        rgb = [0, 1, 2].map(i => 1 - Math.min(1, color[i] + k));
      }
    }

    out.push({
      dir: [dx, dy], font: fontname, wmode: sp.wmode, flags, color: rgb, size: fsize,
      opacity: alpha, linewidth: type === 1 && stroke ? stroke.getLineWidth() : null,
      type, bbox: bbox || [0, 0, 0, 0], chars,
    });
  };

  const walk = (text, type, ctm, cs, color, alpha, stroke) => {
    let cur = null;
    const done = () => { if (cur) span(cur, type, ctm, cs, color, alpha, stroke); cur = null; };
    text.walk({
      beginSpan(font, trm, wmode) { done(); cur = { font, trm, wmode, items: [] }; },
      showGlyph(font, trm, gid, ucs) { cur?.items.push([gid, ucs, trm[4], trm[5]]); },
      endSpan() { done(); },
    });
    done();
  };

  return { out, walk };
}

export function makeRetype(mupdf, engine) {
  // ---------------------------------------------------------------- texttrace（實際跑頁面）

  function texttrace(page) {
    const { out, walk } = trace(page);
    const dev = new mupdf.Device({
      fillText(text, ctm, cs, color, alpha) { walk(text, 0, ctm, cs, color, alpha, null); },
      strokeText(text, stroke, ctm, cs, color, alpha) { walk(text, 1, ctm, cs, color, alpha, stroke); },
      ignoreText(text, ctm) { walk(text, 3, ctm, null, null, 1, null); },
    });
    page.run(dev, mupdf.Matrix.identity);
    dev.close();
    dev.destroy?.();
    return out;
  }

  // ---------------------------------------------------------------- PDF 物件

  function streamBytes(obj) {
    try {
      return obj && obj.isStream() ? obj.readStream().asUint8Array().slice() : null;
    } catch {
      return null;
    }
  }

  const latin1 = bytes => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return s;
  };

  function fromHex(h) {
    if (h.length % 2) throw new Error('non-hexadecimal number found in fromhex() arg');
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  const utf16 = new TextDecoder('utf-16be');

  /** ToUnicode CMap → Map{字碼: 字} */
  function toUnicode(obj) {
    const data = streamBytes(obj.get('ToUnicode'));
    if (!data) return new Map();
    const src = latin1(data);
    const text = h => utf16.decode(fromHex(h));

    const out = new Map();
    for (const [, sect] of src.matchAll(/beginbfchar([\s\S]*?)endbfchar/g))
      for (const [, a, b] of sect.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g))
        out.set(parseInt(a, 16), text(b));
    for (const [, sect] of src.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
      for (const [, a, b, rest] of sect.matchAll(
          /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(\[[^\]]*\]|<[0-9A-Fa-f]+>)/g)) {
        const lo = parseInt(a, 16), hi = parseInt(b, 16);
        if (rest.startsWith('[')) {
          [...rest.matchAll(/<([0-9A-Fa-f]+)>/g)].forEach(([, h], i) => out.set(lo + i, text(h)));
        } else if (hi - lo < 0x10000) {
          let start = fromHex(rest.slice(1, -1));
          if (!start.length) start = new Uint8Array(2);
          for (let i = 0; i <= hi - lo; i++) {
            const cur = start.slice();
            cur[cur.length - 1] = (cur[cur.length - 1] + i) & 0xFF;
            out.set(lo + i, utf16.decode(cur));
          }
        }
      }
    }
    return out;
  }

  const num = o => {
    try { return o && o.isNumber() ? o.asNumber() : null; } catch { return null; }
  };
  const nums = o => {
    const out = [];
    if (o && o.isArray()) for (let i = 0; i < o.length; i++) { const v = num(o.get(i)); if (v !== null) out.push(v); }
    else if (num(o) !== null) out.push(num(o));
    return out;
  };

  /** CID 字型的 /W：[c [w1 w2 …]  c1 c2 w …] → 個別字寬與區段字寬 */
  function parseW(w) {
    const one = new Map(), spans = [];
    if (!w || !w.isArray()) return [one, spans];
    let i = 0;
    try {
      while (i < w.length) {
        const first = Math.trunc(num(w.get(i)));
        const next = w.get(i + 1);
        if (next.isArray()) {
          for (let k = 0; k < next.length; k++) one.set(first + k, num(next.get(k)));
          i += 2;
        } else {
          spans.push([first, Math.trunc(num(next)), num(w.get(i + 2))]);
          i += 3;
        }
      }
    } catch {}
    return [one, spans];
  }

  function fontFile(desc) {
    const fd = desc.get('FontDescriptor');
    if (!fd || !fd.isDictionary()) return null;
    for (const k of ['FontFile', 'FontFile2', 'FontFile3']) {
      const s = streamBytes(fd.get(k));
      if (s) return s;
    }
    return null;
  }

  // ---------------------------------------------------------------- 原字型

  /** 文件裡一個既有的字型物件：寫得出哪些字、字碼、字寬 */
  class Face {
    constructor(xref, obj, base) {
      this.xref = xref;
      this.family = familyOf(base);
      // texttrace 報的是子字型（CIDFont）的 BaseFont，不一定跟外層 Type0 同名
      this.names = new Set([this.family]);
      const descs = obj.get('DescendantFonts');
      const desc = descs.isArray() && descs.length ? descs.get(0) : null;
      if (desc && desc.isDictionary()) {
        const bf = desc.get('BaseFont');
        if (bf.isName()) this.names.add(familyOf(bf.asName()));
      }
      this.code = new Map();
      this.widths = new Map();
      this.spans = [];
      this.default = 0;
      this.twoByte = false;
      const sub = obj.get('Subtype').isName() ? obj.get('Subtype').asName() : '';
      this.buffer = (sub === 'Type0' ? desc && fontFile(desc) : fontFile(obj)) || null;
      try {
        if (sub === 'Type0') this.cid(obj, desc);
        else if (['TrueType', 'Type1', 'MMType1'].includes(sub)) this.simple(obj, base);
      } catch (e) {   // 看不懂的字型就當作寫不出任何字，改走替代字型
        console.warn(`retype：字型 ${xref} ${base} 無法解析：${e.message}`);
        this.code.clear();
      }
      this.buffer = null;   // 只在判斷字符時用得到，不要一直抱著
    }

    add(u, code) {
      if ([...u].length !== 1 || !isprintable(u)) return;
      if (!this.code.has(u)) this.code.set(u, code);
      const n = nfc(u);
      if (!this.code.has(n)) this.code.set(n, code);
    }

    cid(obj, desc) {
      // 只處理 Identity-H：字碼就是 CID，不用另外解 CMap
      const enc = obj.get('Encoding');
      if (!this.buffer || !enc.isName() || enc.asName() !== 'Identity-H') return;
      this.twoByte = true;
      for (const [code, u] of toUnicode(obj)) this.add(u, code);
      this.default = 1000;
      if (desc) {
        const dw = nums(desc.get('DW'));
        if (dw.length) this.default = dw[0];
        [this.widths, this.spans] = parseW(desc.get('W'));
      }
    }

    simple(obj, base) {
      const enc = obj.get('Encoding');
      const tu = toUnicode(obj);
      const first = nums(obj.get('FirstChar'));
      const widths = nums(obj.get('Widths'));
      const name = familyOf(base);
      let codes;

      if (widths.length) {
        const start = first.length ? Math.trunc(first[0]) : 0;
        widths.forEach((w, i) => this.widths.set(start + i, w));
        codes = [...this.widths].filter(([, w]) => w > 0).map(([c]) => c);
      } else if (!this.buffer && BASE14[name]) {
        // 沒嵌入、也沒給字寬的標準字型，字寬照 Base14 的
        const metric = new mupdf.Font(name);
        codes = [];
        for (let c = 32; c < 256; c++) {
          codes.push(c);
          const u = cp1252Decode(c);
          if (u !== null) this.widths.set(c, metric.advanceGlyph(metric.encodeCharacter(u.codePointAt(0))) * 1000);
        }
      } else {
        return;
      }

      const winansi = enc.isName() && enc.asName() === 'WinAnsiEncoding';
      const none = enc.isNull();
      let font = null;
      if (this.buffer) {
        try { font = new mupdf.Font(name || 'font', this.buffer); } catch { font = null; }
      }
      const has = u => font.encodeCharacter(u) > 0;

      for (const c of codes) {
        let u = tu.get(c);
        if (u === undefined && (winansi || (none && c >= 32 && c < 127))) u = cp1252Decode(c);
        if (!u) continue;
        // 子集常把字寬整排留著、字符卻只留用到的，要確認字符真的在
        if (font && !(has(u.codePointAt(0)) || has(c) || has(0xF000 + c))) continue;
        this.add(u, c);
      }
    }

    has(ch) { return this.code.has(ch); }

    /** 字寬，單位 em */
    advance(ch) {
      const code = this.code.get(ch);
      let w = this.widths.get(code);
      if (w === undefined || w === null) {
        const hit = this.spans.find(([lo, hi]) => lo <= code && code <= hi);
        w = hit ? hit[2] : this.default;
      }
      return w / 1000;
    }

    hex(ch) { return hex(this.code.get(ch), this.twoByte ? 4 : 2); }
  }

  // ---------------------------------------------------------------- 替代字型

  /** 替代字型：使用者電腦上的字型、設定裡選的中文字型，或 PDF 內建的 Base14 */
  class Substitute {
    constructor(label, { base14 = '', key = '', data = null, font = null } = {}) {
      this.label = label;
      this.base14 = base14;
      this.key = key || (base14 ? 'base14:' + base14 : label);
      this.data = data;
      this._font = font;
    }

    get font() {
      if (!this._font) {
        this._font = this.base14 ? new mupdf.Font(BASE14_NAME[this.base14])
                                 : new mupdf.Font(this.label, this.data);
      }
      return this._font;
    }

    has(ch) {
      if (this.base14 && cp1252Encode(ch) === null) return false;
      try { return this.font.encodeCharacter(ch.codePointAt(0)) > 0; } catch { return false; }
    }

    advance(ch) { return this.font.advanceGlyph(this.font.encodeCharacter(ch.codePointAt(0))); }

    hex(ch) {
      if (this.base14) return hex(cp1252Encode(ch), 2);
      return hex(this.font.encodeCharacter(ch.codePointAt(0)), 4);   // 嵌入後是 Identity-H，字碼就是字符編號
    }
  }

  // 頁面那邊找到的本機字型：系統字型查詢 → { key, label, data } 或 null
  const system = new Map();      // JSON(候選名單) → 結果
  const systemFonts = new Map(); // key → Substitute（同一支字型只建一次）

  /** 對應 find_installed(name) 要試的幾種寫法 */
  const variants = name => [name, name.replace(/(MT|PS)$/, ''), name.replace(/,/g, '-')];

  function findInstalled(names) {
    const hit = system.get(JSON.stringify(names));
    if (!hit) return null;
    if (!systemFonts.has(hit.key)) systemFonts.set(hit.key, new Substitute(hit.label, hit));
    return systemFonts.get(hit.key);
  }

  function styleOf(name) {
    const n = name.toLowerCase();
    if (/kai|楷/.test(n)) return 'kai';
    if (/ming|sung|song|宋|明|mincho/.test(n)) return 'ming';
    if (/hei|黑|gothic|jheng|yahei/.test(n)) return 'hei';
    return '';
  }

  function base14For(name, bold, italic) {
    const n = name.toLowerCase();
    const kind = /courier|mono|consol/.test(n) ? 'co'
      : /times|roman|serif|georgia|garamond|cambria|book|minion|palatino|century|明|宋|ming|song|sung|kai|楷/.test(n) ? 'ti'
      : 'he';
    const names = { co: ['cour', 'cobo', 'coit', 'cobi'], ti: ['tiro', 'tibo', 'tiit', 'tibi'],
                    he: ['helv', 'hebo', 'heit', 'hebi'] }[kind];
    return names[(bold ? 1 : 0) + (italic ? 2 : 0)];
  }

  let core = null;
  function coreSubstitute() {
    const f = engine.getFont('kai');
    if (!f) return null;
    if (!core || core.font !== f.font) core = new Substitute(f.label || f.name, { key: f.name, font: f.font });
    return core;
  }

  // ---------------------------------------------------------------- 分析

  /** 頁面上每個看得見的字（含描邊那一次），用來確認 redaction 拿掉的剛好是要的 */
  function census(page) {
    const out = new Map();
    for (const s of texttrace(page)) {
      if (s.type !== 0 && s.type !== 1) continue;
      for (const c of s.chars) {
        if (isspace(chr(c[0]))) continue;
        const k = `${c[0]}|${r1(c[2][0])}|${r1(c[2][1])}`;
        out.set(k, (out.get(k) || 0) + 1);
      }
    }
    return out;
  }

  /** 一個 span 可能橫跨好幾個表格格子，中間空很大就拆開；頭尾的空白不算 */
  function split(chars, size) {
    const pieces = [];
    let cur = [];
    for (const c of chars) {
      if (cur.length) {
        const prev = cur[cur.length - 1];
        const gap = c[3][0] - prev[3][2];
        if (gap > size * 1.2 || Math.abs(c[2][1] - prev[2][1]) > size * 0.3) {
          pieces.push(cur);
          cur = [];
        }
      }
      cur.push(c);
    }
    if (cur.length) pieces.push(cur);

    const out = [];
    for (let p of pieces) {
      while (p.length && isspace(chr(p[0][0]))) p = p.slice(1);
      while (p.length && isspace(chr(p[p.length - 1][0]))) p = p.slice(0, -1);
      if (p.length) out.push(p);
    }
    return out;
  }

  /** 頁面用到的字型（含 Form XObject 裡的）：[物件編號, 字型字典, BaseFont]，同 get_fonts(full=True) */
  function pageFonts(page) {
    const out = [];
    const seen = new Set();
    const scan = res => {
      if (!res || !res.isDictionary()) return;
      const fd = res.get('Font');
      if (fd.isDictionary()) {
        fd.forEach(v => {
          if (!v.isIndirect()) return;
          const xref = v.asIndirect();
          const obj = v.resolve();
          if (!obj.isDictionary()) return;
          const bf = obj.get('BaseFont');
          out.push([xref, obj, bf.isName() ? bf.asName() : '']);
        });
      }
      const xo = res.get('XObject');
      if (xo.isDictionary()) {
        xo.forEach(v => {
          const key = v.isIndirect() ? v.asIndirect() : null;
          if (key !== null && seen.has(key)) return;
          if (key !== null) seen.add(key);
          const x = v.resolve();
          if (x.isStream() && x.get('Subtype').isName() && x.get('Subtype').asName() === 'Form')
            scan(x.get('Resources'));
        });
      }
    };
    scan(page.getObject().getInheritable('Resources'));
    return out;
  }

  /** 一份文件的字型與可以改的字段。只存資料，不抱著 doc */
  class Analysis {
    constructor(doc) {
      this.faces = new Map();
      const seen = new Set();
      const n = doc.countPages();
      for (let i = 0; i < n; i++) {
        for (const [xref, obj, base] of pageFonts(doc.loadPage(i))) {
          if (seen.has(xref)) continue;
          seen.add(xref);
          const face = new Face(xref, obj, base);
          for (const name of face.names) {
            if (!this.faces.has(name)) this.faces.set(name, []);
            this.faces.get(name).push(face);
          }
        }
      }
      // 同一套字裡，先用中文那個物件、再用英數那個
      for (const faces of this.faces.values())
        faces.sort((a, b) => (a.twoByte === b.twoByte ? a.xref - b.xref : a.twoByte ? -1 : 1));

      this.pages = [];
      this.sizes = [];
      const seenW = new Map();
      for (let i = 0; i < n; i++) {
        const page = doc.loadPage(i);
        const [x0, y0, x1, y1] = page.getBounds();
        this.sizes.push([x0, y0, x1 - x0, y1 - y0]);
        this.pages.push(this.runs(page, i, seenW));
      }
      // 每套字裡每個字實際畫出來的寬度（em）。排版優先用它
      this.adv = new Map();
      for (const [fam, chars] of seenW) {
        const m = new Map();
        for (const [ch, ws] of chars) m.set(ch, median(ws));
        this.adv.set(fam, m);
      }
      this.subs = new Map();
    }

    runs(page, pno, seenW) {
      const rows = new Map();
      for (const s of texttrace(page)) {
        // 0 填色、1 描邊；3 是隱形文字（掃描檔的 OCR 層），看不到就不給改
        if ((s.type !== 0 && s.type !== 1) || !s.chars.length) continue;
        if (s.type === 0 && s.dir[0] === 1 && s.dir[1] === 0 && s.size > 0) {
          if (!seenW.has(s.font)) seenW.set(s.font, new Map());
          const fam = seenW.get(s.font);
          for (const c of s.chars) {
            const ch = nfc(chr(c[0]));
            if (!fam.has(ch)) fam.set(ch, []);
            fam.get(ch).push((c[3][2] - c[3][0]) / s.size);
          }
        }
        const text = s.chars.map(c => chr(c[0])).join('');
        const key = JSON.stringify([s.font, Math.round(s.size * 100) / 100, s.bbox.map(r1), text]);
        const one = { mode: s.type, width: s.linewidth || 0, color: s.color, opacity: s.opacity };
        if (rows.has(key)) {          // Word 的假粗體：同一串字又描了一次邊
          rows.get(key).passes.push(one);
          continue;
        }
        rows.set(key, { font: s.font, size: s.size, dir: s.dir, wmode: s.wmode, flags: s.flags,
                        chars: s.chars, passes: [one] });
      }

      // 同一條基線上緊鄰、字型與畫法都一樣的片段合成一段（Word 常把「115」拆成
      // 「11」「5」）。中間夾了別種字的就不併，不然清原文時會連那個字一起清掉
      const style = row => JSON.stringify([row.font, r1(row.size), row.wmode,
        row.passes.map(p => [p.mode, Math.round(p.width * 100) / 100, p.color])]);
      const along = c => c[2][0];
      const isFlat = row => Math.abs(row.dir[0] - 1) < 1e-3 && Math.abs(row.dir[1]) < 1e-3;

      const baselines = new Map();
      let other = 0;
      for (const row of rows.values()) {
        const key = isFlat(row) ? 'flat|' + r1(row.chars[0][2][1]) : 'other|' + other++;
        if (!baselines.has(key)) baselines.set(key, []);
        baselines.get(key).push(row);
      }

      let lines = [];
      for (const [key, group] of baselines) {
        if (!key.startsWith('flat')) { lines.push(...group); continue; }
        group.sort((a, b) => along(a.chars[0]) - along(b.chars[0]));
        let cur = null;
        for (const row of group) {
          if (cur && style(cur) === style(row) &&
              along(row.chars[0]) >= along(cur.chars[cur.chars.length - 1])) {
            cur.chars = cur.chars.concat([...row.chars].sort((a, b) => along(a) - along(b)));
          } else {
            cur = { ...row, chars: [...row.chars].sort((a, b) => along(a) - along(b)) };
            lines.push(cur);
          }
        }
      }
      // 照原本在內容裡出現的先後排，字段編號才穩定、好對照
      const order = new Map();
      [...rows.values()].forEach((r, i) => { if (r.chars[0]) order.set(r.chars[0], i); });
      const rank = r => Math.min(...r.chars.map(c => order.get(c) ?? 2 ** 30));
      lines = lines.map(r => [rank(r), r]).sort((a, b) => a[0] - b[0]).map(x => x[1]);

      // texttrace 連註解、表單欄位的外觀也算進來，但 redaction 只清得掉頁面內容
      const annots = [...page.getAnnotations(), ...page.getWidgets()].map(a => a.getBounds());
      const inside = (p, r) => r[0] <= p[0] && p[0] < r[2] && r[1] <= p[1] && p[1] < r[3];

      const out = [];
      for (const row of lines) {
        const flat = isFlat(row);
        const pieces = flat ? split(row.chars, row.size) : [row.chars];
        for (const chars of pieces) {
          const x0 = Math.min(...chars.map(c => c[3][0]));
          const y0 = Math.min(...chars.map(c => c[3][1]));
          const x1 = Math.max(...chars.map(c => c[3][2]));
          const y1 = Math.max(...chars.map(c => c[3][3]));
          const mid = [(x0 + x1) / 2, (y0 + y1) / 2];
          let why = '';
          if (annots.some(r => inside(mid, r))) why = '這是註解或表單欄位裡的字，請用 PDF 閱讀器改';
          else if (!flat || row.wmode) why = '直書或旋轉的字還不能改';
          out.push({ ...row, chars, id: `${pno}:${out.length}`, page: pno,
                     text: chars.map(c => nfc(chr(c[0]))).join(''),
                     bbox: [x0, y0, x1, y1], ok: !why, why });
        }
      }
      return out;
    }

    run(id) {
      const m = /^(-?\d+):(-?\d+)$/.exec(String(id));
      return m ? this.pages[+m[1]]?.[+m[2]] ?? null : null;
    }

    /** 這套字要找哪些系統字型（給頁面那邊用 queryLocalFonts 找） */
    wants() {
      const out = [];
      for (const page of this.pages) {
        for (const run of page) {
          const name = readable(run.font);
          out.push(variants(name));
          const style = styleOf(name);
          for (const c of STYLE_FONTS[style] || []) out.push(variants(c));
        }
      }
      const seen = new Set();
      return out.filter(v => { const k = JSON.stringify(v); return !seen.has(k) && seen.add(k); });
    }

    substitutes(run) {
      const family = run.font;
      const bold = !!(run.flags & FLAG_BOLD) || /bold|black|heavy/i.test(family);
      const italic = !!(run.flags & FLAG_ITALIC) || /italic|oblique/i.test(family);
      const core = coreSubstitute();
      const key = JSON.stringify([family, bold, italic, core?.key]);
      if (this.subs.has(key)) return this.subs.get(key);

      const name = readable(family);
      const faces = this.faces.get(family) || [];
      const cjk = !isascii(name) || !!styleOf(name) ||
                  faces.some(f => [...f.code.keys()].some(isCjk));

      const chain = [];
      const add = sub => { if (sub && chain.every(s => s.key !== sub.key)) chain.push(sub); };

      add(findInstalled(variants(name)));
      const b14 = base14For(name, bold, italic);
      const latin = new Substitute(BASE14_LABEL[b14], { base14: b14 });
      if (cjk) {
        for (const candidate of STYLE_FONTS[styleOf(name)] || []) {
          const hit = findInstalled(variants(candidate));
          if (hit) { add(hit); break; }
        }
        add(core);
        add(latin);
      } else {
        add(latin);
        add(core);
      }
      this.subs.set(key, chain);
      return chain;
    }
  }

  // ---------------------------------------------------------------- 排版

  /**
   * 決定每個字寫在哪裡。新舊相同的開頭與結尾保留原本每個字的位置，
   * 只有中間真的改掉的那段重新排，結尾那段整體跟著平移。
   */
  function layOut(an, run, text, align) {
    const faces = an.faces.get(run.font) || [];
    const subs = an.substitutes(run);
    const size = run.size;
    const orig = run.chars;
    const old = [...run.text];         // 跟 orig 一字對一字
    text = [...text];
    const measured = an.adv.get(run.font) || new Map();

    const natural = ch => {
      if (measured.has(ch)) return measured.get(ch);
      for (const f of faces) if (f.has(ch)) return f.advance(ch);
      return null;
    };
    const pick = ch => {
      for (const f of faces) if (f.has(ch)) return [f, 'orig'];
      for (const s of subs) if (s.has(ch)) return [s, 'sub'];
      return [null, 'none'];
    };
    const advance = ch => {
      const w = natural(ch);
      if (w !== null) return w * size;
      if (ch === '　') return size;
      if (isspace(ch)) {
        const sp = natural(' ');
        return (sp !== null ? sp : 0.25) * size;
      }
      const writer = pick(ch)[0];
      return writer ? writer.advance(ch) * size : size;   // 缺字留個空位
    };
    const charEnd = k => orig[k][3][2];    // 字實際畫出來的右緣

    // 原文的字距：下一個字的起點減掉這個字的右緣取中位數
    const extra = orig.slice(1).map((b, i) => b[2][0] - orig[i][3][2]);
    let track = extra.length ? median(extra) : 0;
    track = Math.max(-0.5 * size, Math.min(track, 3 * size));

    const n = old.length, m = text.length;
    let p = 0;
    while (p < Math.min(n, m) && old[p] === text[p]) p++;
    let s = 0;
    while (s < Math.min(n, m) - p && old[n - 1 - s] === text[m - 1 - s]) s++;

    const start = orig[0][2][0];
    const oldEnd = charEnd(n - 1);
    const slots = [];
    for (let i = 0; i < p; i++) slots.push([text[i], orig[i][2][0]]);

    let x = p < n ? orig[p][2][0] : oldEnd + track;
    const middle = text.slice(p, m - s);
    for (const ch of middle) {
      slots.push([ch, x]);
      x += advance(ch) + track;
    }

    let end;
    if (s) {
      const shift = x - orig[n - s][2][0];
      for (let i = 0; i < s; i++) slots.push([text[m - s + i], orig[n - s + i][2][0] + shift]);
      end = oldEnd + shift;
    } else if (middle.length) {
      end = x - track;
    } else {
      end = p ? charEnd(p - 1) : start;
    }

    const grow = end - oldEnd;
    const move = { left: 0, center: -grow / 2, right: -grow }[align] ?? 0;

    const plan = { glyphs: [], chars: [], x0: start + move, x1: end + move };
    for (const [ch, at] of slots) {
      const [writer, how] = isspace(ch) ? [null, 'orig'] : pick(ch);
      const item = { c: ch, how };
      if (how === 'sub') item.font = writer.label;
      plan.chars.push(item);
      if (writer) plan.glyphs.push([writer, ch, at + move]);
    }
    return plan;
  }

  // ---------------------------------------------------------------- 寫入

  /** 只框住這段字的中段：鄰行的字框常會跟這一行疊一點點，框整個 bbox 會誤傷 */
  function redactRect(run) {
    const ch = run.chars;
    const a = ch[0][3], b = ch[ch.length - 1][3];
    const x0 = a[0] + 0.3 * (a[2] - a[0]);
    const x1 = b[2] - 0.3 * (b[2] - b[0]);
    const [, y0, , y1] = run.bbox;
    const mid = (y0 + y1) / 2, band = Math.max(0.5, 0.15 * run.size);
    return [Math.min(x0, x1 - 0.2), mid - band, Math.max(x1, x0 + 0.2), mid + band];
  }

  /** 頁面的 Resources 若是從上層繼承來的，先複製一份到頁面上，再往裡面加字型 */
  function fontDict(doc, page) {
    const obj = page.getObject();
    let res = obj.get('Resources');
    if (res.isNull()) {
      const inherited = obj.getInheritable('Resources');
      res = doc.newDictionary();
      if (!inherited.isNull()) inherited.forEach((v, k) => res.put(k, v));
      obj.put('Resources', res);
    }
    let fd = res.get('Font');
    if (fd.isNull()) { fd = doc.newDictionary(); res.put('Font', fd); }
    return fd;
  }

  /** 把替代字型掛上頁面。整份文件每個替代字型只嵌一次 */
  class Embedder {
    constructor(doc) {
      this.doc = doc;
      this.refs = new Map();     // Substitute → 這份文件裡的字型物件
      this.used = new Map();     // Substitute → Map{字符編號: 字}（輸出時縮 ToUnicode、字寬表用）
    }

    attach(page, writer) {
      let ref;
      if (writer instanceof Face) {
        ref = this.doc.newIndirect(writer.xref);
      } else {
        ref = this.refs.get(writer);
        if (!ref) {
          if (writer.base14) {
            const d = this.doc.newDictionary();
            d.put('Type', this.doc.newName('Font'));
            d.put('Subtype', this.doc.newName('Type1'));
            d.put('BaseFont', this.doc.newName(BASE14_NAME[writer.base14]));
            d.put('Encoding', this.doc.newName('WinAnsiEncoding'));
            ref = this.doc.addObject(d);
          } else {
            ref = this.doc.addFont(writer.font);
            this.used.set(writer, new Map());
          }
          this.refs.set(writer, ref);
        }
      }
      const name = `RT${ref.asIndirect()}`;
      fontDict(this.doc, page).put(name, ref);
      return name;
    }

    hex(writer, ch) {
      const h = writer.hex(ch);
      if (this.used.has(writer)) this.used.get(writer).set(parseInt(h, 16), ch);
      return h;
    }

    // 輸出時要縮的字型（engine.js 的 trimFont）
    trims() {
      return [...this.used].map(([sub, used]) => ({ ref: this.refs.get(sub), used, font: sub.font }));
    }
  }

  const colorOp = one => {
    const c = one.color;
    let op = { 1: 'g', 4: 'k' }[c.length] || 'rg';
    if (one.mode === 1) op = op.toUpperCase();
    return c.map(v => v.toFixed(4)).join(' ') + ' ' + op;
  };

  function appendStream(doc, page, data) {
    // 原本的內容包進 q/Q，殘留的座標變換才不會吃到新寫的字
    const obj = page.getObject();
    const pre = doc.addStream('q\n', {});
    const post = doc.addStream('Q\n' + data + '\n', {});
    const old = obj.get('Contents');
    const arr = doc.newArray();
    arr.push(pre);
    if (old.isArray()) old.forEach(v => arr.push(v));
    else if (!old.isNull()) arr.push(old);
    arr.push(post);
    obj.put('Contents', arr);
  }

  const sub = (a, b) => {
    const out = new Map();
    for (const [k, v] of a) { const d = v - (b.get(k) || 0); if (d > 0) out.set(k, d); }
    return out;
  };

  /** 把一頁的修改寫進去。pairs 是 [[字段, 修改]]；回傳每段的預覽範圍與逐字狀態 */
  function applyPage(doc, page, an, pairs, embed) {
    const plans = pairs.map(([run, edit]) => [run, edit, layOut(an, run, edit.text, edit.align)]);

    const before = census(page);
    for (const [run] of plans) {
      const annot = page.createAnnotation('Redact');
      annot.setRect(redactRect(run));
    }
    page.applyRedactions(false, mupdf.PDFPage.REDACT_IMAGE_NONE,
                         mupdf.PDFPage.REDACT_LINE_ART_NONE, mupdf.PDFPage.REDACT_TEXT_REMOVE);
    const removed = sub(before, census(page));
    const expected = new Map();
    for (const [run] of plans) {
      for (const c of run.chars) {
        if (isspace(chr(c[0]))) continue;
        const k = `${c[0]}|${r1(c[2][0])}|${r1(c[2][1])}`;
        expected.set(k, (expected.get(k) || 0) + run.passes.length);
      }
    }
    const warnings = [];
    if (sub(removed, expected).size) warnings.push('旁邊的字也被清掉了，請看一下預覽');
    if (sub(expected, removed).size) warnings.push('原文沒有完全清掉');

    const toPdf = mupdf.Matrix.invert(page.getTransform());
    const ops = [];
    for (const [run, , plan] of plans) {
      const base = run.chars[0][2][1];
      const o = apply2(toPdf, plan.x0, base), o1 = apply2(toPdf, plan.x0 + 1, base);
      const vx = o1[0] - o[0], vy = o1[1] - o[1], len = Math.hypot(vx, vy);
      const a = vx / len, b = vy / len;
      for (const [writer, ch, x] of plan.glyphs) {
        const name = embed.attach(page, writer);
        const at = apply2(toPdf, x, base);
        for (const one of run.passes) {
          ops.push(`q ${colorOp(one)} ${one.width.toFixed(3)} w BT /${name} ${run.size.toFixed(3)} Tf ` +
                   `${one.mode} Tr ${a.toFixed(5)} ${b.toFixed(5)} ${(-b).toFixed(5)} ${a.toFixed(5)} ` +
                   `${at[0].toFixed(3)} ${at[1].toFixed(3)} Tm <${embed.hex(writer, ch)}> Tj ET Q`);
        }
      }
    }
    if (ops.length) appendStream(doc, page, ops.join('\n'));

    const [px0, py0, px1, py1] = page.getBounds();
    return plans.map(([run, , plan]) => {
      const [x0, y0, x1, y1] = run.bbox;
      const pad = run.size * 0.25;
      const rect = [Math.max(px0, Math.min(x0, plan.x0) - pad), Math.max(py0, y0 - pad),
                    Math.min(px1, Math.max(x1, plan.x1) + pad), Math.min(py1, y1 + pad)];
      const mine = [...warnings];
      if (plan.x1 > px1 + 0.5 || plan.x0 < px0 - 0.5) mine.push('新字超出頁面邊界，超出的部分印不出來');
      return { run: run.id, rect, chars: plan.chars, warnings: mine };
    });
  }

  // ---------------------------------------------------------------- 對外（worker 的操作）

  let cache = null;     // { serial, an }
  function analysis() {
    const serial = engine.serial();
    if (!cache || cache.serial !== serial) {
      const doc = engine.getView();
      if (!doc) throw new HttpError(400, '還沒有開啟文件');
      cache = { serial, an: new Analysis(doc) };
      system.clear();
      systemFonts.clear();
    }
    return cache.an;
  }

  /** 核對每筆修改對應的字段還在不在，照頁分組 */
  function pairUp(an, edits) {
    const pages = new Map();
    for (const raw of edits) {
      if (!raw || typeof raw.run !== 'string' || typeof raw.orig !== 'string' || typeof raw.text !== 'string')
        throw new HttpError(400, '修正原文的資料格式不對');
      const e = { run: raw.run, orig: raw.orig, text: raw.text, align: raw.align ?? 'left' };
      const run = an.run(e.run);
      if (!run || run.text !== [...e.orig].map(nfc).join(''))
        throw new HttpError(409, '文件內容對不上，請關掉修正原文再重開一次');
      if (!run.ok) throw new HttpError(400, `第 ${run.page + 1} 頁「${run.text}」${run.why}`);
      e.text = [...e.text.replace(/[\r\n]/g, '')].slice(0, MAX_TEXT).join('');
      if (!ALIGNS.has(e.align)) e.align = 'left';
      if (!pages.has(run.page)) pages.set(run.page, []);
      pages.get(run.page).push([run, e]);
    }
    return pages;
  }

  /** 對應 GET /api/retype/runs/{doc}；順便列出要找哪些系統字型 */
  function retypeRuns() {
    const an = analysis();
    const runs = [];
    an.pages.forEach((page, pno) => {
      const [bx, by, w, h] = an.sizes[pno];
      for (const r of page) {
        const [x0, y0, x1, y1] = r.bbox;
        runs.push({ id: r.id, page: pno, text: r.text,
                    rect: [(x0 - bx) / w, (y0 - by) / h, (x1 - bx) / w, (y1 - by) / h],
                    ok: r.ok, why: r.why });
      }
    });
    return { runs, wants: an.wants() };
  }

  /** 頁面那邊找到的系統字型：[[候選名單, { key, label, data } 或 null]] */
  function retypeFonts(found) {
    analysis();
    for (const [names, hit] of found) system.set(JSON.stringify(names), hit);
    cache.an.subs.clear();
    return true;
  }

  const toBase64 = bytes => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  /** 對應 POST /api/retype/render：照實際輸出的方式畫好那幾段 */
  function retypeRender(req) {
    const an = analysis();
    const pages = pairUp(an, Array.isArray(req?.edits) ? req.edits : []);
    const pairs = pages.get(req.page);
    if (!pairs || pages.size > 1) throw new HttpError(400, '一次只預覽一頁');

    const doc = new mupdf.PDFDocument(engine.getBytes());
    try {
      let page = doc.loadPage(req.page);
      const items = applyPage(doc, page, an, pairs, new Embedder(doc));
      page = doc.loadPage(req.page);
      const [bx, by, bx1, by1] = page.getBounds();
      const w = bx1 - bx, h = by1 - by;
      const z = PREVIEW_ZOOM;
      return {
        items: items.map(it => {
          const r = it.rect;
          const box = [Math.floor(r[0] * z + 0.001), Math.floor(r[1] * z + 0.001),
                       Math.ceil(r[2] * z - 0.001), Math.ceil(r[3] * z - 0.001)];
          const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceRGB, box, false);
          pix.clear(255);
          const dev = new mupdf.DrawDevice(mupdf.Matrix.identity, pix);
          page.run(dev, mupdf.Matrix.scale(z, z));
          dev.close();
          const png = pix.asPNG();
          pix.destroy?.();
          return { run: it.run, chars: it.chars, warnings: it.warnings,
                   rect: [(r[0] - bx) / w, (r[1] - by) / h, (r[2] - bx) / w, (r[3] - by) / h],
                   png: 'data:image/png;base64,' + toBase64(png) };
        }),
      };
    } finally {
      doc.destroy?.();
    }
  }

  /** 輸出時先改原文，核心之後才蓋章，戳章會疊在最上面。回傳要縮的字型 */
  function beforeSign(doc, extra) {
    const raw = extra && typeof extra === 'object' ? extra.retype : null;
    if (!raw || (Array.isArray(raw) && !raw.length)) return [];
    if (!Array.isArray(raw)) throw new HttpError(400, '修正原文的資料格式不對');

    const an = analysis();
    const pages = pairUp(an, raw);

    // 先全部排過一次：有寫不出來的字就整個擋下，不要輸出半套
    for (const pairs of pages.values()) {
      for (const [run, e] of pairs) {
        const plan = layOut(an, run, e.text, e.align);
        const missing = plan.chars.filter(c => c.how === 'none').map(c => c.c);
        if (missing.length)
          throw new HttpError(400, `第 ${run.page + 1} 頁「${e.text}」裡的「${missing.join('')}」找不到任何字型寫得出來`);
      }
    }

    const embed = new Embedder(doc);
    for (const [pno, pairs] of pages) applyPage(doc, doc.loadPage(pno), an, pairs, embed);
    return embed.trims();
  }

  return { retypeRuns, retypeFonts, retypeRender, beforeSign, HttpError };
}
