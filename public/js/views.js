/* Views: session/tournament lobby and run bar, results and run reports, history, hand replay, leak report.
   Shares top-level scope with app.js, which loads first. */
'use strict';
const OPP = [['mix', 'Mixed table'], ['reg', 'Regs (balanced)'], ['station', 'Calling stations'], ['nit', 'Nits'], ['maniac', 'Maniacs']];
const GRADES = [['0', 'Show after each decision'], ['1', 'Exam mode: hidden until the report']];
const MODES = [['all', 'All hands'], ['spots', 'Random and picked spots'], ['cash', 'Cash sessions'], ['sng', 'Sit & gos'], ['mtt', 'Multi-table tournaments'], ['drill', 'Drills only'], ['daily', 'Daily Cup']];
const DATES = [['all', 'Any time'], ['today', 'Today'], ['7d', 'Last 7 days'], ['30d', 'Last 30 days']];
const selHTML = (id, val, opts, cls) => `<select ${id ? `id="${id}"` : ''}${cls ? ` class="${cls}"` : ''}>${opts.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(val) ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
const worstV = r => r.dec.reduce((w, d) => VRANK[d.v] > VRANK[w] ? d.v : w, 'best');
/* hands from an exam-mode run that is still going keep their grades hidden everywhere until it ends */
const lockedRec = r => !!(r && r.run && RUNS.list.some(x => x.id === r.run && x.status === 'live' && x.cfg && x.cfg.exam));

/* ---------- Charts ---------- */
const CH = new Map();
const chRO = new ResizeObserver(es => { for (const e of es) { const f = CH.get(e.target); if (f) f(); } });
function chart(svg, fn) { if (!svg) return; CH.set(svg, fn); chRO.observe(svg); fn(); }
function sweepCharts() { for (const s of [...CH.keys()]) if (!s.isConnected) { chRO.unobserve(s); CH.delete(s); } }
/* o: zero, color, fill, fmt(v) for the axis, xlabel, empty, tip(i, v) for the hover readout */
function lineChart(s, pts, o) {
  const W = s.clientWidth, Hh = s.clientHeight; if (!W) return;
  const box = s.parentElement; let tip = box.querySelector('.ctip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'ctip'; tip.setAttribute('aria-hidden', 'true'); box.appendChild(tip); }
  tip.hidden = true; s.onpointermove = s.onpointerdown = s.onpointerleave = null;
  if (pts.length < 2) { s.innerHTML = `<text x="${W / 2}" y="${Hh / 2}" fill="#9db0a6" text-anchor="middle" font-size="14">${esc(o.empty)}</text>`; return; }
  let lo = Math.min(...pts), hi = Math.max(...pts);
  if (o.zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  if (hi - lo < 1e-9) { hi += 1; if (!o.zero || lo < 0) lo -= 1; }
  const pad = (hi - lo) * 0.08; hi += pad; if (lo < 0 || !o.zero) lo -= pad;
  const pl = 48, pr = 12, pt = 14, pb = 26;
  const X = i => pl + (W - pl - pr) * i / (pts.length - 1), Y = v => pt + (Hh - pt - pb) * (1 - (v - lo) / (hi - lo));
  const ticks = [lo, (lo + hi) / 2, hi].map(v => `<line x1="${pl}" x2="${W - pr}" y1="${Y(v)}" y2="${Y(v)}" stroke="#2a3631"/><text x="${pl - 6}" y="${Y(v) + 4}" fill="#9db0a6" font-size="13" text-anchor="end">${o.fmt(v)}</text>`).join('');
  const zero = lo < 0 && hi > 0 ? `<line x1="${pl}" x2="${W - pr}" y1="${Y(0)}" y2="${Y(0)}" stroke="#6b7d74" stroke-dasharray="4 4"/>` : '';
  const d = pts.map((v, i) => (i ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1)).join('');
  const base = Y(o.zero ? 0 : lo);
  s.innerHTML = `${ticks}${zero}<path d="${d} L${X(pts.length - 1)} ${base} L${X(0)} ${base}Z" fill="${o.fill}"/><path d="${d}" fill="none" stroke="${o.color}" stroke-width="2.5" stroke-linejoin="round"/><text x="${W - pr}" y="${Hh - 8}" fill="#9db0a6" font-size="13" text-anchor="end">${esc(o.xlabel)}</text>`;
  const tipOf = o.tip || ((i, v) => `${i}: ${o.fmt(v)}`);
  s.onpointermove = s.onpointerdown = e => {
    const x = e.clientX - s.getBoundingClientRect().left;
    const i = Math.max(0, Math.min(pts.length - 1, Math.round((x - pl) / (W - pl - pr) * (pts.length - 1))));
    let g = s.querySelector('.hov');
    if (!g) { g = document.createElementNS('http://www.w3.org/2000/svg', 'g'); g.setAttribute('class', 'hov'); s.appendChild(g); }
    g.innerHTML = `<line x1="${X(i)}" x2="${X(i)}" y1="${pt}" y2="${Hh - pb}" stroke="#9db0a6" stroke-dasharray="3 3"/><circle cx="${X(i)}" cy="${Y(pts[i])}" r="4.5" fill="${o.color}" stroke="#0d1210" stroke-width="2"/>`;
    tip.textContent = tipOf(i, pts[i]); tip.hidden = false;
    const tw = tip.offsetWidth; tip.style.left = Math.max(4, Math.min(W - tw - 4, X(i) - tw / 2)) + 'px';
  };
  s.onpointerleave = () => { const g = s.querySelector('.hov'); if (g) g.remove(); tip.hidden = true; };
}

/* Two aligned series on their own scales (elo.js dualPaths): a on the left axis (bankroll), b on the right (Elo),
   with a legend and one tooltip for both. o: { fa, fb (axis labels), ta, tb (tooltip values), ca, cb (colors), la, lb, xlabel, empty, at } */
function dualChart(s, a, b, o) {
  const W = s.clientWidth, Hh = s.clientHeight; if (!W) return;
  const box = s.parentElement; let tip = box.querySelector('.ctip');
  if (!tip) { tip = document.createElement('div'); tip.className = 'ctip'; tip.setAttribute('aria-hidden', 'true'); box.appendChild(tip); }
  tip.hidden = true; s.onpointermove = s.onpointerdown = s.onpointerleave = null;
  if (a.length < 2) { s.innerHTML = `<text x="${W / 2}" y="${Hh / 2}" fill="#9db0a6" text-anchor="middle" font-size="14">${esc(o.empty)}</text>`; return; }
  const pad = { l: 48, r: 52, t: 22, b: 26 }, P = PT.ELO.dualPaths(a, b, W, Hh, pad);
  const tk = (r, Y, f, x, anchor) => r ? [r.lo, (r.lo + r.hi) / 2, r.hi].map(v => `<text x="${x}" y="${Y(v) + 4}" fill="#9db0a6" font-size="13" text-anchor="${anchor}">${f(v)}</text>`).join('') : '';
  const grid = P.ra ? [P.ra.lo, (P.ra.lo + P.ra.hi) / 2, P.ra.hi].map(v => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${P.Ya(v)}" y2="${P.Ya(v)}" stroke="#2a3631"/>`).join('') : '';
  const zero = P.ra && P.ra.lo < 0 && P.ra.hi > 0 ? `<line x1="${pad.l}" x2="${W - pad.r}" y1="${P.Ya(0)}" y2="${P.Ya(0)}" stroke="#6b7d74" stroke-dasharray="4 4"/>` : '';
  const legend = `<g font-size="12" fill="#cfe0d6"><rect x="${pad.l}" y="4" width="12" height="3" fill="${o.ca}"/><text x="${pad.l + 16}" y="10">${esc(o.la)}</text><rect x="${pad.l + 130}" y="4" width="12" height="3" fill="${o.cb}"/><text x="${pad.l + 146}" y="10">${esc(o.lb)}</text></g>`;
  s.innerHTML = `${grid}${zero}${tk(P.ra, P.Ya, o.fa, pad.l - 6, 'end')}${tk(P.rb, P.Yb, o.fb, W - pad.r + 6, 'start')}<path d="${P.pa}" fill="none" stroke="${o.ca}" stroke-width="2.5" stroke-linejoin="round"/>${P.pb ? `<path d="${P.pb}" fill="none" stroke="${o.cb}" stroke-width="2.5" stroke-linejoin="round" stroke-dasharray="6 3"/>` : ''}${legend}<text x="${W - pad.r}" y="${Hh - 8}" fill="#9db0a6" font-size="13" text-anchor="end">${esc(o.xlabel)}</text>`;
  s.onpointermove = s.onpointerdown = e => {
    const x = e.clientX - s.getBoundingClientRect().left;
    const i = Math.max(0, Math.min(P.N - 1, Math.round((x - pad.l) / Math.max(1, W - pad.l - pad.r) * (P.N - 1))));
    let g = s.querySelector('.hov');
    if (!g) { g = document.createElementNS('http://www.w3.org/2000/svg', 'g'); g.setAttribute('class', 'hov'); s.appendChild(g); }
    const va = a[i], vb = b[i];
    g.innerHTML = `<line x1="${P.X(i)}" x2="${P.X(i)}" y1="${pad.t}" y2="${Hh - pad.b}" stroke="#9db0a6" stroke-dasharray="3 3"/>${va != null && P.ra ? `<circle cx="${P.X(i)}" cy="${P.Ya(va)}" r="4.5" fill="${o.ca}" stroke="#0d1210" stroke-width="2"/>` : ''}${vb != null && P.rb ? `<circle cx="${P.X(i)}" cy="${P.Yb(vb)}" r="4.5" fill="${o.cb}" stroke="#0d1210" stroke-width="2"/>` : ''}`;
    tip.textContent = `${o.at(i)}: ${va != null ? o.ta(va) : '–'} · ${vb != null ? o.tb(vb) : '–'}`; tip.hidden = false;
    const tw = tip.offsetWidth; tip.style.left = Math.max(4, Math.min(W - tw - 4, P.X(i) - tw / 2)) + 'px';
  };
  s.onpointerleave = () => { const g = s.querySelector('.hov'); if (g) g.remove(); tip.hidden = true; };
}

/* ---------- Toast with undo ---------- */
let toastT = 0;
function toast(msg, undo) {
  const el = $('#toast');
  el.innerHTML = `<span>${esc(msg)}</span>${undo ? '<button class="btn" id="tUndo">Undo</button>' : ''}`;
  el.hidden = false; clearTimeout(toastT);
  toastT = setTimeout(() => { el.hidden = true; }, undo ? UNDO_MS : 2500);
  if (undo) $('#tUndo').onclick = () => { el.hidden = true; clearTimeout(toastT); undo(); };
}

/* ---------- Views ---------- */
function showView(v) { showPane(v); renderView(v); window.scrollTo(0, 0); }
function renderView(v) { if (v === 'results') renderResults(); else if (v === 'history') renderHistory(); else if (v === 'leaks') renderLeaks(); else if (v === 'train') renderTrain(); else if (v === 'daily') renderDaily(); }
function refreshView() { if (pane === 'lobby') showLobby(tab); else if (pane !== 'play') renderView(pane); }

/* ---------- Runs: titles, lifecycle ---------- */
function runTitle(r) {
  const c = r.cfg, pl = PT.POOLS.get(c.pool);
  if (c.boss && PT.LADDER.tierOf(c.boss)) return `Boss Run ${c.boss}: ${PT.LADDER.tierOf(c.boss).name} · ${pl ? pl.name : KIND[r.kind]}`;
  if (pl) return `${pl.name} · ${r.kind === 'cash' ? `${c.size}-max cash · ${pl.stakes}` : `${c.size} players · ${PT.STRUCT[c.struct].label}`}`;
  if (r.kind === 'cash') return `Cash session · ${c.size === 2 ? 'heads-up' : c.size + '-max'} · ${c.depth}bb`;
  if (r.kind === 'sng') return `Sit & go · ${c.size} players · ${PT.STRUCT[c.struct].label}`;
  return `Tournament · ${c.field} players · ${c.size}-max · ${PT.STRUCT[c.struct].label}`;
}
const sumOf = r => r.sum || PT.runSummary(r);
function runResult(r) {
  const s = sumOf(r);
  if (r.kind === 'cash') return `${f1(s.net)}bb over ${s.hands} hand${s.hands === 1 ? '' : 's'}${r.cfg.hands ? ' of ' + r.cfg.hands : ''}`;
  if (r.status === 'live') return `Level ${r.level + 1} · ${s.left} of ${r.cfg.field} left · you have ${Math.round(s.chips / s.bb)}bb`;
  if (r.place === 1) return `Won the ${r.kind === 'sng' ? 'sit & go' : 'tournament'} · ${pc(r.prize)} of the prize pool`;
  if (r.place) return `Finished ${PT.ordinal(r.place)} of ${r.cfg.field}${r.prize ? ` · ${pc(r.prize)} of the prize pool` : ''}`;
  return `Ended early after ${s.hands} hands`;
}
function runOverText(r) {
  if (r.kind === 'cash') return `Session ${r.status === 'ended' ? 'ended' : 'complete'}: ${f1(r.heroNet)}bb over ${r.hands} hands.`;
  if (r.place === 1) return 'You won the tournament!';
  if (r.place) return `You finished ${PT.ordinal(r.place)} of ${r.cfg.field}${r.prize ? `, winning ${pc(r.prize)} of the prize pool` : ''}.`;
  return 'Tournament ended early.';
}
function finalizeRun(run) {
  run.sum = PT.runSummary(run); run.tEnd = Date.now();
  if (run.cfg.boss) ladBoss(run); // the Mastery Ladder gate: decisions only
  if (run.kind === 'cash') return;
  const alive = run.players.filter(p => !p.out).sort((a, b) => b.chips - a.chips);
  const outs = run.players.filter(p => p.out).sort((a, b) => a.out - b.out);
  const bb = PT.bbOf(run);
  const rows = alive.map(p => ({ n: p.name, pl: null, bb: Math.round(p.chips / bb), hero: p.pid === 0, pr: 0 }))
    .concat(outs.map(p => ({ n: p.name, pl: p.out, hero: p.pid === 0, pr: p.prize || 0 })));
  run.final = rows.slice(0, 10);
  const me = rows.find(x => x.hero);
  if (me && !run.final.includes(me)) run.final.push(me);
  run.players = run.players.filter(p => p.pid === 0);
  run.tables = [];
}
function clearSlotsFor(id) {
  delete LIVE[id];
  for (const k in SLOTS) { const s = SLOTS[k]; if (s && s.play && s.play.kind === 'run' && s.play.run.id === id) SLOTS[k] = null; }
}
function startRun(c) {
  const run = PT.createRun(c);
  saveRun(run);
  play = { kind: 'run', run };
  nextHand();
}
function resumeRun(run) {
  park();
  tab = run.kind === 'cash' ? 'cash' : 'mtt'; markTabs();
  const sl = LIVE[run.id];
  if (sl && sl.play.run.id === run.id) return restore(sl);
  G = null; H = null; play = { kind: 'run', run };
  nextHand();
}
function pauseRun() {
  if (H) clearTimeout(H.timer);
  stopCoach(); cancelSolve();
  LIVE[play.run.id] = { G, H, play };
  G = null; H = null; play = null;
  showLobby(tab);
  toast('Paused. Your progress is saved.');
}
function endRun(run) {
  if (run.status !== 'live') return;
  if (H) clearTimeout(H.timer);
  run.status = 'ended';
  finalizeRun(run); saveRun(run); clearSlotsFor(run.id);
  showReport(run.id);
}
function showReport(id) {
  park();
  const run = RUNS.list.find(r => r.id === id);
  if (run && run.status !== 'live') clearSlotsFor(id);
  tab = 'results'; markTabs();
  G = null; H = null; play = null;
  RV.id = id; RV.err = ''; disarmDel();
  showPane('results'); renderResults(); window.scrollTo(0, 0);
}
function deleteRun(run) {
  if (RV.busy === run.id && RV.ctl) RV.ctl.abort();
  const hs = HIST.list.filter(h => h.run === run.id), ids = [run.id, ...hs.map(h => h.id)];
  RUNS.list = RUNS.list.filter(r => r !== run); storeRuns();
  HIST.list = HIST.list.filter(h => h.run !== run.id); storeHands();
  dbDel(ids);
  clearSlotsFor(run.id);
  RV.id = null; refreshView();
  toast(`Deleted ${run.kind === 'cash' ? 'the session' : 'the tournament'} and its ${hs.length} saved hand${hs.length === 1 ? '' : 's'}.`, () => {
    undoDel(ids);
    RUNS.list.push(run); RUNS.list.sort((a, b) => b.t - a.t); storeRuns(); dbSet(run);
    HIST.list = HIST.list.concat(hs).sort((a, b) => b.t - a.t); storeHands(); for (const h of hs) dbSet(h);
    refreshView();
  });
}

