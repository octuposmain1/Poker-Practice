// Writes the JS-side references the Rust tests compare against: the 169-class order and the combo list from
// public/js/core.js, and the app's own heads-up push/fold solution at 10bb (PT.pushFoldSolve).
//   node tools/preflop_solver/tests/fixtures/gen_fixtures.js
'use strict';
const fs = require('fs'), path = require('path');
const B = require('../../../build_preflop_table.js');
const PT = B.engine();
const out = (f, o) => { fs.writeFileSync(path.join(__dirname, f), JSON.stringify(o) + '\n'); console.log('wrote', f); };
out('classes.json', { names: Array.from({ length: 169 }, (_, k) => PT.className(k)), ca: Array.from(PT.CA), cb: Array.from(PT.CB), ccl: Array.from(PT.CCL) });
const sol = PT.pushFoldSolve({ TS: 1000, TB: 1000, cS: 50, cB: 100, D: 0 }, { maxIter: 20000, maxMs: 600000, target: 1e-9 });
const r = a => Array.from(a, x => +x.toFixed(6));
out('pushfold_10bb.json', { depth: 10, push: r(sol.push), call: r(sol.call), evPush: r(Array.from({ length: 169 }, (_, c) => sol.evPush(c))),
  evCall: r(Array.from({ length: 169 }, (_, c) => sol.evCall(c))), expl: sol.expl, iters: sol.iters });
