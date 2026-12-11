//! All-in preflop equity of class i against class j (card-disjoint combos, ties half), from this repository's exact
//! enumeration (docs/accuracy/exact_preflop_equity.json, made by solver-wasm/examples/exact_equity.rs).
use crate::cards::NCL;

const EXACT: &str = include_str!("../../../docs/accuracy/exact_preflop_equity.json");

pub fn parse(text: &str) -> Result<Vec<f64>, String> {
    let at = text.find("\"eq\"").ok_or("no \"eq\" key")?;
    let rest = &text[at..];
    let open = rest.find('[').ok_or("no [")?;
    let close = rest.find(']').ok_or("no ]")?;
    let v: Result<Vec<f64>, _> = rest[open + 1..close].split(',').map(|s| s.trim().parse::<f64>()).collect();
    let v = v.map_err(|e| e.to_string())?;
    if v.len() != NCL * NCL { return Err(format!("{} values, want {}", v.len(), NCL * NCL)); }
    Ok(v)
}

pub fn exact() -> Vec<f64> { parse(EXACT).expect("docs/accuracy/exact_preflop_equity.json") }
