// Bar-by-bar review of a typeset notation sheet. Answers are kept in this browser and sent to the owner on request.
const WORKER = 'https://intake.sinhala-music.workers.dev/fix';
const SIN = { S: 'ස', R: 'රි', G: 'ග', M: 'ම', P: 'ප', D: 'ධ', N: 'නි' };
const $ = (s) => document.querySelector(s);
let DATA = [], SHEET = 'song1', st = {}, i = 0;
try { st = JSON.parse(localStorage.getItem('nc.state') || '{}'); } catch { /* private window */ }
const save = () => { try { localStorage.setItem('nc.state', JSON.stringify(st)); } catch { /* ignore */ } };
const norm = (t) => [...t].map((c) => (/[A-Za-z]/.test(c) && SIN[c.toUpperCase()]) || c).join('');

// Marks written after a note: ^ dot above (high octave), . dot below (low octave), ' tick above (sharp Ma), _ line under the note (flat)
const MARKS = /[_^.']/g;
const ORDER = ['^', '.', "'", '_'];
const isNote = (t) => t !== '(' && t !== ')';
const tokensOf = (text) => text.trim().split(/\s+/).filter(Boolean);
// Brackets and notes may be typed without spaces: ( R^S^) is read as ( R^ S^ ).
// A new note starts after a ^ _ or ' mark (R^S^ is R^ and S^); a note keeps the + and the marks that follow it (D+_ is one note).
const tokenize = (text) => tokensOf(text.replace(/[()]/g, ' $& ').replace(/([_^'])(?=[^\s_^.'+])/g, '$1 '));
// Splits a written note into its letter and its marks. Sinhala: every mark is taken off. English: only the marks at the end (R.R._ keeps its inner dot).
const splitSin = (g) => [g.replace(MARKS, ''), (g.match(MARKS) || []).join('')];
const splitLat = (g) => { const m = g.match(/[_^.']*$/)[0]; return [g.slice(0, g.length - m.length), m]; };
function withMark(split, g, m, on) {
  const [base, marks] = split(g); const ms = new Set(marks);
  if (on) { ms.add(m); if (m === '^') ms.delete('.'); if (m === '.') ms.delete('^'); } else ms.delete(m);
  return base + ORDER.filter((x) => ms.has(x)).join('');
}
function dropBrackets(toks, from, to) { // remove brackets that surround or sit inside the range
  const pairs = []; const stk = [];
  toks.forEach((t, k) => { if (t === '(') stk.push(k); else if (t === ')') { const o = stk.pop(); if (o !== undefined) pairs.push([o, k]); } });
  const kill = new Set();
  for (const [o, c] of pairs) if (!(c < from || o > to)) { kill.add(o); kill.add(c); }
  return toks.filter((_, k) => !kill.has(k));
}
// One editing area: the row of tappable notes, the buttons that put marks on the tapped notes, the text box and the keys.
// Used twice: for the music notes (Sinhala letters) and for the English letters. cfg holds the element ids and how this one reads its text.
function editor(cfg) {
  const E = { sel: new Set() };
  const box = () => $(cfg.input);
  const toks = () => cfg.tokenize(cfg.norm ? cfg.norm(box().value) : box().value);
  E.canon = (text) => cfg.tokenize(cfg.norm ? cfg.norm(text) : text).join(' ');
  E.draw = () => {
    const wrap = $(cfg.cells); wrap.replaceChildren();
    const t = toks();
    E.sel = new Set([...E.sel].filter((k) => k < t.length && isNote(t[k])));
    const stack = []; let cur = wrap;
    t.forEach((g, k) => {
      if (g === '(') { const w = document.createElement('span'); w.className = 'slur'; cur.append(w); stack.push(cur); cur = w; return; }
      if (g === ')') { cur = stack.pop() || wrap; return; }
      const [base, marks] = cfg.split(g);
      const s = document.createElement('button'); s.type = 'button';
      s.className = 'cell' + (/^[+—\-‡]+$/.test(g) ? ' mark' : '') + (marks.includes('_') ? ' u' : '') + (marks.includes('^') ? ' up' : '') + (marks.includes('.') ? ' dn' : '') + (marks.includes("'") ? ' tk' : '') + (E.sel.has(k) ? ' sel' : '');
      s.textContent = base;
      s.setAttribute('aria-pressed', String(E.sel.has(k)));
      s.setAttribute('aria-label', `Note ${base}. Tap to select it`);
      s.addEventListener('click', () => { E.sel.has(k) ? E.sel.delete(k) : E.sel.add(k); E.draw(); });
      cur.append(s);
    });
    const n = E.sel.size;
    for (const id of cfg.buttons) $(id).disabled = n === 0;
    $(cfg.hint).textContent = n ? `${n} note${n === 1 ? '' : 's'} selected` : 'Tap the notes above that need a line, a tick, a dot or a bracket';
  };
  E.set = (text) => { E.sel = new Set(); box().value = text; E.draw(); };
  E.setTokens = (t) => { box().value = t.join(' '); E.draw(); };
  E.input = () => { E.sel = new Set(); E.draw(); };
  E.bracket = () => {
    let t = toks();
    const ks = [...E.sel].sort((a, b) => a - b); if (!ks.length) return;
    const all = t.map((x, k) => [x, k]).filter(([x]) => isNote(x));
    const first = all.findIndex(([, k]) => k === ks[0]), last = all.findIndex(([, k]) => k === ks.at(-1));
    t = dropBrackets(t, ks[0], ks.at(-1));
    const idx = []; t.forEach((x, k) => { if (isNote(x)) idx.push(k); });
    const a = idx[first], b = idx[last];
    t.splice(b + 1, 0, ')'); t.splice(a, 0, '(');
    E.sel = new Set(); E.setTokens(t);
  };
  E.mark = (m) => {
    const t = toks(); const ks = [...E.sel]; const allOn = ks.every((k) => cfg.split(t[k])[1].includes(m));
    for (const k of ks) t[k] = withMark(cfg.split, t[k], m, !allOn);
    E.setTokens(t);
  };
  E.clear = () => {
    let t = toks(); const ks = [...E.sel].sort((a, b) => a - b); if (!ks.length) return;
    for (const k of ks) t[k] = cfg.split(t[k])[0];
    t = dropBrackets(t, ks[0], ks.at(-1));
    E.sel = new Set(); E.setTokens(t);
  };
  E.keys = (keys, undoText) => {
    const pal = $(cfg.pal);
    for (const [k, n] of keys) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'k' + (cfg.latin ? ' en' : ''); b.setAttribute('aria-label', n); b.textContent = k === ' ' ? 'space' : k;
      b.addEventListener('click', () => {
        const el = box(), a = el.selectionStart ?? el.value.length, z = el.selectionEnd ?? a;
        el.value = el.value.slice(0, a) + k + el.value.slice(z); el.focus(); el.setSelectionRange(a + k.length, a + k.length); E.input();
      });
      pal.append(b);
    }
    const back = document.createElement('button'); back.type = 'button'; back.textContent = '⌫'; back.setAttribute('aria-label', 'Delete the last letter');
    back.onclick = () => { const el = box(), a = el.selectionStart ?? el.value.length; if (a > 0) { el.value = el.value.slice(0, a - 1) + el.value.slice(el.selectionEnd ?? a); el.setSelectionRange(a - 1, a - 1); E.input(); el.focus(); } };
    const undo = document.createElement('button'); undo.type = 'button'; undo.textContent = 'Undo my edit';
    undo.onclick = () => E.set(undoText());
    pal.append(back, undo);
  };
  E.wire = () => {
    box().addEventListener('input', E.input);
    $(cfg.buttons[0]).onclick = E.bracket;
    $(cfg.buttons[1]).onclick = () => E.mark('_'); $(cfg.buttons[2]).onclick = () => E.mark("'");
    $(cfg.buttons[3]).onclick = () => E.mark('^'); $(cfg.buttons[4]).onclick = () => E.mark('.');
    $(cfg.buttons[5]).onclick = E.clear;
  };
  return E;
}
// buttons: [bracket, line under, tick above, dot above, dot below, remove]
const MUS = editor({ input: '#in', cells: '#cells', hint: '#selhint', pal: '#pal', buttons: ['#brk', '#bar', '#tick', '#hi', '#lo', '#clr'], split: splitSin, tokenize, norm });
const LAT = editor({ input: '#lat', cells: '#latin', hint: '#lselhint', pal: '#lpal', buttons: ['#lbrk', '#lbar', '#ltick', '#lhi', '#llo', '#lclr'], split: splitLat, tokenize, latin: true });
function show(n) {
  i = Math.max(0, Math.min(DATA.length - 1, n));
  const d = DATA[i], s = st[d.id] || {};
  $('#where').replaceChildren();
  const b = document.createElement('b'); b.textContent = d.where || '';
  $('#where').append(b, ` · ${d.label ? d.label + ' · ' : ''}bar ${d.bar}${d.chords ? ' · chord ' + d.chords : ''}`);
  $('#img').src = d.img;
  const cur = s.fix != null ? s.fix : d.text;
  $('#rl').textContent = d.todo ? 'TYPE THE SINHALA LETTERS WRITTEN IN THIS BAR' : d.mine ? 'READ BY THE OWNER' : 'MY READING (ORANGE = GUESS)';
  $('#ok').disabled = !!d.todo;
  $('#cells').classList.toggle('mine', !!d.mine);
  MUS.set(cur);
  LAT.set(s.latin != null ? s.latin : (d.latin || ''));
  $('#note').value = s.note || '';
  $('#count').textContent = `${i + 1} of ${DATA.length}`;
  $('#st').textContent = s.status ? { ok: 'Marked: looks right', fix: 'Marked: fixed', skip: 'Marked: cannot tell' }[s.status] : 'Not checked yet';
  draw();
}
function draw() {
  const done = DATA.filter((d) => st[d.id]?.status).length;
  $('#fill').style.width = `${(100 * done) / DATA.length}%`; $('#prog').textContent = `${done} of ${DATA.length} checked`;
  const c = $('#chips'); c.replaceChildren();
  DATA.forEach((d, k) => {
    const b = document.createElement('button');
    b.className = 'chip ' + (st[d.id]?.status || '') + (k === i ? ' cur' : '');
    b.textContent = d.id.replace('R', '').replace('.B', ' · '); b.title = d.id; b.onclick = () => show(k); c.append(b);
  });
}
function mark(status) {
  const d = DATA[i], v = MUS.canon($('#in').value);
  const lt = LAT.canon($('#lat').value), was = LAT.canon(d.latin || '');
  // only the English letters changed: the notes are right as they were
  if (status === 'fix' && !d.todo && v === MUS.canon(d.text) && lt !== was) status = 'ok';
  st[d.id] = { status, fix: status === 'fix' ? v : undefined, latin: lt !== was ? lt : undefined, note: $('#note').value.trim() }; save();
  show(i < DATA.length - 1 ? i + 1 : i);
}
function palette() {
  const tail = [['+', 'plus'], ['—', 'dash'], ['^', 'dot above (high octave)'], ['.', 'dot below (low octave)'], ["'", 'tick above (sharp Ma)'], ['_', 'line under the note (flat)'], ['(', 'start of a bracket under the notes'], [')', 'end of the bracket'], [' ', 'space']];
  MUS.keys([['ස', 'sa'], ['රි', 'ri'], ['ග', 'ga'], ['ම', 'ma'], ['ප', 'pa'], ['ධ', 'dha'], ['නි', 'ni'], ...tail], () => DATA[i].text);
  LAT.keys([...'SRGMPDN'].map((c) => [c, c]).concat(tail), () => DATA[i].latin || '');
}
async function send() {
  const answers = DATA.filter((d) => st[d.id]?.status).map((d) => ({ id: d.id, status: st[d.id].status, fix: st[d.id].fix || '', note: st[d.id].note || '', ...(st[d.id].latin != null ? { latin: st[d.id].latin } : {}) }));
  const msg = $('#sent');
  if (!answers.length) { msg.textContent = 'Check at least one bar first.'; return; }
  $('#send').disabled = true; msg.textContent = 'Sending…';
  try {
    const r = await fetch(WORKER, { method: 'POST', body: JSON.stringify({ sheet: SHEET, who: $('#who').value.trim(), answers }) });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Could not send (${r.status}).`);
    msg.textContent = `Sent ${answers.length} bar${answers.length === 1 ? '' : 's'}. Thank you!`;
    try { localStorage.setItem('nc.who', $('#who').value.trim()); } catch { /* ignore */ }
  } catch (e) { msg.textContent = (e && e.message) || 'Could not send. Please check your internet and try again.'; } finally { $('#send').disabled = false; }
}
(async () => {
  palette();
  try { $('#who').value = localStorage.getItem('nc.who') || ''; } catch { /* ignore */ }
  try {
    const d = await (await fetch('data.json')).json();
    DATA = d.bars; SHEET = d.sheet;
  } catch { $('#loading').textContent = 'Could not load the page. Please reload.'; return; }
  $('#loading').hidden = true; $('#card').hidden = false;
  MUS.wire(); LAT.wire();
  $('#ok').onclick = () => mark('ok'); $('#fix').onclick = () => mark('fix'); $('#skip').onclick = () => mark('skip');
  $('#prev').onclick = () => show(i - 1); $('#next').onclick = () => show(i + 1); $('#send').onclick = send;
  document.addEventListener('keydown', (e) => { if (e.target.matches('input,textarea')) return; if (e.key === 'ArrowRight') show(i + 1); if (e.key === 'ArrowLeft') show(i - 1); });
  const want = decodeURIComponent(location.hash.slice(1));
  const first = want === 'todo' ? DATA.findIndex((d) => d.todo && !st[d.id]?.status) : DATA.findIndex((d) => d.id === want);
  show(Math.max(0, first));
})();