/* ---------- Run bar (above the table) ---------- */
let endArm = 0, endArmT = 0;
function renderRunbar() {
  const el = $('#runbar');
  if (!play || play.kind === 'spot') { el.hidden = true; return; }
  el.hidden = false;
  const info = [];
  let btns;
  if (play.kind === 'run') {
    const r = play.run, live = r.status === 'live';
    if (r.kind === 'cash') {
      const pm = r.cfg.postMin || 0, on = pm && r.cfg.hands && (r.hands > r.cfg.hands || (r.hands === r.cfg.hands && live && (r.stats.post || 0) < pm));
      info.push(`Hand <b>${Math.max(1, r.hands + (G && !G.over ? 1 : 0))}</b>${r.cfg.hands ? ' of ' + r.cfg.hands + (on ? ` + extra, ${r.stats.post || 0} of ${pm} decisions after the flop` : '') : ''}`, `Net <b class="${r.heroNet >= 0 ? 'pos' : 'neg'}">${f1(r.heroNet)}bb</b>`);
    } else {
      const bb = PT.bbOf(r), left = live ? PT.remaining(r) : 0;
      info.push(`Level <b>${r.level + 1}</b> · ${bb / 2}/${bb}${PT.anteOn(r) ? ' + ante' : ''}`);
      if (live && r.level < PT.LEVELS.length - 1) { const k = PT.STRUCT[r.cfg.struct].hpl - r.hil; info.push(`Blinds up in <b>${k}</b> hand${k === 1 ? '' : 's'}`); }
      if (live) info.push(`<b>${left}</b> of ${r.cfg.field} left`);
      else info.push(r.place === 1 ? '<b>Winner</b>' : r.place ? `Finished <b>${PT.ordinal(r.place)}</b> of ${r.cfg.field}` : 'Ended early');
      if (live) {
        const tot = r.players.reduce((s, p) => s + (p.out ? 0 : p.chips), 0);
        info.push(`Average <b>${Math.round(tot / Math.max(1, left) / bb)}bb</b>`);
        const t = r.kind === 'mtt' ? PT.heroTable(r) : null;
        if (t && r.tables.length > 1) info.push(`Table ${t.id} of ${r.tables.length}`);
      }
      info.push(`Pays ${r.payouts.length}`);
    }
    info.push(r.cfg.exam ? 'Exam mode' : `EV lost <b>${r.stats.loss.toFixed(1)}bb</b>`);
    const pl = PT.POOLS.get(r.cfg.pool);
    if (pl) info.unshift(`<span class="badge pool" title="${esc(pl.blurb)}">${esc(pl.name)}</span>`);
    if (r.cfg.boss) info.unshift(`<span class="badge boss" title="Passed on EV lost per decision, not on chips won">Boss Run ${r.cfg.boss}</span>`);
    info.push(r.cfg.rated ? `<span class="badge rated" title="This table counts toward your Elo. Grades show when each hand ends.">Rated · Elo ${Math.round(ELO.S.r)}</span>` : '<span class="badge" title="Practice: this table does not change your Elo">Unrated</span>');
    btns = live ? `<button class="btn ghost" id="rbPause">Pause</button><button class="btn ghost" id="rbEnd">${endArm ? 'Click again to end' : 'End early'}</button>` : '<button class="btn" id="rbReport">See the report</button>';
  } else if (play.kind === 'daily') {
    const e = DLY.L.days[play.key], n = e ? e.p.filter(Boolean).length : 0, pr = play.key !== dailyToday() || !!(e && !e.on);
    info.push(`<span class="badge boss">Daily Cup #${PT.DAILY.cupNo(play.key)}</span>`, `Spot <b>${play.i + 1}</b> of ${PT.DAILY.N}`, `${n} answered`, play.replay ? '<span class="muted">Replay: your first answer stands</span>' : pr ? '<span class="muted">Practice: not today\'s cup</span>' : 'One answer per spot');
    btns = '<button class="btn ghost" id="rbBack">Back to the Daily Cup</button>';
  } else if (play.kind === 'lesson') {
    const L = PT.LADDER.lessonOf(play.les), st = PT.LADDER.lessonStat(LAD.L, play.les);
    info.push(`<span class="badge boss">Tier ${L.t} lesson</span>`, `<b>${esc(L.name)}</b>`, st.done ? 'Passed' : `${st.n} of ${st.need} decisions · ${pc(st.good)} good`);
    btns = '<button class="btn ghost" id="rbBack">Back to Train</button>';
  } else {
    info.push(`<b>${play.kind === 'drill' ? (play.review ? 'Blunder Queue review' : 'Drill: ' + esc(DRILL[play.type].toLowerCase())) : 'Replay'}</b>`, esc(play.rec.label || ''), esc(when(play.rec.t)));
    btns = `<button class="btn ghost" id="rbBack">${esc(play.back && play.back.label || 'Back')}</button>`;
  }
  el.innerHTML = `<div class="rbs">${info.map(x => `<span>${x}</span>`).join('')}</div><div class="rbb">${btns}</div>`;
  if ($('#rbPause')) $('#rbPause').onclick = pauseRun;
  if ($('#rbEnd')) $('#rbEnd').onclick = () => {
    if (!endArm) { endArm = 1; renderRunbar(); clearTimeout(endArmT); endArmT = setTimeout(() => { endArm = 0; if (pane === 'play') renderRunbar(); }, 4000); return; }
    endArm = 0; endRun(play.run);
  };
  if ($('#rbReport')) $('#rbReport').onclick = () => showReport(play.run.id);
  if ($('#rbBack')) $('#rbBack').onclick = goBack;
}

/* ---------- Lobby ---------- */
const LOB = load('pdt-lobby', { cash: { hands: 50, size: 6, depth: 100, opp: 'mix', exam: false, rated: true }, tour: { type: 'sng', sng: 9, field: 45, size: 9, struct: 'turbo', opp: 'mix', exam: false, rated: true } });
const RATED = [[1, 'Rated: counts toward your Elo'], [0, 'Unrated: practice']];
const ratedOn = o => o.rated !== false; // lobbies saved before Elo existed start rated
function runCard(r) {
  const s = sumOf(r), live = r.status === 'live';
  const badge = live ? '<span class="badge live">In progress</span>' : r.status === 'ended' ? '<span class="badge">Ended early</span>' : r.place === 1 ? '<span class="badge win">Winner</span>' : r.prize ? '<span class="badge win">In the money</span>' : '<span class="badge">Finished</span>';
  const ev = r.cfg.exam && live ? 'exam mode' : `${s.perDec.toFixed(2)}bb lost per decision`;
  return `<article class="runcard" data-run="${esc(r.id)}"><div class="rcm"><h3>${esc(runTitle(r))} ${badge}${r.cfg.rated ? ' <span class="badge rated">Rated</span>' : ''}</h3><p>${esc(runResult(r))}</p><p class="muted">${esc(when(r.t0))} · ${s.hands} hand${s.hands === 1 ? '' : 's'} · ${ev}</p></div><div class="acts">${live ? '<button class="btn pri" data-r="resume">Resume</button><button class="btn ghost" data-r="end">End</button>' : ''}<button class="btn" data-r="report">Report</button></div></article>`;
}
function wireRunCards(el) {
  el.querySelectorAll('.runcard [data-r]').forEach(b => b.onclick = () => {
    const run = RUNS.list.find(r => r.id === b.closest('.runcard').dataset.run); if (!run) return;
    const a = b.dataset.r;
    if (a === 'resume') resumeRun(run);
    else if (a === 'report') showReport(run.id);
    else if (a === 'end') {
      if (!b.dataset.arm) { b.dataset.arm = '1'; b.textContent = 'Click again to end'; setTimeout(() => { if (b.isConnected) { delete b.dataset.arm; b.textContent = 'End'; } }, 4000); return; }
      endRun(run);
    }
  });
}
function showLobby(kind) {
  G = null; H = null; play = null;
  showPane('lobby');
  const el = $('#lobby'), c = LOB.cash, t = LOB.tour;
  let h;
  if (kind === 'cash') {
    h = `<h1>Cash session</h1><p class="lede">Sit at one table for as many hands as you choose. Stacks carry over from hand to hand and top up to the starting stack whenever they drop below it. Every decision is graded, and the session ends with a report.</p>
    ${poolCards('cash')}
    <div class="form">
      <label class="fld">Hands${selHTML('lHands', c.hands, [[25, '25 hands'], [50, '50 hands'], [100, '100 hands'], [200, '200 hands'], [0, 'Unlimited: end when you like']])}</label>
      <label class="fld">Table${selHTML('lSize', c.size, [[2, 'Heads-up'], [6, '6-max'], [9, '9-max']])}</label>
      <label class="fld">Starting stack${selHTML('lDepth', c.depth, [[40, '40bb'], [100, '100bb'], [200, '200bb']])}</label>
      <label class="fld">Opponents${selHTML('lOpp', c.opp, OPP)}</label>
      <label class="fld">Grades${selHTML('lExam', c.exam ? 1 : 0, GRADES)}</label>
      <label class="fld">Elo${selHTML('lRated', ratedOn(c) ? 1 : 0, RATED)}</label>
    </div>
    <p class="muted">Each opponent keeps the same playing style for the whole session.</p>
    <div class="foot left"><button class="btn pri" id="lStart">Start session</button></div>`;
  } else {
    const sng = t.type === 'sng', field = sng ? t.sng : t.field, size = sng ? t.sng : t.size;
    const P = PT.payouts(t.type, field, size);
    const pays = P.length <= 3 ? `Pays ${P.length}: ${P.map(pc).join(' / ')}` : `Pays the top ${P.length}: first place gets ${pc(P[0])}, the smallest cash ${(P[P.length - 1] * 100).toFixed(1)}%`;
    h = `<h1>Tournament</h1><p class="lede">Play one tournament from the first hand until you bust or win. Blinds rise on a schedule, antes start at level 3, and ICM takes over from chip EV near the money bubble and at the final table. Progress saves after every hand.</p>
    ${poolCards('tour')}
    <div class="form">
      <label class="fld">Type${selHTML('lType', t.type, [['sng', 'Sit & go (one table)'], ['mtt', 'Multi-table tournament']])}</label>
      ${sng ? `<label class="fld">Players${selHTML('lSng', t.sng, [[6, '6 players'], [9, '9 players']])}</label>` : `<label class="fld">Field${selHTML('lField', t.field, [[18, '18 players'], [45, '45 players'], [90, '90 players'], [180, '180 players']])}</label><label class="fld">Table size${selHTML('lTsize', t.size, [[6, '6-max'], [9, '9-max']])}</label>`}
      <label class="fld">Structure${selHTML('lStruct', t.struct, Object.entries(PT.STRUCT).map(([k, v]) => [k, `${v.label}: ${v.blurb}`]))}</label>
      <label class="fld">Opponents${selHTML('lOpp', t.opp, OPP)}</label>
      <label class="fld">Grades${selHTML('lExam', t.exam ? 1 : 0, GRADES)}</label>
      <label class="fld">Elo${selHTML('lRated', ratedOn(t) ? 1 : 0, RATED)}</label>
    </div>
    <p class="muted">${esc(pays)}.${sng ? '' : ' The other tables play in the background; tables break and rebalance as players bust. Big fields take a few hundred hands' + (S.autoNext ? ', so the next hand deals itself after you fold (you can change that in Settings).' : '.')}</p>
    <div class="foot left"><button class="btn pri" id="lStart">Start tournament</button></div>`;
  }
  const live = RUNS.list.filter(r => r.status === 'live' && (kind === 'cash') === (r.kind === 'cash'));
  if (live.length) h += `<h2>Unfinished</h2><div class="runlist">${live.map(runCard).join('')}</div>`;
  h += '<p><button class="btn ghost" id="lRes">All results</button></p>';
  el.innerHTML = h;
  const bind = (id, obj, key, num) => { const x = $('#' + id); if (x) x.onchange = () => { obj[key] = num ? +x.value : x.value; store('pdt-lobby', LOB); if (id === 'lType') showLobby(kind); else if (/lSng|lField|lTsize/.test(id)) showLobby(kind); }; };
  if (kind === 'cash') { bind('lHands', c, 'hands', 1); bind('lSize', c, 'size', 1); bind('lDepth', c, 'depth', 1); bind('lOpp', c, 'opp'); }
  else { bind('lType', t, 'type'); bind('lSng', t, 'sng', 1); bind('lField', t, 'field', 1); bind('lTsize', t, 'size', 1); bind('lStruct', t, 'struct'); bind('lOpp', t, 'opp'); }
  $('#lExam').onchange = e => { (kind === 'cash' ? c : t).exam = e.target.value === '1'; store('pdt-lobby', LOB); };
  $('#lRated').onchange = e => { (kind === 'cash' ? c : t).rated = e.target.value === '1'; store('pdt-lobby', LOB); };
  $('#lStart').onclick = () => {
    if (kind === 'cash') startRun({ kind: 'cash', size: c.size, depth: c.depth, hands: c.hands, opp: c.opp, exam: c.exam, rated: ratedOn(c), rake: rakeCfg() });
    else if (t.type === 'sng') startRun({ kind: 'sng', size: t.sng, struct: t.struct, opp: t.opp, exam: t.exam, rated: ratedOn(t) });
    else startRun({ kind: 'mtt', size: t.size, field: t.field, struct: t.struct, opp: t.opp, exam: t.exam, rated: ratedOn(t) });
  };
  $('#lRes').onclick = () => setTab('results', { fresh: true });
  el.querySelectorAll('[data-pool]').forEach(b => b.onclick = () => { const c = PT.POOLS.runCfg(b.dataset.pool); if (c) startRun(c); });
  wireRunCards(el);
}
/* Real-world tables (pools.js): one-click rated runs above the custom form */
const TYCOL = { reg: '#7fb6ff', station: '#5fd6a0', nit: '#9db0a6', maniac: '#ff6b52' };
function poolCards(kind) {
  const ps = PT.POOLS.LIST.filter(p => (p.kind === 'cash') === (kind === 'cash'));
  if (!ps.length) return '';
  const card = p => {
    const mix = Object.entries(p.mix).sort((a, b) => b[1] - a[1]);
    const bar = mix.map(([t, w]) => `<i style="width:${w * 100}%;background:${TYCOL[t] || '#888'}" title="${esc(PT.TYPES[t].label)} ${pc(w)}"></i>`).join('');
    const facts = p.kind === 'cash' ? `${p.size}-max · ${p.stakes} · ${p.depth}bb · ${p.hands} hands · ${p.rake ? `${Math.round(p.rake.pct * 100)}% rake, capped at ${p.rake.cap}bb` : 'no rake'}`
      : `${p.size} players · ${PT.STRUCT[p.struct].label.toLowerCase()} · pays ${PT.payouts(p.kind, p.size, p.size).length}`;
    return `<article class="poolcard"><h3>${esc(p.name)} <span class="badge rated">Rated</span></h3><p class="muted">${esc(p.blurb)}</p><p class="pf">${esc(facts)}</p><div class="mixbar" aria-hidden="true">${bar}</div><p class="mixl">${mix.map(([t, w]) => `${pc(w)} ${esc(PT.TYPES[t].label.toLowerCase())}s`).join(' · ')}</p><button class="btn pri" data-pool="${p.id}">Play rated</button></article>`;
  };
  return `<h2>Real-world tables</h2><div class="pools">${ps.map(card).join('')}</div><h2>${kind === 'cash' ? 'Custom session' : 'Custom tournament'}</h2>`;
}

