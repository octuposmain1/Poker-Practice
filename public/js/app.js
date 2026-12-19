/* App core: settings, storage, the table, hand flow, grading panel and the AI coach.
   views.js loads after this file and shares its top-level scope: lobby, run bar, results, history, replay, leaks. */
'use strict';
const PT = window.PT, BB = 100;
const $ = s => document.querySelector(s), $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fb = c => { const x = c / BB; return Math.abs(x - Math.round(x)) < 0.05 ? String(Math.round(x)) : x.toFixed(1); };
const f1 = x => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(1);
const sgn = x => (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(2);
const pc = x => Math.round(x * 100) + '%';
/* Display units (ADR-009, S.unit): the hand on screen's scale; fu/fub show engine chips, ux converts "12.5bb" text */
const unitCtx = (g, rec) => {
  g = g || G; rec = rec || (play && play.rec) || null;
  const cash = g ? g.cfg.format === 'cash' : rec ? rec.fmt === 'cash' : true;
  // a pool's cash stakes (pools.js): the run being played, or the saved hand's run; custom runs and spots: $1/$2
  const run = play && play.kind === 'run' ? play.run : rec && rec.run ? RUNS.list.find(r => r.id === rec.run) : null;
  return { unit: S.unit === 'chips' ? 'chips' : 'bb', cash, usd: PT.POOLS ? PT.POOLS.usdOf(run) : 2, bbc: (g && g.runCtx && g.runCtx.bbc) || (rec && rec.bbc) || null };
};
const fu = c => S.unit === 'chips' ? PT.ELO.money(c / BB, unitCtx()) : fb(c);
const fub = c => S.unit === 'chips' ? PT.ELO.money(c / BB, unitCtx()) : fb(c) + 'bb';
const ux = (t, ctx) => PT.ELO.units(t, ctx || unitCtx());
const SUITCH = ['♠', '♥', '♦', '♣'], SUITNM = ['spades', 'hearts', 'diamonds', 'clubs'];
const RK = ['2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K', 'A'];
const STREET = ['Preflop', 'Flop', 'Turn', 'River'];
const VLABEL = { best: 'Best line', inacc: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder' };
const VRANK = { best: 0, inacc: 1, mistake: 2, blunder: 3 };
const KIND = { random: 'Random spot', pick: 'Picked spot', natural: 'Full hand', cash: 'Cash session', sng: 'Sit & go', mtt: 'Tournament', drill: 'Drill', daily: 'Daily Cup' };
const DRILL = { exact: 'Play it again', newcards: 'Same spot, new cards', newboard: 'Same hand, new board' };
const cardTxt = c => PT.RANKS[c >> 2] + PT.SUITS[c & 3];
const txtCards = s => { const out = []; s = s || ''; for (let i = 0; i + 1 < s.length; i += 2) { const r = PT.RANKS.indexOf(s[i]), u = PT.SUITS.indexOf(s[i + 1]); if (r >= 0 && u >= 0) out.push(r * 4 + u); } return out; };
const when = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
let seen = new Set(), seenNext = null;
function cardHTML(c, key) {
  let nw = '';
  if (key && seenNext) { const k = key + ':' + c; seenNext.add(k); if (!seen.has(k)) nw = ' new'; }
  if (c == null || c < 0) return `<span class="card back${nw}" role="img" aria-label="Hidden card"></span>`;
  const r = c >> 2, s = c & 3;
  return `<span class="card s${s}${nw}" role="img" aria-label="${PT.RANK_NAME[r]} of ${SUITNM[s]}"><b>${RK[r]}</b><i>${SUITCH[s]}︎</i></span>`;
}
const miniCards = s => txtCards(s).map(c => cardHTML(c)).join('');
function load(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : Array.isArray(d) ? (Array.isArray(v) ? v : d) : Object.assign({}, d, v); } catch (e) { return d; } }
function store(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }

const S = load('pdt-settings', { fmt: 'cash', n: 6, depth: 100, stage: 'chip', opp: 'mix', level: 'intermediate', auto: true, speed: 'normal', autoNext: true, fourColor: true, hideTypes: false, evView: 'base', rvChart: 'dual', solveBadge: true, engine: 'dcfr', deep: true, rakePct: 0, rakeCap: 3, unit: 'bb' });
const applyLook = () => document.body.classList.toggle('four-color', !!S.fourColor);
applyLook();
const PICK = { sit: 'any', pos: 'any', stack: '', ante: true, hero: [], board: [], target: 'hero' };
/* tab: the selected tab. pane: what is on screen. play: what the table is doing
   ({kind:'spot'} | {kind:'run', run} | {kind:'drill', rec, type, k, back} | {kind:'replay', rec, step, back, show}). */
let tab = 'random', pane = 'play', G = null, H = null, play = null;
const SLOTS = {}, LIVE = {}, DREC = new WeakMap();
/* grades stay hidden in an exam-mode run, and in a drill of a hand from one that is still going (lockedRec: views.js) */
const exam = () => !!(play && ((play.kind === 'run' && play.run.cfg.exam) || (play.kind === 'drill' && typeof lockedRec === 'function' && lockedRec(play.rec))));
/* a rated run (cfg.rated) counts toward Elo: while one of its hands is being played no grade, decision chip or
   explanation shows (so a flop readout can't steer the turn); the hand review opens when the hand ends */
const ratedRun = () => !!(play && play.kind === 'run' && play.run.cfg.rated);
const hideLive = () => exam() || (ratedRun() && !!G && !G.over);
/* "Hide opponent styles": while a hand is being played, opponents' styles (badges, names, exploit notes, EV against
   the table) stay hidden; they show once the hand is over and in replays */
const typesHidden = () => !!(S.hideTypes && G && !G.over && play && play.kind !== 'replay');
const typeOf = t => PT.TYPES[t] || PT.TYPES.reg;

/* ---------- Game bar & settings ---------- */
function syncBar() {
  $('#fFmt').value = S.fmt; $('#fN').value = String(S.n); $('#fDepth').value = String(S.depth); $('#fStage').value = S.stage; $('#fOpp').value = S.opp;
  $('#wDepth').hidden = S.fmt !== 'cash'; $('#wStage').hidden = S.fmt === 'cash';
}
for (const [id, key, num] of [['#fFmt', 'fmt'], ['#fN', 'n', 1], ['#fDepth', 'depth', 1], ['#fStage', 'stage'], ['#fOpp', 'opp']]) {
  $(id).addEventListener('change', e => { S[key] = num ? +e.target.value : e.target.value; store('pdt-settings', S); syncBar(); fillPick(); if (play && play.kind === 'spot' && G) nextHand(); });
}
/* the rake setting for a cash hand or session: { pct (share), cap (big blinds) }, or null without rake */
const rakeCfg = () => +S.rakePct > 0 ? { pct: +S.rakePct / 100, cap: S.rakeCap == null ? 3 : +S.rakeCap } : null;
const delay = () => ({ instant: 0, fast: 280, normal: 650, slow: 1100 }[S.speed] ?? 650);
$('#bSettings').onclick = () => {
  if (!$('#setSheet').hidden) return; // already open: keep what is being edited
  $('#sLevel').value = S.level; $('#sSpeed').value = S.speed; $('#sAuto').checked = !!S.auto; $('#sNext').checked = !!S.autoNext; $('#sFour').checked = !!S.fourColor; $('#sHideT').checked = !!S.hideTypes;
  $('#sBadge').checked = S.solveBadge !== false; $('#sEngine').value = S.engine === 'fast' ? 'fast' : 'dcfr'; $('#sDeep').checked = S.deep !== false;
  $('#sUnit').value = S.unit === 'chips' ? 'chips' : 'bb'; $('#sRakePct').value = String(+S.rakePct || 0); $('#sRakeCap').value = String(S.rakeCap == null ? 3 : +S.rakeCap);
  const c = COACH.cfg();
  $('#sCoach').value = c.mode; $('#sProxy').value = c.proxyUrl; $('#sBase').value = c.baseUrl; $('#sModel').value = c.model; $('#sKey').value = COACH.key(); $('#sKeyP').checked = c.keyPersist;
  syncCoachFields(); paintRuntime(); paintAcct(true); openSheet('#setSheet'); markTabs(); $('#setSheet').scrollTop = 0;
};
$('#sDone').onclick = () => saveSettings();
$('#sCancel').onclick = () => { closeSheet('#setSheet'); markTabs(); }; // leave without saving
function saveSettings() { S.level = $('#sLevel').value; S.speed = $('#sSpeed').value; S.auto = $('#sAuto').checked; S.autoNext = $('#sNext').checked; S.fourColor = $('#sFour').checked; S.hideTypes = $('#sHideT').checked;
  S.solveBadge = $('#sBadge').checked; S.engine = $('#sEngine').value === 'fast' ? 'fast' : 'dcfr'; S.deep = $('#sDeep').checked;
  S.unit = $('#sUnit').value === 'chips' ? 'chips' : 'bb';
  const rp = +$('#sRakePct').value, rc = $('#sRakeCap').value.trim() === '' ? 3 : +$('#sRakeCap').value;
  S.rakePct = Number.isFinite(rp) ? Math.max(0, Math.min(10, rp)) : 0; S.rakeCap = Number.isFinite(rc) ? Math.max(0, Math.min(50, rc)) : 3;
  COACH.save({ mode: $('#sCoach').value, proxyUrl: $('#sProxy').value, baseUrl: $('#sBase').value, model: $('#sModel').value, keyPersist: $('#sKeyP').checked }, $('#sKey').value);
  coachSync();
  store('pdt-settings', S); applyLook(); closeSheet('#setSheet'); markTabs(); if (G && pane === 'play') render(); if (H) renderGrade(); if (['results', 'history', 'leaks', 'train'].includes(pane)) renderView(pane);
}
/* Show only the fields the chosen coach uses, with what it sends where */
function syncCoachFields() {
  const m = $('#sCoach').value, ai = m === 'openai' || m === 'auto', px = m === 'proxy' || m === 'auto';
  $('#wProxy').hidden = !px; $('#wBase').hidden = !ai; $('#wModel').hidden = !ai; $('#wKey').hidden = !ai; $('#wKeyP').hidden = !ai;
  const notes = {
    auto: 'Automatic uses Claude when this page is opened from its claude.ai link; otherwise the OpenAI-compatible API below when its URL and model are filled in, or a proxy URL you enter.',
    claude: 'Claude answers when this page is opened from its claude.ai link. Opened anywhere else, the coach stays off.',
    proxy: 'Your server receives the prompt and streams the answer back (see examples/coach-proxy.js). Keys stay on the server, and a proxy on this site needs no CORS setup.',
    openai: 'The browser calls this API directly, so it must allow requests from this page (CORS); local servers often need that turned on. The key is sent only to this API.',
    off: 'No coach: grades and EVs work the same without it.'
  };
  $('#sCoachNote').textContent = notes[m] || '';
}
$('#sCoach').onchange = syncCoachFields;
// repaint the runtime line while Settings is open: the worker started, or its WebAssembly solver loaded
if (typeof SOLVER !== 'undefined') SOLVER.onchange = () => { if (!$('#setSheet').hidden) paintRuntime(); };
/* One quiet line: is the page cross-origin isolated, where does the engine run, where is the history kept */
function paintRuntime() {
  const st = typeof SOLVER !== 'undefined' ? SOLVER.status() : { mode: 'main', isolated: false };
  const eng = st.mode === 'worker' ? 'engine in a Web Worker' : st.mode === 'starting' ? 'engine worker starting' : 'engine on the page' + (st.error ? ` (${st.error})` : '');
  const w = st.wasm, wasm = st.mode !== 'worker' ? '' : !w ? ' · solvers loading' : w.ready
    ? ` · river solver in WebAssembly (${w.kind === 'mt' ? w.threads + ' threads' : 'single thread'}${/simd/.test(w.features || '') ? ', SIMD' : ''})`
    : ' · solvers in JavaScript (WebAssembly unavailable)';
  const dp = st.deep, dw = dp && dp.wasm;
  const deep = !dp || st.mode !== 'worker' ? '' : dp.mode === 'broken' ? ` · no deep grades (${dp.error})` : dp.mode === 'off' ? ' · deep grades start with the first turn or river'
    : ` · deep grades in a second worker${dw ? dw.ready ? ` (${dw.kind === 'mt' ? dw.threads + ' threads' : 'single thread'})` : ' (rivers only: no WebAssembly)' : ''}${dp.pending ? `, ${dp.pending} running or waiting` : ''}`;
  $('#sRuntime').textContent = `Runtime: ${st.isolated ? 'cross-origin isolated' : 'not cross-origin isolated'} · ${eng}${wasm}${deep} · history in ${PDS.label()}`;
}
let lastFocus = null;
function openSheet(id) { lastFocus = document.activeElement; $(id).hidden = false; const f = $(id).querySelector('select,button,input'); if (f) f.focus(); }
function closeSheet(id) { $(id).hidden = true; if (lastFocus && lastFocus.focus) lastFocus.focus(); }
const SHEETS = ['#pickSheet', '#setSheet', '#copySheet'];
const sheetOpen = () => SHEETS.some(id => !$(id).hidden);
for (const id of SHEETS) if (id !== '#setSheet') $(id).addEventListener('click', e => { if (e.target.id === id.slice(1)) closeSheet(id); });
/* Keys: 1–9 the action buttons, F fold, C check/call, R size box, A all-in, E explain, S star, Space stays on the
   hand when the next one is about to deal, N/Enter next; replay: arrows, Home, End. A modifier (Ctrl, Cmd, Alt,
   Shift) or focus in a text box, select or note leaves the key alone. */
document.addEventListener('keydown', e => {
  const ae = document.activeElement;
  if (e.key === 'Escape') {
    for (const id of SHEETS) if (!$(id).hidden) { if (id === '#setSheet') saveSettings(); else closeSheet(id); }
    if (ae && ae.id === 'aNum') ae.blur();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return; // leave browser shortcuts (Ctrl+C, Cmd+F…) alone
  if (ae && (/INPUT|SELECT|TEXTAREA/.test(ae.tagName) || ae.isContentEditable)) return;
  if (sheetOpen() || pane !== 'play' || !G || !play || !H) return;
  const k = e.key.toLowerCase();
  if (k === ' ') { if (H.auto) { e.preventDefault(); clearTimeout(H.timer); H.auto = 0; renderActions(); } return; }
  if (k === 'e') { if (hideLive()) return; const b = $('#cBtn'); if (b && !b.disabled) { e.preventDefault(); b.click(); } return; }
  if (k === 's') { if (H.rec && !exam() && !e.repeat) { e.preventDefault(); toggleStar(H.rec, true); } return; }
  if (play.kind === 'replay') {
    const n = play.rec.hand.acts.length;
    const to = k === 'arrowright' ? play.step + 1 : k === 'arrowleft' ? play.step - 1 : k === 'home' ? 0 : k === 'end' ? n : null;
    if (to != null) { e.preventDefault(); replayGo(to); }
    return;
  }
  if (G.over || H.dailyDone) { if (k === 'n' || k === 'enter') { const b = $('#aNext'); if (b) { e.preventDefault(); b.click(); } } return; }
  if (!heroTurn() || e.repeat) return;
  if (/^[1-9]$/.test(k)) { const b = $$('#actions [data-o]')[+k - 1]; if (b) { e.preventDefault(); b.click(); } return; }
  if (k === 'r') { const num = $('#aNum'); if (num) { e.preventDefault(); num.focus(); num.select(); } return; }
  if (!H.E) return;
  const o = H.E.opts.filter(x => !x.custom), L = PT.legal(G, G.hero);
  if (k === 'f') { const x = o.find(x => x.kind === 'fold'); if (x) choose(x); }
  if (k === 'c') { const x = o.find(x => x.kind === 'call' || x.kind === 'check'); if (x) choose(x); }
  if (k === 'a') {
    const x = o.find(x => x.kind === 'raise' && x.to >= L.maxTo);
    if (x) choose(x);
    else if (L.canRaise) choose({ kind: 'raise', to: L.maxTo });
    else if (L.toCall > 0) { const c = o.find(x => x.kind === 'call'); if (c) choose(c); } // no raise left: calling is the most you can put in
  }
});
function toggleStar(r, say) {
  r.star = !r.star; r.ed = Date.now(); persistHand(r);
  const b = $('#aStar'); if (b) { b.setAttribute('aria-pressed', String(r.star)); b.setAttribute('aria-label', r.star ? 'Remove star' : 'Star this hand'); }
  if (say) toast(r.star ? 'Starred. History can show starred hands only.' : 'Star removed.');
}

/* ---------- Tabs and panes ---------- */
for (const b of $$('.tab')) b.onclick = () => setTab(b.dataset.mode);
/* The left rail groups the tabs: Play (random, pick, cash, mtt), Train, Review (results, history, leaks); the top bar
   shows the selected group's tabs. Each group remembers its last tab. */
const GRP = { random: 'play', pick: 'play', daily: 'play', cash: 'play', mtt: 'play', train: 'train', results: 'review', history: 'review', leaks: 'review' };
const GRPNAME = { play: 'Play', train: 'Train', review: 'Review', settings: 'Settings' };
const lastIn = load('pdt-lastTab', { play: 'random', review: 'results' });
function markTabs() {
  const g = GRP[tab] || 'play', set = !$('#setSheet').hidden;
  if (g !== 'train') { lastIn[g] = tab; store('pdt-lastTab', lastIn); }
  $$('.tab').forEach(b => { b.setAttribute('aria-selected', String(b.dataset.mode === tab)); b.hidden = b.dataset.grp !== g || g === 'train'; });
  $$('.rl[data-go]').forEach(b => { const on = set ? b.dataset.go === 'settings' : b.dataset.go === g; b.classList.toggle('on', on); if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  $('#here').textContent = GRPNAME[set ? 'settings' : g];
  paintTopRate();
}
/* Top bar: the Elo rating and today's change (rated hands only) */
function paintTopRate() {
  const E = ELO.S, el = $('#topRate'); if (!el) return;
  if (play && play.kind === 'run' && play.run.status === 'live' && (play.run.cfg.rated || play.run.cfg.exam)) { el.innerHTML = '<span class="muted">Rating shows after the run</span>'; return; }
  if (!E || !E.n) { el.innerHTML = '<span class="muted">Unrated</span>'; return; }
  const t0 = new Date().setHours(0, 0, 0, 0);
  let r0 = E.start; for (const x of E.series || []) { if (x.t >= t0) break; r0 = x.r; }
  const d = Math.round(E.r - r0);
  el.innerHTML = `Rating <b>${Math.round(E.r).toLocaleString('en-US')}</b>${d ? ` <span class="${d > 0 ? 'pos' : 'neg'}">${d > 0 ? '▲' : '▼'}${Math.abs(d)} today</span>` : ''}`;
}
for (const b of $$('.rl[data-go]')) b.addEventListener('click', () => {
  const g = b.dataset.go;
  if (g === 'settings') return;
  if (!$('#setSheet').hidden) { saveSettings(); if (g === (GRP[tab] || 'play')) return; } // back to what was open underneath
  setTab(g === 'train' ? 'train' : lastIn[g] || (g === 'play' ? 'random' : 'results'));
});
function park() {
  if (H) clearTimeout(H.timer);
  stopCoach(); cancelSolve();
  const sl = pane === 'play' && G && play ? { G, H, play } : null;
  SLOTS[tab] = sl;
  if (sl && play.kind === 'run') LIVE[play.run.id] = sl;
}
function setTab(t, o = {}) {
  park();
  tab = t; markTabs();
  if (t === 'daily' && !o.keepDay) DV.key = null; // the Daily Cup opens on today's card
  const sl = o.fresh || t === 'train' || t === 'daily' ? null : SLOTS[t]; // Train always opens on the ladder, the Daily Cup on today's card
  if (sl) return restore(sl);
  G = null; H = null; play = null;
  if (t === 'random' || t === 'pick') {
    play = { kind: 'spot' };
    // the picker deals only once you choose a spot, so no hand starts behind the sheet
    if (t === 'pick' && !o.noSheet) { blankTable(); fillPick(); openSheet('#pickSheet'); }
    else nextHand();
  } else if (t === 'cash' || t === 'mtt') showLobby(t);
  else showView(t);
}
function showPane(w) {
  pane = w;
  for (const id of ['play', 'lobby', 'results', 'history', 'leaks', 'train', 'daily']) $('#' + id).hidden = id !== w;
  $('#bar').hidden = !(w === 'play' && play && play.kind === 'spot');
}
function blankTable() {
  showPane('play');
  $('#seats').innerHTML = ''; $('#board').innerHTML = '<span class="slot"></span>'.repeat(5); $('#pot').textContent = ''; $('#log').innerHTML = '';
  $('#ctx').textContent = ''; $('#grade').hidden = true; $('#runbar').hidden = true;
  $('#spot').innerHTML = '<h2>Pick a spot</h2><p class="muted">Choose the situation, position and cards you want to practise. The hand deals when you press Deal this spot.</p>';
  $('#actions').innerHTML = '<div class="acts"><button class="btn pri" id="aPick">Choose a spot</button></div>';
  $('#aPick').onclick = () => { fillPick(); openSheet('#pickSheet'); };
}
function restore(sl) {
  G = sl.G; H = sl.H; play = sl.play; H.auto = 0; seen = new Set();
  showPane('play'); render(); renderGrade();
  if (play.kind !== 'replay') step();
}

/* ---------- Spot picker ---------- */
function tableN() { return S.fmt === 'mtt' && S.stage === 'bubble' ? (S.n >= 9 ? 4 : S.n >= 6 ? 3 : 2) : S.n; }
function fillPick() {
  const sit = $('#pSit'), groups = {};
  for (const s of PT.SIT) (groups[s.group] = groups[s.group] || []).push(s);
  sit.innerHTML = '<option value="any">Any situation</option>' + Object.entries(groups).map(([g, l]) => `<optgroup label="${g}">${l.map(s => `<option value="${s.id}">${esc(s.label)}</option>`).join('')}</optgroup>`).join('');
  sit.value = PICK.sit;
  const n = tableN(), pos = $('#pPos');
  pos.innerHTML = '<option value="any">Any position</option>' + PT.POS[n].map(p => `<option>${p}</option>`).join('');
  pos.value = PT.POS[n].includes(PICK.pos) ? PICK.pos : 'any';
  $('#pStack').value = PICK.stack; $('#pAnte').checked = PICK.ante; $('#wAnte').hidden = S.fmt !== 'mtt';
  renderDeck();
}
function renderDeck() {
  const used = new Set([...PICK.hero, ...PICK.board]);
  let h = '';
  for (let r = 12; r >= 0; r--) for (let s = 0; s < 4; s++) {
    const c = r * 4 + s, on = used.has(c), full = PICK.target === 'hero' ? PICK.hero.length >= 2 : PICK.board.length >= 5;
    h += `<button class="dk s${s}${on ? ' on' : ''}" data-c="${c}" ${!on && full ? 'disabled' : ''} aria-pressed="${on}" aria-label="${PT.RANK_NAME[r]} of ${SUITNM[s]}">${RK[r]}${SUITCH[s]}︎</button>`;
  }
  $('#deck').innerHTML = h;
  const slots = (arr, n, key) => Array.from({ length: n }, (_, i) => arr[i] != null ? `<button class="btn ghost" style="padding:0;border:0;min-height:0" data-rm="${key}:${i}" aria-label="Remove card">${cardHTML(arr[i])}</button>` : '<span class="slot"></span>').join('');
  $('#pkHero').innerHTML = '<span class="muted">You</span>' + slots(PICK.hero, 2, 'hero');
  $('#pkBoard').innerHTML = '<span class="muted">Board</span>' + slots(PICK.board, 5, 'board');
  $('#tgHero').setAttribute('aria-pressed', String(PICK.target === 'hero')); $('#tgBoard').setAttribute('aria-pressed', String(PICK.target === 'board'));
  // the text boxes follow the deck, except the one being typed in
  const ae = document.activeElement;
  for (const [id, key] of [['#pHeroTx', 'hero'], ['#pBoardTx', 'board']]) { const inp = $(id); if (inp !== ae) { inp.value = fmtCards(PICK[key]); inp.removeAttribute('aria-invalid'); } }
  if (ae !== $('#pHeroTx') && ae !== $('#pBoardTx')) $('#pTxHint').textContent = '';
}
const fmtCards = a => a.map(cardTxt).join(' ');
/* Read typed cards ("AhKs", "10h 9h", "q♦ 7c 2s"): rank 2–9, T or 10, J, Q, K, A, then suit s, h, d, c.
   {cards} when valid; {err} otherwise ({wait: true} while a card is half typed). */
function cardsFromText(s, max, other, where) {
  const t = String(s).replace(/♠/g, 's').replace(/♥/g, 'h').replace(/♦/g, 'd').replace(/♣/g, 'c').replace(/10/g, 'T').replace(/[\s,]+/g, '');
  if (!t) return { cards: [] };
  const cards = [];
  for (let i = 0; i + 1 < t.length; i += 2) {
    const c = PT.parseCards(t.substr(i, 2));
    if (!c) return { err: `"${t.substr(i, 2)}" is not a card. Type a rank (2–9, T, J, Q, K, A) then a suit (s, h, d, c), like Ah or Td.` };
    if (cards.includes(c[0])) return { err: `${cardTxt(c[0])} is typed twice.` };
    if (other.includes(c[0])) return { err: `${cardTxt(c[0])} is already ${where}.` };
    cards.push(c[0]);
  }
  if (cards.length > max) return { err: max === 2 ? 'Your hand takes 2 cards.' : 'The board takes up to 5 cards.' };
  if (t.length % 2) return { wait: true, err: 'Each card is a rank and a suit, like Ah or Td.' };
  return { cards };
}
for (const [id, key, max] of [['#pHeroTx', 'hero', 2], ['#pBoardTx', 'board', 5]]) {
  const inp = $(id), read = () => cardsFromText(inp.value, max, key === 'hero' ? PICK.board : PICK.hero, key === 'hero' ? 'on the board' : 'in your hand');
  const show = (r, final) => { const bad = !!r.err && (final || !r.wait); inp.setAttribute('aria-invalid', String(bad)); $('#pTxHint').textContent = bad ? r.err : ''; };
  inp.addEventListener('input', () => { const r = read(); show(r, false); if (r.cards) { PICK[key] = r.cards; if (key === 'hero' && r.cards.length === 2 && PICK.target === 'hero') PICK.target = 'board'; renderDeck(); } });
  inp.addEventListener('change', () => { const r = read(); show(r, true); if (r.cards) inp.value = fmtCards(PICK[key]); });
}
$('#deck').addEventListener('click', e => {
  const b = e.target.closest('.dk'); if (!b || b.disabled) return;
  const c = +b.dataset.c;
  for (const k of ['hero', 'board']) { const i = PICK[k].indexOf(c); if (i >= 0) { PICK[k].splice(i, 1); renderDeck(); return; } }
  const arr = PICK[PICK.target];
  if (arr.length < (PICK.target === 'hero' ? 2 : 5)) arr.push(c);
  if (PICK.target === 'hero' && PICK.hero.length === 2 && PICK.board.length < 5) PICK.target = 'board';
  renderDeck();
});
$('.picked').addEventListener('click', e => { const b = e.target.closest('[data-rm]'); if (!b) return; const [k, i] = b.dataset.rm.split(':'); PICK[k].splice(+i, 1); PICK.target = k; renderDeck(); });
$('#tgHero').onclick = () => { PICK.target = 'hero'; renderDeck(); };
$('#tgBoard').onclick = () => { PICK.target = 'board'; renderDeck(); };
$('#pClear').onclick = () => { PICK.hero = []; PICK.board = []; PICK.target = 'hero'; renderDeck(); };
$('#pCancel').onclick = $('#pX').onclick = () => closeSheet('#pickSheet');
$('#pGo').onclick = () => {
  for (const id of ['#pHeroTx', '#pBoardTx']) if ($(id).getAttribute('aria-invalid') === 'true') { $(id).focus(); return; } // fix the typed cards first
  PICK.sit = $('#pSit').value; PICK.pos = $('#pPos').value; PICK.stack = $('#pStack').value; PICK.ante = $('#pAnte').checked;
  closeSheet('#pickSheet');
  if (tab !== 'pick') setTab('pick', { fresh: true, noSheet: true });
  else { if (H) clearTimeout(H.timer); play = { kind: 'spot' }; nextHand(); }
};

/* ---------- Hand flow ---------- */
function spotOpts() {
  const pick = tab === 'pick';
  const o = { mode: pick ? 'pick' : 'random', format: S.fmt, tableSize: S.n, depth: S.depth, stage: S.stage, villainType: S.opp, ante: S.fmt === 'mtt', rake: rakeCfg() };
  if (pick) {
    o.sit = PICK.sit; o.heroPos = PICK.pos; if (+PICK.stack > 0) o.heroStack = +PICK.stack; o.ante = S.fmt === 'mtt' && PICK.ante;
    if (PICK.hero.length === 2) o.heroCards = PICK.hero.slice();
    if (PICK.board.length) o.board = PICK.board.slice();
  }
  return o;
}
const heroTurn = () => G && play && play.kind !== 'replay' && !G.over && G.toAct === G.hero && G.phase !== 'script' && !G.players[G.hero].folded;
function nextHand(tries = 0) {
  if (H) clearTimeout(H.timer);
  stopCoach(); cancelSolve();
  if (!play) return;
  let Gm;
  try {
    if (play.kind === 'spot') Gm = PT.setupSpot(spotOpts());
    else if (play.kind === 'run') { if (play.run.status !== 'live') return showReport(play.run.id); Gm = PT.runSetupHand(play.run); }
    else if (play.kind === 'drill') Gm = PT.drillHand(play.rec, play.type, play.k);
    else if (play.kind === 'lesson') { Gm = PT.setupSpot(PT.LADDER.lessonSpot(play.les)); Gm.meta.mode = 'pick'; }
    else if (play.kind === 'daily') { const sp = dailySpot(play.key, play.i); if (!sp) throw new Error('no daily spot'); Gm = PT.DAILY.game(sp); }
    else return;
  } catch (err) {
    console.error(err); showPane('play');
    $('#actions').innerHTML = '<span class="status">Could not deal that hand. Try different settings.</span>';
    return;
  }
  startHand(Gm, tries);
}
function startHand(Gm, tries = 0) {
  G = Gm;
  H = { decisions: [], log: [], E: null, sel: -1, saved: false, timer: 0, lastStreet: -1, rec: null, auto: 0 };
  seen = new Set();
  logStreet();
  for (let g = 0; G.phase === 'script' && !G.over && g < 80; g++) {
    const a = PT.stepAction(G);
    if (!a || !a.scripted) break; // the first live action is left to step(), so it animates like any other
    doAct(a);
  }
  // a scripted spot can end before the hero acts (short stacks all-in during the script): deal again, up to 3 times
  if (G.over && tries < 3 && (play.kind === 'spot' || play.kind === 'lesson' || (play.kind === 'drill' && play.type !== 'exact'))) return nextHand(tries + 1);
  showPane('play');
  render(); renderGrade(); step();
}
function doAct(a) {
  const p = G.players[a.i], L = PT.legal(G, a.i);
  let kind = a.kind;
  if (kind === 'check' && L.toCall > 0) kind = 'call';
  if (kind === 'call' && L.toCall === 0) kind = 'check';
  let txt, to = 0;
  const v = w => p.isHero ? w : w.replace(/^(\w+)/, m => m + 's');
  if (kind === 'fold') txt = v('fold');
  else if (kind === 'check') txt = v('check');
  else if (kind === 'call') txt = v('call') + ' ' + fb(L.callAmt) + 'bb' + (L.callAmt >= p.stack ? ' (all-in)' : '');
  else {
    to = Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo));
    txt = v(G.street > 0 && G.curBet === 0 ? 'bet' : 'raise to') + ' ' + fb(to) + 'bb' + (to >= L.maxTo ? ' (all-in)' : '');
  }
  H.log.push({ who: p.isHero ? 'You' : p.name, pos: p.pos, txt, me: p.isHero });
  PT.act(G, a.i, kind, to);
  logStreet();
}
function logStreet() {
  if (G.street !== H.lastStreet && !G.runout) {
    H.lastStreet = G.street;
    H.log.push({ st: G.street, board: G.board.slice() });
  }
  if (G.over && !H.ended) {
    H.ended = true;
    if (G.runout) H.log.push({ st: 3, board: G.board.slice(), label: 'All-in, run out' });
    const merged = [];
    for (const pot of G.results.pots) { const k = pot.winners.join(','), m = merged.find(x => x.k === k); if (m) m.amt += pot.amt; else merged.push({ k, amt: pot.amt, winners: pot.winners }); }
    for (const pot of merged) {
      const ws = pot.winners.map(i => G.players[i]);
      const how = G.results.showdown && ws[0] ? ' with ' + PT.describe(G.results.scores[ws[0].i]).toLowerCase() : '';
      H.log.push({ who: ws.map(w => w.isHero ? 'You' : w.name).join(' and '), txt: (ws.length > 1 ? 'split ' : 'win' + (ws.length === 1 && !ws[0].isHero ? 's ' : ' ')) + fb(pot.amt) + 'bb' + how, me: ws.some(w => w.isHero), res: true });
    }
  }
}
function step() {
  if (!G || !play || play.kind === 'replay') return;
  clearTimeout(H.timer);
  if (H.dailyDone) { render(); return; } // a Daily Cup spot is one decision: the hand stops there
  if (G.over) { finishHand(); render(); if (S.hideTypes && H.decisions.length) renderGrade(); return; }
  let a = PT.stepAction(G);
  if (a) {
    const hp = G.players[G.hero];
    const d = hp.folded ? 0 : hp.allIn ? Math.min(delay(), 350) : delay();
    if (d === 0) {
      let g = 0;
      while (a && g++ < 80) { doAct(a); if (G.over) break; a = PT.stepAction(G); }
      render(); return step();
    }
    render();
    H.timer = setTimeout(() => { doAct(a); render(); step(); }, d);
    return;
  }
  render();
  if (heroTurn()) {
    H.E = null; H.evalErr = false; renderActions();
    // the engine answers from its worker (or, without one, on this thread after "Solving…" has painted); an answer
    // for a decision that is no longer on screen is ignored
    const hh = H, g = G, at = G.history.length;
    const solve = () => {
      if (H !== hh || G !== g || !play) return;
      // a Daily Cup spot without a pack: the same fixed seed and iteration-only budget the pack uses (no deep grade)
      const dly = play.kind === 'daily', st = dly && SOLVER.mode === 'main' ? PT.rngState() : null; // the seeded solve on this thread must not move play's random stream
      SOLVER.evaluate(G, G.toAct, dly ? { seed: PT.DAILY.seedOf(play.key, play.i), budget: PT.DAILY.BUDGET, mode: 'dcfr' } : { mode: S.engine === 'fast' ? 'fast' : 'dcfr' }).then(E => {
        if (st) PT.seed(st);
        if (H !== hh || G !== g || G.history.length !== at || !heroTurn()) return;
        H.E = E; H.deep = dly ? null : startDeep(E, []); renderActions();
      }, err => {
        if (st) PT.seed(st);
        if (err && err.name === 'StaleError') return;
        console.error(err);
        if (H !== hh || G !== g || G.history.length !== at) return;
        H.E = null; H.evalErr = true; renderActions();
      });
    };
    // a Daily Cup spot is graded from its day's pack when there is one (the same grade on every device)
    if (play.kind === 'daily') {
      const pk = play.key, sp = dailySpot(pk, play.i);
      dailyPack(pk).then(p => {
        if (H !== hh || G !== g || G.history.length !== at || !heroTurn()) return;
        const E = PT.DAILY.packFor(p, pk, sp);
        if (!E) return void (H.timer = setTimeout(solve, SOLVER.mode === 'main' ? 30 : 0));
        E.where = 'pack'; H.E = E; H.deep = null; renderActions();
      });
      return;
    }
    H.timer = setTimeout(solve, SOLVER.mode === 'main' ? 30 : 0);
  }
}
/* Stop engine work for a decision that is no longer on screen (new hand, tab switch, replay). Deep grades of moves
   already made keep running: they regrade those moves. */
function cancelSolve() {
  if (typeof SOLVER !== 'undefined') SOLVER.cancel();
  if (H) { H.solving = false; H.deep = null; }
  for (const j of DEEPQ.slice()) if (!j.d) dropDeep(j);
}

/* ---------- Deep grades: heads-up turns and rivers, refined in the background ---------- */
/* Once the quick grade is in, the deep worker (solver.js) solves the spot again: a river to 0.01% of the pot, a turn
   exactly, through every river card. If it is back before you act, it grades your move; if it comes later, it
   regrades the move, and the saved hand, the session's totals and an explanation written for the old grade follow.
   job: { G (the state at the decision), h, E (the quick grade), extra (custom sizes on its tree), p (the request),
   d (the decision, once you act), chosen ({ kind, to }), res (the deep E), fail, done } */
const DEEPQ = [], DEEP_MAX = 4;
function startDeep(E, extra) {
  if (S.engine === 'fast' || S.deep === false || typeof SOLVER === 'undefined' || !SOLVER.deepOK || !SOLVER.deepOK()) return null;
  if (!E || E.nOpp !== 1 || !(G.street === 2 || G.street === 3) || !PT.SOLVED_METHODS[E.method] || typeof structuredClone !== 'function') return null;
  let Gs;
  try { Gs = structuredClone(G); } catch (e) { return null; }
  const job = { G: Gs, h: G.toAct, E, extra: extra.slice(), d: null, chosen: null, res: null, fail: null, done: false };
  job.p = SOLVER.deep(Gs, job.h, { extra: job.extra });
  job.p.then(r => { job.done = true; job.res = r.E || null; job.fail = r.E ? null : r.fail || 'no deep grade'; deepBack(job); },
    err => { job.done = true; job.fail = err && err.name === 'StaleError' ? 'skipped' : String(err && err.message || err); deepBack(job); });
  DEEPQ.push(job);
  // too many waiting (fast play): skip the oldest one still queued behind the running one
  if (DEEPQ.filter(j => !j.done).length > DEEP_MAX) { const old = DEEPQ.find((j, i) => i > 0 && !j.done && j !== job); if (old) dropDeep(old); }
  return job;
}
function dropDeep(job) { job.dropped = true; if (job.p && job.p.cancel) job.p.cancel(); }
function deepBack(job) {
  const i = DEEPQ.indexOf(job); if (i >= 0) DEEPQ.splice(i, 1);
  // the exact turn solve's ranges for the river, even when it comes back after the river has begun
  if (job.res && job.res.handoff && G) PT.offerHandoff(G, job.res.handoff);
  if (job.d) applyDeep(job);
}
/* At your move: tie the deep job to the decision (a custom size it does not have: ask again with that size) */
function linkDeep(job, d, chosen) {
  if (chosen.kind === 'raise' && chosen.custom && !job.extra.includes(chosen.to)) {
    dropDeep(job);
    job = startDeep(job.E, job.extra.concat([chosen.to]));
    if (!job) return;
  }
  job.d = d; job.chosen = { kind: chosen.kind, to: chosen.to };
  d.solve.deep = 'run';
  if (job.done) applyDeep(job);
}
function applyDeep(job) {
  const d = job.d, Ed = job.res;
  let g = null;
  if (Ed) { try { g = PT.grade(job.G, job.h, Ed, job.chosen); } catch (e) { console.error(e); } }
  if (!g || !Ed.opts[g.idx] || Ed.opts[g.idx].kind !== job.chosen.kind || (job.chosen.kind === 'raise' && Ed.opts[g.idx].to !== job.chosen.to)) {
    d.solve.deep = job.dropped || job.fail === 'skipped' ? 'skip' : 'fail'; d.solve.deepWhy = Ed ? 'your move is not on the exact tree' : job.fail;
    return deepShown(d, false);
  }
  const was = { loss: d.loss, v: d.v, best: d.opts[d.best].label }, hadHs = !!d.hs;
  Object.assign(d, gradeOf(Ed, g, d.solve));
  coachV2(d, job.G, job.h, Ed);
  // reading an opponent's range when the exact solve brings "Your strategy": stay on that range
  if (!hadHs && d.hs && GT.d === d && GT.tab === 'ranges' && RNG.sel === -1 && d.rng && d.rng.length) RNG.sel = d.rng[0].i;
  d.solve.deep = 'done';
  const changed = d.v !== was.v || d.opts[d.best].label !== was.best || Math.abs(d.loss - was.loss) >= 0.05;
  // an explanation written for the quick grade quotes its numbers: drop it (and stop one being written)
  if (changed && (d.coach || d.cs === 'loading')) { d.cgen = (d.cgen || 0) + 1; if (d.cs === 'loading') stopCoach(); d.coach = ''; d.cs = 'idle'; }
  const link = DREC.get(d);
  if (link && link.rec.dec[link.k]) {
    const rec = link.rec;
    rec.dec[link.k] = packDec(d);
    rec.loss = +rec.dec.reduce((s, x) => s + x.loss, 0).toFixed(3);
    rec.ed = Date.now(); persistHand(rec);
    if (rec.rated) eloPut(rec); // the decision's ledger entry is rewritten: the rating is as if the deep grade had come first
    ladRegrade(rec);
    if (rec.run) runRegrade(rec, d.loss - was.loss, (d.v === 'best' ? 1 : 0) - (was.v === 'best' ? 1 : 0));
  }
  deepShown(d, changed);
}
/* A saved hand's regrade, in its session's totals (EV lost, good decisions, the EV-lost graph from that hand on) */
function runRegrade(rec, dLoss, dGood) {
  const run = RUNS.list.find(r => r.id === rec.run);
  if (!run || !run.stats || (!dLoss && !dGood)) return;
  run.stats.loss = Math.max(0, run.stats.loss + dLoss); run.stats.good = Math.max(0, run.stats.good + dGood);
  if (run.evGraph && rec.rh) for (let i = rec.rh; i < run.evGraph.length; i++) run.evGraph[i] = +(run.evGraph[i] + dLoss).toFixed(2);
  if (run.sum) { const s = run.stats; Object.assign(run.sum, { evLoss: s.loss, perDec: s.nDec ? s.loss / s.nDec : 0, acc: s.nDec ? s.good / s.nDec : 0 }); }
  saveRun(run);
}
function deepShown(d, changed) {
  const onScreen = pane === 'play' && H && H.decisions.includes(d);
  if (onScreen) { if (H.decisions[H.sel] === d) renderGrade(); render(); }
  // the automatic explanation waited for the final grade
  if (d.autoEx) {
    d.autoEx = false;
    if (onScreen && H.decisions[H.sel] === d && !hideLive() && S.auto && coach.ok && !d.coach && d.cs !== 'loading' && (d.v === 'mistake' || d.v === 'blunder')) explain(d);
  }
}
/* The decision's grade fields from an evaluation E and PT.grade's answer g (solve: the decision's, for its deep state) */
function gradeOf(E, g, solve) {
  const potBB = E.pot / BB, chosen = E.opts[g.idx], best = E.opts[g.bestI], v = verdictOf(g.loss, potBB);
  // freq: how often a solver plays each option with this hand; pp: its share of the prize pool (ICM solves)
  const opts = E.opts.map((o, i) => ({ label: o.label, kind: o.kind, ev: E.res.base[i].ev, act: E.res.act ? E.res.act[i].ev : null, pf: E.res.base[i].pAllFold || 0, share: E.res.base[i].share || 0, R: E.res.base[i].R || 1, custom: !!o.custom, freq: E.res.base[i].freq == null ? null : E.res.base[i].freq, pp: E.res.base[i].pp == null ? null : E.res.base[i].pp }));
  return {
    v, loss: g.loss, idx: g.idx, best: g.bestI, opts, potBB, potRaw: E.potRaw / BB, toCall: E.toCall / BB, eq: E.eqNow, eqAct: E.eqAct == null ? null : E.eqAct, need: E.need, BF: E.BF,
    solve: Object.assign({}, solve || {}, { m: E.method || 'Lookahead', ms: E.ms, where: E.where || 'main', expl: E.expl == null ? null : E.expl, prizes: E.cfr && E.cfr.prizeTotal || null, engine: E.cfr && E.cfr.engine || null, sizes: E.cfr && E.cfr.sizes || null,
      share: E.cfr && E.cfr.lineShare != null ? E.cfr.lineShare : null, rerooted: !!(E.cfr && E.cfr.rerooted) }),
    err: v === 'best' ? null : PT.errorType(chosen, best),
    exploit: g.exploit ? { label: E.opts[g.exploit.idx].label, gain: g.exploit.gain, lossAct: g.exploit.lossAct } : null,
    hs: E.cfr && E.cfr.hero || null // the hero's whole-range strategy (Ranges tab), in memory only
  };
}
function verdictOf(loss, potBB) {
  if (loss <= Math.max(0.05, 0.01 * potBB)) return 'best';
  if (loss <= Math.max(0.5, 0.04 * potBB)) return 'inacc';
  if (loss <= Math.max(2, 0.12 * potBB)) return 'mistake';
  return 'blunder';
}
function choose(ch) {
  if (!heroTurn() || H.solving || H.dailyDone) return;
  const h = G.toAct, E = H.E, hi = G.history.filter(x => x.kind !== 'post').length;
  // a raise no opponent can match in full plays as the all-in (the rest comes back), so it is graded and played as one
  if (ch.kind === 'raise') {
    const L = PT.legal(G, h); let to = Math.max(L.minTo, Math.min(L.maxTo, Math.round(ch.to)));
    if (to >= PT.coverTo(G, h)) to = L.maxTo;
    if (to !== ch.to) ch = Object.assign({}, ch, { to });
  }
  if (!E && play.kind === 'daily') return; // a Daily Cup answer needs its grade
  if (!E) { doAct({ i: h, kind: ch.kind, to: ch.to }); render(); H.timer = setTimeout(step, delay()); return; }
  if (play.kind === 'daily' && !E.opts.some(o => !o.custom && o.kind === ch.kind && (ch.kind !== 'raise' || o.to === ch.to))) return; // only the listed options
  // a custom raise size the evaluation does not have yet: the worker that holds the evaluation adds it first
  if (ch.kind === 'raise' && !E.ctx && !E.opts.some(o => !o.custom && o.kind === 'raise' && o.to === ch.to)) {
    const L = PT.legal(G, h), to = Math.max(L.minTo, Math.min(L.maxTo, Math.round(ch.to)));
    if (!E.opts.some(o => o.kind === 'raise' && o.to === to)) {
      const hh = H, g = G, at = G.history.length;
      H.solving = true; renderActions();
      SOLVER.custom(E, G, h, to).then(() => {
        if (H !== hh) return;
        H.solving = false;
        if (G === g && G.history.length === at && H.E === E) choose(ch); else renderActions();
      }, err => {
        if (H !== hh) return;
        H.solving = false;
        if (!(err && err.name === 'StaleError')) { console.error(err); toast('Could not evaluate that size. Try another one.'); }
        renderActions();
      });
      return;
    }
  }
  const facts = spotFacts(h);
  const g = PT.grade(G, h, E, ch), chosen = E.opts[g.idx];
  const d = Object.assign(gradeOf(E, g), { street: G.street, hi, ctx: PT.decisionContext(G, h), facts, coach: '', cs: 'idle', rng: rangeSnap(h), rake: G.rake ? { pct: G.rake.pct, cap: G.rake.cap / BB } : null });
  coachV2(d, G, h, E);
  // the deep grade for this spot (before the move changes G: a custom size is solved again from here)
  const job = H.deep && H.deep.E === E ? H.deep : null;
  H.deep = null;
  if (job) linkDeep(job, d, chosen);
  H.decisions.push(d); H.sel = H.decisions.length - 1;
  // the next street's balanced ranges from this solve, along the line the hand takes (game.js offerHandoff)
  if (E.handoff) PT.offerHandoff(G, E.handoff);
  doAct({ i: h, kind: chosen.kind, to: chosen.to });
  H.E = null;
  if (play.kind === 'daily') {
    dailyDone(d); renderGrade(); render();
    if (S.auto && coach.ok && (d.v === 'mistake' || d.v === 'blunder')) explain(d); // no deep grade to wait for
    return;
  }
  renderGrade(); render();
  // the automatic explanation waits for a deep grade that is on its way
  if (!hideLive() && S.auto && coach.ok) { if (d.solve.deep === 'run') d.autoEx = true; else if (d.v === 'mistake' || d.v === 'blunder') explain(d); }
  H.timer = setTimeout(step, Math.max(250, delay()));
}
/* The opponents' ranges as the hand stands, folded into the 13×13 starting-hand grid: one weight per hand class
   (the average over its combos still possible, scaled so the most likely class is 1; -1 when every combo is blocked
   by your cards or the board). Balanced read and, for styled opponents, the read of their real style. */
function rangeSnap(h) {
  const dead = new Uint8Array(52); for (const c of G.board) dead[c] = 1; for (const c of G.players[h].hand || []) dead[c] = 1;
  const hh = G.players[h].hand, av = hh && hh.length === 2 ? PT.availCounts(hh[0], hh[1]) : null; // preflop combos left after the hero's cards
  const grid = w => {
    if (!w) return null;
    const g = new Float32Array(169), n = new Float32Array(169);
    if (w.length === 169) for (let c = 0; c < 169; c++) { n[c] = av ? av[c] : PT.classSize(c); g[c] = n[c] ? w[c] : -1; }
    else {
      for (let k = 0; k < PT.NC; k++) { if (dead[PT.CA[k]] || dead[PT.CB[k]]) continue; const c = PT.CCL[k]; g[c] += w[k]; n[c]++; }
      for (let c = 0; c < 169; c++) g[c] = n[c] ? g[c] / n[c] : -1;
    }
    let mx = 0; for (let c = 0; c < 169; c++) if (g[c] > mx) mx = g[c];
    let s = 0, t = 0;
    for (let c = 0; c < 169; c++) if (g[c] >= 0) { if (mx > 0) g[c] /= mx; s += g[c] * n[c]; t += n[c]; }
    // per combo (postflop ranges only): its weight on the grid's scale, -1 when your cards or the board block it
    let k1 = null;
    if (w.length !== 169) { k1 = new Float32Array(PT.NC); for (let k = 0; k < PT.NC; k++) k1[k] = dead[PT.CA[k]] || dead[PT.CB[k]] ? -1 : mx > 0 ? w[k] / mx : 0; }
    return { g, width: t ? s / t : 0, k: k1 };
  };
  return G.players.filter(q => !q.isHero && !q.folded).map(q => ({ i: q.i, name: q.name, pos: q.pos, type: q.type, base: grid(G.trk.base[q.i]), act: grid(G.trk.act[q.i]) }));
}
function spotFacts(h) {
  const p = G.players[h];
  const opp = G.players.filter(q => !q.isHero && !q.folded).map(q => ({ name: q.name, pos: q.pos, type: q.type, stack: fb(q.stack + q.committed) }));
  return {
    fmt: G.cfg.format === 'mtt' ? 'Tournament' + (G.prizes ? (G.cfg.stage === 'bubble' ? ', money bubble (ICM)' : ', final table (ICM)') : ', chip EV') : 'Cash game' + (G.rake ? `, rake ${+(G.rake.pct * 100).toFixed(2)}% of the pot${Number.isFinite(G.rake.cap) ? ` up to ${+(G.rake.cap / BB).toFixed(2)}bb` : ''} (no flop, no drop)` : ', no rake'),
    n: G.n, ante: !!G.cfg.ante, pos: p.pos, cards: p.hand ? p.hand.map(cardTxt).join(' ') : '?', board: G.board.map(cardTxt).join(' '),
    street: STREET[G.street], eff: PT.effStack(G, h).toFixed(1), stack: fb(p.stack + p.committed), pot: fb(PT.potOf(G)),
    log: H.log.filter(l => l.st != null || (l.pos && !l.res)).map(l => l.st != null ? `[${STREET[l.st]}${l.board.length ? ' ' + l.board.map(cardTxt).join(' ') : ''}]` : `${l.who} (${l.pos}) ${l.txt}`).join('; '),
    opp, sit: G.meta && G.meta.sitLabel,
    // players who still act after a call from the hero (the price of a call is not final while they can raise)
    behind: G.players.filter(q => q.i !== h && !q.folded && !q.allIn && (!q.acted || q.committed < G.curBet)).length
  };
}
function slimD(d) {
  const o = {};
  for (const k of ['v', 'loss', 'idx', 'best', 'potBB', 'potRaw', 'toCall', 'eq', 'eqAct', 'need', 'BF', 'street', 'ctx', 'err', 'exploit', 'coach', 'hi']) o[k] = d[k];
  o.opts = d.opts.map(x => Object.assign({ label: x.label, kind: x.kind, ev: +x.ev.toFixed(3), act: x.act == null ? null : +x.act.toFixed(3), pf: +x.pf.toFixed(3), share: +x.share.toFixed(3), R: +x.R.toFixed(3), custom: x.custom }, x.freq == null ? {} : { freq: +x.freq.toFixed(3) }));
  if (d.solve && d.solve.m !== 'Lookahead') o.m = d.solve.m;
  if (d.solve && d.solve.deep === 'done') o.dp = 1; // refined by the deep grade
  if (d.rake) o.rake = { pct: d.rake.pct, cap: d.rake.cap };
  o.facts = Object.assign({}, d.facts, { log: String(d.facts.log || '').slice(-600) });
  return o;
}
const packDec = d => ({ ctx: d.ctx, err: d.err, loss: +d.loss.toFixed(3), pot: +d.potBB.toFixed(1), st: d.street, v: d.v, ch: d.opts[d.idx].label, best: d.opts[d.best].label, hi: d.hi, g: slimD(d) });
function finishHand() {
  if (H.saved) return;
  H.saved = true;
  const hero = G.players[G.hero], run = play.kind === 'run' ? play.run : null, ds = H.decisions;
  const decs = { n: ds.length, loss: ds.reduce((s, d) => s + d.loss, 0), good: ds.filter(d => d.v === 'best').length, post: ds.filter(d => d.street >= 1).length };
  if (ds.length) {
    const mode = play.kind === 'spot' ? (tab === 'pick' ? 'pick' : 'random') : play.kind === 'lesson' ? 'pick' : play.kind === 'run' ? run.kind : play.kind === 'daily' ? 'daily' : 'drill';
    let label = G.meta.sitLabel || '';
    if (play.kind === 'daily') label = `Daily Cup #${PT.DAILY.cupNo(play.key)} · spot ${play.i + 1}: ${label}`;
    if (run) label = `${KIND[run.kind]} · hand ${run.hands + 1}`;
    if (play.kind === 'drill') label = play.rec.label || label;
    const rec = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7), t: Date.now(), mode, fmt: G.cfg.format, n: G.n,
      sit: G.meta.sit || null, label, pos: hero.pos, cards: hero.hand ? hero.hand.map(cardTxt).join('') : '',
      net: G.over && play.kind !== 'daily' ? +(G.results.net[G.hero] / BB).toFixed(2) : 0, // 0: a Daily Cup spot stops after its decision
      loss: +decs.loss.toFixed(3), star: false, note: '',
      hand: PT.handData(G), dec: ds.map(packDec)
    };
    if (G.prizes) rec.icm = 2; // ICM grades from the wager-aware, per-opponent bubble factor (older records: full-stack, max over opponents)
    if (run) { rec.run = run.id; rec.rh = run.hands + 1; if (run.cfg.rated) rec.rated = 1; if (run.kind !== 'cash' && G.runCtx && G.runCtx.bbc) rec.bbc = G.runCtx.bbc; }
    if (play.kind === 'drill') rec.drill = { of: play.rec.id, type: play.type };
    ds.forEach((d, k) => DREC.set(d, { rec, k }));
    H.rec = rec;
    if (play.kind === 'lesson') rec.les = play.les; // in memory, for a deep regrade of this hand (progress lives in the ladder ledger)
    if (G.foreign) { FOREIGN.add(rec.id); store('pdt-foreign', [...FOREIGN]); } // dealt before an account switch: stays local
    saveHand(rec);
    if (rec.rated) eloPut(rec);
    ladHand(rec, ds);
  }
  if (run) {
    const ev = PT.runAfterHand(run, G, decs);
    run.events = (run.events || []).concat(ev.map(e => ({ h: run.hands, e }))).slice(-150);
    for (const e of ev) H.log.push({ ev: e });
    if (run.status !== 'live') finalizeRun(run);
    saveRun(run);
    if (run.status === 'live' && S.autoNext && (hero.folded || !ds.length) && (exam() || ds.every(d => d.v === 'best' || d.v === 'inacc'))) {
      H.auto = 1;
      H.timer = setTimeout(() => { H.auto = 0; nextHand(); }, 1800);
    }
  }
  if (run && run.cfg.rated && !exam()) renderGrade(); // the review opens now that the hand is over
}

