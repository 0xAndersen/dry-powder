// Loads stress scenarios. Another agent writes /home/claude/readiness/quant/scenarios/*.json; this accepts that
// format and a few examples ship in sim/scenarios/ so the simulator is self-contained and testable in CI.
//
// Format (one JSON object per file):
//   {
//     "name": "flash-crash",
//     "market": "BTC-USD-TURBO",          // a market name from venue.MARKETS, or a feed key (BTC, ETH, ...)
//     "frequencyPerYear": 4,               // how often an event like this is expected (for annualising its cost)
//     "source": "https://... (a page actually opened)",
//     "startSeconds": 600,                 // when the move begins in the simulated window
//     "moves": [                           // piecewise moves, applied in order on top of ordinary volatility
//       { "movePct": -8, "durationSeconds": 30, "holdSeconds": 120 },   // -8% over 30 s, then hold 120 s
//       { "movePct": 4,  "durationSeconds": 300 }                       // recover +4% over 5 min
//     ]
//   }
//
// `movePct` is a percentage change of the mid; `durationSeconds` is how long it takes (linear in log space);
// `holdSeconds` keeps the new level before the next move. Between and after the moves the overlay holds flat while
// the stochastic path runs underneath.

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const BUILTIN_DIR = join(HERE, "..", "scenarios");

export function validateScenario(s, file = "") {
  const where = file ? ` (${file})` : "";
  if (!s || typeof s !== "object") throw new Error(`scenario is not an object${where}`);
  if (!s.name) throw new Error(`scenario has no name${where}`);
  if (!s.market) throw new Error(`scenario ${s.name} has no market${where}`);
  if (!Array.isArray(s.moves) || s.moves.length === 0) throw new Error(`scenario ${s.name} has no moves${where}`);
  for (const m of s.moves) {
    if (typeof m.movePct !== "number") throw new Error(`scenario ${s.name}: a move has no movePct${where}`);
    if (!(m.durationSeconds > 0)) throw new Error(`scenario ${s.name}: a move has no positive durationSeconds${where}`);
  }
  return {
    name: s.name,
    market: s.market,
    frequencyPerYear: s.frequencyPerYear ?? null,
    source: s.source ?? null,
    startSeconds: s.startSeconds ?? 0,
    moves: s.moves.map((m) => ({ movePct: m.movePct, durationSeconds: m.durationSeconds, holdSeconds: m.holdSeconds ?? 0 })),
  };
}

/** Loads every *.json scenario from `dir` (default: the built-in sim/scenarios), validated. */
export function loadScenarios(dir = BUILTIN_DIR) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith(".json")) continue;
    const s = JSON.parse(readFileSync(join(dir, f), "utf8"));
    out.push(validateScenario(s, f));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