/* ---------- Results and run reports ---------- */
/* RV.busy: id of the run whose summary is being written (one at a time); RV.del: id of the run whose delete button is armed */
const RV = { id: null, busy: null, ctl: null, err: '', errId: null, del: null, delT: 0 };
function disarmDel() { clearTimeout(RV.delT); RV.del = null; }
function renderResults() {
  sweepCharts();
  const el = $('#results');
  if (RV.id) return renderReport(el);
  const L = RUNS.list;
  let h = '<h1>Overview</h1>';
  const E = ELO.S, cs = PT.ELO.careerSeries(HIST.list, E);
  h += '<div class="accrow">';
  if (E.n) h += `<section class="box elocard"><h2>Your Elo</h2><div class="figs"><div class="fig"><b>${Math.round(E.r)}</b><span>Current rating</span></div><div class="fig"><b>${Math.round(E.pk)}</b><span>Peak</span></div><div class="fig"><b>${E.n}</b><span>Rated decisions</span></div></div><p class="muted">Elo scores the quality of your decisions in rated sessions and tournaments, not the cards: a good call that loses still gains. Deleting hands doesn't change it, and drills and replays don't count.</p>${cs.bank.length > 1 ? '<div class="chart"><svg id="crChart" role="img" aria-label="Net big blinds and Elo over your rated hands"></svg></div>' : ''}</section>`;
  else h += '<section class="box elocard"><h2>Your Elo</h2><p class="muted">Play a rated cash session or tournament to get an Elo rating. It scores the quality of your decisions, not the cards.</p></section>';
  h += accCard() + '</div>' + recentHTML();
  const bp = PT.POOLS.summary(L, HIST.list);
  if (bp.some(x => x.id !== 'custom')) h += `<section class="box bypool"><h2>By table</h2><table class="stack"><thead><tr><th>Table</th><th class="n">Runs</th><th class="n">Hands</th><th class="n">EV lost / decision</th><th class="n">Net (cash)</th><th class="n">In the money</th><th class="n" title="Exploits of the table you took (!!)">!!</th></tr></thead><tbody>${bp.map(x => `<tr><td>${esc(x.name)}</td><td class="n">${x.runs}</td><td class="n">${x.hands}</td><td class="n">${x.nDec ? x.perDec.toFixed(2) + 'bb' : '–'}</td><td class="n">${x.cash ? f1(x.net) + 'bb' : '–'}</td><td class="n">${x.tour ? `${x.itm} of ${x.tour}` : '–'}</td><td class="n">${x.exploits}</td></tr>`).join('')}</tbody></table></section>`;
  h += '<h2>Sessions and tournaments</h2>';
  h += L.length ? `<div class="runlist">${L.map(runCard).join('')}</div>` : '<div class="empty">No sessions or tournaments yet. Start one from Play: Cash session or Tournament.</div>';
  el.innerHTML = h;
  wireRunCards(el);
  el.querySelectorAll('#recent tr[data-id]').forEach(tr => tr.onclick = e => {
    const r = HIST.list.find(x => x.id === tr.dataset.id); if (!r) return;
    if (e.target.closest('.star')) { r.star = !r.star; r.ed = Date.now(); persistHand(r); renderResults(); return; }
    if (r.hand) startReplay(r, 0, { view: 'results', label: 'Back to Overview' });
  });
  el.querySelectorAll('#recent tr[data-id]').forEach(tr => tr.onkeydown = e => { if (e.key === 'Enter' && e.target === tr) tr.click(); });
  el.querySelectorAll('#recent [data-goto]').forEach(b => b.onclick = () => setTab(b.dataset.goto, { fresh: true }));
  const cr = $('#crChart');
  if (cr) chart(cr, () => dualChart(cr, cs.bank, cs.elo, eloChartOpts('rated hands', i => i ? 'Rated hand ' + i : 'Start', v => f1(v) + 'bb net')));
}
/* Review overview: the latest hands, with their worst grade, the EV given away and the result (click to replay) */
function recentHTML() {
  const L = HIST.list.filter(r => !lockedRec(r) && r.dec && r.dec.length).sort((a, b) => b.t - a.t).slice(0, 8);
  if (!L.length) return '';
  const rows = L.map(r => {
    const w = r.dec.reduce((b, d) => d.loss > b.loss ? d : b, r.dec[0]), gl = PT.ELO.glyph(w);
    const board = r.hand && r.hand.board.length ? `<span class="mc">${r.hand.board.map(c => cardHTML(c)).join('')}</span>` : '<span class="muted">preflop</span>';
    return `<tr data-id="${r.id}" tabindex="0"><td><button class="star" aria-pressed="${!!r.star}" aria-label="${r.star ? 'Remove star' : 'Star this hand'}">★</button></td><td><span class="mc">${miniCards(r.cards)}</span></td><td>${board}</td><td>${esc(r.label || r.pos || '')}</td><td><span class="vb gl-${gl.cls}" aria-hidden="true" style="width:22px;height:22px;font-size:10px">${gl.g}</span> ${esc(gl.label)}</td><td class="n">${r.loss > 0.005 ? r.loss.toFixed(2) + 'bb' : '0'}</td><td class="n ${r.net >= 0 ? 'pos' : 'neg'}">${f1(r.net)}bb</td></tr>`;
  }).join('');
  return `<section class="box" id="recent"><div class="chhead"><h2 style="margin:0">Recent hands</h2><button class="btn ghost" data-goto="history">All hands</button></div><table class="stack rtab"><thead><tr><th></th><th>Hand</th><th>Board</th><th>Spot</th><th>Grade</th><th class="n">Gave away</th><th class="n">Result</th></tr></thead><tbody>${rows}</tbody></table><p class="muted">Gave away: what your choices cost on average compared with the best play. Result: what you actually won or lost, luck included. Click a hand to replay it.</p></section>`;
}
/* Review overview: accuracy out of 100 over the last 30 days, with each grade's share */
function accCard() {
  const A = PT.ELO.accuracy(HIST.list.filter(r => !lockedRec(r)), Date.now() - 30 * 864e5); // a live exam run's grades stay hidden
  if (!A.n) return '<section class="acc"><div><b>–</b><span class="ttl">Accuracy</span></div><p class="muted">Play some hands to get an accuracy score out of 100. It measures how close your decisions are to the solver, not the cards.</p></section>';
  const G4 = [['best', 'Best', 'var(--best)', '✓'], ['inacc', 'Inaccuracy', 'var(--inacc)', '?!'], ['mistake', 'Mistake', 'var(--bad)', '?'], ['blunder', 'Blunder', 'var(--blun)', '??']];
  const sh = k => A.v[k] / A.n;
  return `<section class="acc" aria-label="Accuracy"><div style="display:flex;align-items:baseline;flex-wrap:wrap;gap:4px"><b>${Math.min(A.v.best < A.n ? 99 : 100, Math.round(A.acc))}</b><span class="ttl">Accuracy</span><span class="muted" style="margin-left:auto">last 30 days</span></div>
<p class="muted">100 means every decision matched the solver. Each mistake costs more the bigger the share of the pot it gives away.</p>
<div class="gbar" role="img" aria-label="${G4.map(([k, l]) => `${l} ${pc(sh(k))}`).join(', ')}">${G4.map(([k, , c]) => `<i style="width:${100 * sh(k)}%;background:${c}"></i>`).join('')}</div>
<div class="leg">${G4.map(([k, l, , g]) => `<span><span class="vb gl-${k}" aria-hidden="true" style="width:22px;height:22px;font-size:10px">${g}</span>${l}<em>${pc(sh(k))}</em></span>`).join('')}</div>
<p class="muted" style="margin-top:10px">${A.hands} hand${A.hands === 1 ? '' : 's'} · ${A.n} decision${A.n === 1 ? '' : 's'}</p></section>`;
}
const eloChartOpts = (xlabel, at, ta, fa) => ({ ca: '#5fd6a0', cb: '#f6c453', la: 'Bankroll', lb: 'Elo', fa: fa || (v => (v >= 0 ? '+' : '−') + Math.abs(Math.round(v))), fb: v => String(Math.round(v)), ta, tb: v => 'Elo ' + Math.round(v), xlabel, empty: 'Play a few hands to see the graph', at });
function byCtx(items) {
  const m = new Map();
  for (const { d } of items) { if (!d.ctx) continue; const x = m.get(d.ctx) || { k: d.ctx, n: 0, loss: 0, good: 0 }; x.n++; x.loss += d.loss; if (d.v === 'best') x.good++; m.set(d.ctx, x); }
  return [...m.values()].sort((a, b) => b.loss - a.loss);
}
function renderReport(el) {
  const run = RUNS.list.find(r => r.id === RV.id);
  if (!run) { RV.id = null; return renderResults(); }
  const s = sumOf(run), live = run.status === 'live', locked = live && !!run.cfg.exam;
  const hands = HIST.list.filter(r => r.run === run.id).sort((a, b) => (a.rh || 0) - (b.rh || 0));
  if (locked) return renderLockedReport(el, run, s, hands);
  const items = hands.flatMap(r => r.dec.map((d, k) => ({ d, r, k })));
  const ctx = byCtx(items), worst = items.filter(x => x.d.loss > 0.05).sort((a, b) => b.d.loss - a.d.loss).slice(0, 6);
  let head;
  if (run.kind === 'cash') head = `${s.net >= 0 ? 'Won' : 'Lost'} ${Math.abs(s.net).toFixed(1)}bb over ${s.hands} hand${s.hands === 1 ? '' : 's'}`;
  else if (live) head = 'Tournament in progress';
  else if (run.place === 1) head = `You won the ${run.kind === 'sng' ? 'sit & go' : 'tournament'}!`;
  else if (run.place) head = `Finished ${PT.ordinal(run.place)} of ${run.cfg.field}${run.prize ? ', in the money' : ''}`;
  else head = `Ended early after ${s.hands} hands`;
  let h = `<button class="btn ghost" id="rvBack">← All results</button><h1>${esc(head)}</h1><p class="muted">${esc(runTitle(run))}${run.cfg.exam ? ' · exam mode' : ''} · ${esc(when(run.t0))}${live ? ' · still in progress' : ''}</p>`;
  if (run.cfg.boss && !live) h += bossBanner(run, items);
  const fig = (b, t) => `<div class="fig"><b>${b}</b><span>${t}</span></div>`;
  h += `<div class="figs">${fig(s.hands, 'Hands played')}${fig(s.perDec.toFixed(2) + 'bb', 'EV lost per decision')}${fig(pc(s.acc), 'Decisions on the best line')}${run.kind === 'cash' ? fig(f1(s.bb100), 'bb per 100 hands') : fig(run.prize ? pc(run.prize) : '—', 'Share of the prize pool')}</div>`;
  // 'dual': bankroll (net, or the tournament stack) next to Elo, for rated runs; the default there
  const ds = run.cfg.rated ? PT.ELO.runSeries(run, hands, ELO.S) : null, hasDual = !!(ds && ds.elo);
  const dualView = hasDual && (S.rvChart === 'dual' || !S.rvChart || (run.kind !== 'cash' && S.rvChart !== 'net'));
  const evView = !dualView && run.kind === 'cash' && S.rvChart === 'ev';
  const chTitle = dualView ? (run.kind !== 'cash' ? 'Your stack and Elo over the tournament' : 'Bankroll and Elo over the session') : run.kind !== 'cash' ? 'Your stack over the tournament' : evView ? 'EV lost over the session' : 'Net result over the session';
  const dualBtn = hasDual ? `<button data-rc="dual" aria-pressed="${dualView}">${run.kind === 'cash' ? 'Net + Elo' : 'Stack + Elo'}</button>` : '';
  const chSeg = run.kind === 'cash' ? `<div class="seg" role="group" aria-label="Graph"><button data-rc="net" aria-pressed="${!evView && !dualView}">Net bb</button><button data-rc="ev" aria-pressed="${evView}">Cumulative EV lost</button>${dualBtn}</div>` : hasDual ? `<div class="seg" role="group" aria-label="Graph"><button data-rc="net" aria-pressed="${!dualView}">Stack</button>${dualBtn}</div>` : '';
  h += `<div class="chhead"><h2>${chTitle}</h2>${chSeg}</div><div class="chart"><svg id="rvChart" role="img" aria-label="${run.kind !== 'cash' ? 'Stack in big blinds by hand' : evView ? 'Cumulative EV lost in big blinds by hand' : 'Net big blinds by hand'}"></svg></div>`;
  h += `<section class="box sumbox"><h2>Coach's summary</h2>`;
  const mine = RV.busy === run.id, other = RV.busy && !mine;
  if (coach.ok) h += `<button class="btn" id="rvSum"${RV.busy ? ' disabled' : ''}>${mine ? coachWho() + ' is writing…' : other ? coachWho() + ' is writing another summary…' : run.summary ? 'Write it again' : 'Summarize this ' + (run.kind === 'cash' ? 'session' : 'tournament') + ' with ' + coachName()}</button>${mine ? '<button class="btn ghost" id="rvSumStop">Stop</button>' : ''}`;
  else h += `<p class="muted">${coachHint()}</p>`;
  h += `<p id="sumTxt"></p>${RV.err && RV.errId === run.id ? `<p class="muted">${esc(RV.err)}</p>` : ''}</section>`;
  h += `<div class="grid2"><section><h2>Where the EV went</h2>${ctx.length ? `<table class="stack"><thead><tr><th>Situation</th><th class="n">Decisions</th><th class="n">Avg lost</th><th class="n">Total</th></tr></thead><tbody>${ctx.slice(0, 8).map(x => `<tr><td>${esc(x.k)}</td><td class="n">${x.n}</td><td class="n">${(x.loss / x.n).toFixed(2)}</td><td class="n">${x.loss.toFixed(1)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No graded decisions saved for this run.</p>'}</section>`;
  h += `<section><h2>Biggest mistakes</h2>${worst.length ? worst.map(({ d, r, k }) => `<div class="mist" data-id="${esc(r.id)}" data-k="${k}"><div><span class="vchip v-${d.v}">${VLABEL[d.v]}</span> <b>−${d.loss.toFixed(2)}bb</b> <span class="mc">${miniCards(r.cards)}</span></div><p>${r.rh ? 'Hand ' + r.rh + ' · ' : ''}${STREET[d.st]}, ${esc(ctxLabel(d.ctx))}: you ${esc(String(d.ch).toLowerCase())}, best was ${esc(String(d.best).toLowerCase())}.</p>${r.hand ? '<div class="acts"><button class="mini" data-m="replay">Watch replay</button><button class="mini" data-m="exact">Play it again</button></div>' : ''}</div>`).join('') : '<p class="muted">Nothing costly. Clean play.</p>'}</section></div>`;
  if (run.final && run.final.length) h += `<h2>Standings</h2><table class="stack"><thead><tr><th>Place</th><th>Player</th><th class="n">Prize</th></tr></thead><tbody>${run.final.map(x => `<tr class="${x.hero ? 'me' : ''}"><td>${x.pl ? PT.ordinal(x.pl) : 'Still in'}</td><td>${esc(x.hero ? 'You' : x.n)}</td><td class="n">${x.pr ? pc(x.pr) : x.pl ? '—' : x.bb + 'bb'}</td></tr>`).join('')}</tbody></table>`;
  if (hands.length) h += `<h2>Hands with decisions</h2><table class="stack"><thead><tr><th>Hand</th><th>Cards</th><th>Situation</th><th class="n">Result</th><th class="n">EV lost</th><th></th></tr></thead><tbody>${hands.slice(-80).reverse().map(r => `<tr data-id="${esc(r.id)}"><td>${r.rh || ''}</td><td><span class="mc">${miniCards(r.cards)}</span></td><td>${esc((r.dec[0] && r.dec[0].ctx) || '')}${r.dec.length > 1 ? ` <span class="muted">+${r.dec.length - 1}</span>` : ''}</td><td class="n"><span class="${r.net >= 0 ? 'pos' : 'neg'}">${f1(+r.net)}</span></td><td class="n"><span class="vchip v-${worstV(r)}">${(+r.loss).toFixed(2)}</span></td><td class="n">${r.hand ? '<button class="mini" data-h="replay">Watch replay</button>' : ''}</td></tr>`).join('')}</tbody></table>`;
  if (run.events && run.events.length && run.kind !== 'cash') h += `<details class="evlog"><summary>Tournament log</summary><ol>${run.events.slice().reverse().map(x => `<li><span class="muted">Hand ${x.h}</span> ${esc(x.e)}</li>`).join('')}</ol></details>`;
  h += reportFoot(run, live);
  el.innerHTML = run.kind === 'cash' ? ux(h, { unit: S.unit, cash: true, usd: PT.POOLS.usdOf(run), bbc: null }) : h;
  $('#sumTxt').textContent = run.summary || '';
  wireReportFoot(run); wireBoss(el);
  if ($('#rvSum')) $('#rvSum').onclick = () => summarizeRun(run, s, ctx, worst, items.length);
  if ($('#rvSumStop')) $('#rvSumStop').onclick = () => { if (RV.ctl) RV.ctl.abort(); };
  const back = { view: 'report', id: run.id, label: 'Back to the report' };
  el.querySelectorAll('.mist [data-m]').forEach(b => b.onclick = () => {
    const m = b.closest('.mist'), r = HIST.list.find(x => x.id === m.dataset.id), k = +m.dataset.k; if (!r) return;
    if (b.dataset.m === 'replay') startReplay(r, r.dec[k].hi || 0, back); else startDrill(r, 'exact', k, back);
  });
  el.querySelectorAll('[data-h]').forEach(b => b.onclick = () => { const r = HIST.list.find(x => x.id === b.closest('tr').dataset.id); if (r) startReplay(r, 0, back); });
  el.querySelectorAll('[data-rc]').forEach(b => b.onclick = () => { S.rvChart = b.dataset.rc; store('pdt-settings', S); renderResults(); });
  const at = i => i ? 'Hand ' + i : 'Start';
  const pts = evView ? evGraphOf(run) : run.graph || [];
  const rc = $('#rvChart');
  if (dualView) return chart(rc, () => dualChart(rc, ds.bank, ds.elo, run.kind !== 'cash'
    ? Object.assign(eloChartOpts('hands', at, v => v.toFixed(1) + 'bb stack', v => String(Math.round(v))), { la: 'Stack (bb)' })
    : eloChartOpts('hands', at, v => f1(v) + 'bb net')));
  chart($('#rvChart'), () => lineChart($('#rvChart'), pts, run.kind !== 'cash'
    ? { zero: true, color: '#7fb6ff', fill: 'rgba(127,182,255,.12)', fmt: v => Math.round(v) + '', xlabel: 'hands (stack in big blinds)', empty: 'Play a few hands to see the graph', tip: (i, v) => `${at(i)}: ${v.toFixed(1)}bb stack` }
    : evView ? { zero: true, color: '#ff6b52', fill: 'rgba(255,107,82,.12)', fmt: v => v.toFixed(1), xlabel: run.evGraph ? 'hands' : 'hands (rebuilt from saved hands)', empty: 'Play a few hands to see the graph', tip: (i, v) => `${at(i)}: ${v.toFixed(2)}bb EV lost so far` }
    : { zero: true, color: '#5fd6a0', fill: 'rgba(95,214,160,.12)', fmt: v => (v >= 0 ? '+' : '−') + Math.abs(Math.round(v)), xlabel: 'hands', empty: 'Play a few hands to see the graph', tip: (i, v) => `${at(i)}: ${f1(v)}bb net` }));
}
/* Cumulative EV lost by hand. Sessions from before evGraph existed (or with hands missing from it) rebuild it from
   their saved hands; hands without a decision of yours cost nothing, and deleted hands are left out. */
function evGraphOf(run) {
  if (run.evGraph && run.evGraph.length === (run.graph || []).length) return run.evGraph;
  const by = new Map(); for (const r of HIST.list) if (r.run === run.id && r.rh) by.set(r.rh, (by.get(r.rh) || 0) + (+r.loss || 0));
  const pts = [0]; let c = 0;
  for (let k = 1; k <= run.hands; k++) { c += by.get(k) || 0; pts.push(+c.toFixed(2)); }
  return pts;
}
const reportFoot = (run, live) => `<div class="foot">${live ? '<button class="btn pri" id="rvResume">Resume</button>' : ''}<button class="btn ghost" id="rvDel">${RV.del === run.id ? 'Click again to delete' : 'Delete this ' + (run.kind === 'cash' ? 'session' : 'tournament')}</button></div>`;
function wireReportFoot(run) {
  $('#rvBack').onclick = () => { RV.id = null; disarmDel(); renderResults(); };
  if ($('#rvResume')) $('#rvResume').onclick = () => resumeRun(run);
  $('#rvDel').onclick = () => {
    if (RV.del !== run.id) {
      disarmDel(); RV.del = run.id; renderResults();
      RV.delT = setTimeout(() => { if (RV.del === run.id) { RV.del = null; if (pane === 'results' && RV.id === run.id) renderResults(); } }, 4000);
      return;
    }
    disarmDel(); deleteRun(run);
  };
}
/* Exam mode while the run is live: no grades until it ends */
function renderLockedReport(el, run, s, hands) {
  let h = `<button class="btn ghost" id="rvBack">← All results</button><h1>${run.kind === 'cash' ? 'Session' : 'Tournament'} in progress</h1><p class="muted">${esc(runTitle(run))} · exam mode · ${esc(when(run.t0))}</p>`;
  h += `<div class="figs"><div class="fig"><b>${s.hands}</b><span>Hands played</span></div><div class="fig"><b>${hands.length}</b><span>Hands with decisions</span></div>${run.kind === 'cash' ? `<div class="fig"><b>${f1(s.net)}bb</b><span>Net so far</span></div>` : `<div class="fig"><b>${PT.remaining(run)}</b><span>Players left</span></div>`}</div>`;
  h += '<div class="empty">Exam mode: grades, EV lost and the coach summary unlock when the run ends. Finish it or end it early to see them.</div>';
  h += reportFoot(run, true);
  el.innerHTML = h;
  wireReportFoot(run);
}
async function summarizeRun(run, s, ctx, worst, nDec) {
  if (!coach.ok || RV.busy) return;
  const ctl = new AbortController(), prev = run.summary || '';
  RV.busy = run.id; RV.ctl = ctl; RV.err = ''; RV.errId = null; renderResults();
  const p = [
    `You are a no-limit hold'em coach. Write a short review of one ${run.kind === 'cash' ? 'cash session' : 'tournament'} for a ${S.level} player: 120 to 180 words of plain text, no headings, no lists, no markdown.`,
    'Use only the numbers given. Open with a one-sentence verdict on the quality of their decisions (judge the decisions, not the luck), then name the one or two leaks that cost the most and what to do differently, then one thing they did well.',
    '',
    `Format: ${runTitle(run)}${run.cfg.exam ? ' (played in exam mode, grades hidden)' : ''}.`,
    `Result: ${runResult(run)}.`,
    `Hands played: ${s.hands}. Graded decisions saved: ${nDec}. EV lost per decision: ${s.perDec.toFixed(2)}bb. Decisions on the best line (one-step estimate): ${pc(s.acc)}. Total EV lost: ${s.evLoss.toFixed(1)}bb.`,
    `EV lost by situation: ${ctx.slice(0, 5).map(x => `${x.k}: ${x.loss.toFixed(1)}bb over ${x.n} decisions`).join('; ') || 'none'}.`,
    `Biggest single mistakes: ${worst.slice(0, 3).map(({ d, r }) => `${STREET[d.st]}, ${ctxLabel(d.ctx)}, holding ${r.cards}: chose ${d.ch}, best was ${d.best} (lost ${d.loss.toFixed(2)}bb)`).join('; ') || 'none'}.`
  ].join('\n');
  try {
    const r = await coach.fn(p, { signal: ctl.signal, onText: ({ text }) => { if (ctl.signal.aborted) return; run.summary = text; const t = $('#sumTxt'); if (t && RV.id === run.id) t.textContent = text; } });
    if (ctl.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    run.summary = r.text || run.summary || '';
    if (RUNS.list.includes(run)) { run.ed = Date.now(); storeRuns(); dbSet(run); }
  } catch (e) {
    run.summary = prev; // keep the last complete summary rather than half of a new one
    if (ctl.signal.aborted) { /* stopped by the user or by deleting the run */ }
    else if (e && e.code === 'not_granted') coachSync();
    else { RV.err = e && e.code === 'rate_limited' ? `${coachWho()} is busy. Try again in a minute.` : e && e.code && e.code !== 'http' ? coachErrText(e) : `${coachWho()} could not write the summary this time.`; RV.errId = run.id; }
  }
  if (RV.ctl === ctl) { RV.busy = null; RV.ctl = null; }
  if (pane === 'results') renderResults();
}

/* ---------- History ---------- */
const SCORING = [['all', 'Chip EV and ICM'], ['chip', 'Chip EV only'], ['icm', 'ICM only']];
const isIcm = r => !!(r.icm || (r.hand && r.hand.cfg && r.hand.cfg.prizes));
const HV = { q: '', mode: 'all', grade: 'all', star: false, more: false, sit: 'all', pos: 'all', fmt: 'all', icm: 'all', date: 'all', run: 'all', drills: true, sel: new Set(), open: new Set(), limit: 40, built: false };
function hayOf(r) {
  const lk = lockedRec(r); // a live exam hand must not be findable by its grade ("blunder") or mistake type
  let s = [r.label, r.pos, KIND[r.mode], r.note, r.cards, ...r.dec.map(d => lk ? `${d.ctx} ${d.ch} ${STREET[d.st]}` : `${d.ctx} ${d.ch} ${d.err || ''} ${VLABEL[d.v]} ${STREET[d.st]}`)].join(' ');
  const c = r.cards || '';
  if (c.length >= 4) {
    const ri = x => PT.RANKS.indexOf(x), [a, b] = ri(c[0]) >= ri(c[2]) ? [c[0], c[2]] : [c[2], c[0]];
    s += ` ${a}${b} ${b}${a} ${a}${b}${a === b ? '' : c[1] === c[3] ? 's' : 'o'}`;
  }
  return s.toLowerCase();
}
function handMatch(r, F) {
  if (!F.drills && r.mode === 'drill' && F.mode !== 'drill') return false;
  if (F.mode && F.mode !== 'all') { const spot = r.mode === 'random' || r.mode === 'pick' || r.mode === 'natural'; if (F.mode === 'spots' ? !spot : r.mode !== F.mode) return false; }
  if (F.fmt && F.fmt !== 'all' && r.fmt !== F.fmt) return false;
  if (F.icm && F.icm !== 'all' && (F.icm === 'icm') !== isIcm(r)) return false;
  if (F.pos && F.pos !== 'all' && r.pos !== F.pos) return false;
  if (F.sit && F.sit !== 'all' && !r.dec.some(d => d.ctx === F.sit)) return false;
  if (F.grade && F.grade !== 'all') { if (lockedRec(r)) return false; const w = VRANK[worstV(r)]; if (F.grade === 'clean' ? w > 0 : w < VRANK[F.grade]) return false; }
  if (F.star && !r.star) return false;
  if (F.date && F.date !== 'all') {
    const n = new Date(), t0 = F.date === 'today' ? new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime() : Date.now() - (F.date === '7d' ? 7 : 30) * 864e5;
    if (r.t < t0) return false;
  }
  if (F.run && F.run !== 'all' && r.run !== F.run) return false;
  if (F.q) { const hay = hayOf(r); for (const w of F.q.toLowerCase().split(/\s+/).filter(Boolean)) if (!hay.includes(w)) return false; }
  return true;
}
function renderHistory() {
  const el = $('#history');
  if (!HV.built) {
    el.innerHTML = `<h1>All hands</h1><p class="muted" id="hWhere"></p><div class="warn" id="hWarn" hidden></div>
    <div class="iobar"><button class="btn ghost" id="hCopyJ">Copy backup (JSON)</button><button class="btn ghost" id="hDlJ" hidden>Download backup</button><button class="btn ghost" id="hImpJ">Import backup</button><input type="file" id="hFile" accept="application/json,.json" hidden></div>
    <div class="filters">
      <label class="fld grow">Search<input type="search" id="hQ" placeholder="Cards, spot or note, e.g. AKs river" autocomplete="off"></label>
      <label class="fld">Hands from${selHTML('hMode', HV.mode, MODES)}</label>
      <label class="fld">Grade${selHTML('hGrade', HV.grade, [['all', 'Any grade'], ['inacc', 'Inaccuracy or worse'], ['mistake', 'Mistake or worse'], ['blunder', 'Blunders only'], ['clean', 'All on the best line']])}</label>
      <label class="chk"><input type="checkbox" id="hStar"> Starred only</label>
      <button class="btn ghost" id="hMoreF" aria-expanded="false">More filters</button>
    </div>
    <div class="filters" id="hMoreBox" hidden>
      <label class="fld">Situation<select id="hSit"></select></label>
      <label class="fld">Position<select id="hPos"></select></label>
      <label class="fld">Game${selHTML('hFmt', HV.fmt, [['all', 'Cash and tournaments'], ['cash', 'Cash'], ['mtt', 'Tournaments']])}</label>
      <label class="fld">Scoring${selHTML('hIcm', HV.icm, SCORING)}</label>
      <label class="fld">When${selHTML('hDate', HV.date, DATES)}</label>
      <label class="fld">Session or tournament<select id="hRun"></select></label>
      <label class="chk"><input type="checkbox" id="hDrills" checked> Include drills</label>
    </div>
    <div class="selbar" id="hSelbar"></div>
    <div id="hList"></div>`;
    let qt = 0;
    $('#hQ').oninput = e => { clearTimeout(qt); qt = setTimeout(() => { HV.q = e.target.value.trim(); HV.limit = 40; renderHistList(); }, 150); };
    for (const [id, key] of [['#hMode', 'mode'], ['#hGrade', 'grade'], ['#hSit', 'sit'], ['#hPos', 'pos'], ['#hFmt', 'fmt'], ['#hIcm', 'icm'], ['#hDate', 'date'], ['#hRun', 'run']]) $(id).onchange = e => { HV[key] = e.target.value; HV.limit = 40; renderHistList(); };
    $('#hStar').onchange = e => { HV.star = e.target.checked; renderHistList(); };
    $('#hDrills').onchange = e => { HV.drills = e.target.checked; renderHistList(); };
    $('#hCopyJ').onclick = () => copyText(backupJSON(), `Backup copied: ${HIST.list.length} hands and ${RUNS.list.length} sessions or tournaments. Paste it into a file to keep it.`);
    $('#hDlJ').onclick = downloadBackup;
    $('#hImpJ').onclick = () => $('#hFile').click();
    $('#hFile').onchange = e => { const f = e.target.files && e.target.files[0]; e.target.value = ''; if (f) importBackup(f); };
    $('#hMoreF').onclick = () => { HV.more = !HV.more; $('#hMoreBox').hidden = !HV.more; $('#hMoreF').setAttribute('aria-expanded', String(HV.more)); };
    const list = $('#hList');
    list.addEventListener('click', histClick);
    list.addEventListener('change', e => {
      const row = e.target.closest('.hrow'); if (!row) return;
      const r = HIST.list.find(x => x.id === row.dataset.id); if (!r) return;
      if (e.target.classList.contains('hck')) { if (e.target.checked) HV.sel.add(r.id); else HV.sel.delete(r.id); renderSelbar(); }
      if (e.target.classList.contains('hnote')) { r.note = e.target.value.slice(0, 2000); r.ed = Date.now(); persistHand(r); toast('Note saved.'); }
    });
    HV.built = true;
  }
  const keep = (sel, opts, key) => { const x = $(sel); x.innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}">${esc(l)}</option>`).join(''); if (!opts.some(o => o[0] === HV[key])) HV[key] = 'all'; x.value = HV[key]; };
  const ctxs = [...new Set(HIST.list.flatMap(r => r.dec.map(d => d.ctx)).filter(Boolean))].sort();
  const poss = [...new Set(HIST.list.map(r => r.pos).filter(Boolean))].sort();
  keep('#hSit', [['all', 'Any situation'], ...ctxs.map(c => [c, c])], 'sit');
  keep('#hPos', [['all', 'Any position'], ...poss.map(p => [p, p])], 'pos');
  keep('#hRun', [['all', 'Any'], ...RUNS.list.map(r => [r.id, `${runTitle(r)} · ${when(r.t0)}`])], 'run');
  $('#hMoreBox').hidden = !HV.more;
  $('#hDlJ').hidden = !canDownload();
  const w = $('#hWarn'), local = HIST.ready && HIST.where === 'browser', dl = canDownload() ? 'Copy or download' : 'Copy';
  // localStorage keeps 300 hands (100 when full); IndexedDB keeps HIST_MAX, so it warns only close to that
  if (local && idbOn()) { w.hidden = HIST.list.length < HIST_MAX - 200; w.textContent = `This browser keeps your newest ${HIST_MAX.toLocaleString()} hands (you have ${HIST.list.length.toLocaleString()}). ${dl} a backup to keep older ones.`; }
  else {
    w.hidden = !(local && (HIST.trimmed || HIST.list.length >= 250));
    w.textContent = HIST.trimmed ? `Browser storage is full, so only your newest 100 hands are kept after a reload. ${dl} a backup to keep the rest.` : `This browser keeps your newest 300 hands (you have ${HIST.list.length}). ${dl} a backup to keep older ones.`;
  }
  $('#hWhere').textContent = whereText() + (HIST.ready || HIST.where === 'account' ? ' Star hands, add notes, replay or drill them, and delete the ones you do not need.' : '');
  renderHistList();
}
let histRows = [];
function renderHistList() {
  histRows = HIST.list.filter(r => handMatch(r, HV));
  const ids = new Set(histRows.map(r => r.id));
  for (const id of [...HV.sel]) if (!ids.has(id)) HV.sel.delete(id);
  const L = $('#hList');
  if (!HIST.list.length) L.innerHTML = '<div class="empty">No hands yet. Every hand where you make a decision is saved here.</div>';
  else if (!histRows.length) L.innerHTML = '<div class="empty">No hands match these filters.</div>';
  else L.innerHTML = histRows.slice(0, HV.limit).map(rowHTML).join('') + (histRows.length > HV.limit ? `<div class="foot left"><button class="btn" id="hMoreRows">Show ${Math.min(40, histRows.length - HV.limit)} more</button></div>` : '');
  if ($('#hMoreRows')) $('#hMoreRows').onclick = () => { HV.limit += 40; renderHistList(); };
  renderSelbar();
}
function renderSelbar() {
  const el = $('#hSelbar');
  if (!histRows.length) { el.innerHTML = ''; return; }
  const all = histRows.every(r => HV.sel.has(r.id)), n = HV.sel.size;
  el.innerHTML = `<label class="chk"><input type="checkbox" id="hAll"${all ? ' checked' : ''}> Select all ${histRows.length}</label><button class="btn" id="hDel"${n ? '' : ' disabled'}>Delete selected${n ? ` (${n})` : ''}</button><span class="muted">${histRows.length} of ${HIST.list.length} hands</span>`;
  $('#hAll').onchange = e => { if (e.target.checked) histRows.forEach(r => HV.sel.add(r.id)); else HV.sel.clear(); renderHistList(); };
  $('#hDel').onclick = () => deleteHands([...HV.sel]);
}
// a decision's context without its "Street: " prefix, for lines that already name the street
const ctxLabel = c => String(c || '').replace(/^\w+: /, '');
function rowHTML(r) {
  const w = worstV(r), open = HV.open.has(r.id), lk = lockedRec(r);
  const sub = [r.pos, r.drill ? 'Drill: ' + (DRILL[r.drill.type] || '').toLowerCase() : KIND[r.mode] || 'Spot', when(r.t), r.note ? 'has a note' : ''].filter(Boolean).join(' · ');
  let h = `<article class="hrow${open ? ' open' : ''}" data-id="${esc(r.id)}"><div class="hline"><input type="checkbox" class="hck" aria-label="Select this hand"${HV.sel.has(r.id) ? ' checked' : ''}><button class="star" aria-pressed="${!!r.star}" aria-label="${r.star ? 'Remove star' : 'Star this hand'}">★</button><button class="hsum" aria-expanded="${open}"><span class="mc">${miniCards(r.cards)}</span><span class="ht"><b>${esc(r.label || 'Hand')}</b><span class="muted">${esc(sub)}</span></span><span class="hn"><span class="${+r.net >= 0 ? 'pos' : 'neg'}">${f1(+r.net)}bb</span>${lk ? '<span class="vchip">exam</span>' : `<span class="vchip v-${w}">${(+r.loss).toFixed(2)} lost</span>`}</span></button></div>`;
  if (open) {
    h += '<div class="hdet">';
    if (r.hand && r.hand.board.length) h += `<div class="hb"><span class="muted">Board</span><span class="mc">${r.hand.board.map(c => cardHTML(c)).join('')}</span></div>`;
    if (lk) h += '<p class="muted">Exam mode: the grades for this hand unlock when its run ends.</p>';
    else h += `<ol class="declist">${r.dec.map(d => `<li><span class="vchip v-${d.v}">${VLABEL[d.v]}</span> ${STREET[d.st]} · ${esc(ctxLabel(d.ctx))}: you ${esc(String(d.ch).toLowerCase())}${d.v !== 'best' ? `; best was ${esc(String(d.best).toLowerCase())}` : ''} <b>−${(+d.loss).toFixed(2)}bb</b></li>`).join('')}</ol>`;
    h += `<label class="fld">Note<textarea class="hnote" rows="2" maxlength="2000" placeholder="What did you learn from this hand?">${esc(r.note || '')}</textarea></label>`;
    if (r.hand) {
      if (r.dec.length > 1 && !lk) h += `<label class="fld">Drill from${selHTML('', lk ? 0 : worstIdx(r), r.dec.map((d, i) => [i, `${STREET[d.st]}: ${lk ? 'decision ' + (i + 1) : VLABEL[d.v]}, you ${String(d.ch).toLowerCase()}`]), 'hdec')}</label>`;
      h += `<div class="acts"><button class="btn" data-a="replay">Watch replay</button><button class="btn ghost" data-a="copy">Copy hand</button>${lk ? '' : Object.keys(DRILL).filter(t => PT.canDrill(r, t)).map(t => `<button class="btn" data-a="${t}">${DRILL[t]}</button>`).join('')}<button class="btn ghost" data-a="del">Delete</button></div>`;
      if (lk) h += '<p class="muted">Drills for this hand unlock with its grades.</p>';
    } else h += '<p class="muted">Replays and drills work for hands saved after this update.</p><div class="acts"><button class="btn ghost" data-a="del">Delete</button></div>';
    h += '</div>';
  }
  return h + '</article>';
}
function histClick(e) {
  const row = e.target.closest('.hrow'); if (!row) return;
  const r = HIST.list.find(x => x.id === row.dataset.id); if (!r) return;
  if (e.target.closest('.star')) { r.star = !r.star; r.ed = Date.now(); persistHand(r); renderHistList(); return; }
  if (e.target.closest('.hsum')) { if (HV.open.has(r.id)) HV.open.delete(r.id); else HV.open.add(r.id); renderHistList(); return; }
  const a = e.target.closest('[data-a]'); if (!a) return;
  const back = { view: 'history', label: 'Back to history' };
  const sel = row.querySelector('.hdec'), k = sel ? +sel.value : worstIdx(r);
  if (a.dataset.a === 'replay') startReplay(r, 0, back);
  else if (a.dataset.a === 'del') deleteHands([r.id]);
  else if (a.dataset.a === 'copy') copyText(handText(r), 'Hand copied as text.');
  else if (DRILL[a.dataset.a] && !lockedRec(r)) startDrill(r, a.dataset.a, k, back);
}
function deleteHands(ids) {
  const set = new Set(ids), removed = HIST.list.filter(r => set.has(r.id));
  if (!removed.length) return;
  HIST.list = HIST.list.filter(r => !set.has(r.id)); storeHands();
  const gone = removed.map(r => r.id);
  dbDel(gone);
  for (const id of gone) HV.sel.delete(id);
  refreshView();
  toast(`Deleted ${removed.length} hand${removed.length > 1 ? 's' : ''}.`, () => {
    undoDel(gone);
    const have = new Set(HIST.list.map(x => x.id));
    HIST.list = HIST.list.concat(removed.filter(r => !have.has(r.id))).sort((a, b) => b.t - a.t);
    storeHands(); for (const r of removed) dbSet(r);
    refreshView();
  });
}

/* ---------- Replay a saved hand ---------- */
function startReplay(rec, s, back) {
  if (H) clearTimeout(H.timer);
  stopCoach(); cancelSolve();
  G = null; H = null;
  play = { kind: 'replay', rec, step: -1, back, show: false };
  showPane('play');
  replayGo(s || 0);
  window.scrollTo(0, 0);
}
function replayGo(s) {
  if (!play || play.kind !== 'replay') return;
  const rec = play.rec, h = rec.hand, n = h.acts.length;
  s = Math.max(0, Math.min(n, s));
  if (G && H && s === play.step + 1 && !G.over) { const a = h.acts[play.step]; doAct({ i: a.i, kind: a.kind, to: a.to }); }
  else if (!(G && H && s === play.step)) {
    G = PT.replayState({ hand: h, sit: rec.sit, label: rec.label }, 0);
    const ok = rec.dec.every(d => d.g) && !lockedRec(rec);
    // copies: coach state (loading, errors, half-written text) must not leak into the saved record;
    // a finished explanation is written back through DREC by explain()
    // solve: the saved method (no timing: the badge is left out), so the panel describes it as it did at the time
    const copy = g => Object.assign({}, g, { opts: (g.opts || []).map(o => Object.assign({}, o)), facts: Object.assign({}, g.facts), cs: 'idle' }, g.m ? { solve: { m: g.m, deep: g.dp ? 'done' : null, saved: true } } : {});
    H = { decisions: ok ? rec.dec.map(d => copy(d.g)) : [], log: [], E: null, sel: -1, saved: true, timer: 0, lastStreet: -1, rec };
    H.decisions.forEach((d, k) => DREC.set(d, { rec, k }));
    seen = new Set(); logStreet();
    for (let k = 0; k < s && !G.over; k++) { const a = h.acts[k]; doAct({ i: a.i, kind: a.kind, to: a.to }); }
  }
  play.step = s;
  H.sel = H.decisions.length ? rec.dec.findIndex(d => d.hi === s) : -1;
  render(); renderGrade();
}
/* The scrubber is built once per replay and kept across steps, so dragging it is not interrupted */
function renderReplayControls(el) {
  const rec = play.rec, n = rec.hand.acts.length, s = play.step, k = H.sel;
  let sc = el.querySelector('#rScrub');
  if (!sc || sc.dataset.id !== rec.id) {
    const lk = lockedRec(rec), pos = x => `calc(9px + (100% - 18px) * ${n ? x / n : 0})`;
    const ticks = rec.dec.map((d, i) => `<i style="left:${pos(d.hi || 0)}" class="${lk ? '' : 'v-' + d.v}" title="Your decision ${i + 1}"></i>`).join('');
    el.innerHTML = `<div id="rpTop"></div><div class="scrub"><input type="range" id="rScrub" data-id="${esc(rec.id)}" min="0" max="${n}" step="1" value="${s}" aria-label="Replay position"><div class="ticks" aria-hidden="true">${ticks}</div></div><div id="rpCtl"></div>`;
    sc = $('#rScrub');
    sc.oninput = () => replayGo(+sc.value);
  } else if (+sc.value !== s) sc.value = s;
  sc.setAttribute('aria-valuetext', s >= n ? 'End of the hand' : `Action ${s + 1} of ${n}`);
  let h = `<div class="acts rp"><button class="act" id="rFirst"${s === 0 ? ' disabled' : ''} aria-label="Back to the start">⏮</button><button class="act" id="rPrev"${s === 0 ? ' disabled' : ''}>◀ Back</button><button class="act raise" id="rNext"${s >= n ? ' disabled' : ''}>Next ▶</button><button class="act" id="rLast"${s >= n ? ' disabled' : ''} aria-label="Jump to the end">⏭</button></div>`;
  const who = s < n ? (rec.hand.acts[s].i === rec.hand.hero ? 'your move' : esc(G.players[rec.hand.acts[s].i].name) + ' to act') : '';
  $('#rpTop').innerHTML = h;
  h = `<div class="rpinfo"><span class="kbd">${s >= n ? 'End of the hand' : `Action ${s + 1} of ${n}: ${who}`} · arrows step, Home/End jump · ticks mark your decisions</span><span class="rpx"><button class="mini" id="rCopy">Copy hand</button><label class="chk"><input type="checkbox" id="rShow"${play.show ? ' checked' : ''}> Show everyone's cards</label></span></div>`;
  if (k >= 0 && !lockedRec(rec)) {
    const types = Object.keys(DRILL).filter(t => PT.canDrill(rec, t));
    h += `<div class="drill"><span class="kbd">You chose ${esc(String(rec.dec[k].ch).toLowerCase())} here. Try it again:</span><div class="acts">${types.map(t => `<button class="act drillb" data-rd="${t}">${t === 'exact' ? 'Play it differently from here' : DRILL[t]}</button>`).join('')}</div></div>`;
  }
  $('#rpCtl').innerHTML = h;
  $('#rFirst').onclick = () => replayGo(0);
  $('#rPrev').onclick = () => replayGo(s - 1);
  $('#rNext').onclick = () => replayGo(s + 1);
  $('#rLast').onclick = () => replayGo(n);
  $('#rShow').onchange = e => { play.show = e.target.checked; render(); };
  $('#rCopy').onclick = () => copyText(handText(rec), 'Hand copied as text.');
  el.querySelectorAll('[data-rd]').forEach(b => b.onclick = () => startDrill(rec, b.dataset.rd, k, { slot: { G, H, play }, label: 'Back to the replay' }));
}

/* ---------- Copy, backup and import ---------- */
/* Clipboard from a click; where that is blocked, a box to copy from by hand */
async function copyText(text, ok) {
  try { await navigator.clipboard.writeText(text); toast(ok); return; } catch (e) { /* try the older way */ }
  try {
    const ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(ta); ta.select(); const done = document.execCommand('copy'); ta.remove();
    if (done) { toast(ok); return; }
  } catch (e) { /* show the box */ }
  $('#copyTx').value = text; openSheet('#copySheet'); $('#copyTx').focus(); $('#copyTx').select();
}
$('#copyDone').onclick = () => closeSheet('#copySheet');
/* A saved hand as plain text: seats, action by street, result, and the grades unless they are still locked */
function handText(r) {
  const h = r.hand, lk = lockedRec(r);
  if (!h) return `${r.label || 'Hand'} · ${when(r.t)}\nYou: ${r.pos} with ${r.cards}\nResult: ${f1(+r.net)}bb`;
  const G0 = PT.replayState({ hand: h, sit: r.sit, label: r.label }, 0), out = [];
  const game = h.cfg.format === 'mtt' ? 'Tournament' + (h.cfg.prizes ? (h.cfg.stage === 'bubble' ? ', money bubble (ICM)' : ', final table (ICM)') : '') : 'Cash game';
  out.push(`${r.label || 'Hand'} · ${game}, ${G0.n === 2 ? 'heads-up' : G0.n + '-handed'}${h.cfg.ante ? ', big-blind ante' : ''} · ${when(r.t)}`);
  out.push('Seats: ' + G0.players.map(p => `${p.pos} ${p.isHero ? 'You' : p.name} ${fb(p.start)}bb`).join(', ')); // before blinds and antes
  const me = G0.players[G0.hero];
  out.push(`You: ${me.pos} with ${(me.hand || []).map(cardTxt).join(' ')}`);
  let st = -1, line = null;
  for (const a of h.acts) {
    if (G0.over) break;
    if (G0.street !== st) { if (line) out.push(line); st = G0.street; line = `${STREET[st]}${st ? ` (${G0.board.map(cardTxt).join(' ')}, pot ${fb(PT.potOf(G0))})` : ''}:`; }
    const p = G0.players[a.i], L = PT.legal(G0, a.i);
    let kind = a.kind; if (kind === 'check' && L.toCall > 0) kind = 'call'; if (kind === 'call' && L.toCall === 0) kind = 'check';
    let t, to = 0;
    const v = w => p.isHero ? w : w.replace(/^(\w+)/, m => m + 's');
    if (kind === 'fold' || kind === 'check') t = v(kind);
    else if (kind === 'call') t = v('call') + ' ' + fb(L.callAmt) + (L.callAmt >= p.stack ? ' (all-in)' : '');
    else { to = Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)); t = v(G0.street > 0 && G0.curBet === 0 ? 'bet' : 'raise to') + ' ' + fb(to) + (to >= L.maxTo ? ' (all-in)' : ''); }
    line += `${line.endsWith(':') ? ' ' : ', '}${p.isHero ? 'You' : p.pos} ${t}`;
    PT.act(G0, a.i, kind, to);
  }
  if (line) out.push(line);
  if (G0.over && G0.results) {
    if (G0.board.length) out.push('Board: ' + G0.board.map(cardTxt).join(' '));
    if (G0.results.showdown) for (const p of G0.players) if (p.shown && !p.folded && p.hand) out.push(`${p.isHero ? 'You show' : p.pos + ' ' + p.name + ' shows'} ${p.hand.map(cardTxt).join(' ')}: ${PT.describe(G0.results.scores[p.i]).toLowerCase()}`);
  }
  out.push(`Result: ${f1(+r.net)}bb`);
  if (lk) out.push('Grades: hidden until the exam-mode run ends.');
  else for (const d of r.dec) out.push(`${STREET[d.st]} · ${ctxLabel(d.ctx)}: you ${String(d.ch).toLowerCase()}. ${VLABEL[d.v]}, −${(+d.loss).toFixed(2)}bb${d.v !== 'best' ? `; best was ${String(d.best).toLowerCase()}` : ''}.`);
  if (r.note) out.push('Note: ' + r.note);
  return out.join('\n');
}
const backupJSON = () => JSON.stringify({ version: 1, app: 'poker-decision-trainer', exportedAt: new Date().toISOString(), hands: HIST.list, runs: RUNS.list, elo: ELO.L, ladder: LAD.L, daily: DLY.L });
/* Download: inside Claude, the page's downloads capability; elsewhere a normal browser download (Blob + <a download>).
   Copy backup stays as the way out when neither works. */
const DL = { fn: null, native: typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob === 'function' && 'download' in document.createElement('a') };
const canDownload = () => !!(DL.fn || DL.native);
(async () => {
  try { DL.fn = window.claude && window.claude.use ? await window.claude.use('downloads') : null; } catch (e) { DL.fn = null; }
  if (DL.fn && pane === 'history' && $('#hDlJ')) $('#hDlJ').hidden = false;
})();
/* Local date, so a backup made late in the evening is not named after tomorrow */
function backupName(d = new Date()) { const p = n => String(n).padStart(2, '0'); return `poker-trainer-backup-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`; }
function saveBlob(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type })), a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener'; a.hidden = true;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000); // revoked once the browser has started the download
}
async function downloadBackup() {
  const name = backupName();
  if (DL.fn) {
    try { await DL.fn.save({ filename: name, data: backupJSON() }); toast('Backup saved.'); return; }
    catch (e) {
      const c = e && e.code;
      if (c === 'declined') return;
      if (c === 'rate_limited') { toast('A save is already waiting for an answer. Try again in a moment.'); return; }
      DL.fn = null; // fall through to a normal download
    }
  }
  if (!DL.native) { if ($('#hDlJ')) $('#hDlJ').hidden = true; toast('Downloads are not available here. Use Copy backup instead.'); return; }
  try { saveBlob(name, backupJSON(), 'application/json'); toast(`Backup downloaded: ${name}`); }
  catch (e) { DL.native = false; if ($('#hDlJ')) $('#hDlJ').hidden = true; toast('Downloads are not available here. Use Copy backup instead.'); }
}
/* An imported file is checked field by field and rebuilt from known fields only (types, lengths and allowed values),
   so a hand-edited or foreign file cannot inject markup or break the views. */