/* ---------- Rendering: table ---------- */
function render() {
  if (!G) return;
  const n = G.n, h = G.hero, narrow = $('#tw').clientWidth < 560;
  const rx = narrow ? 40 : 44, ry = narrow ? 41 : 40;
  let html = '';
  seenNext = new Set();
  const btn = PT.btnIdx(n);
  const showAll = G.over && G.results.showdown, reveal = play && play.kind === 'replay' && play.show;
  const hideT = typesHidden(), pills = actPills();
  G.players.forEach((p, j) => {
    const rel = (j - h + n) % n, th = rel * 2 * Math.PI / n;
    const x = 50 - rx * Math.sin(th), y = 50 + ry * Math.cos(th);
    const won = G.over ? G.results.won[j] : 0;
    const cls = ['seat', p.isHero ? 'hero' : '', p.folded ? 'folded' : '', !G.over && G.toAct === j ? 'turn' : '', won > 0 ? 'win' : ''].join(' ');
    const k = 'p' + j;
    let cards = '';
    if (p.isHero) cards = p.hand ? p.hand.map((c, x) => cardHTML(c, k + x)).join('') : cardHTML(-1, k + 0) + cardHTML(-1, k + 1);
    else if (p.hand && (reveal || (showAll && p.shown && !p.folded))) cards = p.hand.map((c, x) => cardHTML(c, k + x)).join('');
    else if (!p.folded) cards = cardHTML(-1, k + 0) + cardHTML(-1, k + 1);
    const T = typeOf(p.type), pl = pills[j];
    const ty = p.isHero ? '<span class="ty ty-hero">You</span>' : hideT ? '<span class="ty ty-unk" title="Opponent styles are hidden until the hand ends (Settings)">Style hidden</span>' : `<span class="ty ty-${p.type}" title="${esc(T.label + ': ' + T.blurb)}">${esc(T.label)}</span>`;
    const apill = pl ? `<span class="apill ap-${pl.c}">${pl.t}</span>` : '';
    const desc = showAll && p.shown && !p.folded ? `<span class="hand">${esc(PT.describe(G.results.scores[j]))}</span>` : '';
    const wonTxt = won > 0 ? `<span class="won">+${fu(won)}</span>` : '';
    const top = y < 50;
    html += `<div class="${cls}" style="left:${x}%;top:${y}%">${top ? '' : desc + wonTxt}<div class="cards">${cards}</div><div class="plate"><span class="nm">${esc(p.isHero ? 'You' : p.name)}</span><span class="meta"><span>${p.pos}</span><span class="stk">${fu(p.stack)}</span></span>${ty}${apill}</div>${top ? desc + wonTxt : ''}</div>`;
    if (p.committed > 0 && !G.over) {
      const bx = 50 - rx * 0.58 * Math.sin(th), by = 50 + ry * 0.5 * Math.cos(th) + (top ? 4 : -2);
      html += `<div class="bet" style="left:${bx}%;top:${by}%"><i class="chip"></i>${fu(p.committed)}</div>`;
    }
    if (j === btn) {
      const dx = 50 - rx * 0.72 * Math.sin(th + 0.32), dy = 50 + ry * 0.68 * Math.cos(th + 0.32);
      html += `<div class="dealer" style="left:${dx}%;top:${dy}%" aria-label="Dealer button">D</div>`;
    }
  });
  $('#seats').innerHTML = html;
  let b = '';
  for (let i = 0; i < 5; i++) b += G.board[i] != null ? cardHTML(G.board[i], 'b' + i) : '<span class="slot"></span>';
  $('#board').innerHTML = b;
  seen = seenNext; seenNext = null;
  $('#pot').textContent = 'Pot ' + fub(PT.potOf(G));
  const fmt = G.cfg.format === 'mtt' ? (G.prizes ? (G.cfg.stage === 'bubble' ? 'Bubble' : 'Final table') : 'Tournament') : 'Cash';
  $('#ctx').textContent = `${fmt} · ${n === 2 ? 'Heads-up' : n + '-handed'} · ${STREET[G.street]}`;
  renderRunbar(); renderSpot(); renderLog(); renderActions();
}
/* Each seat's last action on this street (folds stay for the rest of the hand); none once the hand is over */
function actPills() {
  if (G.over) return G.players.map(() => null);
  // folds and all-ins stay shown on later streets; everything else is this street's last action
  const out = G.players.map(p => p.folded ? { t: 'Fold', c: 'fold' } : p.allIn ? { t: 'All-in', c: 'allin' } : null);
  let n = 0;
  for (const x of G.history) {
    if (x.street !== G.street || x.kind === 'post' || x.kind === 'fold') continue;
    let t, c = x.kind;
    if (x.kind === 'check') t = 'Check';
    else if (x.kind === 'call') { if (G.street === 0 && n === 0) { t = 'Limp'; c = 'limp'; } else t = 'Call ' + fu(x.to); }
    else { n++; t = (G.street === 0 ? (n === 1 ? 'Raise ' : (n + 1) + '-bet ') : n === 1 ? 'Bet ' : n === 2 ? 'Raise ' : n + '-bet ') + fu(x.to); c = n === 1 && G.street > 0 ? 'bet' : 'raise'; }
    if (x.allIn) { t = 'All-in ' + fu(x.to); c = 'allin'; }
    if (!G.players[x.i].folded) out[x.i] = { t, c };
  }
  return out;
}
function renderSpot() {
  const p = G.players[G.hero], meta = G.meta || {};
  const opp = G.players.filter(q => !q.isHero && !q.folded);
  const eff = PT.effStack(G, G.hero);
  let title = meta.sitLabel || 'Natural deal';
  if (play.kind === 'drill') title = DRILL[play.type] + ' · ' + (play.rec.label || 'drill');
  if (play.kind === 'replay') title = 'Replay · ' + (play.rec.label || 'hand');
  let h = `<h2>${esc(title)}</h2>`;
  // SPR: effective stack over the pot as the street began (bets already made this street go back into the stacks)
  let spr = '';
  if (G.street >= 1) { const p0 = PT.potOf(G) - G.players.reduce((s, q) => s + q.committed, 0); if (p0 > 0) spr = ` · <abbr title="Stack-to-pot ratio: effective stack over the pot at the start of the ${STREET[G.street].toLowerCase()}">SPR</abbr> ${(eff * BB / p0).toFixed(1)}`; }
  h += `<p>You are ${p.pos} with ${fb(p.stack + p.committed)}bb${G.cfg.ante ? ', big-blind ante in play' : ''}. Effective stack ${eff.toFixed(1)}bb${spr}.</p>`;
  const hideT = typesHidden();
  if (opp.length) h += `<p class="muted">Still in: ${opp.map(q => `${esc(q.name)} (${q.pos}${hideT ? '' : ', ' + esc(typeOf(q.type).label.toLowerCase())})`).join(', ')}</p>`;
  if (G.prizes) {
    // run hands carry ICM figures relative to the min-cash already locked up; show the real payouts instead
    const strain = G.bf && G.bf[G.hero] && G.bf[G.hero].some((x, j) => j !== G.hero && !G.players[j].folded && x > 1.01);
    const rk = play.kind === 'run' ? play.run.kind : play.rec ? play.rec.mode : meta.mode;
    let pays;
    if (play.kind === 'run') {
      const P = play.run.payouts;
      pays = (P.length <= 4 ? `payouts ${P.map(pc).join(' / ')}` : `${P.length} places paid, first gets ${pc(P[0])}`) + (play.run.status === 'live' ? `, ${PT.remaining(play.run)} players left` : '');
    } else if (rk === 'sng' || rk === 'mtt') pays = 'tournament payouts from the original run apply';
    else pays = `payouts ${G.prizes.map(pc).join(' / ')}`;
    h += `<p class="muted">ICM: ${pays}.${strain ? ' Chips you lose cost more than chips you win.' : ''}</p>`;
  }
  if (play.kind === 'spot' && G.cfg.stage === 'bubble' && G.n !== S.n) h += `<p class="muted">Bubble spots play ${G.n}-handed with ${G.prizes ? G.prizes.length : G.n - 1} paid, like the end of a sit &amp; go, so the money bubble is in play.</p>`;
  if (G.over) {
    const net = G.results.net[G.hero] / BB, lost = H.decisions.reduce((s, d) => s + d.loss, 0);
    const good = H.decisions.filter(d => d.v === 'best').length;
    h += `<div class="summary" style="margin-top:10px"><div class="big">${net >= 0 ? 'Won' : 'Lost'} ${Math.abs(net).toFixed(1)}bb</div>`;
    if (exam()) h += `<p class="muted">${H.decisions.length ? 'Exam mode: grades stay hidden until the report.' : 'No decisions for you this hand.'}</p>`;
    else h += H.decisions.length ? `<p>EV lost this hand: <b>${lost.toFixed(2)}bb</b> over ${H.decisions.length} decision${H.decisions.length > 1 ? 's' : ''} (${good} on the best line). Results swing; EV lost is the score that counts.</p>` : '<p class="muted">No graded decisions this hand.</p>';
    if (play.kind === 'run' && play.run.status !== 'live') h += `<p class="runover">${esc(runOverText(play.run))}</p>`;
    h += '</div>';
  }
  const review = (G.over || play.kind === 'replay') && H.decisions.length && !exam() && !(play.rec && lockedRec(play.rec));
  if (review) h += reviewHTML();
  else if (H.decisions.length && !hideLive()) h += `<div class="decs">${H.decisions.map((d, i) => `<button class="dchip v-${d.v}" data-d="${i}" aria-pressed="${i === H.sel}">${STREET[d.street]}: ${VLABEL[d.v]}</button>`).join('')}</div>`;
  $('#spot').innerHTML = ux(h);
}
/* The hand review: every decision with its glyph (!! to ??), EV lost, Elo change (rated hands), a one-line takeaway
   (elo.js, no coach needed) and a retry from that exact spot */
