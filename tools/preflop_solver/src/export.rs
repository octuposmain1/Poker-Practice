//! v2 chart nodes for tools/build_preflop_table.js (its JSON import: { format, n, pos, sit, depth, jam?, sz?,
//! strategy: { class: [fold, call, raise] }, ev: { class: [fold, call, raise] } }, EVs in big blinds relative to folding).
use crate::cards::{class_name, NCL};
use crate::solver::{Measure, Solver};

/// depth: the app's effective stack at the node (game.js effStack): the big blind after a big-blind ante, and anyone
/// facing it, has 1bb less
pub struct NodeOut { pub id: usize, pub depth: f64, pub pos: String, pub sit: String, pub sz: Option<f64>, pub jam: bool, pub strat: Vec<[f64; 3]>, pub ev: Vec<[f64; 3]> }

pub fn nodes(s: &Solver) -> Vec<NodeOut> {
    s.tree.exported().into_iter().map(|id| {
        let e = s.tree.nodes[id].export.as_ref().unwrap();
        let (strat, ev) = s.node_table(id);
        NodeOut { id, depth: s.tree.nodes[id].sub.cap - s.tree.cfg.ante, pos: e.pos.to_string(), sit: e.sit.clone(), sz: e.sz, jam: e.jam, strat, ev }
    }).collect()
}

fn esc(s: &str) -> String { s.replace('\\', "\\\\").replace('"', "\\\"") }

pub fn to_json(s: &Solver, outs: &[NodeOut], m: &Measure, meta: &[(&str, String)]) -> String {
    let cfg = &s.tree.cfg;
    let mut j = String::from("{\n \"v\": 2,\n \"meta\": {");
    let mut first = true;
    for (k, v) in meta { if !first { j.push_str(", "); } first = false; j.push_str(&format!("\"{}\": \"{}\"", esc(k), esc(v))); }
    j.push_str(&format!(", \"exploitability_bb\": {:.6}, \"rake\": {:.6}", m.expl, m.rake));
    j.push_str(&format!(", \"table_depth\": {}", cfg.depth));
    for (seat, v) in m.v.iter().enumerate() { j.push_str(&format!(", \"value_{}\": {:.6}", cfg.pos(seat), v)); }
    j.push_str("},\n \"nodes\": [");
    for (ni, o) in outs.iter().enumerate() {
        j.push_str(if ni == 0 { "\n  {" } else { ",\n  {" });
        j.push_str(&format!("\"format\": \"{}\", \"n\": {}, \"pos\": \"{}\", \"sit\": \"{}\", \"depth\": {}", cfg.format(), cfg.n, o.pos, o.sit, o.depth));
        if let Some(sz) = o.sz { j.push_str(&format!(", \"sz\": {}", sz)); }
        if o.jam { j.push_str(", \"jam\": 1"); }
        j.push_str(",\n   \"strategy\": {");
        for c in 0..NCL {
            let x = o.strat[c];
            j.push_str(&format!("{}\"{}\": [{:.6}, {:.6}, {:.6}]", if c == 0 { "" } else { ", " }, class_name(c), x[0], x[1], x[2]));
        }
        j.push_str("},\n   \"ev\": {");
        for c in 0..NCL {
            let x = o.ev[c].map(|v| v.clamp(-327.0, 327.0));
            j.push_str(&format!("{}\"{}\": [{:.4}, {:.4}, {:.4}]", if c == 0 { "" } else { ", " }, class_name(c), x[0], x[1], x[2]));
        }
        j.push_str("}}");
    }
    j.push_str("\n ]\n}\n");
    j
}