const BK = (() => {
  const num = (v, d = 0) => typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v) ? +v : d;
  const int = (v, lo, hi, d) => { const x = Math.round(num(v, d)); return Math.max(lo, Math.min(hi, x)); };
  const str = (v, n) => typeof v === 'string' ? v.slice(0, n) : '';
  const one = (v, list, d) => list.includes(v) ? v : d;
  const id = v => typeof v === 'string' && /^[\w-]{1,48}$/.test(v) ? v : null;
  const list = (v, f, max) => Array.isArray(v) ? v.slice(0, max).map(f).filter(x => x != null) : [];
  const card = v => Number.isInteger(v) && v >= 0 && v < 52 ? v : null;
  const KINDS = ['fold', 'check', 'call', 'raise'], TY = Object.keys(PT.TYPES);
  const POSN = [...new Set(Object.values(PT.POS).flat())];
  const nums = (v, max) => list(v, x => num(x, null), max);
  const series = v => { let last = 0; return Array.isArray(v) ? v.slice(0, 20001).map(x => (last = num(x, last))) : []; }; // keeps one point per hand
  function handData(h) {
    if (!h || typeof h !== 'object' || !Array.isArray(h.seats) || h.seats.length < 2 || h.seats.length > 9) return undefined; // positions exist for 2-9 seats
    const n = h.seats.length, hero = int(h.hero, 0, n - 1, 0);
    const c = h.cfg || {};
    const holes = h.seats.map((_, i) => { const x = Array.isArray(h.holes) ? h.holes[i] : null; return Array.isArray(x) && x.length === 2 && card(x[0]) != null && card(x[1]) != null && x[0] !== x[1] ? [x[0], x[1]] : null; });
    if (!holes[hero]) return undefined;
    return {
      cfg: { format: one(c.format, ['cash', 'mtt'], 'cash'), stage: one(c.stage, ['chip', 'bubble', 'final'], null), ante: !!c.ante, prizes: Array.isArray(c.prizes) ? nums(c.prizes, 9).map(x => Math.max(0, Math.min(1, x))) : null,
        rake: c.rake && typeof c.rake === 'object' && +c.rake.pct > 0 ? { pct: Math.min(0.1, +c.rake.pct), cap: Number.isFinite(+c.rake.cap) ? Math.max(0, Math.min(50, +c.rake.cap)) : 3 } : null },
      seats: h.seats.map((s, i) => ({ name: str(s && s.name, 24) || 'Player', type: i === hero ? 'hero' : one(s && s.type, TY, 'reg'), stack: int(s && s.stack, 1, 1e7, 10000) })),
      holes, board: list(h.board, card, 5), hero,
      acts: list(h.acts, a => a && typeof a === 'object' ? { st: int(a.st, 0, 3, 0), i: int(a.i, 0, n - 1, 0), kind: one(a.kind, KINDS, 'fold'), to: int(a.to, 0, 1e8, 0) } : null, 200)
    };
  }
  function slim(g) {
    if (!g || typeof g !== 'object') return undefined;
    const opts = list(g.opts, o => o && typeof o === 'object' ? Object.assign({ label: str(o.label, 60), kind: one(o.kind, KINDS, 'fold'), ev: num(o.ev), act: o.act == null ? null : num(o.act), pf: num(o.pf), share: num(o.share), R: num(o.R, 1), custom: !!o.custom }, o.freq == null ? {} : { freq: Math.max(0, Math.min(1, num(o.freq))) }) : null, 20);
    if (!opts.length) return undefined;
    const f = g.facts && typeof g.facts === 'object' ? g.facts : {};
    return {
      v: one(g.v, Object.keys(VRANK), 'best'), loss: Math.max(0, num(g.loss)), idx: int(g.idx, 0, opts.length - 1, 0), best: int(g.best, 0, opts.length - 1, 0),
      potBB: num(g.potBB), potRaw: num(g.potRaw, num(g.potBB)), toCall: num(g.toCall), eq: num(g.eq), eqAct: g.eqAct == null ? null : num(g.eqAct), need: num(g.need), BF: num(g.BF, 1), street: int(g.street, 0, 3, 0),
      ctx: str(g.ctx, 80), err: g.err == null ? null : str(g.err, 60), coach: str(g.coach, 4000), hi: int(g.hi, 0, 400, 0), m: g.m == null ? undefined : one(g.m, ['River CFR', 'Push/fold CFR', 'Street CFR', 'Exact turn', 'Preflop table'], undefined), dp: g.dp ? 1 : undefined,
      rake: g.rake && typeof g.rake === 'object' && +g.rake.pct > 0 ? { pct: Math.min(0.1, +g.rake.pct), cap: Number.isFinite(+g.rake.cap) ? Math.max(0, Math.min(50, +g.rake.cap)) : 3 } : undefined,
      exploit: g.exploit && typeof g.exploit === 'object' ? { label: str(g.exploit.label, 60), gain: num(g.exploit.gain), lossAct: num(g.exploit.lossAct) } : null,
      opts,
      facts: { fmt: str(f.fmt, 60), n: int(f.n, 2, 9, 6), ante: !!f.ante, pos: str(f.pos, 8), cards: str(f.cards, 12), board: str(f.board, 20), street: str(f.street, 10), eff: str(f.eff, 12), stack: str(f.stack, 12), pot: str(f.pot, 12), log: str(f.log, 600), sit: f.sit == null ? null : str(f.sit, 80), opp: list(f.opp, q => q && typeof q === 'object' ? { name: str(q.name, 24), pos: str(q.pos, 8), type: one(q.type, TY, 'reg'), stack: str(q.stack, 12) } : null, 9) }
    };
  }
  function hand(x) {
    if (!x || typeof x !== 'object' || !id(x.id) || !Array.isArray(x.dec) || !x.dec.length) return null;
    const r = {
      id: x.id, t: num(x.t, Date.now()), mode: one(x.mode, Object.keys(KIND), 'random'), fmt: one(x.fmt, ['cash', 'mtt'], 'cash'), n: int(x.n, 2, 9, 6),
      sit: PT.SIT.some(s => s.id === x.sit) ? x.sit : null, label: str(x.label, 120), pos: one(x.pos, POSN, ''), cards: /^(?:[2-9TJQKA][shdc]){2}$/.test(x.cards) ? x.cards : '',
      net: num(x.net), loss: Math.max(0, num(x.loss)), star: !!x.star, note: str(x.note, 2000),
      dec: list(x.dec, d => d && typeof d === 'object' ? { ctx: str(d.ctx, 80), err: d.err == null ? null : str(d.err, 60), loss: Math.max(0, num(d.loss)), pot: num(d.pot), st: int(d.st, 0, 3, 0), v: one(d.v, Object.keys(VRANK), 'best'), ch: str(d.ch, 60), best: str(d.best, 60), hi: int(d.hi, 0, 400, 0), g: slim(d.g) } : null, 40)
    };
    if (!r.dec.length) return null;
    const hd = handData(x.hand); if (hd) r.hand = hd;
    if (x.icm) r.icm = int(x.icm, 1, 9, 2);
    if (id(x.run)) { r.run = x.run; r.rh = int(x.rh, 0, 1e5, 0); }
    if (x.drill && id(x.drill.of) && DRILL[x.drill.type]) r.drill = { of: x.drill.of, type: x.drill.type };
    if (x.ed != null) r.ed = num(x.ed, r.t);
    if (x.rated) r.rated = 1;
    if (x.bbc != null) r.bbc = int(x.bbc, 1, 1e9, 200);
    return r;
  }
  function run(x) {
    if (!x || typeof x !== 'object' || x.typ !== 'run' || !id(x.id) || !['cash', 'sng', 'mtt'].includes(x.kind) || !x.cfg || typeof x.cfg !== 'object') return null;
    const k = x.kind, c = x.cfg, cash = k === 'cash';
    const size = int(c.size, 2, 9, 6), field = cash || k === 'sng' ? size : int(c.field, size, 1000, 45);
    const cfg = { kind: k, size, field, opp: one(c.opp, OPP.map(o => o[0]), 'mix'), exam: !!c.exam };
    if (c.rated === true) cfg.rated = true; // counts toward Elo; a run saved before Elo existed stays unrated
    if (PT.POOLS && PT.POOLS.get(c.pool)) cfg.pool = c.pool; // a real-world table (pools.js); unknown ids import as custom
    if (Number.isInteger(c.boss) && PT.LADDER && PT.LADDER.tierOf(c.boss)) cfg.boss = c.boss; // a Mastery Ladder boss run (tier 1-5)
    if (cash) {
      cfg.depth = int(c.depth, 10, 1000, 100); cfg.hands = int(c.hands, 0, 1e5, 0);
      if (Number.isInteger(c.postMin) && c.postMin > 0 && c.postMin <= 1000) cfg.postMin = c.postMin; // a boss run's decisions-after-the-flop minimum
      // the same bounds as a saved hand's cfg.rake (cap in big blinds); kept only when valid, so an unraked run stays as it was
      if (c.rake && typeof c.rake === 'object' && +c.rake.pct > 0) cfg.rake = { pct: Math.min(0.1, +c.rake.pct), cap: Number.isFinite(+c.rake.cap) ? Math.max(0, Math.min(50, +c.rake.cap)) : 3 };
    } else cfg.struct = one(c.struct, Object.keys(PT.STRUCT), 'turbo');
    const r = {
      typ: 'run', id: x.id, kind: k, cfg, t0: num(x.t0, Date.now()), t: num(x.t, Date.now()), status: one(x.status, ['live', 'done', 'ended'], 'ended'),
      hands: int(x.hands, 0, 1e5, 0), level: int(x.level, 0, PT.LEVELS.length - 1, 0), hil: int(x.hil, 0, 99, 0), heroNet: num(x.heroNet), bought: num(x.bought),
      stats: { nDec: int(x.stats && x.stats.nDec, 0, 1e6, 0), loss: Math.max(0, num(x.stats && x.stats.loss)), good: int(x.stats && x.stats.good, 0, 1e6, 0), post: int(x.stats && x.stats.post, 0, 1e6, 0) },
      graph: series(x.graph), events: list(x.events, e => e && typeof e === 'object' ? { h: int(e.h, 0, 1e5, 0), e: str(e.e, 200) } : null, 150),
      payouts: nums(x.payouts, 200).map(v => Math.max(0, Math.min(1, v))), place: x.place == null ? null : int(x.place, 1, 1000, 1), prize: Math.max(0, Math.min(1, num(x.prize))),
      players: list(x.players, p => p && typeof p === 'object' ? { pid: int(p.pid, 0, 999, 0), name: str(p.name, 24) || 'Player', type: one(p.type, TY.concat('hero'), 'reg'), chips: int(p.chips, 0, 1e9, 0), out: int(p.out, 0, 1000, 0), prize: Math.max(0, Math.min(1, num(p.prize))) } : null, 1000),
      tables: list(x.tables, t => t && typeof t === 'object' && Array.isArray(t.seats) ? { id: int(t.id, 1, 200, 1), seats: t.seats.slice(0, 9).map(s => s == null ? null : int(s, 0, 999, 0)), btn: int(t.btn, 0, size - 1, 0) } : null, 200)
    };
    if (!cash && !r.payouts.length) r.payouts = PT.payouts(k, field, size);
    if (Array.isArray(x.evGraph)) r.evGraph = series(x.evGraph);
    if (x.sum && typeof x.sum === 'object') { const s = x.sum; r.sum = { hands: int(s.hands, 0, 1e5, 0), evLoss: num(s.evLoss), perDec: num(s.perDec), acc: num(s.acc), net: num(s.net), bb100: num(s.bb100), place: s.place == null ? null : int(s.place, 1, 1000, 1), prize: num(s.prize), field: int(s.field, 2, 1000, field), left: int(s.left, 0, 1000, 0), chips: num(s.chips), bb: num(s.bb, 100) }; }
    if (Array.isArray(x.final)) r.final = list(x.final, f => f && typeof f === 'object' ? { n: str(f.n, 24), pl: f.pl == null ? null : int(f.pl, 1, 1000, 1), bb: int(f.bb, 0, 1e7, 0), hero: !!f.hero, pr: Math.max(0, Math.min(1, num(f.pr))) } : null, 12);
    if (typeof x.summary === 'string') r.summary = str(x.summary, 4000);
    if (x.tEnd != null) r.tEnd = num(x.tEnd);
    if (x.ed != null) r.ed = num(x.ed);
    /* A live run must be whole to resume: every seat a real player, the hero first, still in and seated, nobody seated
       twice, and someone alive at the hero's table to play against; otherwise it comes in as ended. */
    const seated = r.tables.flatMap(t => t.seats.filter(s => s != null));
    const ok = r.players.length === field && r.players.every((p, i) => p.pid === i) && r.players[0].type === 'hero' && r.players[0].out === 0 &&
      r.tables.length && r.tables.every(t => t.seats.length === size && t.seats.every(s => s == null || s < field)) &&
      new Set(seated).size === seated.length && seated.includes(0) && r.players.filter(p => !p.out).length >= 2 &&
      r.tables.find(t => t.seats.includes(0)).seats.some(s => s != null && s !== 0 && !r.players[s].out);
    if (!r.players.length || r.players[0].pid !== 0) r.players = [{ pid: 0, name: 'You', type: 'hero', chips: 0, out: 0 }];
    if (r.status === 'live' && !ok) { r.status = 'ended'; r.tables = []; }
    return r;
  }
  return { hand, run };
})();
const newer = (x, l) => Math.max(x.t || 0, x.ed || 0) > Math.max(l.t || 0, l.ed || 0);
async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) { toast('That file is not valid JSON.'); return; }
  const rawH = Array.isArray(data) ? data.filter(x => x && x.dec) : data && Array.isArray(data.hands) ? data.hands : null;
  const rawR = Array.isArray(data) ? data.filter(x => x && x.typ === 'run') : data && Array.isArray(data.runs) ? data.runs : [];
  if (!rawH) { toast('That file is not a Calculated backup.'); return; }
  const hands = rawH.slice(0, 5000).map(BK.hand).filter(Boolean), runsIn = rawR.slice(0, 500).map(BK.run).filter(Boolean);
  const eloIn = data && !Array.isArray(data) && data.elo ? PT.ELO.sanitize(data.elo) : null, nElo = eloIn ? Object.keys(eloIn.e).length + eloIn.base.n : 0;
  const ladIn = data && !Array.isArray(data) && data.ladder ? PT.LADDER.sanitize(data.ladder) : null;
  const nLad = ladIn ? Object.keys(ladIn.les).length + Object.keys(ladIn.boss).length + Object.keys(ladIn.q).length : 0;
  const dlyIn = data && !Array.isArray(data) && data.daily ? PT.DAILY.sanitize(data.daily) : null, nDly = dlyIn ? Object.keys(dlyIn.days).length : 0;
  if (nDly) { DLY.L = PT.DAILY.merge(DLY.L, dlyIn); dlySave(); } // Daily Cup days: a finished day stays finished
  if (!hands.length && !runsIn.length && !nElo && !nLad && !nDly) { toast('No hands or sessions found in that file.'); return; }
  if (nElo) { ELO.L = PT.ELO.merge(ELO.L, eloIn); eloSave(); } // the rating's ledger: imported hands alone never change it
  if (nLad) { LAD.L = PT.LADDER.merge(LAD.L, ladIn); ladSave(); } // ladder progress and the queue: passed stays passed
  const sync = [], ids = [];
  let add = 0, upd = 0, same = 0;
  const hById = new Map(HIST.list.map(x => [x.id, x]));
  for (const x of hands) {
    const l = hById.get(x.id);
    if (!l) { hById.set(x.id, x); add++; sync.push(x); ids.push(x.id); }
    else if (newer(x, l)) { for (const k of Object.keys(l)) if (!(k in x)) delete l[k]; Object.assign(l, x); upd++; sync.push(l); ids.push(x.id); }
    else same++;
  }
  HIST.list = [...hById.values()].sort((a, b) => b.t - a.t);
  trimHist();
  let rAdd = 0, rUpd = 0;
  const rById = new Map(RUNS.list.map(x => [x.id, x]));
  for (const x of runsIn) {
    const l = rById.get(x.id);
    if (!l) { rById.set(x.id, x); rAdd++; sync.push(x); ids.push(x.id); }
    else if (!LIVE[x.id] && newer(x, l)) { Object.assign(l, x); rUpd++; sync.push(l); ids.push(x.id); } // a run open in this tab keeps its own state
  }
  RUNS.list = [...rById.values()].sort((a, b) => b.t - a.t);
  undoDel(ids); // an imported copy wins over a delete still waiting to reach the account
  storeHands(); storeRuns();
  for (let i = 0; i < sync.length; i += 10) await Promise.allSettled(sync.slice(i, i + 10).map(dbSet)); // dbSet queues them until the account is ready
  const sk = rawH.length - hands.length + rawR.length - runsIn.length;
  toast(`Imported ${add} new hand${add === 1 ? '' : 's'}${upd ? `, updated ${upd}` : ''}${same ? `, ${same} already here` : ''}${rAdd + rUpd ? `; ${rAdd + rUpd} session${rAdd + rUpd === 1 ? '' : 's'} or tournament${rAdd + rUpd === 1 ? '' : 's'}` : ''}${sk ? `; skipped ${sk} unreadable` : ''}.`);
  refreshView();
}