const reviewRec = () => H.rec || (play && play.kind === 'replay' ? play.rec : null);
function reviewHTML() {
  const rec = reviewRec(), retry = rec && rec.hand && PT.canDrill(rec, 'exact') && !lockedRec(rec);
  const rows = H.decisions.map((d, i) => {
    const gl = PT.ELO.glyph(d), x = rec && rec.rated && ELO.S.deltas[rec.id + ':' + i];
    const elo = x ? `<span class="elo ${x.d >= 0 ? 'pos' : 'neg'}">Elo ${x.d >= 0 ? '+' : '−'}${Math.abs(x.d).toFixed(1)}</span>` : '';
    const ch = d.opts && d.opts[d.idx] ? d.opts[d.idx].label : '';
    return `<li class="rv${i === H.sel ? ' sel' : ''}"><button class="rvb" data-d="${i}" aria-pressed="${i === H.sel}"><span class="gl gl-${gl.cls}" title="${gl.label}">${gl.g}</span><span class="rvm"><b>${STREET[d.street]}</b> · you ${esc(ch.toLowerCase())}${d.loss > 0.005 ? ` · <span class="loss">−${d.loss.toFixed(2)}bb</span>` : ''} ${elo}</span></button><p class="rvt">${esc(PT.ELO.takeaway(d))}</p>${retry && rec.dec[i] && gl.cls !== 'best' && gl.cls !== 'exploit' ? `<button class="mini" data-retry="${i}">Retry this spot</button>` : ''}</li>`;
  }).join('');
  return `<h3 class="rvh">Hand review${rec && rec.rated ? ' <span class="badge rated">Rated</span>' : ''}</h3><ol class="review">${rows}</ol>`;
}
$('#spot').addEventListener('click', e => {
  const rb = e.target.closest('[data-retry]');
  if (rb && H) {
    const rec = reviewRec(), k = +rb.dataset.retry; if (!rec || !rec.dec[k]) return;
    clearTimeout(H.timer); H.auto = 0;
    const back = play.kind === 'drill' ? play.back : { slot: { G, H, play }, label: play.kind === 'replay' ? 'Back to the replay' : play.kind === 'spot' ? 'Back to the spot' : play.run.kind === 'cash' ? 'Back to the session' : 'Back to the tournament' };
    return startDrill(rec, 'exact', k, back);
  }
  const b = e.target.closest('[data-d]'); if (!b || !H) return;
  const d = H.decisions[+b.dataset.d];
  if (play && play.kind === 'replay' && d) return replayGo(d.hi);
  H.sel = +b.dataset.d; renderSpot(); renderGrade();
});
function renderLog() {
  const cur = play && play.kind === 'replay' ? H.log.reduce((b, l, i) => l.pos && !l.res ? i : b, -1) : -1;
  $('#log').innerHTML = ux(H.log.map((l, i) => l.ev ? `<div class="evt">${esc(l.ev)}</div>` : l.st != null
    ? `<div class="st">${l.label ? esc(l.label) : STREET[l.st]} ${l.board.slice(l.st === 1 ? 0 : l.st === 0 ? 5 : l.label ? 0 : l.board.length - 1).map(c => cardHTML(c)).join('')}</div>`
    : `<div class="${l.me ? 'me' : ''}${i === cur ? ' cur' : ''}">${l.res ? '' : `<span class="muted">${l.pos}</span> `}${esc(l.who)} ${esc(l.txt)}</div>`).join(''));
  const lg = $('#log'); lg.scrollTop = lg.scrollHeight;
}
function renderActions() {
  const el = $('#actions');
  if (!G || !play) return;
  if (play.kind === 'replay') return renderReplayControls(el);
  if (G.over || H.dailyDone) return renderEnd(el);
  if (!heroTurn()) {
    const p = G.players[G.toAct];
    el.innerHTML = `<span class="status">${p ? esc(p.name) + ' is thinking…' : 'Dealing…'}</span>`;
    return;
  }
  if (play.kind === 'daily' && H.evalErr && !H.E) { el.innerHTML = '<span class="status">Could not grade this spot.</span> <button class="btn" id="aRetry">Try again</button>'; $('#aRetry').onclick = () => { H.evalErr = false; renderActions(); step(); }; return; }
  if ((!H.E && !H.evalErr) || H.solving) { el.innerHTML = '<span class="status" role="status">Your turn. <span class="solving">Solving…</span></span>'; return; }
  const L = PT.legal(G, G.hero);
  const opts = H.E ? H.E.opts.filter(o => !o.custom) : [{ kind: L.toCall ? 'fold' : 'check', label: L.toCall ? 'Fold' : 'Check' }, ...(L.toCall ? [{ kind: 'call', label: 'Call ' + fb(L.callAmt) }] : [])];
  const cls = o => o.kind === 'fold' ? 'fold' : o.kind === 'call' || o.kind === 'check' ? 'call' : o.to >= L.maxTo ? 'jam' : 'raise';
  // under each label: a bet's size as a share of the pot after calling (postflop) or a multiple of the bet faced (preflop)
  const pot0 = PT.effPot(G, G.hero), cb0 = G.curBet;
  const sub = o => o.kind === 'check' ? 'free' : o.kind !== 'raise' ? '' : o.to >= L.maxTo ? 'all-in' : G.street === 0 ? (cb0 > 0 ? (o.to / cb0).toFixed(1) + '×' : '') : Math.round((o.to - cb0) / Math.max(1, pot0 + L.toCall) * 100) + '% pot';
  let h = `<div class="acts one">${opts.map((o, i) => `<button class="act ${cls(o)}" data-o="${i}"${i < 9 ? ` aria-keyshortcuts="${i + 1}"><kbd class="kb" aria-hidden="true">${i + 1}</kbd>` : '>'}${esc(ux(o.label))}${sub(o) ? `<small>${sub(o)}</small>` : ''}</button>`).join('')}</div>`;
  const sizer = L.canRaise && L.maxTo > L.minTo && play.kind !== 'daily'; // a Daily Cup spot offers only its listed options
  if (sizer) {
    const def = (opts.find(o => o.kind === 'raise') || { to: L.minTo }).to;
    const word = G.street > 0 && G.curBet === 0 ? 'Bet' : 'Raise to';
    h += `<div class="custom"><label class="kbd" for="aRange">Custom size</label><input type="range" id="aRange" min="${L.minTo}" max="${L.maxTo}" step="10" value="${def}"><input type="number" id="aNum" min="${L.minTo / BB}" max="${L.maxTo / BB}" step="0.1" value="${fb(def)}" inputmode="decimal" aria-label="Size in big blinds"><button class="act raise" id="aGo">${word} <span id="aLbl">${fu(def)}</span>${S.unit === 'chips' ? '' : 'bb'} <span id="aPct" class="pct"></span></button></div>`;
  }
  // the buttons show their number keys; this line lists the letter keys (keyboard devices only)
  const also = [opts.some(o => o.kind === 'fold') ? 'F fold' : '', 'C ' + (L.toCall ? 'call' : 'check'), sizer ? 'R size' : '', L.canRaise && play.kind !== 'daily' ? 'A all-in' : ''].filter(Boolean);
  h += `<span class="kbd kbonly">Also: ${also.join(' · ')}</span>`;
  el.innerHTML = h;
  el.querySelectorAll('[data-o]').forEach(b => b.onclick = () => choose(opts[+b.dataset.o]));
  const r = $('#aRange');
  if (r) {
    // size as % of the pot after calling (postflop) or as a multiple of the bet faced (preflop)
    const pot = PT.effPot(G, G.hero), cb = G.curBet;
    const pct = to => G.street === 0 ? (cb > 0 ? '· ' + (to / cb).toFixed(1) + '×' : '') : '· ' + Math.round((to - cb) / Math.max(1, pot + L.toCall) * 100) + '% pot';
    const sync = to => { to = Math.max(L.minTo, Math.min(L.maxTo, Math.round(to / 10) * 10)); r.value = to; $('#aLbl').textContent = fu(to); $('#aPct').textContent = pct(to); return to; };
    $('#aPct').textContent = pct(+r.value);
    const num = $('#aNum');
    r.oninput = () => { const to = sync(+r.value); num.value = fb(to); };
    num.oninput = () => { const x = +num.value; if (x > 0) sync(Math.round(x * BB)); }; // follow typing without rewriting the box
    num.onchange = () => { num.value = fb(sync(Math.round(+num.value * BB) || L.minTo)); };
    num.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); num.onchange(); $('#aGo').click(); } };
    $('#aGo').onclick = () => choose({ kind: 'raise', to: sync(+r.value) });
  }
}
const worstIdx = rec => rec.dec.reduce((b, d, i) => d.loss > rec.dec[b].loss ? i : b, 0);
function renderEnd(el) {
  const k = play.kind, run = k === 'run' ? play.run : null;
  let pri;
  if (k === 'spot') pri = `<button class="btn pri" id="aNext">Next spot</button>${tab === 'pick' ? '<button class="btn ghost" id="aEdit">Change spot</button>' : ''}`;
  else if (run) pri = run.status === 'live' ? '<button class="btn pri" id="aNext">Next hand</button>' : '<button class="btn pri" id="aNext">See the report</button>';
  else if (k === 'lesson') pri = '<button class="btn pri" id="aNext">Next hand</button><button class="btn ghost" id="aBack">Back to Train</button>';
  else if (k === 'daily') { const nx = PT.DAILY.nextSpot(DLY.L.days[play.key]); pri = `<button class="btn pri" id="aNext">${nx >= 0 ? `Next spot (${nx + 1} of ${PT.DAILY.N})` : 'See the result'}</button><button class="btn ghost" id="aBack">Back to the Daily Cup</button>`; }
  else if (play.review) pri = `${reviewsDue().length ? '<button class="btn pri" id="aNext">Next review</button>' : ''}<button class="btn${reviewsDue().length ? ' ghost' : ' pri'}" id="aBack">Back to Train</button>`;
  else pri = `<button class="btn pri" id="aNext">Drill again</button><button class="btn ghost" id="aBack">${esc(play.back && play.back.label || 'Back')}</button>`;
  pri = pri.replace('id="aNext">', 'id="aNext" aria-keyshortcuts="N"><kbd class="kb" aria-hidden="true">N</kbd>');
  let h = `<div class="acts">${pri}</div>`;
  if (k === 'lesson') { const st = PT.LADDER.lessonStat(LAD.L, play.les), L = PT.LADDER.lessonOf(play.les); h += `<p class="muted">${esc(L.name)}: ${st.done ? '<b>passed</b>' : `${st.n} of ${st.need} decisions`} · ${pc(st.good)} good · ${st.bl} blunder${st.bl === 1 ? '' : 's'} (to pass: ${pc(PT.LADDER.GOOD_MIN)} best line or inaccuracy and at most ${PT.LADDER.LES_BL} blunder, over your latest ${st.need})</p>`; }
  if (play.review && play.result) { const r = play.result; h += `<p class="muted">Review: ${r.retired ? '<b>fixed for good</b>, this one leaves the queue' : PT.LADDER.passOf(r.v) ? `<b>passed</b>, next review in ${PT.LADDER.IV[r.box]} day${PT.LADDER.IV[r.box] === 1 ? '' : 's'}` : '<b>not yet</b>, it comes back tomorrow'}. ${reviewsDue().length} more due.</p>`; }
  const hr = H.rec;
  if (hr && !exam()) h += `<div class="qnote"><button class="star" id="aStar" aria-pressed="${!!hr.star}" aria-label="${hr.star ? 'Remove star' : 'Star this hand'}" title="Star this hand (S)">★</button><details id="aNoteD"${hr.note ? ' open' : ''}><summary>${hr.note ? 'Your note' : 'Add a note'}</summary><textarea id="aNote" rows="2" maxlength="2000" placeholder="What did you learn from this hand?" aria-label="Note for this hand">${esc(hr.note || '')}</textarea></details></div>`;
  if (H.auto) h += '<div class="autonext"><span class="status">Dealing the next hand…</span><button class="mini" id="aStop">Stay on this hand</button></div>';
  const rec = k === 'drill' ? play.rec : H.rec;
  if (rec && rec.hand && !exam()) {
    const types = Object.keys(DRILL).filter(t => PT.canDrill(rec, t));
    const cur = k === 'drill' ? play.k : (H.drillK != null ? H.drillK : exam() ? 0 : worstIdx(rec));
    const pickDec = k !== 'drill' && rec.dec.length > 1;
    h += `<div class="drill"><span class="kbd">${k === 'drill' ? 'Try another drill of the same spot' : 'Drill this spot'}</span><div class="acts">${types.map(t => `<button class="act drillb" data-drill="${t}">${DRILL[t]}</button>`).join('')}</div>`;
    if (pickDec) h += `<label class="fld">From which decision<select id="aDec">${rec.dec.map((d, i) => `<option value="${i}"${i === cur ? ' selected' : ''}>${STREET[d.st]}: ${exam() ? 'decision ' + (i + 1) : VLABEL[d.v]}, you ${esc(String(d.ch).toLowerCase())}</option>`).join('')}</select></label>`;
    h += '</div>';
  }
  const also = [hr && !exam() ? 'S star' : '', coach.ok && H.decisions.length && !exam() ? 'E explain' : '', H.auto ? 'Space stay on this hand' : ''].filter(Boolean);
  if (also.length) h += `<span class="kbd kbonly">Also: ${also.join(' · ')}</span>`;
  el.innerHTML = ux(h);
  const stopAuto = () => { if (H && H.auto) { clearTimeout(H.timer); H.auto = 0; const a = el.querySelector('.autonext'); if (a) a.remove(); } };
  if ($('#aStar')) $('#aStar').onclick = () => { stopAuto(); toggleStar(hr); };
  const nt = $('#aNote');
  if (nt) {
    $('#aNoteD').ontoggle = () => { if ($('#aNoteD').open) { stopAuto(); nt.focus(); } };
    nt.onfocus = stopAuto;
    const typed = () => { if (NOTE.rec && NOTE.rec !== hr) flushNote(); hr.note = nt.value.slice(0, 2000); NOTE.rec = hr; };
    nt.oninput = () => { typed(); clearTimeout(NOTE.t); NOTE.t = setTimeout(flushNote, 500); };
    nt.onchange = () => { typed(); flushNote(); toast('Note saved.'); };
  }
  if ($('#aNext')) $('#aNext').onclick = () => { if (H) { clearTimeout(H.timer); H.auto = 0; } if (run && run.status !== 'live') showReport(run.id); else if (play.review) startReview(); else if (k === 'daily') startDaily(play.key); else nextHand(); };
  if ($('#aEdit')) $('#aEdit').onclick = () => { fillPick(); openSheet('#pickSheet'); };
  if ($('#aBack')) $('#aBack').onclick = goBack;
  if ($('#aStop')) $('#aStop').onclick = () => { clearTimeout(H.timer); H.auto = 0; renderActions(); };
  if ($('#aDec')) $('#aDec').onchange = e => { H.drillK = +e.target.value; };
  el.querySelectorAll('[data-drill]').forEach(b => b.onclick = () => {
    clearTimeout(H.timer); H.auto = 0;
    if (k === 'drill') return startDrill(play.rec, b.dataset.drill, play.k, play.back);
    const kk = $('#aDec') ? +$('#aDec').value : exam() ? 0 : worstIdx(rec);
    const label = k === 'spot' ? 'Back to the spot' : k === 'lesson' ? 'Back to the lesson' : k === 'daily' ? 'Back to the Daily Cup' : run.kind === 'cash' ? 'Back to the session' : 'Back to the tournament';
    startDrill(rec, b.dataset.drill, kk, { slot: { G, H, play }, label });
  });
}
function startLesson(id) {
  if (!PT.LADDER.lessonOf(id)) return;
  park(); play = { kind: 'lesson', les: id, back: { view: 'train', label: 'Back to Train' } };
  nextHand();
}
/* Blunder Queue items that can be reviewed now: their hand is still saved and not part of a live exam run */
function reviewsDue() {
  const byId = new Map(HIST.list.map(r => [r.id, r]));
  return PT.LADDER.qDue(LAD.L, Date.now(), key => { const [id, k] = key.split(':'), r = byId.get(id); return !!(r && r.dec[+k] && r.hand && !lockedRec(r)); });
}
function startReview() {
  const key = reviewsDue()[0];
  if (!key) { G = null; H = null; play = null; return showView('train'); }
  const [id, k] = key.split(':'), rec = HIST.list.find(r => r.id === id), it = LAD.L.q[key];
  if (H) clearTimeout(H.timer);
  play = { kind: 'drill', rec, type: PT.LADDER.drillType(it), k: +k, back: { view: 'train', label: 'Back to Train' }, review: key };
  nextHand();
}
function startDrill(rec, type, k, back) {
  if (H) clearTimeout(H.timer);
  play = { kind: 'drill', rec, type, k, back };
  nextHand();
}
function goBack() {
  const b = play && play.back;
  if (H) clearTimeout(H.timer);
  if (b && b.slot) return restore(b.slot);
  G = null; H = null; play = null;
  if (b && b.view === 'report') { RV.id = b.id; showPane('results'); renderResults(); }
  else if (b && b.view) showView(b.view);
  else setTab(tab, { fresh: true });
}

