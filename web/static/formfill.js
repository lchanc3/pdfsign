// 填表外掛（plugins/formfill.py）的瀏覽器版：在 PDF 既有的表格列裡找空格，算出要填在哪裡。
// 逐段照著 Python 版搬過來，函式名稱與註解盡量一一對應，改一邊時好對照另一邊。
//
// 跟伺服器版唯一的差別是規則從哪裡來：伺服器讀 plugins/formfill.rules.jsonc，
// 這裡由呼叫端傳進來（設定裡改過的、或隨網站一起發佈的 formfill.rules.jsonc）。

const VALUE_KINDS = new Set(['roc_year', 'year', 'month', 'day', 'hour', 'minute', 'second',
                             'roc_date', 'roc_short', 'text']);
const ALIGNS = new Set(['left', 'center', 'right']);

// before 錨點的空白超過字級的這個倍數，多半是撿到同一列別的格子裡的字
const MAX_BLANK = 20;

// 沒指定錨點時，標籤後面緊接的這些字是裝飾不是內容，要跳過去才碰得到真正的空白
const LEAD = '：:︰﹕';

// 底線、點線這類「畫出來的填寫欄」本身就是空白，字要寫在它上面而不是它後面
const RULED = '＿_﹍﹏ˍ￣‾─━—–－…';

// ---------------------------------------------------------------- Python 字串函式的對應

// str.isspace()：比 JS 的 \s 多了 \x1c–\x1f、\x85，少了 \ufeff
export const isspace = ch => {
  if ([...ch].length !== 1) return false;
  const c = ch.codePointAt(0);
  return (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x20) || c === 0x85 || c === 0xa0 ||
         c === 0x1680 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
         c === 0x202f || c === 0x205f || c === 0x3000;
};

// str.isdigit()：十進位數字之外，上下標與圈圈數字也算
const DIGIT = /[\p{Nd}\u00b2\u00b3\u00b9\u2070\u2074-\u2079\u2080-\u2089\u2460-\u2468\u2474-\u247c\u2488-\u2490\u24ea\u24f5-\u24fd\u24ff\u2776-\u277e\u2780-\u2788\u278a-\u2792\u1369-\u1371\u19da]/u;
const isdigit = ch => DIGIT.test(ch);

/** 把 CJK 相容字正規化回常用碼位（標楷體嵌進 PDF 後，「異」常是 U+F962）。長度不變才換 */
export function norm(text) {
  let out = '';
  for (const ch of text) {
    const one = ch.normalize('NFC');
    out += [...one].length === 1 ? one : ch;
  }
  return out;
}

// Python 的真假值：空字串、空陣列、0、null 都算假
const truthy = v => !(v === undefined || v === null || v === false || v === 0 || v === '' ||
                      (Array.isArray(v) && !v.length) ||
                      (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length));
const str = v => (v === undefined || v === null ? 'None' : v === true ? 'True' : v === false ? 'False' : String(v));

// 在字的陣列裡找一串字，跟 str.find 一樣找不到回 -1
function find(hay, needle, start) {
  outer:
  for (let i = Math.max(0, start); i + needle.length <= hay.length; i++) {
    for (let k = 0; k < needle.length; k++) if (hay[i + k] !== needle[k]) continue outer;
    return i;
  }
  return -1;
}

// ---------------------------------------------------------------- 規則

// 字串優先比對，// 或 /* */ 長在字串裡面才不會被當成註解砍掉
const COMMENT = /"(?:\\[\s\S]|[^"\\])*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
const DANGLING = /"(?:\\[\s\S]|[^"\\])*"|,(?=\s*[}\]])/g;

/** 吃得下註解與結尾多餘逗號的 JSON.parse。註解換成等長的空白，錯誤訊息的位置才對得上 */
export function jsonc(text) {
  const blank = s => (s[0] === '"' ? s : s.replace(/[^\n]/g, ' '));
  const comma = s => (s[0] === '"' ? s : ' ');
  return JSON.parse(text.replace(/^\ufeff/, '').replace(COMMENT, blank).replace(DANGLING, comma));
}

