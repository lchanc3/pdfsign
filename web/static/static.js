// 靜態版的接線：原本前端打給伺服器的 /api/…，在這裡改交給瀏覽器裡的 MuPDF（worker.js）。
// build.mjs 會把原版前端裡少數幾個呼叫點換成 STATIC.xxx()，其餘介面完全沿用 pdfsign.py 的。
// 字型不再由伺服器提供：使用者從這台電腦已安裝的字型裡挑（或選一個字型檔）。
'use strict';

(() => {
  // ---------------------------------------------------------------- worker

  const worker = new Worker('worker.js', { type: 'module' });
  const waiting = new Map();
  let seq = 0;
  let workerFailed = null;
  worker.onmessage = ({ data }) => {
    if (data.ready) return;
    const w = waiting.get(data.id);
    if (!w) return;
    waiting.delete(data.id);
    data.ok ? w.resolve(data.result) : w.reject(Object.assign(new Error(data.error), { status: data.status }));
  };
  worker.onerror = e => {
    workerFailed = 'PDF 引擎載入失敗' + (e.message ? `：${e.message}` : '');
    waiting.forEach(w => w.reject(new Error(workerFailed)));
    waiting.clear();
  };
  const call = (op, ...args) => new Promise((resolve, reject) => {
    if (workerFailed) return reject(new Error(workerFailed));
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    const transfer = args.filter(a => a instanceof ArrayBuffer);
    worker.postMessage({ id, op, args }, transfer);
  });

  // ---------------------------------------------------------------- 原本的 /api

  async function upload(file, onProgress) {
    onProgress(1);                       // 沒有上傳這回事，直接進「讀取中」
    try {
      const pages = await call('open', await file.arrayBuffer());
      return { ok: true, data: { doc: 'local', name: file.name, pages } };
    } catch (err) {
      return { ok: false, data: { detail: err.message } };
    }
  }

  // 一次只算一頁，捲得快的時候排在後面、已經捲走的就不算
  const pageQueue = [];
  let rendering = false;
  function page(img, index) {
    pageQueue.push({ img, index });
    pump();
  }
  async function pump() {
    if (rendering) return;
    rendering = true;
    while (pageQueue.length) {
      const { img, index } = pageQueue.shift();
      if (!img.isConnected) continue;
      try {
        const png = await call('render', index);
        if (img.src.startsWith('blob:')) URL.revokeObjectURL(img.src);
        img.src = URL.createObjectURL(new Blob([png], { type: 'image/png' }));
      } catch {
        img.dispatchEvent(new Event('error'));
      }
    }
    rendering = false;
  }

  const json = (obj, status = 200) =>
    new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json' } });

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url, location.href);
    if (url.origin !== location.origin) return realFetch(input, init);
    const path = url.pathname.replace(/^.*\/api\//, '/api/');

    if (path === '/api/today') {
      const d = new Date();
      const y = d.getFullYear() - 1911, m = d.getMonth() + 1, day = d.getDate();
      return json({ roc: `民國${y}年${m}月${day}日`,
                    short: `${y}.${String(m).padStart(2, '0')}.${String(day).padStart(2, '0')}` });
    }
    if (path === '/api/sign') {
      const req = JSON.parse(init.body);
      // 只改原文、沒蓋章的話不需要字型
      if (req.placements.length && !fonts.kai) {
        if (typeof openSettings === 'function') openSettings();
        return json({ detail: '請先在設定裡選擇中文字型' }, 400);
      }
      try {
        const pdf = await call('sign', req.placements, req.extra || {});
        return new Response(new Blob([pdf], { type: 'application/pdf' }));
      } catch (err) {
        return fail(err);
      }
    }
    if (path.startsWith('/api/doc/')) return json({ ok: true });

    // ---- 外掛：填表
    if (path.startsWith('/api/formfill/scan/')) {
      try {
        const rules = await rulesNow();
        return json(await call('formfillScan', rules.text, rules.source));
      } catch (err) {
        return fail(err);
      }
    }

    // ---- 外掛：修正原文
    if (path.startsWith('/api/retype/runs/')) {
      try {
        const { runs, wants } = await call('retypeRuns');
        // 原字型缺字時要找的替代字型（同名字型、同風格的中文字型），從這台電腦找好送過去
        await call('retypeFonts', await findSystemFonts(wants));
        return json({ runs });
      } catch (err) {
        return fail(err);
      }
    }
    if (path === '/api/retype/render') {
      try {
        return json(await call('retypeRender', JSON.parse(init.body)));
      } catch (err) {
        return fail(err);
      }
    }
    return realFetch(input, init);
  };
  const fail = err => json({ detail: err.message }, err.status || 400);

  // ---------------------------------------------------------------- 填表規則

  // 隨網站一起發佈的 formfill.rules.jsonc 是預設值；在設定裡改過的存在這個瀏覽器
  const RULES_KEY = 'pdfsign.formfill.rules';
  let defaultRules = null;
  const defaultRulesReady = realFetch('formfill.rules.jsonc')
    .then(r => (r.ok ? r.text() : null)).catch(() => null)
    // 換行統一成 \n：文字框會把 \r\n 改掉，不統一的話永遠比對成「改過了」
    .then(t => { defaultRules = t === null ? null : t.replace(/\r\n?/g, '\n'); });

  function savedRules() {
    try { return localStorage.getItem(RULES_KEY); } catch { return null; }
  }

  async function rulesNow() {
    const custom = savedRules();
    if (custom !== null) return { text: custom.replace(/\r\n?/g, '\n'), source: '設定裡的填表規則' };
    await defaultRulesReady;
    return { text: defaultRules, source: 'formfill.rules.jsonc' };
  }

  // ---------------------------------------------------------------- 修正原文的替代字型

  // 伺服器版會掃系統的字型資料夾；這裡改問瀏覽器（已經允許讀取本機字型才問，不會跳出詢問）
  let localList = null;
  async function localFonts() {
    if (localList) return localList;
    if (!('queryLocalFonts' in window)) return null;
    try {
      const st = await navigator.permissions.query({ name: 'local-fonts' });
      if (st.state !== 'granted') return null;
      localList = await queryLocalFonts();
    } catch {
      return null;
    }
    return localList;
  }

  const squash = name => name.replace(/[\s\-_,]/g, '').toLowerCase();

  // 給人看的名稱：跟伺服器版一樣，用名稱表裡第一個完整名稱，有台灣繁中的就換成繁中
  function fullLabel(view, t) {
    const name = t.name;
    if (!name) return '';
    const count = u16(view, name.off + 2), strings = name.off + u16(view, name.off + 4);
    let label = '';
    for (let i = 0; i < count; i++) {
      const r = name.off + 6 + i * 12;
      const platform = u16(view, r), lang = u16(view, r + 4), nameId = u16(view, r + 6);
      if (nameId !== 4) continue;
      const len = u16(view, r + 8), off = strings + u16(view, r + 10);
      let s = '';
      if (platform === 3 || platform === 0) for (let k = 0; k < len; k += 2) s += String.fromCharCode(u16(view, off + k));
      else for (let k = 0; k < len; k++) s += String.fromCharCode(view.getUint8(off + k));
      if (!label || (platform === 3 && lang === 0x404)) label = s;
    }
    return label;
  }

  // 讀出一支系統字型。只收 TrueType 外框（有 glyf 表）的：CFF 的 CID 字型嵌進 PDF 之後
  // 字碼不等於字符編號，寫出來會錯字（跟伺服器版一樣的限制）
  async function loadSystem(fd) {
    try {
      const buf = await (await fd.blob()).arrayBuffer();
      const view = new DataView(buf);
      let starts = [0];
      if (tag(view, 0) === 'ttcf') starts = Array.from({ length: u32(view, 8) }, (_, i) => u32(view, 12 + i * 4));
      const at = starts.find(s => nameOf(view, tables(view, s), 6) === fd.postscriptName) ?? starts[0];
      const t = tables(view, at);
      if (!t.glyf || !t.cmap) return null;
      const data = starts.length > 1 ? extract(buf, at) : buf;
      return { key: fd.postscriptName, label: fullLabel(view, t) || fd.fullName, data };
    } catch {
      return null;
    }
  }

  async function findSystemFonts(wants) {
    const list = await localFonts();
    const index = new Map();
    for (const fd of list || []) {
      for (const n of [fd.family, fd.fullName, fd.postscriptName, LOCAL_NAME[fd.family]]) {
        if (!n) continue;
        const k = squash(n);
        if (!index.has(k)) index.set(k, []);
        if (!index.get(k).includes(fd)) index.get(k).push(fd);
      }
    }
    const loaded = new Map();     // 同一支字型只讀一次
    const out = [];
    for (const names of wants) {
      let hit = null;
      for (const n of names) {
        for (const fd of index.get(squash(n)) || []) {
          if (!loaded.has(fd.postscriptName)) loaded.set(fd.postscriptName, await loadSystem(fd));
          hit = loaded.get(fd.postscriptName);
          if (hit) break;
        }
        if (hit) break;
      }
      out.push([names, hit]);
    }
    return out;
  }

  // 原版會按字向伺服器要子集字型；這裡整支字型已經在記憶體裡了，直接當作都載好
  function loadFont(KAI) {
    KAI.queue.forEach(ch => KAI.loaded.add(ch));
    KAI.queue.clear();
    return true;
  }

  // ---------------------------------------------------------------- 字型檔處理

  const u16 = (v, o) => v.getUint16(o);
  const u32 = (v, o) => v.getUint32(o);
  const tag = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));

  function tables(view, at) {
    const out = {};
    const n = u16(view, at + 4);
    for (let i = 0; i < n; i++) {
      const r = at + 12 + i * 16;
      out[tag(view, r)] = { sum: u32(view, r + 4), off: u32(view, r + 8), len: u32(view, r + 12) };
    }
    return out;
  }

  // 字型名稱表裡同一個名字常有好幾種語言，優先拿繁中（台灣、香港、澳門），再來簡中、英文
  const LANG_RANK = [0x0404, 0x0C04, 0x1404, 0x0804, 0x1004, 0x0409];
  function nameOf(view, t, id) {
    const name = t.name;
    if (!name) return '';
    const count = u16(view, name.off + 2), strings = name.off + u16(view, name.off + 4);
    let best = '', bestRank = Infinity, mac = '';
    for (let i = 0; i < count; i++) {
      const r = name.off + 6 + i * 12;
      const platform = u16(view, r), lang = u16(view, r + 4), nameId = u16(view, r + 6);
      if (nameId !== id) continue;
      const len = u16(view, r + 8), off = strings + u16(view, r + 10);
      if (platform === 3 || platform === 0) {
        const at = LANG_RANK.indexOf(lang);
        const rank = at < 0 ? LANG_RANK.length : at;
        if (rank >= bestRank) continue;
        let s = '';
        for (let k = 0; k < len; k += 2) s += String.fromCharCode(u16(view, off + k));
        best = s; bestRank = rank;
      } else if (platform === 1 && !mac) {
        for (let k = 0; k < len; k++) mac += String.fromCharCode(view.getUint8(off + k));
      }
    }
    return best || mac;
  }

  // 瀏覽器列出的本機字型只有英文名，中文字型看不出是哪一支。常見的對回中文名稱，
  // 清單上顯示中文、也能用中文搜尋；選定之後改用字型檔裡的繁中名稱
  const LOCAL_NAME = {
    'DFKai-SB': '標楷體', 'PMingLiU': '新細明體', 'MingLiU': '細明體',
    'PMingLiU-ExtB': '新細明體-ExtB', 'MingLiU-ExtB': '細明體-ExtB',
    'MingLiU_HKSCS': '細明體_HKSCS', 'MingLiU_HKSCS-ExtB': '細明體_HKSCS-ExtB',
    'Microsoft JhengHei': '微軟正黑體', 'Microsoft JhengHei UI': '微軟正黑體 UI',
    'Microsoft JhengHei Light': '微軟正黑體 Light',
    'Microsoft YaHei': '微軟雅黑體', 'Microsoft YaHei UI': '微軟雅黑體 UI',
    'SimSun': '宋體', 'NSimSun': '新宋體', 'SimSun-ExtB': '宋體-ExtB', 'SimHei': '黑體',
    'KaiTi': '楷體', 'FangSong': '仿宋', 'DengXian': '等線',
    'Noto Sans TC': '思源黑體', 'Noto Serif TC': '思源宋體',
    'Source Han Sans TC': '思源黑體', 'Source Han Serif TC': '思源宋體',
    'TW-Kai': '全字庫正楷體', 'TW-Sung': '全字庫正宋體',
  };
  const shown = f => LOCAL_NAME[f.family] || f.family;

  // TTC（一個檔案裡好幾支字型，例如細明體、微軟正黑體）拆出其中一支，變成一般的 TTF
  function extract(buf, at) {
    const view = new DataView(buf);
    const t = tables(view, at);
    const names = Object.keys(t).sort();
    const head = 12 + names.length * 16;
    let size = head;
    names.forEach(n => { size += (t[n].len + 3) & ~3; });
    const out = new Uint8Array(size);
    const ov = new DataView(out.buffer);
    ov.setUint32(0, u32(view, at));
    ov.setUint16(4, names.length);
    let pow = 1, log = 0;
    while (pow * 2 <= names.length) { pow *= 2; log++; }
    ov.setUint16(6, pow * 16); ov.setUint16(8, log); ov.setUint16(10, names.length * 16 - pow * 16);
    let pos = head;
    names.forEach((n, i) => {
      const r = 12 + i * 16;
      for (let k = 0; k < 4; k++) ov.setUint8(r + k, n.charCodeAt(k));
      ov.setUint32(r + 4, t[n].sum); ov.setUint32(r + 8, pos); ov.setUint32(r + 12, t[n].len);
      out.set(new Uint8Array(buf, t[n].off, t[n].len), pos);
      pos += (t[n].len + 3) & ~3;
    });
    return out.buffer;
  }

  // 拿到字型檔的位元組 → { data（單一字型的 TTF/OTF）, family, ps }
  function readFont(buf, wantPs) {
    const view = new DataView(buf);
    let starts = [0];
    if (tag(view, 0) === 'ttcf') {
      const n = u32(view, 8);
      starts = Array.from({ length: n }, (_, i) => u32(view, 12 + i * 4));
    }
    const faces = starts.map(at => {
      const t = tables(view, at);
      return { at, t, ps: nameOf(view, t, 6), family: nameOf(view, t, 1), fsType: t['OS/2'] ? u16(view, t['OS/2'].off + 8) : 0 };
    });
    const face = faces.find(f => wantPs && f.ps === wantPs) || faces[0];
    if (!face.t.cmap || !(face.t.glyf || face.t['CFF '])) throw new Error('看不懂這個字型檔');
    // OS/2 fsType 的「限制授權」：字型廠不允許嵌入文件，硬嵌會違反授權
    if ((face.fsType & 0x000F) === 0x0002) throw new Error(`「${face.family}」的授權不允許嵌入 PDF`);
    const data = starts.length > 1 ? extract(buf, face.at) : buf;
    return { data, family: face.family, ps: face.ps };
  }

  // ---------------------------------------------------------------- 套用字型

  const fonts = { kai: null, latin: null };       // { family, ps }
  const faces = { kai: null, latin: null };       // 畫面上用的 FontFace
  const CSS_NAME = { kai: 'TWKai', latin: 'PdfsignLatin' };   // 原版 --kai 變數裡的名字

  async function apply(slot, font) {
    let face = null;
    if (font) {
      const opts = slot === 'latin' ? { unicodeRange: 'U+20-24F' } : {};
      // 畫面跟 PDF 用同一份字型，字寬才會一模一樣。先拿位元組直接給瀏覽器；
      // 細明體這類很大的舊字型瀏覽器不收（Invalid font data），已安裝的就改用名字指過去，
      // 一樣是同一個字型檔
      try {
        face = await new FontFace(CSS_NAME[slot], font.data.slice(0), opts).load();
      } catch (err) {
        if (!font.local) throw err;
        const src = font.local.filter(Boolean).map(n => `local("${n.replace(/"/g, '')}")`).join(', ');
        face = await new FontFace(CSS_NAME[slot], src, opts).load();
      }
    }
    // PDF 引擎也收得下才換，換不了就維持原本的字型
    await call('setFont', slot, font ? font.data : null, font ? font.ps || font.family : null,
               font ? font.family : null);
    if (faces[slot]) document.fonts.delete(faces[slot]);
    faces[slot] = face;
    if (face) document.fonts.add(face);
    fonts[slot] = font ? { family: font.family, ps: font.ps } : null;
    try {
      const saved = JSON.parse(localStorage.getItem('pdfsign.fonts') || '{}');
      saved[slot] = fonts[slot];
      localStorage.setItem('pdfsign.fonts', JSON.stringify(saved));
    } catch {}
    paintBar();
    if (typeof drawMarks === 'function') drawMarks();
  }

  async function fromLocal(slot, fd) {
    const buf = await (await fd.blob()).arrayBuffer();
    const font = readFont(buf, fd.postscriptName);
    // 字型檔裡有繁中名稱就用它，否則用清單上顯示的名字
    if (!/[\u3400-\u9fff]/.test(font.family)) font.family = shown(fd);
    font.local = [fd.postscriptName, fd.fullName];
    await apply(slot, font);
  }

  async function fromFile(slot, file) {
    await apply(slot, readFont(await file.arrayBuffer()));
  }

  // 上次選的字型：這個網站已經被允許讀本機字型的話，開頁面就自動套上
  async function restore() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem('pdfsign.fonts') || '{}'); } catch { return; }
    if (!saved.kai && !saved.latin) return;
    if (!('queryLocalFonts' in window)) return;
    try {
      const st = await navigator.permissions.query({ name: 'local-fonts' });
      if (st.state !== 'granted') return;
      const list = await queryLocalFonts();
      for (const slot of ['kai', 'latin']) {
        const want = saved[slot];
        const fd = want && list.find(f => f.postscriptName === want.ps);
        if (fd) await fromLocal(slot, fd).catch(() => {});
      }
    } catch {}
  }

  // ---------------------------------------------------------------- 介面

  const css = `
.font-row { display:flex; align-items:center; gap:.6rem; margin-bottom:.55rem; }
.font-row > span { flex:0 0 4.5rem; font-size:.82rem; color:var(--ink-soft); }
.font-row button { flex:1; text-align:left; font-size:.9rem; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.font-row button.missing { border-color: var(--seal); color: var(--seal); }
.intro-note { margin-top:.4rem; font-size:.8rem; color:var(--ink-faint); }
.intro-note .warn { color: var(--seal); }
#settingsExtra .hint { margin:.3rem 0 .6rem; font-size:.78rem; color:var(--ink-faint); }
.ff-rules textarea { width:100%; box-sizing:border-box; padding:.5rem .6rem; border:1px solid var(--line);
                     border-radius:3px; font:.76rem/1.55 ui-monospace, Consolas, "Cascadia Mono", monospace;
                     tab-size:2; resize:vertical; white-space:pre; overflow:auto; }
.ff-rules-foot { display:flex; align-items:center; justify-content:space-between; gap:.75rem;
                 margin:0 0 .45rem; font-size:.8rem; }
.ff-rules-acts { display:flex; gap:.4rem; flex-shrink:0; }
.ff-rules-foot span { color:var(--ink-soft); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.ff-rules-foot span.bad { color:var(--seal); }
.ff-rules-foot button { flex-shrink:0; font-size:.8rem; padding:.2rem .6rem; }
dialog.fp { border:1px solid var(--line); border-radius:6px; padding:0; width:min(560px, 92vw);
            max-height:80vh; box-shadow:0 10px 40px rgba(0,0,0,.2); }
dialog.fp::backdrop { background: rgba(0,0,0,.25); }
.fp-head { padding:1rem 1.25rem .6rem; border-bottom:1px solid var(--line); }
.fp-head h2 { margin:0 0 .6rem; font-size:1rem; }
.fp-tools { display:flex; gap:.5rem; }
.fp-tools input { flex:1; padding:.4rem .6rem; border:1px solid var(--line); border-radius:3px; }
.fp-list { overflow:auto; max-height:52vh; }
.fp-list button { display:flex; width:100%; border:0; border-bottom:1px solid var(--line); border-radius:0;
                  text-align:left; padding:.55rem 1.25rem; gap:1rem; align-items:baseline; background:none; }
.fp-list button:hover { background:#F5F6F4; }
.fp-list button.on { background: var(--seal-wash); }
.fp-name { flex:0 0 13rem; font-size:.85rem; color:var(--ink-soft); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.fp-sample { font-size:1.25rem; white-space:nowrap; overflow:hidden; }
.fp-msg { padding:1.5rem 1.25rem; color:var(--ink-soft); font-size:.9rem; }
.fp-ask { padding:1.4rem 1.4rem 1.6rem; font-size:.92rem; line-height:1.7; }
.fp-ask h3 { margin:0 0 .5rem; font-size:1rem; }
.fp-ask p { margin:0; color:var(--ink-soft); }
.fp-group { padding:.45rem 1.25rem .3rem; font-size:.75rem; color:var(--ink-faint); background:#FAFAF9;
            border-bottom:1px solid var(--line); position:sticky; top:0; }
.fp-foot { padding:.7rem 1.25rem; border-top:1px solid var(--line); display:flex; justify-content:space-between; gap:.5rem; }
`;

  // 預覽文字用使用者自己在設定裡填的姓名和日期格式（設定還開著就用尚未儲存的那份）
  function sampleText() {
    const set = (typeof draft !== 'undefined' && draft) || state.settings;
    const date = formatDate(set.sign.dateFormat);
    return mode === 'kai' ? `${set.sign.name || '姓名'} ${date}` : `${date} AaBb 0123`;
  }
  const LABEL = { kai: '中文字型', latin: '英數字型' };
  let dialog, listBox, search, msg, mode = 'kai', all = null;

  function paintBar() {
    document.querySelectorAll('[data-font-slot]').forEach(b => {
      const slot = b.dataset.fontSlot;
      const f = fonts[slot];
      b.textContent = f ? f.family : slot === 'latin' ? '同中文字型' : '未選擇';
      b.classList.toggle('missing', slot === 'kai' && !f);
    });
    const warn = document.querySelector('.intro-note .warn');
    if (warn) warn.hidden = !!fonts.kai;
  }

  function setup() {
    const style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    // 字型放進「預設值」設定裡，跟姓名、日期格式在一起
    const box = document.createElement('fieldset');
    box.innerHTML = `<legend>字型</legend>
      <div class="font-row"><span>中文字型</span><button type="button" data-font-slot="kai"></button></div>
      <div class="font-row"><span>英數字型</span><button type="button" data-font-slot="latin"></button></div>
      <p class="hint">只會列出這台電腦已安裝的字型</p>`;
    document.querySelector('#settingsExtra').appendChild(box);
    setupRules();

    // 起始畫面：說明檔案不會上傳；還沒選字型時提醒一下
    const note = document.createElement('div');
    note.className = 'intro-note';
    note.innerHTML = `檔案只在你的瀏覽器裡處理，不會上傳
      <div class="warn" hidden>還沒選字型：請到「預設值設定」選擇</div>`;
    document.querySelector('.intro-settings').after(note);

    document.addEventListener('click', e => {
      const b = e.target.closest('[data-font-slot]');
      if (b) openPicker(b.dataset.fontSlot);
    });

    dialog = document.createElement('dialog');
    dialog.className = 'fp';
    dialog.innerHTML = `
      <div class="fp-head"><h2></h2>
        <div class="fp-tools"><input type="search" placeholder="搜尋字型名稱"></div></div>
      <div class="fp-list"></div>
      <div class="fp-foot">
        <span><button data-act="file">從字型檔選擇…</button>
              <button data-act="same" hidden>同中文字型</button></span>
        <button data-act="close">關閉</button></div>
      <input type="file" accept=".ttf,.otf,.ttc" hidden>`;
    document.body.appendChild(dialog);
    listBox = dialog.querySelector('.fp-list');
    search = dialog.querySelector('input[type=search]');
    msg = document.createElement('div');
    msg.className = 'fp-msg';
    search.oninput = paintList;
    const fileInput = dialog.querySelector('input[type=file]');
    fileInput.onchange = async () => {
      const f = fileInput.files[0];
      fileInput.value = '';
      if (!f) return;
      await choose(() => fromFile(mode, f));
    };
    dialog.addEventListener('click', async e => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'close') dialog.close();
      if (act === 'file') fileInput.click();
      if (act === 'same') await choose(() => apply('latin', null));
      const row = e.target.closest('[data-ps]');
      if (row) {
        const fd = all.find(f => f.postscriptName === row.dataset.ps);
        await choose(() => fromLocal(mode, fd));
      }
    });
    paintBar();
    restore();
  }

  // 設定裡的「填表規則」：跟其他設定一樣按「儲存」才生效，「取消」就丟掉
  function setupRules() {
    const box = document.createElement('fieldset');
    box.className = 'ff-rules';
    // 平常只顯示一行狀態，要改才展開（規則本身是給會寫 JSONC 的人看的）
    box.innerHTML = `<legend>填表規則</legend>
      <div class="ff-rules-foot"><span id="sFfState" aria-live="polite"></span>
        <span class="ff-rules-acts">
          <button type="button" id="sFfDefault" hidden>還原預設規則</button>
          <button type="button" id="sFfEdit" aria-expanded="false" aria-controls="sFfBody">編輯</button></span></div>
      <div id="sFfBody" hidden>
        <textarea id="sFfRules" rows="10" spellcheck="false" autocomplete="off" wrap="off"
                  aria-label="填表規則" aria-describedby="sFfState"></textarea>
        <p class="hint">寫法見規則最上面的說明</p></div>`;
    document.querySelector('#settingsExtra').appendChild(box);
    const ta = box.querySelector('textarea');
    const stateEl = box.querySelector('#sFfState');
    const resetBtn = box.querySelector('#sFfDefault');
    const editBtn = box.querySelector('#sFfEdit');
    const body = box.querySelector('#sFfBody');
    const expand = on => {
      body.hidden = !on;
      editBtn.setAttribute('aria-expanded', String(on));
      editBtn.textContent = on ? '收起' : '編輯';
    };
    editBtn.onclick = () => {
      const on = body.hidden;
      expand(on);
      if (on) ta.focus({ preventScroll: true });
    };
    let timer = 0, seq = 0;
    let opened = null;      // 打開設定時的那份規則，跟它不一樣才算有改
    const dirty = () => opened !== null && ta.value !== opened;
    const refreshSave = () => { if (typeof updateSaveButton === 'function') updateSaveButton(); };
    if (typeof SETTINGS_DIRTY !== 'undefined') SETTINGS_DIRTY.push(dirty);

    async function check() {
      resetBtn.hidden = ta.value === defaultRules;
      refreshSave();
      const mine = ++seq;
      let r;
      try { r = await call('formfillCheck', ta.value, '規則'); } catch { return; }
      if (mine !== seq) return;
      const bad = r.problems.length > 0;
      stateEl.classList.toggle('bad', bad);
      stateEl.textContent = bad
        ? r.problems[0] + (r.problems.length > 1 ? `（等 ${r.problems.length} 項）` : '')
        : `${r.rules.length} 條規則：${r.rules.join('、')}`;
      stateEl.title = r.problems.join('\n');
    }
    const later = () => { clearTimeout(timer); timer = setTimeout(check, 250); };
    ta.addEventListener('input', later);
    // Tab 鍵插入空白，不要跳到下一個欄位
    ta.addEventListener('keydown', e => {
      if (e.key !== 'Tab' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      ta.setRangeText('  ', ta.selectionStart, ta.selectionEnd, 'end');
      later();
    });
    const toDefault = async () => {
      await defaultRulesReady;
      ta.value = defaultRules ?? '';
      check();
    };
    resetBtn.onclick = toDefault;
    document.querySelector('#sReset').addEventListener('click', toDefault);

    // 設定視窗每次打開都從存著的那份開始
    const dlg = document.querySelector('#settings');
    new MutationObserver(async () => {
      if (!dlg.open) return;
      ta.value = opened = (await rulesNow()).text ?? '';
      ta.scrollTop = 0;
      expand(false);
      check();
    }).observe(dlg, { attributes: true, attributeFilter: ['open'] });

    dlg.addEventListener('close', () => {
      const changed = dirty();
      opened = null;
      if (dlg.returnValue !== 'save' || !changed) return;
      const before = savedRules();
      try {
        // 跟預設一樣就不另外存，之後網站更新預設規則時才會跟著更新
        if (ta.value === defaultRules) localStorage.removeItem(RULES_KEY);
        else localStorage.setItem(RULES_KEY, ta.value);
      } catch {}
      if (savedRules() !== before) document.dispatchEvent(new CustomEvent('pdfsign:formfill-rules'));
    });
  }

  async function choose(fn) {
    listBox.style.opacity = .5;
    try {
      await fn();
      dialog.close();
    } catch (err) {
      toastMsg(err.message || '這個字型不能用');
    } finally {
      listBox.style.opacity = '';
    }
  }

  function toastMsg(text) {
    if (typeof toast === 'function') toast(text); else alert(text);
  }

  async function openPicker(slot) {
    mode = slot;
    dialog.querySelector('h2').textContent = '選擇' + LABEL[slot];
    dialog.querySelector('[data-act=same]').hidden = slot !== 'latin';
    search.value = '';
    if (!dialog.open) dialog.showModal();
    if (all) return paintList();
    if (!('queryLocalFonts' in window)) {
      msg.textContent = '這個瀏覽器不能列出本機字型（Chrome、Edge 才可以）。請按「從字型檔選擇…」，例如 C:\\Windows\\Fonts\\kaiu.ttf。';
      listBox.replaceChildren(msg);
      return;
    }
    let st = 'prompt';
    try { st = (await navigator.permissions.query({ name: 'local-fonts' })).state; } catch {}
    if (st === 'denied') return showDenied();
    // 還沒允許過：瀏覽器的詢問跳出來的同時，清單這裡告訴他要按什麼。
    // 不能等倒數或再按一個鈕才問：讀取字型必須緊接在使用者的點擊之後（Chrome 約 5 秒內）
    if (st !== 'granted') {
      const ask = document.createElement('div');
      ask.className = 'fp-ask';
      ask.innerHTML = '<h3>請按瀏覽器詢問中的「允許」</h3><p>才能列出這台電腦的字型</p>';
      listBox.replaceChildren(ask);
    }
    listFonts(st !== 'granted');
  }

  async function listFonts(asking) {
    if (!asking) {
      msg.textContent = '讀取本機字型中…';
      listBox.replaceChildren(msg);
    }
    try {
      all = (await queryLocalFonts()).filter(f => /regular|normal|^w3$|^medium$|^book$|^roman$/i.test(f.style) || f.style === '');
      // 同一個字型家族只留一筆（Regular 優先）
      const seen = new Map();
      all.forEach(f => { if (!seen.has(f.family) || /regular/i.test(f.style)) seen.set(f.family, f); });
      all = [...seen.values()].sort((a, b) => shown(a).localeCompare(shown(b), 'zh-Hant'));
      paintList();
    } catch {
      all = null;
      showDenied();
    }
  }

  function showDenied() {
    msg.innerHTML = '';
    msg.append('沒有取得讀取字型的權限。可以按網址列左邊的圖示，把「字型」改成允許後重新整理；或按下方「從字型檔選擇…」。');
    listBox.replaceChildren(msg);
  }

  // 常用的排在最上面。認 PostScript 名稱：家族名稱會隨系統語言變（標楷體／DFKai-SB）
  const PINNED = [/^DFKaiShu-SB/i, /^TimesNewRoman(PS)?(MT)?$/i, /^Arial(MT)?$/i];
  const pinRank = f => {
    const i = PINNED.findIndex(re => re.test(f.postscriptName));
    return i < 0 ? PINNED.length : i;
  };

  function paintList() {
    if (!all) return;
    const q = search.value.trim().toLowerCase();
    const cur = fonts[mode]?.ps;
    const hits = all
      .filter(f => !q || [f.family, f.fullName, shown(f)].some(n => n.toLowerCase().includes(q)));
    const pinned = hits.filter(f => pinRank(f) < PINNED.length).sort((a, b) => pinRank(a) - pinRank(b));
    const rest = hits.filter(f => pinRank(f) === PINNED.length);
    const group = text => {
      const g = document.createElement('div');
      g.className = 'fp-group';
      g.textContent = text;
      return g;
    };
    const sample = sampleText();
    const row = f => {
      const b = document.createElement('button');
      b.dataset.ps = f.postscriptName;
      if (f.postscriptName === cur) b.className = 'on';
      const n = document.createElement('span'); n.className = 'fp-name';
      n.textContent = shown(f) === f.family ? f.family : `${shown(f)}（${f.family}）`;
      n.title = f.family;
      const s = document.createElement('span'); s.className = 'fp-sample'; s.textContent = sample;
      // 預覽直接用系統字型的名字，不用先讀檔
      s.style.fontFamily = `"${f.family.replace(/"/g, '')}", "${f.postscriptName}", serif`;
      b.append(n, s);
      return b;
    };
    const rows = [];
    if (pinned.length) rows.push(group('常用'), ...pinned.map(row));
    if (rest.length) {
      if (pinned.length) rows.push(group('全部字型'));
      rows.push(...rest.slice(0, 400).map(row));
    }
    if (!rows.length) { msg.textContent = '找不到符合的字型'; rows.push(msg); }
    listBox.replaceChildren(...rows);
  }

  window.STATIC = { upload, page, loadFont };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', setup);
  else setup();
})();