/* ---------- Grading panel ---------- */
/* "42% Check / 58% Bet 7.5bb (75%)": a solver's frequencies for this hand, options played at least 1% of the time */
function solverMix(d) {
  if (!d.solve || !['River CFR', 'Street CFR', 'Exact turn', 'Push/fold CFR', 'Preflop table'].includes(d.solve.m)) return '';
  const xs = d.opts.filter((o, i) => o.freq != null && o.freq >= 0.01 && (!o.custom || i === d.idx));
  if (!xs.length) return '';
  return xs.sort((a, b) => b.freq - a.freq).map(o => Math.round(o.freq * 100) + '% ' + o.label).join(' / ');
}
/* The opening of the "provisional" note, or '': a quick river grade (River CFR) or quick turn grade (Street CFR) at a
   line the opponent rarely takes in its solve, which the converged solve may value differently (tests/t_reroot.js;
   docs/accuracy, sections 4 and 5: a quick turn grade at a 0.47% line picked a shove that cost 135% of the pot).
   Not once the final grade has landed, for a saved decision, or when the quick solve already re-rooted. */
function rareNote(d) {
  const s = d.solve;
  if (!s || !(s.m === 'River CFR' || (s.m === 'Street CFR' && d.street === 2))) return '';
  if (s.deep === 'done' || s.saved || s.rerooted || s.share == null || !(s.share < PT.PROVISIONAL_SHARE)) return '';
  return `Provisional: ${s.share < 0.01 ? 'less than 1%' : `only about ${Math.round(100 * s.share)}%`} of your opponent's range plays the hand this way in the quick solve. A quick solve can misjudge a line that rare. `;
}
/* "Lookahead · 4 ms" now; the CFR solvers add their exploitability, e.g. "River CFR · 18 ms · 0.14% pot", and a
   river solve run in WebAssembly says so ("· WebAssembly") */
