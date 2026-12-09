/* Heads-up decisions from random hands, for the solver tests (the same generator as tests/t_cfr.js): the hero calls
   or checks every street until the street asked for, the bots play their styles.
   spotsFor(PT) → { botStep, spotAt(street, seed, opt), naturalAt(street, seed, opt), spots(street, n, opt, seed0, keep), nLive } */
'use strict';
module.exports = function spotsFor(PT) {
  function botStep(G) {
    const a = PT.stepAction(G); if (!a) return false;
    const L = PT.legal(G, a.i); let k = a.kind;
    if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
    PT.act(G, a.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0);
    return true;
  }
  /* the hero's first decision on street (2 turn, 3 river), or null if the hand ends before it */
  function spotAt(street, seed, o) {
    PT.seed(seed);
    const G = PT.setupSpot(Object.assign({ mode: 'random', villainType: 'mix' }, o));
    let g = 0;
    while (!G.over && g++ < 400) {
      if (G.toAct === G.hero && G.phase !== 'script') {
        if (G.street === street) break;
        const L = PT.legal(G, G.hero); PT.act(G, G.hero, L.toCall ? 'call' : 'check', 0); continue;
      }
      if (!botStep(G)) { if (G.toAct === G.hero && G.phase !== 'script') continue; break; }
    }
    const start = street === 3 ? G.riverStart : G.streetStart;
    return !G.over && G.toAct === G.hero && G.street === street && start ? G : null;
  }
  /* the same from a natural deal (no script: every bot plays its style from the first action), which gives multiway
     pots; null if the hand ends before the hero's first decision on street */
  function naturalAt(street, seed, o) {
    PT.seed(seed);
    const G = PT.setupNatural(PT.newTable(Object.assign({ villainType: 'mix' }, o)));
    let g = 0;
    while (!G.over && g++ < 400) {
      if (G.toAct === G.hero && G.phase !== 'script') {
        if (G.street === street) break;
        const L = PT.legal(G, G.hero); PT.act(G, G.hero, L.toCall ? 'call' : 'check', 0); continue;
      }
      if (!botStep(G)) break;
    }
    return !G.over && G.toAct === G.hero && G.street === street ? G : null;
  }
  const nLive = G => G.players.filter(p => !p.folded).length;
  function spots(street, n, opt, seed0, keep) {
    const out = [];
    for (let i = 0; out.length < n && i < n * 80; i++) {
      const G = spotAt(street, seed0 + i, typeof opt === 'function' ? opt(out.length) : opt);
      if (G && keep(G)) out.push({ G, seed: seed0 + i });
    }
    return out;
  }
  return { botStep, spotAt, naturalAt, spots, nLive };
};