/** 把一個 slot 正規化成引擎用的樣子；有問題就記下來並丟掉 */
function readSlot(raw, where, problems) {
  raw = raw && typeof raw === 'object' ? raw : {};
  const value = str(raw.value ?? '');
  if (!VALUE_KINDS.has(value)) {
    problems.push(`${where}：value「${value}」不認得`);
    return null;
  }
  if (value === 'text' && !str(raw.text ?? '')) {
    problems.push(`${where}：value 是 text 但沒有給 text`);
    return null;
  }

  const before = raw.before, after = raw.after;
  if (truthy(before) && truthy(after)) {
    problems.push(`${where}：before 和 after 只能給一個`);
    return null;
  }

  const mode = truthy(before) ? 'before' : 'after';
  const anchor = [...norm(str(truthy(before) ? before : truthy(after) ? after : ''))].slice(0, 1).join('');

  const align = str(raw.align ?? '') || (mode === 'before' ? 'right' : 'left');
  if (!ALIGNS.has(align)) {
    problems.push(`${where}：align「${align}」不認得`);
    return null;
  }

  let digits = raw.digits ?? null;
  if (digits !== null) {
    const n = typeof digits === 'number' ? Math.trunc(digits)
            : typeof digits === 'boolean' ? +digits
            : typeof digits === 'string' && /^\s*[+-]?\d+\s*$/.test(digits) ? parseInt(digits, 10)
            : NaN;
    if (Number.isFinite(n)) digits = Math.max(1, n);
    else {
      problems.push(`${where}：digits 不是數字`);
      digits = null;
    }
  }

  return { mode, anchor, align, value, text: str(raw.text ?? ''), digits,
           optional: truthy(raw.optional) };
}

/** 讀規則。讀不到或寫錯就回報，不要偷偷退回別的規則。source 是出錯時顯示的來源名稱 */
export function loadRules(text, source = 'formfill.rules.jsonc') {
  const problems = [];
  if (text === null || text === undefined) return { rules: [], problems: [`找不到規則檔 ${source}`] };

  let data;
  try {
    data = jsonc(text);
  } catch (e) {
    return { rules: [], problems: [`${source} 讀不動：${e.message}`] };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data))
    return { rules: [], problems: [`${source} 最外層要是物件，裡面放 rules`] };

  const rules = [];
  const listed = Array.isArray(data.rules) ? data.rules : [];

  listed.forEach((raw, i) => {
    const where = `第 ${i + 1} 條規則`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      problems.push(`${where}：不是物件`);
      return;
    }
    let labels = truthy(raw.label) ? raw.label : truthy(raw.labels) ? raw.labels : [];
    if (typeof labels === 'string') labels = [labels];
    if (!Array.isArray(labels)) labels = [];
    labels = labels.map(s => norm(str(s).trim())).filter(Boolean);
    if (!labels.length) {
      problems.push(`${where}：沒有 label`);
      return;
    }

    const slots = [];
    (Array.isArray(raw.slots) ? raw.slots : []).forEach((item, n) => {
      const slot = readSlot(item, `${where} 第 ${n + 1} 個欄位`, problems);
      if (slot) slots.push(slot);
    });
    if (!slots.length) {
      problems.push(`${where}（${labels[0]}）：沒有可用的欄位，整條跳過`);
      return;
    }

    rules.push({
      id: str(truthy(raw.id) ? raw.id : `rule${i + 1}`),
      name: str(truthy(raw.name) ? raw.name : labels[0]),
      labels: labels.map(s => [...s]),
      slots,
    });
  });

  if (!listed.length) problems.push(`${source} 裡沒有任何規則`);
  return { rules, problems };
}

// ---------------------------------------------------------------- 版面

const rectOf = q => [Math.min(q[0], q[2], q[4], q[6]), Math.min(q[1], q[3], q[5], q[7]),
                     Math.max(q[0], q[2], q[4], q[6]), Math.max(q[1], q[3], q[5], q[7])];

