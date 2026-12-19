# AI coach v2

The coach explains one graded decision. The model never estimates poker numbers itself: the engine computes them first.

## Modules
- `public/js/coach_features.js` is pure (no DOM, loads in Node and in a Worker).
  - `PT.coachFeatures(G, h, E, d)` returns the structured facts (`cf`) for a decision. It is taken on the game state before the move. Styles are always included.
  - `PT.coachPrompt(cf, level, { hideTypes })` builds the prompt from `cf`. Hidden styles are removed here, at prompt time, so the style toggle and post-hand review read them as they are when Explain is pressed.
  - `PT.coachHTML(text)` renders an answer as escaped HTML (bold, code, paragraphs only).
  - `PT.COACH_SYSTEM` is the system prompt; `examples/coach-proxy.js` keeps a copy in step.
- `public/js/app.js` computes `d.cf` in `choose()` and again after a deep regrade. `d.cf` is not saved with a hand; a saved hand keeps its explanation as text.

## Facts
- Opponent range width and make-up: preflop hand families; postflop beats, ties, draws, weaker made hands and air, all measured against the hero's hand.
- Best, chosen and runner-up options with EV. Bets and raises also carry the chips risked, capped at the effective stack. The bluff break-even fold rate is given in chip spots only. Fold % and equity when they continue are given where the engine's row has them; solved rows (CFR, preflop table) do not have them, and the prompt then doesn't ask for them.
- Also: SPR, position from the postflop order, board texture, what the last card did, outs, flush and premium blockers, the solver's whole-range mix, and ICM state.
  - Outs are cards that lift the hero's share of the range beaten by at least 10 points and 40% of the room left to gain.
  - The chip EV of a call is given only when the call closes the action all-in heads-up.
- Modes:
  - Exploit: the main opponent is styled and has tendencies to name.
  - Table: the real-style EVs exist, but the main opponent is a regular.
  - GTO: otherwise, and whenever styles are hidden.

## Prompt
- Three bold-led paragraphs: the verdict; a lens chosen by spot type (preflop, facing a bet, checked to, ICM with or without a price to call); and a takeaway or exploit paragraph.
- Word ranges and depth scale with the player's level.

## Phase 2 (not built)
- Call and raise response splits from the solvers.
- Model tiers: Sonnet by default, Opus for advanced players.
- Explanations for saved hands, which needs `cf` to be persisted.
- The account coach (`POST /api/coach`, W2.2b, merged) still gets the v1 facts (`coachFacts` in app.js, checked and built by `coach_prompt.js`). Moving it to v2 means building the v2 prompt on the server from this module. It must not accept client-written prose: `cf` today carries engine-written text (line, texture, outs, blockers, tendencies, ICM stacks) and bot names. The server should take only structured fields, validate them, rebuild the text itself, and drop names from cache keys.