function solveBadge(s) {
  const ms = s.ms == null ? '' : s.ms < 1 ? '<1 ms' : s.ms < 1000 ? Math.round(s.ms) + ' ms' : (s.ms / 1000).toFixed(1) + ' s';
  const eng = s.engine && /^wasm/.test(s.engine) ? 'WebAssembly' + (s.engine === 'wasm-mt' ? ' (threads)' : '') : '';
  // the deep grade's state: refining (the quick grade shows meanwhile), refined, or why it could not be had
  const deep = s.deep === 'run' ? 'refining: exact solve running' : s.deep === 'done' ? 'refined' : s.deep === 'fail' ? 'exact solve unavailable' + (s.deepWhy ? ` (${s.deepWhy})` : '') : s.deep === 'skip' ? 'exact solve skipped' : '';
  return [s.m === 'River CFR' && s.deep === 'done' ? 'River CFR (deep)' : s.m, ms, s.expl != null ? (s.expl * 100).toFixed(s.expl < 0.001 ? 3 : 2) + '% pot' : '', eng, deep].filter(Boolean).join(' · ');
}
/* An exact turn solve's bet sizes, " (bets of 33%, 75% and 150% of the pot or all-in on the turn, 75% of the pot or
   all-in on the river)"; '' without them (saved hands keep only the method) */
// the rake the EVs are after (cash games with rake), for the grade's explanation
const rakeTxt = d => d.rake ? ` EVs are after the rake (${+(d.rake.pct * 100).toFixed(2)}% of the pot${Number.isFinite(d.rake.cap) ? ` up to ${+d.rake.cap.toFixed(2)}bb` : ''}, from every pot that sees a flop).` : '';
function treeSizes(z, fellBack) {
  if (!z || !z.turn || !z.river) return '';
  const list = xs => xs.length > 1 ? xs.slice(0, -1).join(', ') + ' and ' + xs[xs.length - 1] : xs[0];
  const one = t => t.bets && t.bets.length ? list(t.bets.map(x => Math.round(x * 100) + '%')) + ' of the pot' + (t.allIn ? ' or all-in' : '') : t.allIn ? 'all-in' : 'checks only';
  return ` (bets of ${one(z.turn)} on the turn, ${one(z.river)} on the river${fellBack ? '; a tree with more river sizes did not settle within the time limit' : ''})`;
}
function renderGrade() {
  const box = $('#grade');
  const d = H && H.decisions[H.sel];
  if (!d || hideLive()) { box.hidden = true; if (hideLive()) box.innerHTML = ''; return; }
  box.hidden = false;
  const best = d.opts[d.best], ch = d.opts[d.idx];
  const close = d.v === 'best' && d.idx !== d.best;
  const list = d.opts.map((o, i) => ({ o, i })).filter(x => !x.o.custom || x.i === d.idx);
  // Balanced: EV against balanced opponents (what the grade uses). vs. Table: EV against these opponents' styles.
  const hideT = typesHidden(), hasAct = !hideT && d.opts.some(o => o.act != null);
  const view = hasAct && S.evView === 'act' ? 'act' : 'base', val = o => view === 'act' ? o.act : o.ev;
  const topAct = view === 'act' ? list.reduce((b, x) => val(x.o) > val(b.o) ? x : b, list[0]).i : -1;
  // Beginner reads "wins on average"; the other levels read EV (the same number)
  const beg = S.level === 'beginner', evW = beg ? 'wins on average' : 'EV';
  if (!d.rng && play && play.kind === 'replay' && play.step === d.hi && G && !G.over) d.rng = rangeSnap(G.hero); // replays rebuild it from the replayed hand
  if (GT.d !== d) { GT.d = d; GT.tab = 'grade'; RNG.sel = -1; RNG.cell = -1; } // each new decision opens on its grade, then on Your strategy
  const hasRng = !beg && (!!(d.rng && d.rng.length) || !!d.hs), onRng = hasRng && GT.tab === 'ranges';
  let h = hasRng ? `<div class="gtabs" role="tablist" aria-label="Grade panel"><button role="tab" data-gt="grade" aria-selected="${!onRng}">Grade</button><button role="tab" data-gt="ranges" aria-selected="${onRng}">Ranges</button></div>` : '';
  h += '<div class="gbody">';
  const evSeg = hasAct ? `<div class="seg evpill" role="group" aria-label="${onRng ? 'Read the range against' : 'Show EV against'}"><button data-ev="base" aria-pressed="${view === 'base'}">Balanced</button><button data-ev="act" aria-pressed="${view === 'act'}">vs. Table</button></div>` : '';
  if (onRng) {
    const nR = d.rng ? d.rng.length : 0, me = !!d.hs && (RNG.sel === 'me' || RNG.sel === -1 || !nR); // "Your strategy" comes first, so it opens first
    const who = [d.hs ? `<button data-rv="me" aria-pressed="${!!me}">Your strategy</button>` : '', ...(d.rng || []).map((x, j) => `<button data-rv="${x.i}" aria-pressed="${!me && ((d.rng.find(y => y.i === RNG.sel) || d.rng[0]) === x)}">${esc(x.name)}'s range</button>`)].join('');
    if ((d.hs ? 1 : 0) + nR > 1) h += `<div class="seg rsel" role="group" aria-label="Whose range">${who}</div>`;
    h += me ? heroHTML(d) : evSeg + rangeHTML(d, hideT);
  }
  else {
    const gl0 = PT.ELO.glyph(d), gl = hideT && gl0 === PT.ELO.GLYPH.exploit ? PT.ELO.GLYPH.best : gl0; // !! would give the styles away
    const vc = gl.cls === 'exploit' ? 'exploit' : d.v;
    const lossTxt = d.loss < 0.005 ? '0.00bb' : '−' + d.loss.toFixed(2) + 'bb';
    const share = d.potBB > 0 ? d.loss / d.potBB : null;
    let shareTxt = d.loss < 0.005 ? 'nothing given away' : share == null ? '' : (share < 0.01 ? 'under 1%' : Math.round(share * 100) + '%') + ' of the pot';
    if (vc === 'exploit' && d.loss >= 0.005) shareTxt = 'vs balanced play; it gains against this table';
    h += `<div class="vhead v-${vc}"><span class="vb gl-${gl.cls}" title="${esc(gl.label)}" aria-hidden="true">${gl.g}</span><span class="vl">${gl.cls === 'exploit' ? 'Exploit' : close ? 'Close spot' : VLABEL[d.v]}</span><span class="loss">${lossTxt}${shareTxt ? `<small>${shareTxt}</small>` : ''}</span></div>`;
    h += `<p class="note">${notes(d).map(esc).join(' ')}</p>`;
    const row = (cls, k, o) => `<div class="ybr ${cls}"><span class="k">${k}</span><b>${esc(o.label)}</b><span class="v">${sgn(val(o))}bb<small>${evW}</small></span></div>`;
    h += `<div class="yb">${d.idx === d.best ? row('you top', 'Your choice · best', ch) : row('you', 'Your choice', ch) + row('best', 'Best', best)}</div>`;
    h += evSeg;
    const mix = solverMix(d);
    if (mix) h += `<p class="mix"><b>Solver mix</b> with your hand: ${esc(mix)}</p>`;
    const anyF = list.some(x => x.o.freq != null);
    const rows = list.map(({ o, i }) => `<tr class="${i === d.best ? 'isbest' : ''}"><td>${esc(o.label)}${i === d.idx ? '<span class="yt">YOU</span>' : ''}${i === topAct && i !== d.best ? '<span class="tt">TOP VS TABLE</span>' : ''}</td>${anyF ? `<td class="n">${o.freq == null ? '–' : Math.round(o.freq * 100) + '%'}</td>` : ''}<td class="n">${sgn(val(o))}bb</td></tr>`).join('');
    const solved = d.solve && (d.solve.m === 'River CFR' || d.solve.m === 'Exact turn'), pfSolved = d.solve && d.solve.m === 'Push/fold CFR', stSolved = d.solve && d.solve.m === 'Street CFR';
    const exTurn = d.solve && d.solve.m === 'Exact turn', refining = d.solve && d.solve.deep === 'run';
    const how = view === 'act' ? `${beg ? 'Wins on average' : 'EV'} ${S.unit === 'chips' ? 'in chips' : 'in big blinds'} from this point, against these opponents as they really play${solved || stSolved ? ' (the solver locks their style into its strategy and finds your best answer)' : ''}. The grade still compares against balanced play. Folding is 0.${rakeTxt(d)}` : `${beg ? 'Wins on average' : 'EV'} ${S.unit === 'chips' ? 'in chips' : 'in big blinds'} from this point, against balanced opponents. Folding is 0.${rakeTxt(d)} ${exTurn ? `Solved exactly for this heads-up turn: the betting on the turn, every river card and the betting on the river${treeSizes(d.solve.sizes, d.solve.fellBack)}.` : solved ? 'Solved exactly for this heads-up river.' : stSolved ? `Solved for this heads-up ${d.street === 1 ? 'flop' : 'turn'} one street deep: the betting on this street is an equilibrium, the later streets are estimated from equity over every runout, adjusted for how well each kind of hand plays on.` : pfSolved ? 'Fold and all-in come from the solved push/fold game; any other option is a one-step lookahead estimate.' : 'Estimated with a one-step lookahead, not a full solver.'}`;
    h += `<details class="allopt" id="optD"${GT.opts ? ' open' : ''}><summary>${GT.opts ? 'Hide the options' : `Show all ${list.length} options`}</summary><div class="in2"><table class="optt"><thead><tr><th>Option</th>${anyF ? '<th class="n">Solver uses</th>' : ''}<th class="n">${beg ? 'Wins on avg' : 'EV'}</th></tr></thead><tbody>${rows}</tbody></table>${anyF ? `<p class="muted">"Solver uses" is how often the balanced strategy picks each option with your exact hand.</p>` : ''}<p class="muted">${how}</p></div></details>`;
    const rareTxt = rareNote(d), rare = !!rareTxt;
    if (refining) h += `<p class="muted refining" role="status">${rareTxt}An exact ${d.street === 2 ? 'turn' : 'river'} solve is running in the background. This grade may still change.</p>`;
    else if (rare) h += `<p class="muted refining" role="status">${rareTxt}Treat this grade with care${S.deep === false ? ', or turn on "Refine turn and river grades with an exact solve" in Settings for a final grade' : ''}.</p>`;
    if (d.solve && !d.solve.saved && S.solveBadge !== false) { const w = d.solve.where === 'worker' ? 'computed in a background worker' : 'computed on the page'; h += `<p class="solvebadge" title="${w[0].toUpperCase() + w.slice(1)}" aria-label="${esc(solveBadge(d.solve))}, ${w}">${esc(solveBadge(d.solve))}</p>`; }
    if (d.exploit && !hideT) {
      const types = [...new Set(d.facts.opp.filter(o => o.type !== 'reg').map(o => typeOf(o.type).label.toLowerCase()))];
      h += `<div class="exploit"><b>Exploit note.</b> Against this ${esc(types.join(' and ') || 'table')}, the most profitable play is <b>${esc(d.exploit.label)}</b>: ${d.exploit.gain.toFixed(2)}bb more than ${esc(best.label.toLowerCase())} would make against them.${d.exploit.lossAct > 0.05 ? ` Against their real tendencies your move gives up ${d.exploit.lossAct.toFixed(2)}bb.` : ' Your move already captures that.'}</div>`;
    }
    h += '<div class="coach" id="coachBox"></div>';
  }
  h += '</div>';
  box.innerHTML = ux(h);
  box.querySelectorAll('[data-gt]').forEach(b => b.onclick = () => { GT.tab = b.dataset.gt; renderGrade(); });
  const od = box.querySelector('#optD');
  if (od) od.ontoggle = () => { GT.opts = od.open; od.querySelector('summary').textContent = od.open ? 'Hide the options' : `Show all ${list.length} options`; };
  box.querySelectorAll('[data-rv]').forEach(b => b.onclick = () => { RNG.sel = b.dataset.rv === 'me' ? 'me' : +b.dataset.rv; RNG.cell = -1; renderGrade(); });
  const rg = box.querySelector('.rgrid');
  if (rg) {
    rg.onclick = e => { const c = e.target.closest('[data-c]'); if (!c) return; RNG.cell = +c.dataset.c; renderGrade(); $('#grade .rgrid').focus(); };
    rg.onkeydown = e => {
      const mv = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -13, ArrowDown: 13, Home: -999, End: 999 }[e.key]; if (mv == null) return;
      e.preventDefault(); e.stopPropagation(); const c = RNG.cell < 0 ? 0 : RNG.cell, n = c + mv;
      RNG.cell = mv === -999 ? c - c % 13 : mv === 999 ? c - c % 13 + 12 : n < 0 || n > 168 || (Math.abs(mv) === 1 && Math.floor(n / 13) !== Math.floor(c / 13)) ? c : n;
      renderGrade(); $('#grade .rgrid').focus();
    };
  }
  box.querySelectorAll('[data-ev]').forEach(b => b.onclick = () => { S.evView = b.dataset.ev; store('pdt-settings', S); renderGrade(); });
  if (!onRng) paintCoach(d);
}
/* "Your strategy": the solver's whole-range strategy for you at this decision. Each square splits into its actions'
   shares (classes you never reach here are struck out); your hand is outlined; a square lists its combos by suit. */