/** 往左找最近的非空白字的右緣——那裡才是這段空白真正的起點 */
function prevEdge(chars, i) {
  for (let j = i - 1; j >= 0; j--) if (!isspace(chars[j][0])) return chars[j][1][2];
  return chars[0][1][0];
}

/** 往右找最近的非空白字的左緣，沒有就回 null（空白延伸到這一列結束） */
function nextEdge(chars, i) {
  for (let j = i + 1; j < chars.length; j++) if (!isspace(chars[j][0])) return chars[j][1][0];
  return null;
}

/**
 * 把整頁的字依基線分群，每個字是 [字, bbox, origin, 字級]。
 * PDF 不保證「視覺上的一列」就是文字流裡的一行——Word 匯出的表格常把同一列
 * 切成好幾段 text object。改用基線分群，標籤和後面的單位字才不會被拆散。
 */
function pageRows(page) {
  // 跟 PyMuPDF 的 get_text("rawdict") 同一組選項
  const st = page.toStructuredText('preserve-whitespace,preserve-ligatures,clip,use-cid-for-unknown-unicode');
  const lines = [];
  let cur = null;
  st.walk({
    beginLine() { cur = []; },
    onChar(c, origin, font, size, quad) {
      cur?.push([norm(c), rectOf(quad), [origin[0], origin[1]], size]);
    },
    endLine() { if (cur) lines.push(cur); cur = null; },
  });
  st.destroy?.();

  const rows = [];
  for (const chars of lines) {
    if (!chars.length) continue;
    const ys = chars.map(c => c[2][1]).sort((a, b) => a - b);
    const y = ys[Math.floor(ys.length / 2)];
    const tol = Math.max(1.0, 0.35 * Math.max(...chars.map(c => c[3])));
    const row = rows.find(r => Math.abs(r.y - y) <= tol);
    if (row) row.chars.push(...chars);
    else rows.push({ y, chars: [...chars] });
  }
  for (const row of rows) row.chars.sort((a, b) => a[1][0] - b[1][0]);
  return rows.map(r => r.chars);
}

// ---------------------------------------------------------------- 比對

const round2 = n => Math.round(n * 100) / 100;

/** 把一段空白換算成一個可以下筆的位置 */
function place(chars, ci, slot, left, right, box) {
  const size = chars[ci][3];
  const blank = Math.max(0, right - left);
  const pad = Math.min(size * 0.25, blank * 0.25);
  const x = slot.align === 'right' ? right - pad
          : slot.align === 'left' ? left + pad
          : (left + right) / 2;
  return {
    kind: slot.value,
    text: slot.text,
    digits: slot.digits,
    align: slot.align,
    x: (x - box.x0) / box.w,
    y: (chars[ci][2][1] - box.y0) / box.h,   // origin 的 y 就是基線
    size: round2(size),
    gap: round2(Math.max(0, blank - pad)),
  };
}