/* ---------- Leak report ---------- */
/* ---------- Train: the Mastery Ladder and the Blunder Queue (ladder.js) ---------- */
/* The first lesson that teaches a situation (PT.SIT id), for the Leaks "Lesson" button */
const lessonFor = sit => { if (!sit) return null; for (const T of PT.LADDER.TIERS) { const i = T.les.findIndex(x => x.sits.includes(sit)); if (i >= 0) return PT.LADDER.lid(T.t, i + 1); } return null; };
function bossBanner(run, items) {
  const r = PT.LADDER.bossEval(run, items.map(x => x.d)); if (!r) return '';
  // a run judged by the old rule (bb lost per decision; its record has no accuracy) keeps the verdict it got then
  const old = LAD.L.boss[r.t] && LAD.L.boss[r.t].runs[run.id];
  if (old && old.length === 6) { r.pass = old[0] === 1; r.why = r.pass ? '' : `It was judged by the earlier rule: ${run.status === 'ended' ? 'the run ended before its last hand.' : old[2] < r.minDec ? `it had ${old[2]} graded decision${old[2] === 1 ? '' : 's'}, and ${r.minDec} were needed.` : old[3] > r.maxBl ? `it had ${old[3]} blunders, and ${r.maxBl} is the most allowed.` : `${old[1].toFixed(2)}bb lost per decision, more than that rule allowed.`}`; if (r.pass) r.oldTxt = `Passed under the earlier rule, at ${old[1].toFixed(2)}bb lost per decision.`; }
  const worst = items.filter(x => x.d.loss > 0.05).sort((a, b) => b.d.loss - a.d.loss).slice(0, 3);
  let h = `<div class="bossban ${r.pass ? 'pass' : 'fail'}"><h2>${r.pass ? `Boss Run ${r.t} passed` : `Boss Run ${r.t} not passed yet`}</h2>`;
  h += `<p>${r.pass && r.oldTxt ? esc(r.oldTxt) : r.pass ? `Your accuracy was ${r.acc.toFixed(1)} over ${r.nDec} decisions (the bar is ${r.bar}) with ${r.bl} blunder${r.bl === 1 ? '' : 's'}.${r.t < PT.LADDER.TIERS.length ? ` Tier ${r.t + 1} is open.` : ' You have finished the ladder.'}` : esc(r.why)} Only your decisions count, never the chips you won or lost.</p>`;
  if (worst.length) h += `<p class="muted">Your costliest decisions:</p><div class="acts">${worst.map(x => `<button class="mini" data-bretry="${x.r.id}:${x.k}">Retry: ${STREET[x.d.st]}, ${esc(String(x.d.ch).toLowerCase())} (−${x.d.loss.toFixed(2)}bb)</button>`).join('')}</div>`;
  return h + `<div class="acts"><button class="btn" data-boss="${r.t}">${r.pass ? 'Play it again' : 'Try again'}</button><button class="btn ghost" data-goto="train">Back to Train</button></div></div>`;
}
function wireBoss(el) {
  el.querySelectorAll('[data-boss]').forEach(b => b.onclick = () => { const c = PT.LADDER.bossCfg(+b.dataset.boss); if (!c) return; tab = c.kind === 'cash' ? 'cash' : 'mtt'; markTabs(); startRun(c); });
  el.querySelectorAll('[data-goto]').forEach(b => b.onclick = () => setTab(b.dataset.goto, { fresh: true }));
  el.querySelectorAll('[data-bretry]').forEach(b => b.onclick = () => { const [id, k] = b.dataset.bretry.split(':'), rec = HIST.list.find(r => r.id === id); if (rec) startDrill(rec, 'exact', +k, { view: 'results', label: 'Back to the report' }); });
}
function renderTrain() {
  const el = $('#train'), L = LAD.L, tiers = PT.LADDER.ladder(L), now = Date.now();
  if (HIST.ready) { const ids = new Set(HIST.list.map(r => r.id)); if (PT.LADDER.qPrune(L, k => ids.has(k.split(':')[0]))) ladSave(); }
  const due = reviewsDue(), total = Object.keys(L.q).length, nextAt = PT.LADDER.qNext(L, now);
  let h = '<h1>Train</h1><p class="lede">Work up the Mastery Ladder: three short lessons per tier, then a Boss Run that you pass on the quality of your decisions, never on luck. Your own mistakes come back in the Blunder Queue until you get them right.</p>';
  h += `<section class="qcard"><div><h2 style="margin:0">Blunder Queue</h2><p class="muted" style="margin:4px 0 0">${due.length ? `${due.length} decision${due.length === 1 ? '' : 's'} due for review.` : total ? `Nothing due. Next review ${nextAt && nextAt - now < 864e5 ? 'later today' : nextAt ? 'on ' + new Date(nextAt).toLocaleDateString([], { month: 'short', day: 'numeric' }) : 'soon'}.` : 'Empty. Mistakes and blunders you make land here.'} ${total} in the queue${L.qr ? `, ${L.qr} fixed for good` : ''}.</p></div>${due.length ? '<button class="btn pri" id="qGo">Review now</button>' : ''}</section>`;
  h += '<div class="tiers">' + tiers.map(T => {
    const st = T.done ? '<span class="badge done">Done</span>' : T.unlocked ? '' : '<span class="badge">Locked</span>';
    const les = T.lessons.map(x => `<div class="lesson"><b>${esc(x.name)}</b><span class="muted">${x.done ? 'Passed' : x.n ? `${x.n} of ${x.need} · ${pc(x.good)} good · ${x.bl} blunder${x.bl === 1 ? '' : 's'}` : 'Not started'}</span><span class="trk"><i style="width:${x.done ? 100 : Math.round(x.n / x.need * 100)}%"></i></span>${T.unlocked ? `<button class="mini" data-lesson="${x.id}">${x.done ? 'Practise' : x.n ? 'Continue' : 'Start'}</button>` : ''}</div>`).join('');
    const pool = PT.POOLS.get(T.boss.pool), bl = T.bossPassed ? 'Boss passed' : T.lessonsDone ? 'Boss Run' : T.unlocked ? 'Boss Run (skip the lessons)' : 'Skip ahead: challenge the boss';
    return `<article class="tier${T.unlocked ? '' : ' locked'}"><h3>Tier ${T.t}: ${esc(T.name)} ${st}</h3><p class="muted" style="margin:0">${esc(T.blurb)} A lesson passes when ${pc(PT.LADDER.GOOD_MIN)} of your latest ${PT.LADDER.WINDOW} decisions are on the best line or an inaccuracy, with at most ${PT.LADDER.LES_BL} blunder.</p>
      <div class="lessons">${les}</div>
      <div class="acts"><button class="btn${T.unlocked && T.lessonsDone && !T.bossPassed ? ' pri' : ' ghost'}" data-boss="${T.t}">${bl}</button><span class="muted">${esc(pool ? pool.name : '')}${T.boss.hands && pool && pool.kind === 'cash' ? `, ${T.boss.hands} hands` : ''} · exam and rated · pass with accuracy ${T.boss.acc} or more${T.boss.post ? `, at least ${T.boss.post} decisions after the flop` : ''}, ${PT.LADDER.MAX_BL} blunders at most${T.tries ? ` · ${T.tries} tr${T.tries === 1 ? 'y' : 'ies'}${T.bestAcc != null ? `, best ${T.bestAcc.toFixed(1)}` : ''}` : ''}</span></div></article>`;
  }).join('') + '</div>';
  el.innerHTML = h;
  if ($('#qGo')) $('#qGo').onclick = () => startReview();
  el.querySelectorAll('[data-lesson]').forEach(b => b.onclick = () => startLesson(b.dataset.lesson));
  wireBoss(el);
}

