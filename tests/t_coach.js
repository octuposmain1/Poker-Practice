/* Coach facts and prompt (public/js/coach_features.js).
   Usage: node tests/t_coach.js [app dir, default ./public]
   Walks seeded hands with the engine, grades the hero's decisions as the app does, then checks the coaching facts:
   range buckets add up, position matches the postflop order, the prompt quotes the engine's numbers, GTO mode names
   no opponent style, outs and blockers on fixed boards, and the HTML renderer escapes what the model writes. */
'use strict';
const path = require('path');
const D = path.resolve(process.argv[2] || path.join(__dirname, '..', 'public'));
['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'coach_features'].forEach(f => require(path.join(D, 'js', f + '.js')));
const PT = globalThis.PT; PT.initStrategy();
const BB = 100, C = s => PT.parseCards(s);
let pass = 0, fail = 0;
function ok(cond, msg) { console.log((cond ? 'PASS ' : 'FAIL ') + msg); if (cond) pass++; else fail++; }

function gradeD(G, h, E, pick) {
  const g = PT.grade(G, h, E, pick);
  const opts = E.opts.map((o, i) => ({ label: o.label, kind: o.kind, ev: E.res.base[i].ev, custom: !!o.custom, pf: E.res.base[i].pAllFold, share: E.res.base[i].share, freq: E.res.base[i].freq == null ? null : E.res.base[i].freq }));
  const potBB = E.pot / BB, v = g.loss <= Math.max(0.05, 0.01 * potBB) ? 'best' : g.loss <= Math.max(0.5, 0.04 * potBB) ? 'inacc' : g.loss <= Math.max(2, 0.12 * potBB) ? 'mistake' : 'blunder';
  return { v, eqAct: E.eqAct == null ? null : E.eqAct, loss: g.loss, idx: g.idx, best: g.bestI, opts, potBB: E.pot / BB, toCall: E.toCall / BB, eq: E.eqNow, need: E.need, BF: E.BF, solve: { m: E.method || 'Lookahead' }, hs: E.cfr && E.cfr.hero || null, street: G.street };
}
const spots = [];
for (let i = 0; i < 60; i++) {
  PT.seed(7100 + i);
  const cfg = { mode: 'random', format: i % 3 === 2 ? 'mtt' : 'cash', tableSize: [6, 2, 9, 6][i % 4], depth: [100, 40, 100, 25][i % 4], stage: ['bubble', 'final'][i % 2], villainType: 'mix', ante: i % 3 === 2 };
  let G; try { G = PT.setupSpot(cfg); } catch (e) { continue; }
  for (let guard = 0; !G.over && guard < 300; guard++) {
    const h = G.toAct, a = PT.stepAction(G);
    if (!a && h === G.hero) {
      if (!G.dealt) PT.dealHoles(G);
      const E = PT.evaluate(G, h, {}), pick = E.opts.filter(o => !o.custom)[i % 2 ? 0 : E.opts.filter(o => !o.custom).length - 1];
      const d = gradeD(G, h, E, pick);
      const cf = PT.coachFeatures(G, h, E, d); // as the app does: styles in, hidden at prompt time
      const Gs = structuredClone(G); // the decision state (the walk goes on with G)
      for (const hide of [false, true]) {
        spots.push({ i, G: Gs, h, E, d, cf, hide, prompts: ['beginner', 'intermediate', 'advanced'].map(l => PT.coachPrompt(cf, l, { hideTypes: hide })), ipWant: G.players.filter(q => q.i !== h && !q.folded).every(q => G.postOrd.indexOf(q.i) < G.postOrd.indexOf(h)) });
      }
      const best = E.opts[d.best], L = PT.legal(G, h);
      PT.act(G, h, best.kind === 'check' && L.toCall > 0 ? 'call' : best.kind, best.kind === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, best.to || L.minTo)) : 0);
      continue;
    }
    if (!a) break;
    const L = PT.legal(G, a.i); let k = a.kind;
    if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
    PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0);
  }
}
// unopened pots from the picker: cash and a money bubble
for (const [k, cfg] of [['cash', { format: 'cash', tableSize: 6, depth: 100 }], ['bubble', { format: 'mtt', tableSize: 9, depth: 15, stage: 'bubble', ante: true, prizes: PT.PRIZES.bubble4 }]]) {
  for (let j = 0; j < 3; j++) {
    PT.seed(7300 + j);
    const G = PT.setupSpot(Object.assign({ mode: 'pick', sit: 'rfi', villainType: 'mix' }, cfg));
    for (let guard = 0; !G.over && guard < 50; guard++) { const h = G.toAct, a = PT.stepAction(G); if (!a && h === G.hero) break; if (!a) break; PT.act(G, a.i, a.kind === 'check' ? 'check' : 'fold', 0); }
    if (G.toAct !== G.hero || G.street !== 0) continue;
    if (!G.dealt) PT.dealHoles(G);
    const h = G.hero, E = PT.evaluate(G, h, {}), d = gradeD(G, h, E, E.opts[0]), cf = PT.coachFeatures(G, h, E, d);
    spots.push({ i: 'rfi-' + k + j, G: structuredClone(G), h, E, d, cf, hide: false, prompts: ['beginner', 'intermediate', 'advanced'].map(l => PT.coachPrompt(cf, l)), ipWant: cf.spot.ip, pick: k });
  }
}
const streets = new Set(spots.map(s => s.G.street)), archs = new Set(spots.map(s => s.cf.arch));
ok(spots.length >= 100 && streets.size >= 3, `1 walked ${spots.length / 2} graded decisions on streets ${[...streets].sort().join(',')}, archetypes ${[...archs].sort().join(', ')}`);