const HSCOL = k => k === 'fold' ? '#5b6678' : k === 'check' || k === 'call' ? '#4a78b5' : null;
const BETCOL = ['#e0a040', '#d9803a', '#c95f36', '#b04545', '#943150', '#78204a', '#5a1640']; // smallest bet to all-in (all-in always takes the last)
function heroHTML(d) {
  const S0 = d.hs, k = S0.k, cols = [];
  let nb = 0; for (let a = 0; a < k; a++) cols.push(HSCOL(S0.kinds[a]) || (/^All-in/.test(S0.labels[a]) ? BETCOL[BETCOL.length - 1] : BETCOL[Math.min(BETCOL.length - 2, nb++)]));
  const hh = G && G.players[G.hero].hand, mine = hh && hh.length === 2 ? PT.classOf(hh[0], hh[1]) : -1;
  const mineIn = mine >= 0 && S0.ids.indexOf(PT.CIDX[hh[0] * 52 + hh[1]]) >= 0; // your two cards themselves, not just their class
  const br = c => S0.b ? S0.b[c] : S0.m[c];
  // aggregate mix over the whole range
  const tot = new Float64Array(k); let all = 0;
  for (let c = 0; c < 169; c++) { const m = S0.m[c]; if (!(m > 0)) continue; all += m; for (let a = 0; a < k; a++) tot[a] += m * S0.g[a * 169 + c]; }
  const agg = `<div class="mixbar" style="height:10px;margin:6px 0">${cols.map((c, a) => `<i style="width:${all ? 100 * tot[a] / all : 0}%;background:${c}"></i>`).join('')}</div><div class="hleg">${S0.labels.map((l, a) => `<span><i style="background:${cols[a]}"></i>${esc(l)} <b>${all ? Math.round(100 * tot[a] / all) : 0}%</b></span>`).join('')}</div>`;
  let cells = '';
  for (let c = 0; c < 169; c++) {
    const nm = PT.className(c), on = (c === RNG.cell ? ' on' : '') + (c === mine ? ' mine' : '');
    if (!(S0.m[c] > 0)) { cells += `<span class="x${on}" data-c="${c}" title="${nm}: (almost) never in your range here">${nm}</span>`; continue; }
    let x = 0; const stops = [];
    for (let a = 0; a < k; a++) { const f = S0.g[a * 169 + c] * 100; if (f <= 0) continue; stops.push([cols[a], x, x + f]); x += f; }
    const bg = stops.length === 1 ? stops[0][0] : `linear-gradient(90deg,${stops.map(t => `${t[0]} ${t[1]}% ${t[2]}%`).join(',')})`; // one action: a plain colour
    cells += `<span class="${on.trim()}" data-c="${c}" style="background:${bg};opacity:${(0.45 + 0.55 * br(c)).toFixed(2)}" title="${nm}: ${S0.labels.map((l, a) => `${esc(ux(l))} ${Math.round(S0.g[a * 169 + c] * 100)}%`).join(', ')}">${nm}</span>`;
  }
  let sel = 'Click a square, or use the arrow keys, to see how the solver plays that hand.';
  if (RNG.cell >= 0) {
    const c = RNG.cell;
    if (!(S0.m[c] > 0)) sel = `<b>${PT.className(c)}</b>: (almost) never in your range here.`;
    else {
      const mixTxt = (j0, get) => S0.labels.map((l, a) => [l, get(a)]).filter(x => x[1] >= 0.01).sort((p, q) => q[1] - p[1]).map(x => `${Math.round(x[1] * 100)}% ${esc(x[0])}`).join(' · ');
      sel = `<b>${PT.className(c)}</b>: ${mixTxt(0, a => S0.g[a * 169 + c])}`;
      const ct = x => PT.RANKS[x >> 2] + SUITCH[x & 3], rows = [];
      for (let i = 0; i < S0.ids.length; i++) { const id = S0.ids[i]; if (PT.CCL[id] !== c) continue; rows.push(`<span class="cb cbw"><b class="s${PT.CA[id] & 3}">${ct(PT.CA[id])}</b><b class="s${PT.CB[id] & 3}">${ct(PT.CB[id])}</b> ${mixTxt(0, a => S0.cs[i * k + a])}</span>`); }
      if (rows.length) sel += `<span class="combos">${rows.join('')}</span>`;
    }
  }
  return `<p class="muted">How the balanced strategy plays every hand you can hold here. Brighter squares reach this spot more often; your hand is outlined.${mine >= 0 && !mineIn ? ` Your ${hh.map(cardTxt).join('')} almost never gets here in the range the solver gives you for this line, so it's left off${S0.m[mine] > 0 ? ` (other ${PT.className(mine)} combos are shown)` : ''}.` : ''}</p>${agg}<div class="rgrid hs" tabindex="0" role="group" aria-describedby="rcell" aria-label="Your strategy for every hand in your range. Arrow keys move between hands">${cells}</div><p class="rcell" id="rcell" aria-live="polite">${sel}</p>`;
}
/* the grade panel's open tab (Grade | Ranges) and whether the full option table is open; both stay across decisions */
const GT = { tab: 'grade', opts: false, d: null };
const RNG = { sel: -1, cell: -1 };
/* The Ranges tab: an opponent's range before your move on the 13×13 grid (brighter = more likely); click a square
   for its weight */
function rangeHTML(d, hideT) {
  const v = d.rng.find(x => x.i === RNG.sel) || d.rng[0];
  const act = !hideT && S.evView === 'act' && v.act, R = act ? v.act : v.base;
  if (!R) return '<p class="muted">No range to show for this decision.</p>';
  const who = '';
  const how = act ? `as a ${esc(typeOf(v.type).label.toLowerCase())} plays it` : 'read as a balanced player';
  let cells = '';
  for (let c = 0; c < 169; c++) {
    const a = R.g[c], nm = PT.className(c), on = c === RNG.cell ? ' on' : '';
    if (a < 0) { cells += `<span class="x${on}" data-c="${c}" title="${nm}: not possible with these cards">${nm}</span>`; continue; }
    const mix = (x, y) => Math.round(x + (y - x) * a);
    cells += `<span class="${on.trim()}" data-c="${c}" style="background:rgb(${mix(18, 76)},${mix(24, 201)},${mix(33, 240)})${a > 0.55 ? ';color:#04131b' : ''}" title="${nm}: ${Math.round(a * 100)}%">${nm}</span>`;
  }
  let sel = RNG.cell >= 0 ? (R.g[RNG.cell] < 0 ? `<b>${PT.className(RNG.cell)}</b>: not possible with these cards.` : `<b>${PT.className(RNG.cell)}</b>: ${Math.round(R.g[RNG.cell] * 100)}% as likely as their most likely hands.`) : 'Click a square, or use the arrow keys, to see how likely that hand is.';
  if (RNG.cell >= 0 && R.k) {
    // the square's combos by suit
    const cs = []; for (let k = 0; k < PT.NC; k++) if (PT.CCL[k] === RNG.cell) cs.push(k);
    const ct = c => PT.RANKS[c >> 2] + SUITCH[c & 3];
    sel += `<span class="combos">${cs.map(k => `<span class="cb${R.k[k] < 0 ? ' x' : ''}"><b class="s${PT.CA[k] & 3}">${ct(PT.CA[k])}</b><b class="s${PT.CB[k] & 3}">${ct(PT.CB[k])}</b> ${R.k[k] < 0 ? 'blocked' : Math.round(R.k[k] * 100) + '%'}</span>`).join('')}</span>`;
  }
  return `<h3 class="rvh" style="margin-top:0">${esc(v.name)}'s range (${v.pos})</h3>${who}<p class="muted">${how[0].toUpperCase() + how.slice(1)}, before your move: about ${pc(R.width)} of hands.</p><div class="rgrid" tabindex="0" role="group" aria-describedby="rcell" aria-label="Range grid for ${esc(v.name)}: about ${pc(R.width)} of hands. Arrow keys move between hands">${cells}</div><div class="rlegend"><span>Less likely</span><i></i><span>More likely</span></div><p class="rcell" id="rcell" aria-live="polite">${sel}</p>`;
}
function notes(d) {
  const out = [], best = d.opts[d.best], ch = d.opts[d.idx], adv = S.level === 'advanced', beg = S.level === 'beginner';
  const aggr = o => o.kind === 'raise';
  // in the vs. Table view, the equity against the ranges these opponents really play (when the grade has it)
  const tbl = S.evView === 'act' && d.eqAct != null && d.opts.some(o => o.act != null), eq = tbl ? d.eqAct : d.eq;
  const vsWhat = tbl ? 'the range they really play here' : 'their likely range';
  if (d.toCall > 0) {
    out.push(`Calling costs ${d.toCall.toFixed(1)}bb to win a ${d.potBB.toFixed(1)}bb pot, so you need ${pc(d.need)} equity${d.BF > 1.01 ? ` (ICM bubble factor ${d.BF.toFixed(2)} raises the bar)` : ''}.`);
    if (d.potRaw > d.potBB + 0.05) out.push(`The other ${(d.potRaw - d.potBB).toFixed(1)}bb in the middle is more than you can match: it goes back to them or to a side pot you can't win.`);
    if (d.facts && d.facts.behind > 0) out.push(`That price isn't final: ${d.facts.behind === 1 ? 'one player still acts' : d.facts.behind + ' players still act'} after you and can raise, which the grade counts in.`);
    out.push(`Against ${vsWhat} you have about ${pc(eq)}.`);
  } else out.push(`Your equity against ${vsWhat} is about ${pc(eq)}.`);
  if (d.facts && d.facts.opp && d.facts.opp.length > 1) out.push('With several opponents, that is your share of the pot against all of them at once, on one shared board.');
  if (aggr(best) && best.pf > 0.02) out.push(`${best.label} wins the pot at once ${pc(best.pf)} of the time${best.share > 0 && best.pf < 0.98 ? ` and has ${pc(best.share)} equity when called` : ''}.`);
  else if (!aggr(best) && best.kind !== 'fold' && !beg) out.push(`${best.label} keeps their weaker hands in and avoids a raise.`);
  if (d.idx !== d.best && aggr(ch) && !beg) out.push(`Your ${ch.label.toLowerCase()} folds them out ${pc(ch.pf)} of the time${ch.share > 0 && ch.pf < 0.98 ? `, with ${pc(ch.share)} equity when called` : ''}.`);
  const solved = d.solve && (d.solve.m === 'River CFR' || d.solve.m === 'Exact turn'), stSolved = d.solve && d.solve.m === 'Street CFR';
  if (adv && best.kind !== 'fold' && !solved && !stSolved) out.push(`The engine assumes you realise ${pc(Math.min(1.3, best.R))} of your equity on the best line.`);
  // ICM river solves: each option's expected share of the prize pool
  if (adv && (solved || stSolved) && d.solve.prizes) { const ps = d.opts.filter((o, i) => o.pp != null && (!o.custom || i === d.idx)); if (ps.length) out.push(`Prize pool: ${ps.map(o => `${o.label} ${(100 * o.pp / d.solve.prizes).toFixed(2)}%`).join(', ')}.`); }
  if (beg && d.v !== 'best') out.push(d.err === 'Folding too much' ? 'Folding here gives up a profitable spot.' : d.err === 'Calling too loosely' ? 'The price was too high for the hands you beat.' : d.err === 'Too passive' ? 'Betting or raising earns more here.' : d.err === 'Bet sizing' ? 'The size matters: a different size earns more.' : '');
  return out.filter(Boolean);
}

/* ---------- AI coach (coach.js: Claude inside claude.ai, your proxy, or an OpenAI-compatible API) ---------- */
/* coach.ok: a provider is set up; coach.fn(prompt, { signal, onText, level }) streams its answer */
const coach = { fn: (p, o) => COACH.ask(p, Object.assign({ level: S.level }, o)), ok: false, ctl: null, denied: false };
function coachSync() { coach.ok = COACH.ready(); coach.denied = COACH.denied; }
const coachName = () => COACH.name() === 'Claude' ? 'Claude' : 'the AI coach';
const coachWho = () => COACH.name() === 'Claude' ? 'Claude' : 'The coach';
/* Settings link inside a muted hint */
const coachHint = () => `${esc(COACH.hint())} <button class="linkbtn" data-open-settings>Open Settings</button>`;
document.addEventListener('click', e => { if (e.target.closest && e.target.closest('[data-open-settings]')) { $('#bSettings').click(); $('#sAdv').open = true; $('#sCoach').scrollIntoView({ block: 'center' }); } });
coachSync();
(async () => {
  await COACH.init();
  coachSync();
  if (H && pane === 'play') renderGrade();
  if (pane === 'results') renderResults();
})();
/* Map a coach error to the message shown under the button */
function coachErrText(e) {
  const c = e && e.code;
  if (e && e.provider === 'account' && c !== 'unconfigured') return e.message; // the account's own words
  if (c === 'auth') return 'The coach endpoint refused the request. Check the API key in Settings.';
  if (c === 'network') return 'Could not reach the coach endpoint. If it is on another site, it must allow requests from this page (CORS); a coach proxy on this site avoids that.';
  if (c === 'unconfigured') return COACH.hint();
  if (c === 'quota') return e.message;
  if (c === 'http' && e.status) return `The coach endpoint answered with an error (HTTP ${e.status}).`;
  if (c === 'bad_response') return 'The coach endpoint sent an answer this page could not read.';
  return 'The coach could not answer this time.';
}
function paintCoach(d) {
  const box = $('#coachBox');
  if (!box || !H || H.decisions[H.sel] !== d) return;
  if (!coach.ok) { box.innerHTML = `<span class="muted">${coachHint()}</span>`; return; }
  const busy = d.cs === 'loading';
  box.innerHTML = `<button class="btn" id="cBtn" ${busy ? 'disabled' : ''}>${busy ? 'Coach is writing…' : d.coach ? 'Explain again' : 'Explain with ' + coachName()}</button><div id="cTxt" class="ctxt"></div>`;
  const t = box.querySelector('#cTxt');
  if (d.cs === 'busy') t.textContent = 'The coach is busy. Try again in a minute.';
  else if (d.cs === 'error') t.textContent = d.cErr || 'The coach could not answer.';
  else t.innerHTML = PT.coachHTML ? PT.coachHTML(d.coach) : '';
  box.querySelector('#cBtn').onclick = () => explain(d);
}
/* The coach's precomputed facts for a decision (coach_features.js), taken while the hand still stands at that spot.
   Taken with every style in; the prompt drops them while styles are hidden. Not saved with the hand: a saved hand's
   explanation is kept as text, and a later explanation of it uses the facts below. */