/** 從 start 開始找一次命中。回傳 [命中, 下次要從哪裡找] */
function match(rule, chars, keep, compact, start, box) {
  let at = -1, label = null;
  for (const one of rule.labels) {
    const pos = find(compact, one, start);
    if (pos >= 0 && (at < 0 || pos < at)) { at = pos; label = one; }
  }
  if (at < 0) return [null, -1];

  let cursor = at + label.length;
  let anchorCi = keep[cursor - 1];
  const slots = [];
  let filled = false;
  const boxes = [];
  for (let j = at; j < cursor; j++) boxes.push(chars[keep[j]][1]);

  for (const slot of rule.slots) {
    const explicit = !!slot.anchor;
    let ci;
    if (explicit) {
      const pos = compact.indexOf(slot.anchor, cursor);
      if (pos < 0) {
        if (slot.optional) continue;
        return [null, cursor];          // 少了必要的錨點，這條規則不算命中
      }
      // 空格裡已經有數字，代表這一列先前就填過了
      if (compact.slice(cursor, pos).some(isdigit)) filled = true;
      ci = keep[pos];
      cursor = pos + 1;
    } else {
      ci = anchorCi;                    // 沒指定錨點就接在上一個後面
    }

    const size = chars[ci][3];
    let left, right;
    if (slot.mode === 'before') {
      left = prevEdge(chars, ci);
      right = chars[ci][1][0];
      if (right - left > size * MAX_BLANK) {
        if (slot.optional) continue;
        return [null, cursor];          // 空白長成這樣，多半是撿到別的格子
      }
    } else {
      if (!explicit) {
        // 標籤後面的冒號是裝飾，跨過去才是要填的地方
        while (cursor < compact.length && LEAD.includes(compact[cursor])) {
          ci = keep[cursor];
          cursor++;
        }
      }
      left = chars[ci][1][2];
      let ruled = null;
      while (cursor < compact.length && RULED.includes(compact[cursor])) {
        ruled = keep[cursor];
        cursor++;
      }
      if (ruled !== null) {
        right = chars[ruled][1][2];     // 寫在底線上面
      } else {
        right = nextEdge(chars, ci);
        if (right === null) right = left + size * 12;   // 後面沒東西了，給一段合理的空間
      }
    }

    slots.push(place(chars, ci, slot, left, right, box));
    boxes.push([left, chars[ci][1][1], right, chars[ci][1][3]]);
    anchorCi = ci;
  }

  if (!slots.length) return [null, cursor];

  const pad = 2.0;
  const hit = {
    rule: rule.id,
    label: rule.name,
    filled,
    rect: [
      Math.max(0, (Math.min(...boxes.map(b => b[0])) - pad - box.x0) / box.w),
      Math.max(0, (Math.min(...boxes.map(b => b[1])) - pad - box.y0) / box.h),
      Math.min(1, (Math.max(...boxes.map(b => b[2])) + pad - box.x0) / box.w),
      Math.min(1, (Math.max(...boxes.map(b => b[3])) + pad - box.y0) / box.h),
    ],
    slots,
  };
  return [hit, cursor];
}

function scanPage(page, rules) {
  const [x0, y0, x1, y1] = page.getBounds();
  const box = { x0, y0, w: x1 - x0, h: y1 - y0 };
  if (!box.w || !box.h) return [[], false];

  const hits = [];
  let hasText = false;
  for (const chars of pageRows(page)) {
    hasText = true;
    const keep = [];
    chars.forEach((c, i) => { if (!isspace(c[0])) keep.push(i); });
    if (!keep.length) continue;
    const compact = keep.map(i => chars[i][0]);
    for (const rule of rules) {
      let start = 0;
      // 同一列可能出現兩次同樣的欄位，往後繼續找
      while (start >= 0 && start < compact.length) {
        let hit;
        [hit, start] = match(rule, chars, keep, compact, start, box);
        if (hit) hits.push(hit);
      }
    }
  }
  return [hits, hasText];
}

// ---------------------------------------------------------------- 對外（worker 的操作）

export function makeFormfill(engine) {
  /** 對應 GET /api/formfill/scan/{doc} */
  function formfillScan(rulesText, source) {
    const doc = engine.getView();
    if (!doc) throw new Error('還沒有開啟文件');
    const { rules, problems } = loadRules(rulesText, source);
    const hits = [];
    let hasText = false;
    const n = doc.countPages();
    for (let i = 0; i < n; i++) {
      const [found, here] = scanPage(doc.loadPage(i), rules);
      hasText = hasText || here;
      found.forEach((hit, k) => {
        hit.id = `${i}-${hit.rule}-${k}`;
        hit.page = i;
        hits.push(hit);
      });
    }
    return { hits, hasText, problems, rules: rules.map(r => r.name) };
  }

  /** 設定畫面用：只檢查規則寫得對不對 */
  function formfillCheck(rulesText, source) {
    const { rules, problems } = loadRules(rulesText, source);
    return { rules: rules.map(r => r.name), problems };
  }

  return { formfillScan, formfillCheck };
}
