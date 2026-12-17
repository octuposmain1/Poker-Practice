// Boss Run calibration (ladder.js boss.acc): a bot plays each Boss Run as the hero and is graded like a player;
// prints accuracy (PT.ELO.accuracy) per run. node tools/calib_boss.js <repo dir> <tier> <runs> <seed0> [hero type: reg|station|nit...]
const path = require('path'), fs = require('fs'), vm = require('vm');
const ROOT = process.argv[2], JS = path.join(ROOT, 'public', 'js');
const MODS = ['core', 'eqdata', 'strategy', 'game', 'river_cfr', 'street_cfr', 'cfvn_leaf', 'pushfold_cfr', 'preflop_data', 'evaluate', 'table_br', 'session', 'runs', 'pools', 'elo', 'ladder'];
const ctx = { console, performance, structuredClone, atob, btoa, Buffer, setTimeout, clearTimeout, Date, Math }; ctx.globalThis = ctx; vm.createContext(ctx);
for (const f of MODS) vm.runInContext(fs.readFileSync(path.join(JS, f + '.js'), 'utf8'), ctx, { filename: f + '.js' });
const PT = ctx.PT; PT.initStrategy();
const tier = +process.argv[3], R = +process.argv[4] || 5, seed0 = +process.argv[5] || 1000;
const HT = process.argv[6] || 'reg';
const verdictOf = (loss, p) => loss <= Math.max(0.05, 0.01 * p) ? 'best' : loss <= Math.max(0.5, 0.04 * p) ? 'inacc' : loss <= Math.max(2, 0.12 * p) ? 'mistake' : 'blunder';
const out = [];
for (let r = 0; r < R; r++) {
  PT.seed(seed0 + r * 977);
  const run = PT.createRun(PT.LADDER.bossCfg(tier));
  const decs = []; let hands = 0;
  while (run.status === 'live' && hands++ < 400) {
    const G = PT.runSetupHand(run); const h = G.hero; let g = 0; const d0 = decs.length;
    while (!G.over && g++ < 500) {
      if (G.toAct === h) {
        if (!G.dealt) PT.dealHoles(G);
        let E; try { E = PT.evaluate(G, h); } catch (e) { E = null; }
        const p = G.players[h], t0 = p.type; p.type = HT; const wasHero = p.isHero; p.isHero = false;
        const a = PT.botDecide(G, h); p.type = t0; p.isHero = wasHero;
        const L = PT.legal(G, h); let k = a.kind;
        if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
        const to = k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, a.to || L.minTo)) : 0;
        if (E) { try { const gr = PT.grade(G, h, E, { kind: k, to }); const pot = PT.potOf(G) / 100; decs.push({ st: G.street, v: verdictOf(gr.loss, pot), loss: gr.loss, potBB: pot, opts: E.opts.map((o, i) => ({ label: o.label, kind: o.kind, ev: E.res.base[i].ev, act: E.res.act ? E.res.act[i].ev : null })), idx: gr.idx, best: gr.bestI }); } catch (e) { console.warn("grade failed:", e.message); } }
        PT.act(G, h, k, to); continue;
      }
      const s = PT.stepAction(G); if (!s) break;
      const L = PT.legal(G, s.i); let k = s.kind;
      if (k === 'check' && L.toCall > 0) k = 'call'; if (k === 'call' && L.toCall === 0) k = 'check';
      PT.act(G, s.i, k, k === 'raise' ? Math.max(L.minTo, Math.min(L.maxTo, s.to || L.minTo)) : 0);
    }
    PT.runAfterHand(run, G, { n: 0, loss: 0, good: 0, post: decs.slice(d0).filter(d => d.st >= 1).length });
  }
  if (run.status === 'live') { console.warn('run hit the 400-hand guard'); run.status = 'done'; }
  const acc = PT.ELO.accuracy([{ t: 1, dec: decs }], 0);
  const ev = PT.LADDER.bossEval(run, decs);
  out.push({ post: decs.filter(d => d.st >= 1).length, acc: acc.acc == null ? 0 : +acc.acc.toFixed(1), n: decs.length, perDec: +ev.perDec.toFixed(3), bl: ev.bl, pass: ev.pass });
  console.log(JSON.stringify(out[out.length - 1]));
}
const accs = out.map(x => x.acc).sort((a, b) => a - b);
console.log('tier', tier, 'hero', HT, 'acc sorted', accs.join(' '), '| current pass', out.filter(x => x.pass).length + '/' + out.length);