function coachV2(d, g, h, E) {
  if (!PT.coachFeatures) return;
  try { d.cf = PT.coachFeatures(g, h, E, d); } catch (e) { console.error(e); d.cf = null; }
}
/* The decision as facts for the coach prompt (coach_prompt.js builds the words; the account coach gets only these) */
function coachFacts(d) {
  const f = d.facts, hideT = typesHidden(), mix = solverMix(d);
  return {
    lvl: S.level, fmt: f.fmt, n: f.n, ante: !!f.ante, eff: f.eff, pos: f.pos, cards: f.cards, street: f.street, board: f.board || '', log: f.log && f.log.length > 1500 ? '…' + f.log.slice(-1499) : f.log, // a long 9-max hand keeps its latest action
    opp: f.opp.map(o => ({ name: o.name, pos: o.pos, style: hideT ? 'style unknown' : typeOf(o.type).label, stack: o.stack })),
    pot: d.potBB, toCall: d.toCall, eq: d.eq, need: d.need || 0, BF: d.BF || 1,
    opts: d.opts.filter((o, i) => !o.custom || i === d.idx).map(o => ({ label: o.label, ev: o.ev })),
    solver: mix ? { m: d.solve.m, mix } : null,
    best: d.opts[d.best].label, chose: d.opts[d.idx].label, loss: d.loss, verdict: VLABEL[d.v],
    exploit: d.exploit && !hideT ? { label: d.exploit.label, gain: d.exploit.gain } : null,
  };
}
// the v2 prompt from the precomputed facts while the decision has them (styles hidden or shown as they are when asked);
// otherwise, and always for the account coach (which takes structured facts only), the facts below
const coachPrompt = d => d.cf && PT.coachPrompt ? PT.coachPrompt(d.cf, S.level, { hideTypes: typesHidden() }) : COACHP.build(coachFacts(d));
/* Stop any coach answer still streaming (new hand, tab switch, pause, replay): it would otherwise keep writing into a
   decision that is no longer on screen. The aborted decision keeps its previous explanation. */
function stopCoach() { if (coach.ctl) { coach.ctl.abort(); coach.ctl = null; } }
async function explain(d) {
  if (!coach.ok) return;
  stopCoach();
  // reading an explanation should not be cut short by the run's auto-deal
  if (H && H.auto && H.decisions.includes(d)) { clearTimeout(H.timer); H.auto = 0; renderActions(); }
  const ctl = new AbortController(); coach.ctl = ctl;
  const prev = d.coach, gen = d.cgen || 0; // a deep regrade bumps d.cgen: this answer is then for a grade that is gone
  d.cs = 'loading'; d.coach = ''; paintCoach(d);
  try {
    const r = await coach.fn(coachPrompt(d), { facts: coachFacts(d), signal: ctl.signal, onText: ({ text }) => { if (ctl.signal.aborted || (d.cgen || 0) !== gen) return; d.coach = text; const t = $('#cTxt'); if (t && H && H.decisions[H.sel] === d) t.innerHTML = PT.coachHTML ? PT.coachHTML(text) : ''; } });
    if (ctl.signal.aborted || (d.cgen || 0) !== gen) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    d.coach = r.text || d.coach; d.cs = 'done';
    const link = DREC.get(d);
    if (link && link.rec.dec[link.k] && link.rec.dec[link.k].g) { link.rec.dec[link.k].g.coach = d.coach; link.rec.ed = Date.now(); persistHand(link.rec); }
  } catch (e) {
    if ((d.cgen || 0) !== gen) { d.coach = ''; d.cs = 'idle'; }
    else if (ctl.signal.aborted) { d.coach = prev; d.cs = prev ? 'done' : 'idle'; }
    else if (e && e.code === 'not_granted') { coachSync(); d.cs = 'idle'; d.coach = prev; }
    else if (e && e.code === 'rate_limited') { d.cs = 'busy'; d.coach = prev; }
    else { d.cs = 'error'; d.cErr = coachErrText(e); d.coach = prev; }
  }
  if (coach.ctl === ctl) coach.ctl = null;
  paintCoach(d);
}

/* ---------- Storage: hands and runs (this browser's IndexedDB, else localStorage; plus the Claude database) ---------- */
/* Deletes wait out the undo window before they reach the account. Their ids are kept in this browser until the
   account confirms, so a reload in the middle of the window still deletes them, and the startup merge skips them. */
const PDEL = new Set(load('pdt-pending-del', []));
const UNDO_MS = 8000, HIST_MAX = 3000;
/* storage.js (PDS) keeps hands and runs in IndexedDB. Until it has opened, the lists start from localStorage (or
   empty, when an earlier visit already moved them to IndexedDB) and the startup merge below fills them in. */
/* Account sync (cloud.js); wired up below with the history loader */
const CLD = PT.CLOUD.make({ fetch: (...a) => fetch(...a), ls: localStorage, base: window.claude && window.claude.use ? '' : PT.CLOUD.apiBase(),
  credentials: navigator.credentials, ss: (() => { try { return sessionStorage; } catch (e) { return null; } })(), crypto: window.crypto, loc: location });
/* Signed in to another account and not yet cleared (cloud.js sets pdt-wipe): nothing of the old one is shown while
   the rest is cleared after loading */
if (localStorage.getItem('pdt-wipe')) for (const k of ['pdt-history', 'pdt-runs', 'pdt-elo', 'pdt-ladder', 'pdt-daily']) try { localStorage.removeItem(k); } catch (e) { /* none */ }
/* Sessions that were live when another account signed in here: they finish on this device and never go up */
const FOREIGN = new Set(load('pdt-foreign', []));
const isForeign = x => !!x && (FOREIGN.has(x.id) || (!!x.run && FOREIGN.has(x.run)));
const HIST = { list: PDS.bootList('pdt-history').filter(x => !PDEL.has(x.id)), col: null, where: 'browser', ready: false };
const RUNS = { list: PDS.bootList('pdt-runs').filter(x => !PDEL.has(x.id)) };
/* The Elo ledger (elo.js): written by rated hands and their regrades only; deletes, the history cap, drills and
   replays never touch it. S: its replay (rating, peak, each decision's change) */
const ELO = { L: eloFit(PT.ELO.sanitize(load('pdt-elo', null))), S: null };
ELO.S = PT.ELO.replay(ELO.L);
/* Compact past ADR-011's 6,000 entries, and further when the ledger would not fit the account (512 KB per ledger) */
function eloFit(L) { PT.ELO.compact(L); if (new TextEncoder().encode(JSON.stringify(L)).length > 480000) PT.ELO.compact(L, 2000); return L; }
function eloSave() {
  eloFit(ELO.L);
  if (!store('pdt-elo', ELO.L)) { PT.ELO.compact(ELO.L, 2000); store('pdt-elo', ELO.L); }
  ELO.S = PT.ELO.replay(ELO.L);
  paintTopRate();
  cloudMeta('elo');
}
function eloPut(rec) { if (isForeign(rec)) return; if (PT.ELO.put(ELO.L, rec, Date.now())) eloSave(); }
/* The Mastery Ladder ledger (ladder.js): lesson progress, boss results and the Blunder Queue. Like the Elo ledger it
   never comes from hand history, so deletes and the history cap never remove progress. */
const LAD = { L: PT.LADDER.sanitize(load('pdt-ladder', null)) };
const ladSave = () => { store('pdt-ladder', LAD.L); cloudMeta('ladder'); };
/* A saved hand: lesson progress, a queue review's result, and new queue items (not from drills) */
function ladHand(rec, ds) {
  if (isForeign(rec)) return; // a session of the other account: its progress is not this account's
  const now = Date.now();
  if (rec.les && PT.LADDER.lessonPut(LAD.L, rec.les, rec, now)) { const L = PT.LADDER.lessonOf(rec.les); setTimeout(() => toast(`Lesson passed: ${L.name}.`), 400); }
  if (play.kind === 'drill' && play.review && ds.length) { play.result = PT.LADDER.qReview(LAD.L, play.review, PT.LADDER.passOf(ds[0].v), now); play.result.v = ds[0].v; }
  PT.LADDER.qSync(LAD.L, rec, now);
  ladSave();
}
function ladRegrade(rec) {
  if (isForeign(rec)) return;
  const now = Date.now();
  if (rec.les) PT.LADDER.lessonPut(LAD.L, rec.les, rec, now);
  PT.LADDER.qSync(LAD.L, rec, now);
  const run = rec.run && RUNS.list.find(r => r.id === rec.run);
  if (run && run.cfg.boss && run.status !== 'live') ladBoss(run);
  ladSave();
}
/* A finished boss run's result, from its saved hands (again after a late regrade) */
function ladBoss(run) {
  if (isForeign(run)) return null; // a boss run of the account this device had before: not this account's ladder
  const decs = HIST.list.filter(r => r.run === run.id).flatMap(r => r.dec);
  const r = PT.LADDER.bossPut(LAD.L, run, decs, Date.now());
  ladSave();
  return r;
}
/* The Daily Cup ledger (daily.js): one entry per day, the first answer to each spot counts. Kept apart from Elo. */
const DLY = { L: PT.DAILY.sanitize(load('pdt-daily', null)), cache: new Map(), packs: new Map() };
/* A day's grade pack (tools/build_daily.js), fetched once; null when there is none */
function dailyPack(k) {
  if (!DLY.packs.has(k)) DLY.packs.set(k, typeof fetch !== 'function' ? Promise.resolve(null) : fetch(`daily/${k}.json`).then(r => r.ok ? r.json() : null).catch(() => { DLY.packs.delete(k); return null; })); // offline: try again next spot
  return DLY.packs.get(k);
}
const dlySave = () => { store('pdt-daily', DLY.L); cloudMeta('daily'); };
const dailyToday = () => PT.DAILY.dayKey(new Date());
/* A day can be played from the first cup to today, never ahead */
const dailyOpen = k => PT.DAILY.keyValid(k) && k >= PT.DAILY.EPOCH && k <= dailyToday();
function dailyDay(k) {
  if (!DLY.cache.has(k)) { DLY.cache.set(k, PT.DAILY.generate(k)); if (DLY.cache.size > 8) DLY.cache.delete(DLY.cache.keys().next().value); }
  return DLY.cache.get(k);
}
function dailySpot(k, i) { const d = dailyDay(k); return d && d.spots[i] || null; }
/* Play a day's next unanswered spot (or the one asked for, if still open); a finished day shows its card */
function startDaily(k, i) {
  if (H) clearTimeout(H.timer);
  if (!dailyOpen(k)) { G = null; H = null; play = null; return showView('daily'); }
  // a spot asked for by number (link, Replay) opens even when answered: then it is practice and its result stands
  const e = DLY.L.days[k], ask = i != null && i >= 0 && i < PT.DAILY.N, nx = ask ? i : PT.DAILY.nextSpot(e);
  if (nx < 0) { G = null; H = null; play = null; DV.key = k; return showView('daily'); }
  dailyPack(k); // fetch the grades while the spot deals
  park(); play = { kind: 'daily', key: k, i: nx, replay: !!(e && e.p[nx]), back: { view: 'daily', label: 'Back to the Daily Cup' } };
  nextHand();
}
/* After the answer: save the hand (history, Blunder Queue) and the day's ledger */
function dailyDone(d) {
  H.dailyDone = true;
  if (play.replay) { H.saved = true; return; } // an answered spot played again: practice, not saved again; the first answer stands
  finishHand();
  const today = dailyToday(), k = play.key, was = !!(DLY.L.days[k] && DLY.L.days[k].done);
  const e = PT.DAILY.answer(DLY.L, k, play.i, { v: d.v, loss: d.loss, ch: d.opts[d.idx].label, best: d.opts[d.best].label }, today, Date.now());
  dlySave();
  if (e && e.done && !was) { const r = PT.DAILY.result(e); setTimeout(() => toast(`Daily Cup #${PT.DAILY.cupNo(k)} done: ${r.pts} of ${r.max}${r.crown ? '. Daily Crown!' : '.'}`), 300); }
}
const PENDING = new Map();
let pdelT = 0, pdelBusy = false, pdelAgain = false, pdelLast = 0;
PDS.onerror = () => { if (!HIST.dbWarned && typeof toast === 'function') { HIST.dbWarned = true; toast('This browser refused to save your history. Export a backup from History.'); } };
const idbOn = () => PDS.uses();
/* Where the history lives, for the History and Leaks views */
function whereText() {
  if (HIST.where === 'account') return 'Saved privately to your Claude account.';
  if (!HIST.ready) return 'Loading your history…';
  return PDS.mode === 'idb' ? `Saved in this browser's database (newest ${HIST_MAX.toLocaleString()} hands).` : 'Saved in this browser only.';
}
/* With IndexedDB the store follows the list (PDS.sync). Without it, localStorage keeps the newest 300 hands, or 100
   if storage is full (HIST.trimmed); the account keeps more. */
function storeHands() {
  if (idbOn()) { PDS.sync('hands', HIST.list); return; }
  if (store('pdt-history', HIST.list.slice(0, 300))) return;
  store('pdt-history', HIST.list.slice(0, 100));
  if (!HIST.trimmed) { HIST.trimmed = true; if (HIST.where === 'browser' && typeof toast === 'function') toast('Browser storage is full: only your newest 100 hands are kept here. Export a backup from History.'); }
}
function storeRuns() { if (idbOn()) { PDS.sync('runs', RUNS.list); return; } if (!store('pdt-runs', RUNS.list.slice(0, 40))) store('pdt-runs', RUNS.list.slice(0, 12)); }
const storePdel = () => store('pdt-pending-del', [...PDEL]);
/* Save one changed hand or run: to IndexedDB at once, to the account once it is ready */
async function dbSet(x) {
  PDS.put(x);
  if (!HIST.ready) { PENDING.set(x.id, x); return; } // replayed through here once the lists are loaded
  if (CLD.signedIn && !isForeign(x)) CLD.queue(x.id, 'set'); // a session of the other account stays here
  if (!HIST.col) return;
  try { await HIST.col.doc(x.id).set(x); } catch (e) { console.warn('Could not save to account:', e); }
}
/* Queue account deletes (one id or a list); they are sent once the undo toast has expired. */
function dbDel(ids) {
  for (const id of [].concat(ids)) { PDEL.add(id); PENDING.delete(id); }
  storePdel();
  pdelLast = Date.now();
  clearTimeout(pdelT); pdelT = setTimeout(flushDeletes, UNDO_MS + 1000);
}
function undoDel(ids) { for (const id of [].concat(ids)) PDEL.delete(id); storePdel(); }
const PDEL_OLD = new Set(PDEL); // left over from an earlier visit: their undo window is long gone
async function flushDeletes(only) {
  if (!only) clearTimeout(pdelT);
  if (!HIST.ready) return;
  if (pdelBusy) { pdelAgain = true; return; } // run again when the current pass ends
  pdelBusy = true;
  try {
    const ids = [...PDEL].filter(id => !only || only.has(id));
    for (let i = 0; i < ids.length; i += 10) { // small parallel batches, one write of the pending list per batch
      // an undo or import while an earlier batch was out took its ids off the list: leave those alone
      const batch = ids.slice(i, i + 10).filter(id => PDEL.has(id));
      if (!batch.length) continue;
      if (CLD.signedIn) for (const id of batch) CLD.queue(id, 'del'); // the outbox keeps it until the account has it
      const res = HIST.col ? await Promise.allSettled(batch.map(id => HIST.col.doc(id).delete())) : batch.map(() => ({ status: 'fulfilled' }));
      res.forEach((r, j) => {
        const id = batch[j];
        if (r.status !== 'fulfilled') { console.warn('Could not delete from account; will retry:', r.reason); return; }
        if (PDEL.has(id)) { PDEL.delete(id); return; }
        // restored while this delete was on its way: the restore's write may have landed first, so write it again
        const x = HIST.list.find(h => h.id === id) || RUNS.list.find(q => q.id === id);
        if (x) dbSet(x);
      });
      storePdel();
    }
  } finally {
    pdelBusy = false;
    // a pass asked for while this one ran: wait out the undo window of the newest delete first
    if (pdelAgain) { pdelAgain = false; clearTimeout(pdelT); pdelT = setTimeout(flushDeletes, Math.max(0, pdelLast + UNDO_MS + 1000 - Date.now())); }
  }
}
function saveHand(rec) {
  HIST.list.unshift(rec); trimHist(); storeHands(); dbSet(rec);
  // the 300-hand limit is localStorage's; IndexedDB keeps HIST_MAX
  if (HIST.ready && HIST.where === 'browser' && !idbOn() && HIST.list.length >= 250 && !HIST.warned) { HIST.warned = true; toast(`${HIST.list.length} hands saved in this browser, which keeps the newest 300. Export a backup from History to keep older ones.`); }
}
function persistHand(rec) { if (!HIST.list.includes(rec)) return; storeHands(); dbSet(rec); }
/* A note being typed is saved a moment after typing stops, on leaving the box, and when the page is hidden or closed */
const NOTE = { t: 0, rec: null };
function flushNote() { clearTimeout(NOTE.t); NOTE.t = 0; const r = NOTE.rec; NOTE.rec = null; if (r) { r.ed = Date.now(); persistHand(r); } }
window.addEventListener('pagehide', flushNote);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushNote(); });
function saveRun(run) {
  run.t = Date.now();
  const i = RUNS.list.findIndex(r => r.id === run.id);
  if (i >= 0) RUNS.list[i] = run; else RUNS.list.unshift(run);
  RUNS.list.sort((a, b) => b.t - a.t);
  storeRuns(); dbSet(run);
}
function rowsOf(r) {
  const list = Array.isArray(r) ? r : (r && (r.docs || r.rows || r.items)) || [];
  return list.map(d => d && typeof d.data === 'function' ? d.data() : d && d.data && typeof d.data === 'object' && !d.dec && !d.typ ? d.data : d).filter(x => x && x.id && (x.dec || x.typ === 'run'));
}
const stampOf = x => Math.max(x.t || 0, x.ed || 0);
/* ---------- Account sync (cloud.js, ADR-015): off inside claude.ai, which syncs through its own account ---------- */
CLD.S.getDoc = id => HIST.list.find(x => x.id === id) || RUNS.list.find(x => x.id === id) || null;
CLD.S.ready = () => HIST.ready;
/* Is copy x ahead of copy y? A run by its progress (as mergeRun takes it), a hand by its edit stamp */
function docAhead(x, y) {
  if (x.typ !== 'run') return stampOf(x) > stampOf(y);
  const hx = x.hands || 0, hy = y.hands || 0, lx = x.status === 'live', ly = y.status === 'live';
  if (hx !== hy) return hx > hy; // played further
  if (lx !== ly) return !lx;     // finished
  if (!!x.summary !== !!y.summary) return !!x.summary; // same progress: a summary, then the newer edit (as the server)
  return stampOf(x) > stampOf(y);
}
/* A pulled copy replaces this device's queued change only when it is ahead; never for a run being played here, or a
   doc this device no longer has (its delete is on the way) */
CLD.S.keepRemote = d => { const l = CLD.S.getDoc(d.id); return !!l && !LIVE[d.id] && docAhead(d, l); };
const CLM = { p: {}, t: {}, back: {}, busy: false, last: 0, wait: [] };
const LEDGER = {
  elo: { get: () => ELO.L, set: v => { ELO.L = v; PT.ELO.compact(ELO.L); if (!store('pdt-elo', ELO.L)) { PT.ELO.compact(ELO.L, 2000); store('pdt-elo', ELO.L); } ELO.S = PT.ELO.replay(ELO.L); paintTopRate(); }, merge: (a, b) => eloFit(PT.ELO.merge(a, PT.ELO.sanitize(b))) }, // compacted before it is sent (512 KB cap)
  ladder: { get: () => LAD.L, set: v => { LAD.L = v; store('pdt-ladder', LAD.L); }, merge: (a, b) => PT.LADDER.merge(a, PT.LADDER.sanitize(b)) },
  daily: { get: () => DLY.L, set: v => { DLY.L = v; store('pdt-daily', DLY.L); }, merge: (a, b) => PT.DAILY.merge(a, PT.DAILY.sanitize(b)) },
};
const sameJ = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/* Merge one ledger with the account's copy (cur: already read) and write it back. A failure is retried in half a
   minute and reported; a ledger that changed meanwhile is merged and sent again. */