/* ---------- Daily Cup (daily.js): today's 15 spots, the grid, sharing and the Trophy Case ---------- */
const DV = { key: null };
const CUPNAME = { gold: 'Gold Cup', silver: 'Silver Cup', bronze: 'Bronze Cup' };
const monthName = ym => new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1).toLocaleDateString([], { month: 'long', year: 'numeric' });
const dayName = k => new Date(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
function dailyGrid(r) {
  return `<div class="dgrid" role="img" aria-label="${r.grid.map((v, i) => `spot ${i + 1}: ${v < 0 ? 'not played' : VLABEL[Object.keys(VRANK)[v]]}`).join(', ')}">${r.grid.map(v => `<i class="dg v${v}"></i>`).join('')}</div>`;
}
function dailyLink(k) { return location.href.split('#')[0] + '#daily=' + k; }
async function shareDaily(k) {
  const e = DLY.L.days[k], txt = PT.DAILY.shareText(e, k, dailyLink(k));
  if (!txt) return;
  try { if (navigator.share) { await navigator.share({ text: txt }); return; } } catch (err) { if (err && err.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(txt); toast('Copied. Paste it anywhere.'); } catch (err) { prompt('Copy your result:', txt); }
}
/* Chips display for a spot's row: cash spots at $1/$2; tournament spots stay in bb (no level to convert at) */
function dux(i, t) { const sp = dailySpot(DV.key && dailyOpen(DV.key) ? DV.key : dailyToday(), i); return sp && sp.fmt === 'cash' ? PT.ELO.units(t, { unit: S.unit === 'chips' ? 'chips' : 'bb', cash: true, usd: 2, bbc: null }) : t; }
function renderDaily() {
  const el = $('#daily'), today = dailyToday(), k = DV.key && dailyOpen(DV.key) ? DV.key : today;
  if (!dailyOpen(k)) { el.innerHTML = `<h1>Daily Cup</h1><p class="lede">The first Daily Cup opens on ${esc(dayName(PT.DAILY.EPOCH))}. Check your device's date if that has passed.</p>`; return; }
  const e = DLY.L.days[k], r = e ? PT.DAILY.result(e) : null, T = PT.DAILY.trophies(DLY.L, today), past = k !== today;
  // practice: a day that cannot count (finished: not every answer on its own day; unfinished: no longer its day)
  const pr = r && r.done ? !r.on : past || !!(e && !e.on);
  const no = PT.DAILY.cupNo(k), nx = PT.DAILY.nextSpot(e);
  let h = `<h1>Daily Cup</h1><p class="lede">Fifteen spots, the same for everyone today: six preflop, four flops, three turns and two rivers. Your first answer to each spot counts. Best line scores 3, an inaccuracy 2, a mistake 1. Finish with no mistakes or blunders for a Daily Crown.</p>`;
  h += `<section class="dcard"><div class="dhead"><div><h2 style="margin:0">#${no} · ${esc(dayName(k))}${pr ? ' <span class="badge">Practice</span>' : ''}</h2>`;
  h += `<p class="muted" style="margin:4px 0 0">${r && r.done ? `${r.pts} of ${r.max} points${r.crown ? ' · <b>Daily Crown</b> 👑' : r.clean ? ' · no mistakes' : ''} · ${r.loss.toFixed(1)}bb EV lost` : r && r.n ? `${r.n} of ${PT.DAILY.N} answered · ${r.pts} points so far` : 'Not started'}${pr ? ' · practice: only a cup played on its own day counts toward trophies' : ''}</p></div>`;
  h += `<div class="acts">${!r || !r.done ? `<button class="btn pri" id="dPlay">${r && r.n ? 'Continue' : 'Play'} (spot ${nx + 1})</button>` : `<button class="btn pri" id="dShare">Share</button>`}${past ? '<button class="btn ghost" id="dToday">Today\'s cup</button>' : ''}</div></div>`;
  h += dailyGrid(r || { grid: Array(PT.DAILY.N).fill(-1) });
  if (r && r.n) {
    h += `<table class="stack dlist"><thead><tr><th>#</th><th>Spot</th><th>You</th><th>Best</th><th class="n">Lost</th><th></th></tr></thead><tbody>${e.p.map((x, i) => x ? `<tr><td>${i + 1}</td><td>${esc(dailySpot(k, i) ? dailySpot(k, i).label : '')}</td><td><span class="dv v${x[0]}">${VLABEL[Object.keys(VRANK)[x[0]]]}</span> ${esc(dux(i, x[2]))}</td><td>${esc(dux(i, x[3]))}</td><td class="n">${esc(dux(i, x[1].toFixed(2) + 'bb'))}</td><td><button class="mini" data-spot="${i}" title="Play this spot again as practice (your first answer stands)">Replay</button></td></tr>` : '').join('')}</tbody></table>`;
  }
  h += '</section>';
  const m = T.now;
  h += `<h2>Trophy Case</h2><div class="figs"><div class="fig"><b>${T.streak.cur}</b><span>Day streak (best ${T.streak.best})</span></div><div class="fig"><b>${T.crowns}</b><span>Daily Crowns</span></div><div class="fig"><b>${m.pts}</b><span>${esc(monthName(m.ym))} points${m.next ? ` · ${m.next[1] - m.pts} to ${CUPNAME[m.next[0]]}` : ''}</span></div><div class="fig"><b>${T.best ? T.best.pts : '–'}</b><span>Best day${T.best ? ` (#${PT.DAILY.cupNo(T.best.k)})` : ''}</span></div></div>`;
  const cups = T.months.filter(x => x.cup);
  h += `<p class="muted">Monthly Cups: Bronze at ${PT.DAILY.CUPS[2][1]} points, Silver at ${PT.DAILY.CUPS[1][1]}, Gold at ${PT.DAILY.CUPS[0][1]}. Only a cup finished on its own day counts.</p>`;
  if (cups.length) h += `<div class="cups">${cups.map(x => `<span class="badge cup ${x.cup}">${CUPNAME[x.cup]} · ${esc(monthName(x.ym))} · ${x.pts}</span>`).join('')}</div>`;
  const earlier = [];
  for (let i = 1; i <= 7; i++) { const d = PT.DAILY.addDays(today, -i); if (d < PT.DAILY.EPOCH) break; earlier.push(d); }
  if (earlier.length) h += `<h2>Earlier cups</h2><p class="muted">Play them for practice. They show their score but never count toward streaks or cups.</p><div class="dpast">${earlier.map(d => { const x = DLY.L.days[d], rr = x ? PT.DAILY.result(x) : null; return `<button class="btn ghost" data-day="${d}">#${PT.DAILY.cupNo(d)} · ${esc(dayName(d))}${rr ? ` · ${rr.done ? rr.pts + '/' + rr.max : rr.n + '/' + PT.DAILY.N}` : ''}</button>`; }).join('')}</div>`;
  el.innerHTML = h;
  if ($('#dPlay')) $('#dPlay').onclick = () => startDaily(k);
  if ($('#dShare')) $('#dShare').onclick = () => shareDaily(k);
  if ($('#dToday')) $('#dToday').onclick = () => { DV.key = null; renderDaily(); };
  el.querySelectorAll('[data-spot]').forEach(b => b.onclick = () => startDaily(k, +b.dataset.spot));
  el.querySelectorAll('[data-day]').forEach(b => b.onclick = () => { DV.key = b.dataset.day; renderDaily(); });
}

const LV = { drills: true, mode: 'all', date: 'all', icm: 'all', sort: 'total' };
const LEAK_MIN = 5; // decisions a situation needs before it can be called your biggest leak
const TRAIN = { 'Preflop: open first in': 'rfi', 'Preflop: BB vs open': 'bbDefend', 'Preflop: facing an open': 'vsOpen', 'Preflop: facing a 3-bet': 'vs3bet', 'Preflop: facing a 4-bet+': 'vs4bet', 'Preflop: push or fold': 'pushfold', 'Preflop: facing an all-in': 'vsJam', 'Preflop: squeeze spot': 'squeeze', 'Flop: betting as the aggressor': 'cbetIP', 'Flop: facing a bet': 'vsCbet', 'Flop: facing a raise': 'vsCheckRaise', 'Turn: betting as the aggressor': 'turnBarrel', 'Turn: facing a bet': 'vsTurnBet', 'River: betting as the aggressor': 'riverValue', 'River: facing a bet': 'riverCatch' };
function renderLeaks() {
  sweepCharts();
  const el = $('#leaks');
  const L = HIST.list.filter(r => handMatch(r, { drills: LV.drills, mode: LV.mode, date: LV.date, icm: LV.icm }) && !lockedRec(r));
  const where = whereText();
  const filters = `<div class="filters"><label class="fld">Hands from${selHTML('lvMode', LV.mode, MODES)}</label><label class="fld">When${selHTML('lvDate', LV.date, DATES)}</label><label class="fld">Scoring${selHTML('lvIcm', LV.icm, SCORING)}</label><label class="fld">Rank situations by${selHTML('lvSort', LV.sort, [['total', 'Total EV lost'], ['avg', 'EV lost per decision']])}</label><label class="chk"><input type="checkbox" id="lvDrills"${LV.drills ? ' checked' : ''}> Include drills</label><button class="btn ghost" id="lvHist">Manage hands in History</button></div>`;
  const decs = L.flatMap(h => h.dec);
  let h;
  if (!decs.length) h = `<h1>Leak report</h1><p class="muted">${where}</p>${filters}<div class="empty">${HIST.list.length ? 'No graded decisions match these filters.' : 'No graded hands yet. Play some spots, a session or a tournament, and your leaks show up here, sorted by the EV they cost you.'}</div>`;
  else {
    const nD = decs.length, tot = decs.reduce((s, d) => s + d.loss, 0), good = decs.filter(d => d.v === 'best').length;
    const by = key => { const m = new Map(); for (const d of decs) { const k = d[key]; if (!k) continue; const x = m.get(k) || { k, n: 0, loss: 0, good: 0 }; x.n++; x.loss += d.loss; if (d.v === 'best') x.good++; m.set(k, x); } return [...m.values()].sort((a, b) => b.loss - a.loss); };
    const err = by('err'), avg = x => x.loss / x.n;
    // situations with too few decisions rank after the rest, so one bad hand cannot headline the report
    const ctx = by('ctx').sort((a, b) => (b.n >= LEAK_MIN) - (a.n >= LEAK_MIN) || (LV.sort === 'avg' ? avg(b) - avg(a) : b.loss - a.loss));
    const worst = ctx.find(x => x.n >= LEAK_MIN);
    h = `<h1>${worst && worst.loss > 0.5 ? `Your biggest leak: ${esc(worst.k.toLowerCase())}` : 'Leak report'}</h1><p class="muted">${where} ${L.length} hands${L.some(r => r.mode === 'drill') ? ', drills included' : ''}.${worst ? '' : ` A situation needs ${LEAK_MIN} graded decisions before it can be called your biggest leak.`}</p>${filters}`;
    h += `<div class="figs"><div class="fig"><b>${nD}</b><span>Graded decisions</span></div><div class="fig"><b>${(tot / nD).toFixed(2)}bb</b><span>EV lost per decision</span></div><div class="fig"><b>${pc(good / nD)}</b><span>Decisions on the best line</span></div><div class="fig"><b>${tot.toFixed(1)}bb</b><span>Total EV lost</span></div></div>`;
    h += '<h2>EV lost per decision over time</h2><div class="chart"><svg id="trend" role="img" aria-label="Rolling EV lost per decision"></svg></div>';
    h += `<div class="grid2"><section><h2>By situation</h2><table class="stack"><thead><tr><th>Situation</th><th class="n">Decisions</th><th class="n">Avg lost</th><th class="n">Total</th><th></th></tr></thead><tbody>${ctx.map(x => `<tr${x.n < LEAK_MIN ? ` class="few" title="Fewer than ${LEAK_MIN} decisions"` : ''}><td>${esc(x.k)}</td><td class="n">${x.n}</td><td class="n">${(x.loss / x.n).toFixed(2)}</td><td class="n">${x.loss.toFixed(1)}</td><td class="n">${TRAIN[x.k] ? `<button class="mini" data-train="${TRAIN[x.k]}">Train</button>` : ''}${lessonFor(TRAIN[x.k]) ? ` <button class="mini" data-lesson="${lessonFor(TRAIN[x.k])}" title="The Mastery Ladder lesson for this spot">Lesson</button>` : ''}</td></tr>`).join('')}</tbody></table></section>`;
    const emax = Math.max(...err.map(x => x.loss), 0.01);
    h += `<section><h2>By mistake type</h2>${err.length ? err.map(x => `<div class="row"><span>${esc(x.k)} <span class="muted">· ${x.n}</span></span><b style="text-align:right">${x.loss.toFixed(1)}bb</b><span class="trk"><i style="width:${x.loss / emax * 100}%"></i></span></div>`).join('') : '<p class="muted">No mistakes recorded yet.</p>'}</section></div>`;
  }
  // chips (S.unit) only when every hand shown is a cash hand at one stake (pools differ); tournament levels differ hand to hand
  const usds = new Set(L.map(r => PT.POOLS.usdOf(r.run ? RUNS.list.find(q => q.id === r.run) : null)));
  el.innerHTML = L.length && L.every(r => r.fmt === 'cash') && usds.size === 1 ? ux(h, { unit: S.unit, cash: true, usd: [...usds][0], bbc: null }) : h;
  $('#lvMode').onchange = e => { LV.mode = e.target.value; renderLeaks(); };
  $('#lvDate').onchange = e => { LV.date = e.target.value; renderLeaks(); };
  $('#lvIcm').onchange = e => { LV.icm = e.target.value; renderLeaks(); };
  $('#lvSort').onchange = e => { LV.sort = e.target.value; renderLeaks(); };
  $('#lvDrills').onchange = e => { LV.drills = e.target.checked; renderLeaks(); };
  $('#lvHist').onclick = () => setTab('history', { fresh: true });
  el.querySelectorAll('[data-lesson]').forEach(b => b.onclick = () => { tab = 'train'; markTabs(); startLesson(b.dataset.lesson); });
  el.querySelectorAll('[data-train]').forEach(b => b.onclick = () => { PICK.sit = b.dataset.train; PICK.pos = 'any'; PICK.hero = []; PICK.board = []; setTab('pick', { fresh: true, noSheet: true }); });
  const s = $('#trend');
  if (s) {
    const ds = L.slice().reverse().flatMap(r => r.dec);
    const k = Math.min(25, Math.max(3, Math.round(ds.length / 8))), pts = [];
    for (let i = 0; i < ds.length; i++) { let a = 0, c = 0; for (let j = Math.max(0, i - k + 1); j <= i; j++) { a += ds[j].loss; c++; } pts.push(a / c); }
    chart(s, () => lineChart(s, pts, { zero: true, color: '#ff6b52', fill: 'rgba(255,107,82,.12)', fmt: v => v.toFixed(1), xlabel: s.clientWidth < 520 ? 'decisions' : `decisions (rolling average of ${k})`, empty: 'Play more hands to see a trend', tip: (i, v) => `Decision ${i + 1}: ${v.toFixed(2)}bb lost (average of the last ${Math.min(k, i + 1)})` }));
  }
}

/* ---------- Start ---------- */
/* Seats are placed in percentages, so the table only needs a full redraw when it crosses the 560px layout
   breakpoint; plain width changes (a scrollbar appearing when the grade panel opens) are ignored. */
let twNarrow = null;
const tableRO = new ResizeObserver(() => {
  const w = $('#tw').clientWidth; if (!w) return; // hidden on another tab
  const nw = w < 560;
  if (nw === twNarrow) return;
  twNarrow = nw;
  if (G && pane === 'play') render();
});
tableRO.observe($('#tw'));
syncBar(); fillPick();
PT.initStrategy();
/* ---------- Account (Settings): passkeys and Google, ADR-015 ---------- */
const ACC = { cfg: null, cfgP: null, sure: false, busy: false, info: null };
const ACCERR = Object.assign(Object.create(null), { busy: 'The account server is busy. It will retry.', storage: 'This browser could not clear the other account\'s history. Reload the page to try again.', dropped: 'The account refused a hand or session (too large or damaged). It stays on this device only.', network: 'Could not reach the account server. Check your connection and try again.', origin: 'This site is not allowed to use the account server.',
  name: 'Enter a name first.', passkey: 'The passkey could not be checked. Try again.', unknown_passkey: 'That passkey does not belong to an account here. Create an account instead.',
  passkey_exists: 'That passkey is already on an account.', too_many_passkeys: 'This account already has 10 passkeys.', cancelled: 'Google sign-in was cancelled.',
  google: 'Google sign-in did not work. Try again.', google_taken: 'That Google account already belongs to another account.', google_off: 'Google sign-in is not set up on this server.',
  challenge: 'The sign-in took too long. Try again.', grant: 'The sign-in took too long. Try again.',
  switched: 'You signed in to another account meanwhile.', conflict: 'Your progress changed on another device at the same moment. Try again.', too_large: 'This ledger is too big to sync.',
  full: 'Your account is full of starred hands and sessions. Unstar or delete some to sync new ones.', auth: 'Your session has ended. Sign in again.', server: 'The account server had a problem. Try again later.', 'http_500': 'The account server had a problem. Try again later.',
  nonce: 'That sign-in link was started in another tab or browser. Start again here.', billing: 'The payment service did not answer. Try again in a minute.', billing_off: 'Payments are not set up on this server.', already_pro: 'You already have Pro.', paused: 'Your subscription is paused. Resume it from Manage subscription.', no_billing: 'There is no subscription on this account yet.' }); // no prototype: a code like toString finds nothing
const accMsg = e => e && e.name === 'NotAllowedError' ? 'The passkey prompt was closed.' : ACCERR[e && (e.code || e.message)] || ACCERR[e] || 'Something went wrong. Try again.';
function paintAcct(fresh) {
  const box = $('#sAcct'), el = $('#acctBody');
  if (!box || !el) return;
  box.hidden = !CLD.enabled;
  if (!CLD.enabled) return;
  if (!ACC.cfgP && !ACC.cfg) ACC.cfgP = CLD.config().then(c => { ACC.cfgP = null; if (c) { ACC.cfg = c; paintAcct(); } }); // offline: asked again next time
  if (fresh) { ACC.sure = false; const uid = CLD.user && CLD.user.id; if (uid) CLD.me().then(r => { if (CLD.user && CLD.user.id === uid) { ACC.info = r; paintAcct(); } }).catch(() => {}); }
  if (ACC.busy) return; // a sign-in is under way: its buttons stay disabled until it ends
  const st = CLD.status(), g = ACC.cfg && ACC.cfg.google, pk = !!(window.PublicKeyCredential && navigator.credentials);
  let h;
  if (!st.signedIn) {
    h = `<p class="muted">Sign in to keep your hands, Elo, ladder progress and Daily Cups on every device. Everything still works offline and syncs when you are back.</p>
      <div class="acts">${pk ? '<button class="btn pri" id="aIn">Sign in with a passkey</button>' : ''}${g ? '<button class="btn" id="aG">Continue with Google</button>' : ''}</div>
      ${pk ? `<p class="muted" style="margin-bottom:4px">New here? Make an account with a passkey (Face ID, fingerprint, Windows Hello or a security key).</p>
      <div class="acts"><label class="fld">Your name<input type="text" id="aName" maxlength="40" autocomplete="nickname" placeholder="Shown only to you"></label><button class="btn" id="aUp" style="align-self:end">Create account</button></div>` : '<p class="muted">This browser has no passkey support.</p>'}`;
  } else {
    const i = ACC.info, why = st.error === 'network' ? ' (offline, will retry)' : st.error && ACCERR[st.error] ? ` (${ACCERR[st.error].replace(/\.$/, '')})` : '';
    const sync = st.full ? `Your account is full (${i && i.limits ? i.limits.docs.toLocaleString() : '20,000'} hands and sessions). Starred hands and sessions are never removed to make room; unstar or delete some to sync new ones.` : st.pending ? `${st.pending.toLocaleString()} change${st.pending === 1 ? '' : 's'} waiting to sync${why}.`
      : st.metaError ? `Your Elo, ladder or Daily Cup progress did not sync${why}. It will retry.` : st.error ? `Last sync did not finish${why}. It will retry.`
      : st.dropped ? ACCERR.dropped : 'Everything is synced.';
    h = `<p>Signed in as <b>${esc(st.user.name)}</b>.${i ? ` ${i.docs.toLocaleString()} hands and sessions in your account · ${i.passkeys} passkey${i.passkeys === 1 ? '' : 's'}${i.google ? ' · Google linked' : ''}.` : ''}</p>
      <p class="muted">${sync}</p>${proHtml(i)}
      <div class="acts"><button class="btn" id="aSync">Sync now</button>${pk ? '<button class="btn ghost" id="aAdd">Add a passkey</button>' : ''}${g && i && !i.google ? '<button class="btn ghost" id="aLink">Link Google</button>' : ''}<button class="btn ghost" id="aOut">Sign out</button><button class="btn ghost danger" id="aDel">${ACC.sure ? 'Click again to delete the account' : 'Delete account'}</button></div>
      ${ACC.sure ? `<p class="muted">This deletes the account and everything synced to it${i && i.user.plan === 'pro' ? ', and ends Pro now' : ''}. Hands on this device stay here.</p>` : ''}`;
  }
  const nm = $('#aName'), keep = nm ? { v: nm.value, f: document.activeElement === nm } : null; // a repaint keeps the name being typed
  el.innerHTML = h;
  if (keep && $('#aName')) { $('#aName').value = keep.v; if (keep.f) $('#aName').focus(); }
  const run = async (fn, ok) => {
    if (ACC.busy) return; ACC.busy = true; el.querySelectorAll('button').forEach(b => b.disabled = true);
    try { const r = await fn(); if (ok) toast(typeof ok === 'function' ? ok(r) : ok); }
    catch (e) { toast(accMsg(e)); }
    finally { ACC.busy = false; paintAcct(true); }
  };
  const on = (id, f) => { const b = el.querySelector('#' + id); if (b) b.onclick = f; };
  on('aIn', () => run(() => CLD.signIn(), u => `Signed in as ${u.name}. Syncing your history.`));
  on('aUp', () => { const n = ($('#aName').value || '').trim(); if (!n) { toast(ACCERR.name); $('#aName').focus(); return; } run(() => CLD.signUp(n), u => `Account made. Welcome, ${u.name}.`); });
  // off to Google: the buttons stay disabled until the page is left (or shown again from the back button)
  const toGoogle = link => async () => {
    if (ACC.busy) return; ACC.busy = true; el.querySelectorAll('button').forEach(b => b.disabled = true);
    try { location.assign(await CLD.googleUrl(link)); } catch (e) { ACC.busy = false; toast(accMsg(e)); paintAcct(); }
  };
  on('aG', toGoogle(false));
  on('aLink', toGoogle(true));
  on('aAdd', () => run(() => CLD.addPasskey(), 'Passkey added.'));
  // off to Stripe (Checkout or the billing portal); back with #pro=ok or #pro=cancel
  const toStripe = (kind, body) => async () => {
    if (ACC.busy) return; ACC.busy = true; el.querySelectorAll('button').forEach(b => b.disabled = true);
    try { location.assign((await CLD.billing(kind, Object.assign({ ret: location.pathname }, body))).url); } catch (e) { ACC.busy = false; toast(accMsg(e)); paintAcct(); }
  };
  on('aProM', toStripe('checkout', { interval: 'month' }));
  on('aProY', toStripe('checkout', { interval: 'year' }));
  on('aPortal', toStripe('portal'));
  on('aSync', () => run(async () => { const e = await cloudSync(); if (e) throw e; }, 'Synced.'));
  on('aOut', () => run(() => CLD.signOut(), 'Signed out. Your history stays on this device.'));
  on('aDel', () => { if (!ACC.sure) { ACC.sure = true; paintAcct(); return; } run(() => CLD.erase(), 'Account deleted.'); });
}
/* The Pro plan in the Account section (ADR-016): shown when the server takes payments */
// back from Stripe or Google with the browser's Back button: the page comes from its cache with its buttons still off
window.addEventListener('pageshow', e => { if (e.persisted && ACC.busy) { ACC.busy = false; paintAcct(); } });
function proHtml(i) {
  const c = ACC.cfg;
  if (!c || !c.billing || !i) return '';
  const d = c.coachDay || { free: 5, pro: 40 }, b = i.billing, day = t => new Date(t).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  if (i.user.plan === 'pro') {
    const when = b && b.end ? (b.cancel ? ` Ends on ${day(b.end)}.` : ` Renews on ${day(b.end)}.`) : '';
    const late = b && b.status === 'past_due' ? ' Your last payment did not go through; update your card to keep Pro.' : '';
    return `<p><b>Pro</b>${c.coach && d.pro > 0 ? ` · ${d.pro} AI coach answers a day` : ''}.${when}${late}</p><div class="acts"><button class="btn ghost" id="aPortal">Manage subscription</button></div>`;
  }
  return `<p><b>Free plan</b>${c.coach && d.free > 0 ? ` · ${d.free} AI coach answers a day` : ''}.${!c.coach || d.pro <= d.free ? ' Pro supports the trainer.' : d.free > 0 ? ` Pro raises that to ${d.pro} a day and supports the trainer.` : ` Pro adds the AI coach (${d.pro} answers a day) and supports the trainer.`}</p>
    <div class="acts"><button class="btn pri" id="aProM">Go Pro · ${esc(c.prices.month)}</button><button class="btn" id="aProY">${esc(c.prices.year)}</button>${b ? '<button class="btn ghost" id="aPortal">Billing history</button>' : ''}</div>`;
}
/* Back from Stripe: #pro=ok or #pro=cancel (the plan itself arrives by the webhook, a moment later) */
function proHash() {
  const m = /^#pro=(ok|cancel)$/.exec(location.hash);
  if (!m || !CLD.enabled) return;
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* the hash stays */ }
  toast(m[1] === 'ok' ? 'Thanks for going Pro. Your plan updates in a few seconds.' : 'Checkout cancelled. Nothing was charged.');
  if (m[1] === 'ok') [3000, 10000].forEach(ms => setTimeout(() => { ACC.info = null; paintAcct(true); }, ms));
}
proHash();
window.addEventListener('hashchange', proHash);
/* Back from Google: #acct=<grant> (sign in), #acct-link=<grant> (link) or #acct-err=<code> */
async function acctHash() {
  if (!/^#acct(-err|-link)?=/.test(location.hash) || !CLD.enabled) return false;
  const h = location.hash;
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* the hash stays */ }
  const r = await CLD.fromHash(h);
  if (!r) return false;
  toast(r.kind === 'in' ? `Signed in as ${r.user.name}. Syncing your history.` : r.kind === 'linked' ? 'Google is now linked to your account.' : accMsg(r.code));
  paintAcct(true);
  return true;
}
acctHash();
window.addEventListener('pageshow', e => { if (e.persisted && ACC.busy) { ACC.busy = false; paintAcct(); } });
window.addEventListener('hashchange', acctHash);
/* A shared Daily Cup link (#daily=YYYY-MM-DD, &s=N for a spot) opens that cup; a day still ahead opens today's */
function openDailyLink() {
  const l = PT.DAILY.parseLink(location.hash);
  if (!l) return false;
  try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* sandboxed page: the hash stays */ }
  DV.key = dailyOpen(l.key) ? l.key : null;
  setTab('daily', { fresh: true, keepDay: true });
  if (l.s != null && DV.key) startDaily(DV.key, l.s);
  return true;
}
window.addEventListener('hashchange', openDailyLink);
if (!openDailyLink()) setTab('random', { fresh: true });
