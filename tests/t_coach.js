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
  return { loss: g.loss, idx: g.idx, best: g.bestI, opts, potBB: E.pot / BB, toCall: E.toCall / BB, eq: E.eqNow, need: E.need, BF: E.BF, solve: { m: E.method || 'Lookahead' }, hs: E.cfr && E.cfr.hero || null, street: G.street };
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
      for (const hide of [false, true]) {
        const cf = PT.coachFeatures(G, h, E, d, { hideTypes: hide });
        spots.push({ i, G, h, E, d, cf, hide, prompts: ['beginner', 'intermediate', 'advanced'].map(l => PT.coachPrompt(cf, l)), ipWant: G.players.filter(q => q.i !== h && !q.folded).every(q => G.postOrd.indexOf(q.i) < G.postOrd.indexOf(h)) });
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
const streets = new Set(spots.map(s => s.G.street)), archs = new Set(spots.map(s => s.cf.arch));
ok(spots.length >= 100 && streets.size >= 3, `1 walked ${spots.length / 2} graded decisions on streets ${[...streets].sort().join(',')}, archetypes ${[...archs].sort().join(', ')}`);

// 2 range buckets add up to ~100%
const bad2 = spots.filter(s => s.cf.villain && s.cf.villain.buckets && Math.abs(s.cf.villain.buckets.reduce((t, b) => t + b.pct, 0) - 100) > 3);
ok(bad2.length === 0, `2 villain range buckets sum to 100% ±3 (${bad2.length} off)`);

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
const bad5 = spots.filter(s => s.hide && (s.cf.mode !== 'gto' || STY.test(s.prompts.join('\n')) || /this player's leak|real style/.test(s.prompts.join('\n'))));
ok(bad5.length === 0, `5 hidden types: GTO mode, no style words, no exploit paragraph (${bad5.length} leak)`);
const ex = spots.filter(s => !s.hide && s.cf.mode === 'exploit');
ok(ex.length > 0 && ex.every(s => /start from the balanced play, name this player's leak/.test(s.prompts[1])), `5 exploit mode asks for Baseline → leak (${ex.length} spots)`);

// 6 levels: word ranges grow, advanced gets more depth
ok(spots.every(s => /100 to 145 words/.test(s.prompts[0]) && /135 to 185 words/.test(s.prompts[1]) && /160 to 220 words/.test(s.prompts[2])), '6 word ranges per level (beginner < intermediate < advanced)');

// 7 numbers are sane
const bad7 = spots.filter(s => { const c = s.cf; return [c.eqPct, c.needPct, c.mdfPct].some(x => x != null && (x < 0 || x > 100)) || !(c.spot.effBB > 0) || !(c.spot.potBB > 0); });
ok(bad7.length === 0, `7 percentages within 0–100, stacks and pot positive (${bad7.length} off)`);
const icm = spots.filter(s => s.cf.icm);
ok(icm.every(s => s.cf.icm.bf > 1 && s.cf.icm.paid >= 1 && s.cf.icm.left >= 2), `7 ICM facts present and sane (${icm.length} ICM spots)`);

// 8 parts on fixed cards
const P = PT.coachParts;
const ANY = new Float64Array(PT.NC).fill(1);
{ const o = P.outs(C('Ad 7h'), C('3c 8c Jc'), ANY);
  ok(o && o.clean.length + o.dirty.length >= 6 && o.clean.every(c => !/c$/.test(c)), `8 A7o on 3c8cJc: outs ${o && o.clean.join(' ')} | ${o && o.dirty.slice(0, 3).join(', ')}…`); }
{ const o = P.outs(C('Ah Kh'), C('2d 7s 9c Jd'), ANY), o2 = P.outs(C('Ah Kh'), C('2d 7s 9c'), ANY);
  ok(o && o.clean.length + o.dirty.length === 6 && o2, `8 AK high on the turn has 6 pairing outs (${o && o.clean.length + o.dirty.length})`); }
{ const tx = P.texture(C('3c 8c Jc'));
  ok(tx && tx.flushSuit >= 0 && /monotone/.test(tx.text) && /straight possible/.test(P.texture(C('8c 9d Td')).text), `8 textures: ${tx.text} / ${P.texture(C('8c 9d Td')).text}`);
  const fbk = P.flushBlocker(C('Ac 7h'), C('3c 8c Jc'), tx);
  ok(/no club/.test(P.flushBlocker(C('Ad 7h'), C('3c 8c Jc'), tx)) && /not the nut/.test(P.flushBlocker(C('Kc 7h'), C('3c 8c Ac'), P.texture(C('3c 8c Ac'))) || '') === false, '8 no club / K under an ace on board is the nut');
  ok(/nut club/.test(fbk || ''), `8 Ac blocks the nut flush on 3c8cJc: ${fbk}`); }
{ const r = P.preBlock(ANY, C('As Ks'));
  ok(r && /AA\/KK\/QQ\/AK/.test(r), `8 AKs removes premium combos: ${r}`); }

// 9 HTML: escapes, bold, paragraphs
const html = PT.coachHTML('**Call.** <script>x</script> & `MDF`\n\nSecond');
ok(html === '<p><b>Call.</b> &lt;script&gt;x&lt;/script&gt; &amp; <code>MDF</code></p><p>Second</p>', '9 coachHTML escapes HTML, keeps bold/code and paragraphs');
ok(PT.coachHTML('') === '' && PT.coachHTML(null) === '', '9 coachHTML of nothing is empty');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