// 2 range buckets add up to ~100%
const withB = spots.filter(s => s.cf.villain && s.cf.villain.range && s.cf.villain.range.buckets), bad2 = withB.filter(s => Math.abs(s.cf.villain.range.buckets.reduce((t, b) => t + b.pct, 0) - 100) > 3);
ok(withB.length > 60 && withB.some(s => s.G.street === 0) && withB.some(s => s.G.street > 0) && bad2.length === 0, `2 villain range buckets sum to 100% ±3 (${withB.length} checked, preflop and postflop; ${bad2.length} off)`);

// 3 position follows the postflop order
const bad3 = spots.filter(s => s.cf.spot.ip !== s.ipWant);
ok(bad3.length === 0, `3 in-position flag matches G.postOrd (${bad3.length} wrong)`);
const huBB = spots.filter(s => s.G.n === 2 && s.G.street > 0 && s.G.players[s.h].pos === 'BB'), huBTN = spots.filter(s => s.G.n === 2 && s.G.street > 0 && s.G.players[s.h].pos === 'BTN');
ok(huBB.every(s => !s.cf.spot.ip) && huBTN.every(s => s.cf.spot.ip), `3 heads-up postflop: BB out of position (${huBB.length}), BTN in position (${huBTN.length})`);
const bbSB = spots.filter(s => s.G.n > 2 && s.G.street > 0 && s.G.players[s.h].pos === 'BB' && s.G.players.filter(q => q.i !== s.h && !q.folded).every(q => q.pos === 'SB'));
ok(bbSB.every(s => s.cf.spot.ip), `3 BB vs SB with 3+ seats: BB in position (${bbSB.length})`);

// 4 the prompt quotes the engine: best and chosen labels, each option's EV
const bad4 = spots.filter(s => { const p = s.prompts[1], b = s.E.opts[s.d.best].label, c = s.E.opts[s.d.idx].label; return !p.includes(b) || !p.includes(c) || !s.cf.opts.every(o => p.includes(o.label)); });
ok(bad4.length === 0, `4 prompt names the best, chosen and every listed option (${bad4.length} missing)`);
const bad4b = spots.filter(s => s.cf.opts.some((o, k) => Math.abs(o.ev - s.E.res.base[s.E.opts.findIndex(x => x.label === o.label)].ev) > 0.006));
ok(bad4b.length === 0, `4 option EVs in the facts equal the engine's (${bad4b.length} differ)`);