function metaSync(k, cur) {
  const p = metaRun(k, cur);
  CLM.p[k] = p; p.catch(() => {}).finally(() => { if (CLM.p[k] === p) CLM.p[k] = null; });
  return p;
}
async function metaRun(k, cur) {
  clearTimeout(CLM.t[k]); CLM.t[k] = 0; // this sync covers what a waiting one would send
  const L = LEDGER[k], before = L.get(), snap = JSON.stringify(before), uid = CLD.user && CLD.user.id;
  let v;
  try { v = await CLD.syncMeta(k, JSON.parse(snap), L.merge, sameJ, cur); } // a copy: the merge never touches the live ledger
  catch (e) {
    // retried with backoff (30 s, doubling to 10 min); a ledger too big for the account waits until it changes
    if (CLD.signedIn && CLD.user.id === uid && e.code !== 'too_large' && e.code !== 'switched') { const ms = CLM.back[k] = Math.min(600000, (CLM.back[k] || 15000) * 2); clearTimeout(CLM.t[k]); CLM.t[k] = setTimeout(() => metaSync(k).catch(() => {}), ms); }
    throw e;
  }
  CLM.back[k] = 0;
  if (!CLD.signedIn || CLD.user.id !== uid) return;
  dirtyMeta(k, false);
  // a hand or regrade changed the ledger while this was out (or a merge changed it in place): merge, store, send again
  if (L.get() !== before || JSON.stringify(L.get()) !== snap) { L.set(L.merge(L.get(), v)); cloudMeta(k); }
  else if (JSON.stringify(v) !== snap) L.set(v);
  else return;
  if (!CLM.busy && typeof refreshView === 'function') refreshView(); // another device's progress, shown now
}
/* A ledger changed here: send it a few seconds later (one request for a burst of hands) */
/* Ledgers changed here and not yet in the account: kept across reloads, so sign-out still sends them */
function dirtyMeta(k, on) {
  const d = load('pdt-metadirty', {});
  if (k == null) { for (const x of Object.keys(d)) delete d[x]; } else if (on) d[k] = 1; else delete d[k];
  try { if (Object.keys(d).length) store('pdt-metadirty', d); else localStorage.removeItem('pdt-metadirty'); } catch (e) { /* none */ }
}
function cloudMeta(k) { dirtyMeta(k, true); if (!CLD.signedIn) return; clearTimeout(CLM.t[k]); CLM.t[k] = setTimeout(() => metaSync(k).catch(e => console.warn('Ledger sync:', e && e.code || e)), 4000); }
/* Bring in what other devices changed, merge the ledgers, then send this device's waiting changes. Right after a
   sign-in (CLD.needsUp, kept until done so a failed first pass is retried): afterwards, queue what this device has that
   the account lacks or holds an older copy of. Every step checks that the account is still the one it started with.
   Returns the error that stopped it, if any. */
function cloudSync() {
  if (!CLD.signedIn || !HIST.ready) return Promise.resolve(null);
  if (CLM.busy) { CLM.again = true; return new Promise(r => CLM.wait.push(r)); } // answered by the pass that follows this one
  return cloudPass();
}
/* Back to HIST_MAX hands, keeping any still waiting to go up (dropping them would lose them). True if it trimmed. */
function trimHist(mine) {
  if (HIST.list.length <= HIST_MAX) return false;
  const keep = HIST.list.slice(0, HIST_MAX).concat(HIST.list.slice(HIST_MAX).filter(x => CLD.queued(x.id) || (mine && mine(x))));
  const cut = keep.length < HIST.list.length; HIST.list = keep; return cut;
}
async function cloudPass() {
  CLM.busy = true; CLM.last = Date.now();
  let err = null, uid = null;
  const same = () => CLD.signedIn && CLD.user.id === uid;
  try {
    if (CLM.wipeP) await CLM.wipeP; // another account's history is still being cleared
    if (!CLD.signedIn) return null; // signed out meanwhile
    if (localStorage.getItem('pdt-wipe')) { // the other account's history is not cleared yet: nothing syncs until it is
      try { await PDS.clear(); for (const x of RUNS.list) PDS.put(x); await PDS.settle(); localStorage.removeItem('pdt-wipe'); }
      catch (e) { err = { code: 'storage' }; return err; }
      if (!CLD.signedIn) return null;
    }
    uid = CLD.user.id;
    const up = CLD.needsUp(), r = await CLD.pull();
    if (!r || !same()) return null;
    // the first pass can take several pulls (r.more): what each saw is kept until the account has this device's copies
    if (!up || !CLM.seen || CLM.seen.uid !== uid) CLM.seen = up ? { uid, m: new Map() } : null;
    const remote = CLM.seen ? CLM.seen.m : new Map();
    let stored = new Set(); // pulled ids this device kept: only their queued saves are dropped
    // after a resync, what the account no longer has is gone here too (its delete was pruned before this device saw it)
    const lost = r.live ? HIST.list.concat(RUNS.list).filter(x => !isForeign(x)).map(x => x.id).filter(id => !r.live.has(id) && !LIVE[id] && !PDEL.has(id) && !CLD.queued(id)) : [];
    if (r.docs.length || r.dels.length || lost.length) {
      const gone = new Set(r.dels.filter(id => !LIVE[id]).concat(lost));
      const hById = new Map(HIST.list.map(x => [x.id, x])), rById = new Map(RUNS.list.map(x => [x.id, x])), chg = [];
      for (const raw of r.docs) {
        const x = raw.dec ? BK.hand(raw) : raw.typ === 'run' ? BK.run(raw) : null; // the same checks as a backup import
        if (!x) continue;
        remote.set(x.id, x);
        if (PDEL.has(x.id)) continue;
        if (x.dec) {
          const l = hById.get(x.id);
          if (!l) { hById.set(x.id, x); chg.push(x); }
          else if (stampOf(x) > stampOf(l)) { for (const k of Object.keys(l)) if (!(k in x)) delete l[k]; Object.assign(l, x); chg.push(l); } // a cleared note or star clears here too
        } else { const l = rById.get(x.id); if (!l) { rById.set(x.id, x); chg.push(x); } else if (!LIVE[x.id] && mergeRun(l, x)) chg.push(l); }
      }
      HIST.list = [...hById.values()].filter(x => !gone.has(x.id)).sort((a, b) => b.t - a.t);
      trimHist(up ? x => { const y = remote.get(x.id); return !y || docAhead(x, y); } : null); // the first pass keeps this device's own older hands until they went up
      RUNS.list = [...rById.values()].filter(x => !gone.has(x.id)).sort((a, b) => b.t - a.t);
      storeHands(); storeRuns();
      const kept = new Set(HIST.list.map(x => x.id).concat(RUNS.list.map(x => x.id)));
      for (const x of chg) if (kept.has(x.id) && !PDEL.has(x.id)) stored.add(x.id); // applied here, not just pulled
      const w = [];
      for (const x of chg) if (kept.has(x.id)) w.push(PDS.put(x)); // new and changed ones reach IndexedDB too (past the history cap: not kept)
      if (gone.size) w.push(PDS.del('hands', [...gone]), PDS.del('runs', [...gone]));
      await Promise.all(w);
      await PDS.settle(); // written, not just queued: a reload now still finds them
      if (!same()) return null;
    }
    r.commit(stored); // stored: the next pull starts after these
    if (r.more) CLM.again = true; // more than one pull holds: another pass follows
    if (up && !r.more) { // only once everything the account has was seen
      const mine = HIST.list.concat(RUNS.list).filter(x => { if (isForeign(x)) return false; const y = remote.get(x.id); return !y || docAhead(x, y); }); // what mergeRun would take
      if (CLD.queueAll(mine.map(x => x.id)) >= 0) { CLD.upDone(uid); CLM.seen = null; } // else storage is full: the next pass tries again
    }
    const all = await CLD.metaAll();
    for (const k of Object.keys(LEDGER)) { if (!same()) return null; try { await metaSync(k, all[k] || { v: null, ver: 0 }); } catch (e) { if (!err) err = e; } }
    if (same()) await CLD.flush();
    if (same() && !CLD.needsUp() && trimHist()) storeHands(); // what went up need not stay past the device's cap
    const st = CLD.status();
    if (!err && st.error && st.pending) err = { code: st.error };
    if (!err && st.dropped) err = { code: 'dropped' };
  } catch (e) {
    console.warn('Account sync:', e); err = e;
    if (same() && CLD.status().pending) CLD.flush().catch(() => {}); // the pull failed: what waits here still goes (with backoff)
    if (same() && e.status !== 401) { clearTimeout(CLM.retry); CLM.retry = setTimeout(() => { if (same()) cloudSync(); }, 60000); } // and the pass is tried again
  } finally {
    CLM.busy = false;
    if (typeof refreshView === 'function') refreshView();
    if (typeof paintAcct === 'function') { const b = document.getElementById('acctBody'); paintAcct(!!(b && b.offsetParent && CLD.signedIn)); } // open: the account's counts again
    if (CLM.again) { CLM.again = false; const w = CLM.wait.splice(0); setTimeout(() => cloudSync().then(e => w.forEach(f => f(e))), 0); } // asked for while this one ran
    else if (CLM.wait.length) CLM.wait.splice(0).forEach(f => f(err));
  }
  return err;
}
/* Signed in on this device: pull first, then everything kept here that the account lacks goes up */
CLD.S.onauth = u => {
  if (typeof ACC !== 'undefined') ACC.info = null;
  if (!u) { for (const k of Object.keys(CLM.t)) clearTimeout(CLM.t[k]); clearTimeout(CLM.retry); CLM.t = {}; CLM.back = {}; CLM.seen = null; } // nothing of the last session carries over
  coachSync(); if (H && pane === 'play') renderGrade();
  if (u && HIST.ready) cloudSync();
};
/* The account's coach (ADR-016): only on a site with an account API, and only once signed in */
/* only once the API says its coach is on (an API key set) and some plan gets answers */
function acctOpt(on) { const o = document.querySelector('#sCoach option[value="account"]'); if (o) o.hidden = o.disabled = !on; }
acctOpt(false); // shown once this site's account API says it has a coach
function acctCfg() { if (!CLD.enabled || COACH.acct) return; CLD.config().then(c => {
  if (!c || !c.coach || !c.coachDay || !(c.coachDay.free > 0 || c.coachDay.pro > 0)) return;
  acctOpt(true);
  COACH.setAccount({ ready: () => CLD.signedIn, ask: (f, l, sig) => CLD.coach(f, l, sig) }); coachSync(); if (H && pane === 'play') renderGrade();
}).catch(() => {}); }
acctCfg(); window.addEventListener('online', acctCfg); // offline at start: asked again once back
/* Signed in to another account than the one this device's history belongs to: that history and those ledgers are set
   aside (they are in their own account) and this account's arrive with the sync; they are never uploaded here, as
   the ledgers only ever grow and another player's Elo would stay in this account for good */
function wipeLocal() {
  HIST.list = []; RUNS.list = RUNS.list.filter(x => LIVE[x.id]);
  FOREIGN.clear(); for (const x of RUNS.list) FOREIGN.add(x.id); store('pdt-foreign', [...FOREIGN]); // what earlier switches kept is gone now
  if (typeof play !== 'undefined' && play && play.kind === 'daily') play.replay = true; // a Daily Cup spot open now counts as practice
  if (typeof G !== 'undefined' && G && !G.over) G.foreign = true; // a hand being played now was the other account's
  dirtyMeta(null);
  CLM.seen = null;
  PENDING.clear(); PDEL.clear(); storePdel(); clearTimeout(pdelT);
  store('pdt-history', []); store('pdt-runs', RUNS.list);
  // IndexedDB too, including records this tab never loaded; the sync waits for it (CLM.wipeP)
  const p = CLM.wipeP = PDS.clear().then(async () => { for (const x of RUNS.list) PDS.put(x); await PDS.settle(); try { localStorage.removeItem('pdt-wipe'); } catch (e) { /* none */ } })
    .catch(e => console.warn('Could not clear the other account\'s history:', e)).finally(() => { if (CLM.wipeP === p) CLM.wipeP = null; });
  ELO.L = PT.ELO.sanitize(null); store('pdt-elo', ELO.L); ELO.S = PT.ELO.replay(ELO.L); paintTopRate();
  LAD.L = PT.LADDER.sanitize(null); store('pdt-ladder', LAD.L);
  DLY.L = PT.DAILY.sanitize(null); store('pdt-daily', DLY.L);
  for (const k of Object.keys(CLM.t)) clearTimeout(CLM.t[k]);
  CLM.t = {}; CLM.back = {};
  if (typeof refreshView === 'function') refreshView();
}
CLD.S.beforeOut = async () => {
  if (PDEL.size) { clearTimeout(pdelT); await flushDeletes(); }
  const dirty = load('pdt-metadirty', {});
  await Promise.all(Object.keys(LEDGER).map(k => CLM.t[k] || dirty[k] ? metaSync(k).catch(() => {}) : CLM.p[k] ? CLM.p[k].catch(() => {}) : null)); // waiting, changed before a reload, or in flight
};
CLD.S.onswitch = () => { if (HIST.ready) wipeLocal(); else CLM.wipe = true; };
CLD.S.pendingDels = () => [...PDEL]; // deletes still in their undo window go with an expired session's
CLD.S.onchange = () => { if (typeof paintAcct === 'function') paintAcct(); };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && HIST.ready && Date.now() - CLM.last > 60000) cloudSync(); });
// another tab signed in, out, or to another account: this tab starts again from what that tab left
window.addEventListener('storage', e => { if (e.key === null || e.key === 'pdt-owner' || (e.key === 'pdt-acct' && CLD.moved())) location.reload(); else if (e.key === 'pdt-outbox') CLD.mergeOutbox(); });
window.addEventListener('online', () => { if (HIST.ready) cloudSync(); });
/* A run copy from storage replaces the one in memory when it has played further or finished; a summary written
   elsewhere is taken on its own. Returns true when it changed the run in memory. */
function mergeRun(l, x) {
  if ((x.hands || 0) > (l.hands || 0) || (x.status !== 'live' && l.status === 'live')) { Object.assign(l, x); return true; }
  if (x.summary && ((x.ed || 0) > (l.ed || 0) || !l.summary)) { l.summary = x.summary; if (x.ed) l.ed = x.ed; return true; }
  return false;
}
/* Fill the lists from IndexedDB (or, when it is unavailable, from localStorage). Anything changed in memory while
   loading wins over the stored copy; deletes still waiting out their undo window stay deleted. */
async function loadLocal() {
  const r = await PDS.init();
  const hById = new Map(HIST.list.map(x => [x.id, x]));
  for (const x of r.hands) { if (PDEL.has(x.id) || !x.dec) continue; const l = hById.get(x.id); if (!l) hById.set(x.id, x); else if (stampOf(x) > stampOf(l)) Object.assign(l, x); }
  HIST.list = [...hById.values()].sort((a, b) => b.t - a.t);
  if (HIST.list.length > HIST_MAX) HIST.list.length = HIST_MAX;
  const rById = new Map(RUNS.list.map(x => [x.id, x]));
  for (const x of r.runs) { if (PDEL.has(x.id) || x.typ !== 'run') continue; const l = rById.get(x.id); if (!l) rById.set(x.id, x); else if (!LIVE[x.id]) mergeRun(l, x); }
  RUNS.list = [...rById.values()].sort((a, b) => b.t - a.t);
  storeHands(); storeRuns(); // IndexedDB: drops what was deleted while loading and adds what was saved; else localStorage
  if (r.migrated) console.info(`Moved ${r.migrated.hands} hands and ${r.migrated.runs} sessions from localStorage to IndexedDB.`);
}
(async () => {
  let timer;
  try { await loadLocal(); } catch (e) { console.warn('Could not load the local history:', e); }
  if (localStorage.getItem('pdt-wipe')) { CLM.wipe = false; wipeLocal(); } // a switch the last visit did not finish clearing
  if (typeof refreshView === 'function') refreshView();
  try {
    if (window.claude && window.claude.use) {
      const work = (async () => {
        const db = await window.claude.use('db'), user = await window.claude.use('user');
        if (!db || !user) return null;
        const uid = await user.id(); if (!uid) return null;
        const col = db.collection('data/users/' + uid);
        const rows = rowsOf(await col.orderBy('t', 'desc').limit(1500).get());
        // runs are queried on their own too, so 1,500 newer hands cannot push older sessions out of the list
        let runRows = [];
        try { runRows = rowsOf(await col.where('typ', '==', 'run').limit(300).get()); } catch (e) { /* the main query still brings recent runs */ }
        return { col, rows, runRows };
      })();
      const r = await Promise.race([work, new Promise(res => { timer = setTimeout(() => res(null), 10000); })]);
      if (r) {
        HIST.col = r.col; HIST.where = 'account';
        const keep = x => !PDEL.has(x.id); // deleted here, delete not yet confirmed by the account
        const hands = r.rows.filter(x => x.dec && keep(x));
        const runs = [...new Map(r.rows.concat(r.runRows).filter(x => x.typ === 'run' && keep(x)).map(x => [x.id, x])).values()];
        const byId = new Map(HIST.list.map(x => [x.id, x])), chg = [];
        for (const x of hands) { const l = byId.get(x.id); if (!l || (x.ed || x.t) > (l.ed || l.t)) { const y = l ? Object.assign(l, x) : x; byId.set(x.id, y); if (l) chg.push(y); } }
        HIST.list = [...byId.values()].sort((a, b) => b.t - a.t);
        const rById = new Map(RUNS.list.map(x => [x.id, x]));
        for (const x of runs) {
          const l = rById.get(x.id);
          if (!l) rById.set(x.id, x);
          else if (mergeRun(l, x)) chg.push(l); // includes a summary written on another device
        }
        RUNS.list = [...rById.values()].sort((a, b) => b.t - a.t);
        storeHands(); storeRuns();
        for (const x of chg) PDS.put(x); // changed in place: sync() only adds new ids
      }
    }
  } catch (e) { console.warn('History stays in this browser:', e); }
  clearTimeout(timer);
  if (CLM.wipe) { CLM.wipe = false; wipeLocal(); } // signed in to another account while this loaded
  HIST.ready = true;
  for (const x of PENDING.values()) if (!PDEL.has(x.id)) dbSet(x);
  PENDING.clear();
  flushDeletes(PDEL_OLD); // deletes from before a reload: their undo window is over
  if (CLD.signedIn) { CLD.takeLeft(); cloudSync(); } // a sign-in while this loaded left its waiting deletes for now
  if ([...PDEL].some(id => !PDEL_OLD.has(id))) { clearTimeout(pdelT); pdelT = setTimeout(flushDeletes, Math.max(0, pdelLast + UNDO_MS + 1000 - Date.now())); } // made while loading
  if (typeof refreshView === 'function') refreshView();
})();