// 5 GTO mode (types hidden) names no style and no exploit section
const STY = /\b(nit|maniac|station|calling station|tag|lag|fish|whale)\b/i;
const bad5 = spots.filter(s => s.hide && (STY.test(s.prompts.join('\n')) || /this player's leak|real style|in brackets/.test(s.prompts.join('\n'))));
ok(bad5.length === 0, `5 hidden types: GTO mode, no style words, no exploit paragraph (${bad5.length} leak)`);
const ex = spots.filter(s => !s.hide && s.cf.mode === 'exploit'), tb = spots.filter(s => !s.hide && s.cf.table);
ok(ex.length > 0 && ex.every(s => /start from the balanced play, name this player's leak/.test(s.prompts[1]) && s.cf.villain.tend.length > 0), `5 exploit mode: baseline → this player's leak, with tendencies given (${ex.length} spots)`);
ok(tb.every(s => !/this player's leak/.test(s.prompts[1]) && /real styles at the table/.test(s.prompts[1])), `5 a regular with styled players behind: framed against the table, no leak asked for (${tb.length} spots)`);
const dup = spots.filter(s => new Set(s.cf.key.map(x => x.label)).size !== s.cf.key.length);
ok(dup.length === 0, `5 each key option listed once (${dup.length} duplicated)`);
const cr = spots.filter(s => !s.hide && s.cf.verdict.exploit);
ok(cr.every(s => /credited as an exploit/.test(s.prompts[1])), `5 a choice that is best against the real styles is credited (${cr.length} spots)`);

const junk = spots.filter(s => /undefined|NaN|\bnull\b|\[object/.test(s.prompts.join('\n')));
ok(junk.length === 0, `4 no undefined, NaN or null in any prompt (${junk.length} bad)${junk.length ? ': ' + (junk[0].prompts[1].match(/.{40}(undefined|NaN|null).{20}/) || [''])[0] : ''}`);
const shown = spots.filter(s => !s.hide && s.cf.mode === 'exploit');
ok(shown.length > 0 && shown.every(s => s.prompts[1].includes(s.cf.villain.style)), `5 shown styles reach the prompt (${shown.length})`);

// 6 levels: word ranges grow, advanced gets more depth
ok(spots.every(s => /100 to 145 words/.test(s.prompts[0]) && /135 to 185 words/.test(s.prompts[1]) && /160 to 220 words/.test(s.prompts[2])), '6 word ranges per level (beginner < intermediate < advanced)');

// 7 numbers are sane
const bad7 = spots.filter(s => { const c = s.cf; return [c.eqPct, c.needPct, c.mdfPct].some(x => x != null && (x < 0 || x > 100)) || !(c.spot.effBB > 0) || !(c.spot.potBB > 0); });
ok(bad7.length === 0, `7 percentages within 0–100, stacks and pot positive (${bad7.length} off)`);
const icm = spots.filter(s => s.cf.icm);
ok(icm.length > 0 && icm.every(s => s.cf.icm.bf > 1 && s.cf.icm.paid >= 1 && s.cf.icm.left >= 2), `7 ICM facts present and sane (${icm.length} ICM spots)`);
ok(icm.every(s => s.cf.mdfPct == null && s.cf.key.every(x => x.breakevenFoldPct == null)), '7 no chip-EV MDF or bluff break-even under ICM');
const icmOpen = icm.filter(s => !(s.cf.spot.callBB > 0));
ok(icmOpen.every(s => !/raw chip pot odds|raw versus ICM equity/.test(s.prompts.join('\n'))), `7 ICM spots with nothing to call get the no-call lens (${icmOpen.length})`);
ok(icm.every(s => s.cf.icm.chipCallEV == null || (s.cf.spot.nWay === 2 && (s.cf.spot.callBB >= s.cf.spot.effBB - 0.05 || /all-in/.test(s.cf.villain.stack)))), '7 chip EV of a call only when it closes the action all-in heads-up');
const cover = spots.filter(s => s.cf.key.some(x => x.riskBB != null));
ok(cover.every(s => s.cf.key.every(x => x.riskBB == null || x.riskBB <= s.cf.spot.effBB + 0.05)), `7 a raise never risks more than the effective stack (${cover.length})`);
const jam = spots.flatMap(s => s.cf.key.filter(x => x.riskBB != null && /All-in/.test(x.label)).map(x => ({ s, x })));
const badJam = jam.filter(({ s, x }) => { const p = s.G.players[s.h]; return Math.abs(x.riskBB - (Math.min(p.stack + p.committed, s.cf.spot.effBB * 100) - p.committed) / 100) > 0.11; });
ok(jam.length > 0 && badJam.length === 0, `7 an all-in risks the effective stack minus what is already in this street (${jam.length} jams, ${badJam.length} off)`);
const riv = spots.filter(s => s.cf.arch === 'facing' && s.G.street === 3);
ok(riv.every(s => !/outs|next street|after the flop|What comes next|what comes next/.test(s.prompts.join('\n').split('\n\n')[0])), `7 river spots facing a bet never ask for outs or later streets (${riv.length})`);
const unop = spots.filter(s => s.cf.unopened);
ok(unop.filter(s => s.pick).length >= 4, `7 the picker's unopened spots are seen as unopened (${unop.filter(s => s.pick).length})`);
const icmUnop = unop.filter(s => s.cf.icm);
ok(icmUnop.length > 0 && icmUnop.every(s => /ICM pressure|Survival versus chips|risk premium/.test(s.prompts.join('\n')) && (!/Raw chip pot odds/.test(s.prompts[1]) || s.E.opts.some(o => o.kind === 'call'))), `7 unopened bubble spots: no-call ICM lens, pot odds only with a limp option (${icmUnop.length})`);
ok(spots.filter(s => s.G.street === 3).every(s => s.cf.spot.sprAfter === 0) && spots.every(s => s.cf.mdfPct == null || s.G.street === 3), '7 no SPR after a river call; MDF only on the river');
const allinPre = spots.filter(s => s.G.street === 0 && !s.cf.key.some(x => x.breakevenFoldPct != null));
ok(allinPre.every(s => !/break even/.test(s.prompts[2].split('\n\n')[0])), `7 preflop spots with no raise to price never ask for a break-even fold rate (${allinPre.length})`);
ok(unop.every(s => !s.cf.villain && !/Their range here/.test(s.prompts[1]) && /left to act behind/.test(s.prompts[1])), `7 unopened pots: no opponent range, players behind given (${unop.length})`);
ok(spots.every(s => /^Spot: [A-Z]/m.test(s.prompts[1])), '7 the spot line names the game');
const solved = spots.filter(s => !s.cf.key.some(x => x.foldPct != null) && (s.cf.arch === 'checked' || s.cf.arch === 'preflop'));
ok(solved.every(s => !/Equity when called|how often they fold/.test(s.prompts[1] + s.prompts[2])), `7 spots without a fold split never ask for one (${solved.length})`);
ok(spots.every(s => s.cf.key.every(x => x.eqWhenCalledPct == null || x.foldPct == null || x.foldPct < 100)), '7 no equity when called on an option they always fold to');

// 8 parts on fixed cards
const P = PT.coachParts;
const ANY = new Float64Array(PT.NC).fill(1);
{ const o = P.outs(C('Ad 7h'), C('3c 8c Jc'), ANY);
  ok(o && o.clean.length + o.dirty.length >= 2 && [...o.clean, ...o.dirty].every(c => !/^.c/.test(c)), `8 A7o on 3c8cJc: no club counts as an out (${o && o.clean.join(' ')} | ${o && o.dirty.slice(0, 3).join(', ')})`); }
const rangeOf = f => { const w = new Float64Array(PT.NC); for (let k = 0; k < PT.NC; k++) w[k] = f(PT.CA[k] >> 2, PT.CB[k] >> 2) ? 1 : 0; return w; };
const KXP = rangeOf((a, b) => a === 11 || b === 11 || (a === b && a >= 3)); // any king, or 55+
{ const o = P.outs(C('Ah 4d'), C('Ks 9d 9c 4s'), KXP);
  ok(o && ['As', 'Ac'].every(c => o.clean.includes(c) || o.dirty.some(x => x.startsWith(c))), `8 A4 on K994: aces are outs (${o && o.clean.join(' ')} | ${o && o.dirty.join(', ')})`); }
{ const o = P.outs(C('Ah Qh'), C('Ks Kd 7c 7d'), rangeOf((a, b) => a === b && a < 11 && a !== 5));
  ok(o && o.clean.length + o.dirty.length >= 5, `8 AQ on KK77: overcards are outs (${o && o.clean.length + o.dirty.length})`); }
{ const o = P.outs(C('5s 5d'), C('8s 8d 3c'), ANY);
  ok(!o || ![...o.clean, ...o.dirty].some(c => /^8/.test(c)), `8 55 on 883: an eight is not an out`); }
{ const o = P.outs(C('Ks Kd'), C('Kh 7c 2d'), ANY);
  ok(o == null, '8 top set has no outs (already well ahead)'); }
{ const o = P.outs(C('Ah Kh'), C('2d 7s 9c Jd'), ANY), o2 = P.outs(C('Ah Kh'), C('2d 7s 9c'), ANY);
  ok(o && o.clean.length + o.dirty.length === 6 && o2, `8 AK high on the turn has 6 pairing outs (${o && o.clean.length + o.dirty.length})`); }
{ const tx = P.texture(C('3c 8c Jc'));
  ok(!/straight/.test(P.texture(C('As 5d 6c')).text) && !/four to/.test(P.texture(C('As 4d 5c 6h')).text) && /straight possible/.test(P.texture(C('As 2d 3c')).text), `8 ace-high gapped boards: ${P.texture(C('As 5d 6c')).text} / ${P.texture(C('As 4d 5c 6h')).text}; wheel ${P.texture(C('As 2d 3c')).text}`);
  ok(/nut club flush/.test(P.flushBlocker(C('Ac Kc'), C('3c 8c Jc'), tx)) && /flush/.test(P.flushBlocker(C('Ac 7d'), C('3c 8c Jc 2c'), P.texture(C('3c 8c Jc 2c')))) && !/draw/.test(P.flushBlocker(C('Ad 7d'), C('3c 8c Jc 2h 5s'), P.texture(C('3c 8c Jc 2h 5s')))), `8 made flushes named as flushes: ${P.flushBlocker(C('Ac Kc'), C('3c 8c Jc'), tx)}`);
  ok(tx && tx.flushSuit >= 0 && /monotone/.test(tx.text) && /straight possible/.test(P.texture(C('8c 9d Td')).text), `8 textures: ${tx.text} / ${P.texture(C('8c 9d Td')).text}`);
  const fbk = P.flushBlocker(C('Ac 7h'), C('3c 8c Jc'), tx);
  ok(/no club/.test(P.flushBlocker(C('Ad 7h'), C('3c 8c Jc'), tx)) && /not the nut/.test(P.flushBlocker(C('Kc 7h'), C('3c 8c Ac'), P.texture(C('3c 8c Ac'))) || '') === false, '8 no club / K under an ace on board is the nut');
  ok(/nut club/.test(fbk || ''), `8 Ac blocks the nut flush on 3c8cJc: ${fbk}`); }
const BW = rangeOf((a, b) => a === b || (a >= 8 && b >= 8)); // pairs and broadways
ok(P.preBlock(BW, C('Qd 2c')) == null && !!P.preBlock(BW, C('Ad 7c')) && P.preBlock(ANY, C('Ad 7c')) == null && P.preBlock(rangeOf((a, b) => a === b && a <= 8), C('Ad Kd')) == null, '8 blocker line: an ace vs pairs and broadways yes; a queen alone, a random range or a capped range no');
{ const r = P.preBlock(BW, C('As Ks'));
  ok(r && /premium combos \(AA\/KK\/QQ\/AK\)/.test(r), `8 AKs removes premium combos: ${r}`); }

{ const B = C('5s 6d 7c 8h 9s'), AK = rangeOf((a, b) => (a === 12 && b === 11) || (a === 11 && b === 12)), T = rangeOf((a, b) => a === 8 || b === 8);
  ok(P.lastCardEffect(AK, C('2c 2d'), B) == null && !!P.lastCardEffect(T, C('2c 2d'), B), '8 a straight on the board is not credited to their hand; a ten that beats it is'); }
{ const R = P.postRange(rangeOf((a, b) => a === b && a >= 7 && a <= 10), C('Ah Qh'), C('Ks Kd 8c 8d'), 2);
  ok(R && !R.buckets.some(b => b.key === 'air'), `8 99-QQ on KK88 are made hands, not air (${R && R.buckets.map(b => b.key + ' ' + b.pct).join(', ')})`); }

{ const AIR = rangeOf((a, b) => a !== b && a < 11 && b < 11 && ![6, 2, 0].includes(a) && ![6, 2, 0].includes(b)); // unpaired, no board rank (8, 4, 2)
  for (const bd of ['Ks 8d 8c 4h 2s', 'Ks Kd 8c 8h 2s', 'Ks 8d 8c 8h 2s']) { const R = P.postRange(AIR, C('Ah Ad'), C(bd), 3);
    ok(R && (R.buckets.find(b => b.key === 'air') || { pct: 0 }).pct >= 90, `8 river ${bd}: unpaired hands are air (${R && R.buckets.map(b => b.key + ' ' + b.pct).join(', ')})`); } }
ok(/flush with the Js \(not the nut\)/.test(P.flushBlocker(C('Js 3c'), C('As Ks 8s 4s 2d'), P.texture(C('As Ks 8s 4s 2d')))), '8 a non-nut flush is named by its top card');

{ const R = P.postRange(rangeOf((a, b) => (a === 12 && b === 9) || (a === 9 && b === 12)), C('7h 6h'), C('Ks Qd 9c 3h 2s'), 3);
  ok(R && R.buckets.length === 1 && R.buckets[0].key === 'airAhead', `8 hero 76 high vs AJ high on the river: their AJ is air ahead, not a made hand (${R && R.buckets.map(b => b.key + ' ' + b.pct).join(', ')})`); }
ok(/flush on the board/.test(P.texture(C('2s 5s 8s Js Ks')).text) && /straight on the board/.test(P.texture(C('5s 6d 7c 8h 9s')).text), '8 a flush or straight on the board is named as one');

{ const R = P.postRange(rangeOf((a, b) => (a === 12 && b === 11) || (a === 11 && b === 12) || (a === 10 && b === 2) || (a === 2 && b === 10)), C('Ad Kh'), C('5s 6d 7c 8h 9s'), 3);
  ok(R && R.buckets.some(b => b.key === 'ties' && b.pct >= 80), `8 a board straight chops: their AK is a tie, not air (${R && R.buckets.map(b => b.key + ' ' + b.pct).join(', ')})`); }
{ const BR = rangeOf((a, b) => a >= 8 && b >= 8), o = P.outs(C('As Ks'), C('7c 4s 2s'), BR);
  ok(o && o.clean.length + o.dirty.length >= 9, `8 AKs on 7c4s2s vs broadways keeps its outs (${o && o.clean.length} clean, ${o && o.dirty.length} dirty)`); }
ok(/no flush possible/.test(P.texture(C('2s 5d 8c Jh Ks')).text) && /two-tone/.test(P.texture(C('2s 5s 8c')).text), '8 rainbow river named as no flush possible');

// 9 HTML: escapes, bold, paragraphs
const html = PT.coachHTML('**Call.** <script>x</script> & `MDF`\n\nSecond');
ok(html === '<p><b>Call.</b> &lt;script&gt;x&lt;/script&gt; &amp; <code>MDF</code></p><p>Second</p>', '9 coachHTML escapes HTML, keeps bold/code and paragraphs');
ok(PT.coachHTML('') === '' && PT.coachHTML(null) === '', '9 coachHTML of nothing is empty');
const bestPl = spots.filter(s => !s.cf.key.some(x => x.role === 'chosen'));
ok(bestPl.length > 0 && bestPl.every(s => s.prompts.every(t => /Hero's choice: .*played the best line/.test(t))), `10 prompts say the hero played the best line (${bestPl.length} spots)`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
