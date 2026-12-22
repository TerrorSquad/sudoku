import type { Grid, Variant } from "../types/sudoku";

import {
  findAicMove,
  findAlsXyWingMove,
  findAlsXzMove,
  findCellForcingMove,
  findHiddenRectangleMove,
  findSueDeCoqMove,
  findUniqueRectangle2Move,
  findUniqueRectangle4Move,
  findUnitForcingMove,
  findWxyzWingMove,
  findXChainMove,
} from "./advancedFinders";
import { cloneGrid, generatePuzzle, type Rng, type GeneratedPuzzle } from "./sudokuCore";

// Logical solver used to grade puzzles by the hardest technique required,
// instead of guessing difficulty from clue count alone.
//
// Grade tiers:
//   1 — singles only (naked/hidden single)
//   2 — pairs: naked/hidden pair, pointing, claiming
//   3 — naked/hidden triple, X-Wing
//   4 — naked/hidden quad, Swordfish, Skyscraper, 2-String Kite, Empty Rectangle,
//       Finned X-Wing, Unique Rectangle, XY-Wing, W-Wing
//   5 — Jellyfish, Finned Swordfish, XYZ-Wing, Simple Coloring, BUG+1, XY-Chain
//   6 — Unique Rectangle 2 and 4, Hidden Rectangle, X-Chain, Finned Jellyfish, WXYZ-Wing, ALS-XZ,
//       Sue de Coq, AIC (advancedFinders.ts, as is 7)
//   7 — ALS-XY-Wing, cell and unit forcing chains

// 1..7 = hardest technique tier required to fully solve.
// STUCK = no implemented technique makes progress (needs guessing / a technique
// we don't model). STUCK puzzles are never accepted for generated games — that
// guarantees the hint engine (a superset of these techniques) can always find a
// real move and never has to fall back to revealing the answer.
export type Grade = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
export const STUCK: Grade = 8;

export const bit = (v: number) => 1 << (v - 1);
const ALL_MASK = 0x1ff;

export function popcount(x: number): number {
  let count = 0;
  while (x) {
    x &= x - 1;
    count++;
  }
  return count;
}

export function maskDigits(mask: number): number[] {
  const out: number[] = [];
  for (let v = 1; v <= 9; v++) if (mask & bit(v)) out.push(v);
  return out;
}

// Precomputed units (rows, cols, boxes) and peers as 81-cell indices.
export const ROWS: number[][] = [];
export const COLS: number[][] = [];
export const BOXES: number[][] = [];
for (let u = 0; u < 9; u++) {
  ROWS.push(Array.from({ length: 9 }, (_, i) => u * 9 + i));
  COLS.push(Array.from({ length: 9 }, (_, i) => i * 9 + u));
  const br = Math.floor(u / 3) * 3;
  const bc = (u % 3) * 3;
  const box: number[] = [];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) box.push((br + r) * 9 + bc + c);
  BOXES.push(box);
}
export const ALL_UNITS = [...ROWS, ...COLS, ...BOXES];

const PEERS: number[][] = Array.from({ length: 81 }, (_, i) => {
  const r = Math.floor(i / 9);
  const c = i % 9;
  const b = Math.floor(r / 3) * 3 + Math.floor(c / 3);
  const set = new Set<number>([...ROWS[r]!, ...COLS[c]!, ...BOXES[b]!]);
  set.delete(i);
  return [...set];
});

// X-Sudoku adds the two long diagonals as units (main r = c, then anti r + c = 8): more units for
// singles, subsets and box-diagonal intersections, and more peers for every technique that asks
// whether two cells see each other. Extra constraints never undo a sound deduction.
const DIAGS: number[][] = [
  Array.from({ length: 9 }, (_, i) => i * 10),
  Array.from({ length: 9 }, (_, i) => i * 9 + 8 - i),
];
const X_UNITS = [...ALL_UNITS, ...DIAGS];
const X_PEERS: number[][] = PEERS.map((peers, i) => {
  const set = new Set(peers);
  for (const d of DIAGS) if (d.includes(i)) for (const j of d) if (j !== i) set.add(j);
  return [...set];
});

export function* combos(
  items: number[],
  k: number,
  start = 0,
  acc: number[] = [],
): Generator<number[]> {
  if (acc.length === k) {
    yield [...acc];
    return;
  }
  for (let i = start; i <= items.length - (k - acc.length); i++) {
    acc.push(items[i]!);
    yield* combos(items, k, i + 1, acc);
    acc.pop();
  }
}

export interface SolveState {
  board: number[]; // 81 cells, 0 = empty
  cands: number[]; // candidate bitmask per cell, 0 for filled
  x: boolean; // X-Sudoku
  units: number[][]; // every unit, the diagonals last in X
  peers: number[][];
}

function initState(puzzle: Grid, variant: Variant = "classic"): SolveState {
  const x = variant === "x";
  const peers = x ? X_PEERS : PEERS;
  const board = Array.from({ length: 81 }, () => 0);
  for (let r = 0; r < 9; r++) for (let c = 0; c < 9; c++) board[r * 9 + c] = puzzle[r]![c]!;
  const cands = Array.from({ length: 81 }, () => 0);
  for (let i = 0; i < 81; i++) {
    if (board[i] !== 0) continue;
    let mask = ALL_MASK;
    for (const p of peers[i]!) {
      if (board[p] !== 0) mask &= ~bit(board[p]!);
    }
    cands[i] = mask;
  }
  return { board, cands, x, units: x ? X_UNITS : ALL_UNITS, peers };
}

function place(s: SolveState, i: number, v: number): void {
  s.board[i] = v;
  s.cands[i] = 0;
  for (const p of s.peers[i]!) s.cands[p]! &= ~bit(v);
}

// --- Tier 1: singles ---

function placeNakedSingles(s: SolveState): boolean {
  let placed = false;
  for (let i = 0; i < 81; i++) {
    if (s.board[i] === 0 && popcount(s.cands[i]!) === 1) {
      place(s, i, maskDigits(s.cands[i]!)[0]!);
      placed = true;
    }
  }
  return placed;
}

function placeHiddenSingles(s: SolveState): boolean {
  let placed = false;
  for (const unit of s.units) {
    for (let v = 1; v <= 9; v++) {
      const b = bit(v);
      let only = -1;
      let count = 0;
      for (const i of unit) {
        if (s.board[i] === 0 && s.cands[i]! & b) {
          only = i;
          if (++count > 1) break;
        }
      }
      if (count === 1) {
        place(s, only, v);
        placed = true;
      }
    }
  }
  return placed;
}

// --- Tier 2: pointing / claiming (box-line interactions) ---

function eliminateBoxLine(s: SolveState): boolean {
  let changed = false;
  // Pointing: digit confined to one row/col within a box → remove from rest of that line
  for (const box of BOXES) {
    for (let v = 1; v <= 9; v++) {
      const b = bit(v);
      const cells = box.filter((i) => s.board[i] === 0 && s.cands[i]! & b);
      if (cells.length < 2) continue;
      const rows = new Set(cells.map((i) => Math.floor(i / 9)));
      const cols = new Set(cells.map((i) => i % 9));
      if (rows.size === 1) {
        const r = [...rows][0]!;
        for (const i of ROWS[r]!) {
          if (!box.includes(i) && s.cands[i]! & b) {
            s.cands[i]! &= ~b;
            changed = true;
          }
        }
      }
      if (cols.size === 1) {
        const c = [...cols][0]!;
        for (const i of COLS[c]!) {
          if (!box.includes(i) && s.cands[i]! & b) {
            s.cands[i]! &= ~b;
            changed = true;
          }
        }
      }
    }
  }
  // Claiming: digit confined to one box within a row/col → remove from rest of that box
  for (const line of [...ROWS, ...COLS]) {
    for (let v = 1; v <= 9; v++) {
      const b = bit(v);
      const cells = line.filter((i) => s.board[i] === 0 && s.cands[i]! & b);
      if (cells.length < 2) continue;
      const boxes = new Set(
        cells.map((i) => Math.floor(Math.floor(i / 9) / 3) * 3 + Math.floor((i % 9) / 3)),
      );
      if (boxes.size === 1) {
        const boxIdx = [...boxes][0]!;
        for (const i of BOXES[boxIdx]!) {
          if (!line.includes(i) && s.cands[i]! & b) {
            s.cands[i]! &= ~b;
            changed = true;
          }
        }
      }
    }
  }
  if (s.x && applyMove(s, first(findDiagonalBoxMove(s)))) changed = true;
  return changed;
}

// --- Naked / hidden subsets of size k ---

function eliminateNakedSubset(s: SolveState, k: number): boolean {
  let changed = false;
  for (const unit of s.units) {
    const empty = unit.filter((i) => s.board[i] === 0 && popcount(s.cands[i]!) <= k);
    if (empty.length < k) continue;
    for (const combo of combos(empty, k)) {
      let union = 0;
      for (const i of combo) union |= s.cands[i]!;
      if (popcount(union) !== k) continue;
      for (const i of unit) {
        if (s.board[i] === 0 && !combo.includes(i) && s.cands[i]! & union) {
          s.cands[i]! &= ~union;
          changed = true;
        }
      }
    }
  }
  return changed;
}

function eliminateHiddenSubset(s: SolveState, k: number): boolean {
  let changed = false;
  for (const unit of s.units) {
    const empty = unit.filter((i) => s.board[i] === 0);
    if (empty.length <= k) continue;
    let present = 0;
    for (const i of empty) present |= s.cands[i]!;
    const digits = maskDigits(present);
    if (digits.length <= k) continue;
    for (const combo of combos(digits, k)) {
      let comboMask = 0;
      for (const v of combo) comboMask |= bit(v);
      const holders = empty.filter((i) => s.cands[i]! & comboMask);
      if (holders.length !== k) continue;
      for (const i of holders) {
        if (s.cands[i]! & ~comboMask) {
          s.cands[i]! &= comboMask;
          changed = true;
        }
      }
    }
  }
  return changed;
}

// --- Fish (X-Wing k=2, Swordfish k=3) on rows and columns ---

function eliminateFish(s: SolveState, k: number): boolean {
  let changed = false;
  for (const [base, _cover] of [
    [ROWS, COLS],
    [COLS, ROWS],
  ] as const) {
    for (let v = 1; v <= 9; v++) {
      const b = bit(v);
      const baseSets: { unit: number; positions: number[] }[] = [];
      for (let u = 0; u < 9; u++) {
        const positions = base[u]!.map((i, pos) => ({ i, pos }))
          .filter(({ i }) => s.board[i] === 0 && s.cands[i]! & b)
          .map(({ pos }) => pos);
        if (positions.length >= 2 && positions.length <= k) baseSets.push({ unit: u, positions });
      }
      if (baseSets.length < k) continue;
      for (const combo of combos(
        baseSets.map((_, idx) => idx),
        k,
      )) {
        const cols = new Set<number>();
        for (const idx of combo) for (const p of baseSets[idx]!.positions) cols.add(p);
        if (cols.size !== k) continue;
        const baseUnits = new Set(combo.map((idx) => baseSets[idx]!.unit));
        for (const c of cols) {
          for (let u = 0; u < 9; u++) {
            if (baseUnits.has(u)) continue;
            const i = base[u]![c]!;
            if (s.board[i] === 0 && s.cands[i]! & b) {
              s.cands[i]! &= ~b;
              changed = true;
            }
          }
        }
      }
    }
  }
  return changed;
}

// --- XY-Wing ---

function eliminateXYWing(s: SolveState): boolean {
  const bivalue = [];
  for (let i = 0; i < 81; i++) {
    if (s.board[i] === 0 && popcount(s.cands[i]!) === 2) bivalue.push(i);
  }
  for (const pivot of bivalue) {
    const pm = s.cands[pivot]!;
    const pincers = s.peers[pivot]!.filter(
      (i) =>
        s.board[i] === 0 && popcount(s.cands[i]!) === 2 && s.cands[i]! & pm && s.cands[i]! !== pm,
    );
    for (let a = 0; a < pincers.length; a++) {
      for (let b = a + 1; b < pincers.length; b++) {
        const ma = s.cands[pincers[a]!]!;
        const mb = s.cands[pincers[b]!]!;
        // pincers must share exactly one digit z not in the pivot, and cover both pivot digits
        const z = ma & mb & ~pm;
        if (popcount(z) !== 1) continue;
        if (((ma | mb) & pm) !== pm) continue;
        let changed = false;
        for (const i of s.peers[pincers[a]!]!) {
          if (i === pivot || i === pincers[b]) continue;
          if (s.board[i] === 0 && s.cands[i]! & z && s.peers[pincers[b]!]!.includes(i)) {
            s.cands[i]! &= ~z;
            changed = true;
          }
        }
        if (changed) return true;
      }
    }
  }
  return false;
}

// --- XYZ-Wing ---
// Pivot has 3 candidates {x,y,z}; two bivalue pincers (peers of pivot) are
// {x,z} and {y,z}. z can be removed from any cell that sees all three.

function eliminateXYZWing(s: SolveState): boolean {
  for (let pivot = 0; pivot < 81; pivot++) {
    if (s.board[pivot] !== 0 || popcount(s.cands[pivot]!) !== 3) continue;
    const pm = s.cands[pivot]!;
    const pincers = s.peers[pivot]!.filter(
      (i) => s.board[i] === 0 && popcount(s.cands[i]!) === 2 && (s.cands[i]! & ~pm) === 0,
    );
    for (let a = 0; a < pincers.length; a++) {
      for (let b = a + 1; b < pincers.length; b++) {
        const ma = s.cands[pincers[a]!]!;
        const mb = s.cands[pincers[b]!]!;
        if ((ma | mb) !== pm) continue; // together cover all three digits
        const z = ma & mb; // shared digit, eliminable
        if (popcount(z) !== 1) continue;
        let changed = false;
        for (let i = 0; i < 81; i++) {
          if (i === pivot || i === pincers[a] || i === pincers[b]) continue;
          if (s.board[i] !== 0 || !(s.cands[i]! & z)) continue;
          if (
            s.peers[pivot]!.includes(i) &&
            s.peers[pincers[a]!]!.includes(i) &&
            s.peers[pincers[b]!]!.includes(i)
          ) {
            s.cands[i]! &= ~z;
            changed = true;
          }
        }
        if (changed) return true;
      }
    }
  }
  return false;
}

// ===========================================================================
// Structured hint layer
//
// The boolean technique functions above drive grading (fast, batch). The hint
// engine needs the SAME logic but reported as a single structured move it can
// explain and apply soundly — placements place a logically-forced digit;
// eliminations remove specific candidates (never the answer key). These finders
// are read-only (no mutation) and yield every move of their kind, lazily: a hint
// or the grader takes the first and stops there.
// ===========================================================================

export type TechniqueId =
  | "naked-single"
  | "hidden-single"
  | "pointing"
  | "box-line"
  | "naked-pair"
  | "hidden-pair"
  | "naked-triple"
  | "hidden-triple"
  | "naked-quad"
  | "hidden-quad"
  | "x-wing"
  | "swordfish"
  | "jellyfish"
  | "xy-wing"
  | "xyz-wing"
  | "skyscraper"
  | "two-string-kite"
  | "empty-rectangle"
  | "unique-rectangle"
  | "simple-coloring"
  | "finned-x-wing"
  | "finned-swordfish"
  | "w-wing"
  | "bug-plus-one"
  | "xy-chain"
  | "unique-rectangle-2"
  | "unique-rectangle-4"
  | "hidden-rectangle"
  | "x-chain"
  | "finned-jellyfish"
  | "wxyz-wing"
  | "als-xz"
  | "sue-de-coq"
  | "aic"
  | "als-xy-wing"
  | "cell-forcing"
  | "unit-forcing";

export interface CellRC {
  r: number;
  c: number;
}
export interface DigitAt {
  r: number;
  c: number;
  num: number;
}

export interface SolveMove {
  technique: TechniqueId;
  tier: Grade;
  placement?: DigitAt; // present for single techniques
  eliminations: DigitAt[]; // candidates removed (elimination techniques)
  triggers: CellRC[]; // the pattern cells that justify the move
  digits: number[]; // the digit(s) the technique is about
  unit?: BoardUnit["kind"]; // a hidden single: the kind of unit it is the only spot in
  /**
   * A chain's marks in order, true and false in turn: an X-Chain's or AIC's one chain starts false
   * (its first link is strong), a forcing chain's several start true and end on the removed mark.
   */
  chains?: DigitAt[][];
  /** The cell groups: an ALS move's sets (the middle one last), a Sue de Coq's meeting, line and box. */
  sets?: CellRC[][];
}

export const rc = (i: number): CellRC => ({ r: Math.floor(i / 9), c: i % 9 });
const idx = (r: number, c: number) => r * 9 + c;

function* findNakedSingleMove(s: SolveState): Generator<SolveMove> {
  for (let i = 0; i < 81; i++) {
    if (s.board[i] === 0 && popcount(s.cands[i]!) === 1) {
      const num = maskDigits(s.cands[i]!)[0]!;
      const triggers = s.peers[i]!.filter((p) => s.board[p] !== 0).map(rc);
      yield {
        technique: "naked-single",
        tier: 1,
        placement: { ...rc(i), num },
        eliminations: [],
        triggers,
        digits: [num],
      };
    }
  }
}

function* findHiddenSingleMove(s: SolveState): Generator<SolveMove> {
  for (const [u, unit] of s.units.entries()) {
    for (let v = 1; v <= 9; v++) {
      const b = bit(v);
      let only = -1;
      let count = 0;
      for (const i of unit) {
        if (s.board[i] === 0 && s.cands[i]! & b) {
          only = i;
          if (++count > 1) break;
        }
      }
      if (count === 1) {
        const triggers = unit.filter((i) => i !== only && s.board[i] !== 0).map(rc);
        yield {
          technique: "hidden-single",
          tier: 1,
          placement: { ...rc(only), num: v },
          eliminations: [],
          triggers,
          digits: [v],
          unit: u < 9 ? "row" : u < 18 ? "col" : u < 27 ? "box" : u === 27 ? "diag" : "anti",
        };
      }
    }
  }
}

function* findBoxLineMove(s: SolveState): Generator<SolveMove> {
  // Pointing: digit confined to one row/col within a box → clear it from the line
  for (const box of BOXES) {
    for (let v = 1; v <= 9; v++) {
      const b = bit(v);
      const cells = box.filter((i) => s.board[i] === 0 && s.cands[i]! & b);
      if (cells.length < 2) continue;
      const rows = new Set(cells.map((i) => Math.floor(i / 9)));
      const cols = new Set(cells.map((i) => i % 9));
      const line =
        rows.size === 1 ? ROWS[[...rows][0]!]! : cols.size === 1 ? COLS[[...cols][0]!]! : null;
      if (!line) continue;
      const elims = line.filter((i) => !box.includes(i) && s.board[i] === 0 && s.cands[i]! & b);
      if (elims.length) {
        yield {
          technique: "pointing",
          tier: 2,
          eliminations: elims.map((i) => Object.assign(rc(i), { num: v })),
          triggers: cells.map(rc),
          digits: [v],
        };
      }
    }
  }
  // Claiming: digit confined to one box within a row/col → clear it from the box
  for (const lineSet of [...ROWS, ...COLS]) {
    for (let v = 1; v <= 9; v++) {
      const b = bit(v);
      const cells = lineSet.filter((i) => s.board[i] === 0 && s.cands[i]! & b);
      if (cells.length < 2) continue;
      const boxes = new Set(
        cells.map((i) => Math.floor(Math.floor(i / 9) / 3) * 3 + Math.floor((i % 9) / 3)),
      );
      if (boxes.size !== 1) continue;
      const box = BOXES[[...boxes][0]!]!;
      const elims = box.filter((i) => !lineSet.includes(i) && s.board[i] === 0 && s.cands[i]! & b);
      if (elims.length) {
        yield {
          technique: "box-line",
          tier: 2,
          eliminations: elims.map((i) => Object.assign(rc(i), { num: v })),
          triggers: cells.map(rc),
          digits: [v],
        };
      }
    }
  }
  if (s.x) yield* findDiagonalBoxMove(s);
}

// X-Sudoku: a diagonal crosses three boxes in three cells each, and the same two moves work
// there. A row or column meets a diagonal in one cell only, which is a hidden single's business.
function* findDiagonalBoxMove(s: SolveState): Generator<SolveMove> {
  for (const diag of DIAGS) {
    for (const box of BOXES) {
      const shared = box.filter((i) => diag.includes(i));
      if (!shared.length) continue;
      for (let v = 1; v <= 9; v++) {
        const has = (i: number) => s.board[i] === 0 && !!(s.cands[i]! & bit(v));
        for (const [technique, from, to] of [
          ["pointing", box, diag],
          ["box-line", diag, box],
        ] as const) {
          const cells = from.filter(has);
          if (cells.length < 2 || !cells.every((i) => shared.includes(i))) continue;
          const elims = to.filter((i) => !shared.includes(i) && has(i));
          if (elims.length) {
            yield {
              technique,
              tier: 2,
              eliminations: elims.map((i) => ({ ...rc(i), num: v })),
              triggers: cells.map(rc),
              digits: [v],
            };
          }
        }
      }
    }
  }
}

const NAKED_SUBSET_TECH: Record<number, TechniqueId> = {
  2: "naked-pair",
  3: "naked-triple",
  4: "naked-quad",
};
const HIDDEN_SUBSET_TECH: Record<number, TechniqueId> = {
  2: "hidden-pair",
  3: "hidden-triple",
  4: "hidden-quad",
};
const SUBSET_TIER: Record<number, Grade> = { 2: 2, 3: 3, 4: 4 };

function* findNakedSubsetMove(s: SolveState, k: number): Generator<SolveMove> {
  for (const unit of s.units) {
    const empty = unit.filter(
      (i) => s.board[i] === 0 && popcount(s.cands[i]!) <= k && popcount(s.cands[i]!) >= 2,
    );
    if (empty.length < k) continue;
    for (const combo of combos(empty, k)) {
      let union = 0;
      for (const i of combo) union |= s.cands[i]!;
      if (popcount(union) !== k) continue;
      const elims: DigitAt[] = [];
      for (const i of unit) {
        if (s.board[i] === 0 && !combo.includes(i) && s.cands[i]! & union) {
          for (const num of maskDigits(s.cands[i]! & union)) elims.push({ ...rc(i), num });
        }
      }
      if (elims.length) {
        yield {
          technique: NAKED_SUBSET_TECH[k]!,
          tier: SUBSET_TIER[k]!,
          eliminations: elims,
          triggers: combo.map(rc),
          digits: maskDigits(union),
        };
      }
    }
  }
}

function* findHiddenSubsetMove(s: SolveState, k: number): Generator<SolveMove> {
  for (const unit of s.units) {
    const empty = unit.filter((i) => s.board[i] === 0);
    if (empty.length <= k) continue;
    let present = 0;
    for (const i of empty) present |= s.cands[i]!;
    const digits = maskDigits(present);
    if (digits.length <= k) continue;
    for (const combo of combos(digits, k)) {
      let comboMask = 0;
      for (const v of combo) comboMask |= bit(v);
      const holders = empty.filter((i) => s.cands[i]! & comboMask);
      if (holders.length !== k) continue;
      const elims: DigitAt[] = [];
      for (const i of holders) {
        if (s.cands[i]! & ~comboMask) {
          for (const num of maskDigits(s.cands[i]! & ~comboMask)) elims.push({ ...rc(i), num });
        }
      }
      if (elims.length) {
        yield {
          technique: HIDDEN_SUBSET_TECH[k]!,
          tier: SUBSET_TIER[k]!,
          eliminations: elims,
          triggers: holders.map(rc),
          digits: combo,
        };
      }
    }
  }
}

const FISH_TECH: Record<number, TechniqueId> = { 2: "x-wing", 3: "swordfish", 4: "jellyfish" };
const FISH_TIER: Record<number, Grade> = { 2: 3, 3: 4, 4: 5 };

function* findFishMove(s: SolveState, k: number): Generator<SolveMove> {
  for (const [base] of [
    [ROWS, COLS],
    [COLS, ROWS],
  ] as const) {
    const baseIsRow = base === ROWS;
    for (let v = 1; v <= 9; v++) {
      const b = bit(v);
      const baseSets: { unit: number; positions: number[] }[] = [];
      for (let u = 0; u < 9; u++) {
        const positions = base[u]!.map((i, pos) => ({ i, pos }))
          .filter(({ i }) => s.board[i] === 0 && s.cands[i]! & b)
          .map(({ pos }) => pos);
        if (positions.length >= 2 && positions.length <= k) baseSets.push({ unit: u, positions });
      }
      if (baseSets.length < k) continue;
      for (const combo of combos(
        baseSets.map((_, i) => i),
        k,
      )) {
        const lines = new Set<number>();
        for (const ci of combo) for (const p of baseSets[ci]!.positions) lines.add(p);
        if (lines.size !== k) continue;
        const baseUnits = new Set(combo.map((ci) => baseSets[ci]!.unit));
        const elims: DigitAt[] = [];
        const triggers: CellRC[] = [];
        for (const ci of combo) {
          for (const p of baseSets[ci]!.positions) {
            const i = baseIsRow ? idx(baseSets[ci]!.unit, p) : idx(p, baseSets[ci]!.unit);
            triggers.push(rc(i));
          }
        }
        for (const p of lines) {
          for (let u = 0; u < 9; u++) {
            if (baseUnits.has(u)) continue;
            const i = baseIsRow ? idx(u, p) : idx(p, u);
            if (s.board[i] === 0 && s.cands[i]! & b) elims.push({ ...rc(i), num: v });
          }
        }
        if (elims.length) {
          yield {
            technique: FISH_TECH[k]!,
            tier: FISH_TIER[k]!,
            eliminations: elims,
            triggers,
            digits: [v],
          };
        }
      }
    }
  }
}

function* findXYWingMove(s: SolveState): Generator<SolveMove> {
  const bivalue: number[] = [];
  for (let i = 0; i < 81; i++) if (s.board[i] === 0 && popcount(s.cands[i]!) === 2) bivalue.push(i);
  for (const pivot of bivalue) {
    const pm = s.cands[pivot]!;
    const pincers = s.peers[pivot]!.filter(
      (i) =>
        s.board[i] === 0 && popcount(s.cands[i]!) === 2 && s.cands[i]! & pm && s.cands[i]! !== pm,
    );
    for (let a = 0; a < pincers.length; a++) {
      for (let b = a + 1; b < pincers.length; b++) {
        const ma = s.cands[pincers[a]!]!;
        const mb = s.cands[pincers[b]!]!;
        const z = ma & mb & ~pm;
        if (popcount(z) !== 1) continue;
        if (((ma | mb) & pm) !== pm) continue;
        const zNum = maskDigits(z)[0]!;
        const elims: DigitAt[] = [];
        for (const i of s.peers[pincers[a]!]!) {
          if (i === pivot || i === pincers[b]) continue;
          if (s.board[i] === 0 && s.cands[i]! & z && s.peers[pincers[b]!]!.includes(i))
            elims.push({ ...rc(i), num: zNum });
        }
        if (elims.length) {
          yield {
            technique: "xy-wing",
            tier: 4,
            eliminations: elims,
            triggers: [rc(pivot), rc(pincers[a]!), rc(pincers[b]!)],
            digits: [zNum],
          };
        }
      }
    }
  }
}

function* findXYZWingMove(s: SolveState): Generator<SolveMove> {
  for (let pivot = 0; pivot < 81; pivot++) {
    if (s.board[pivot] !== 0 || popcount(s.cands[pivot]!) !== 3) continue;
    const pm = s.cands[pivot]!;
    const pincers = s.peers[pivot]!.filter(
      (i) => s.board[i] === 0 && popcount(s.cands[i]!) === 2 && (s.cands[i]! & ~pm) === 0,
    );
    for (let a = 0; a < pincers.length; a++) {
      for (let b = a + 1; b < pincers.length; b++) {
        const ma = s.cands[pincers[a]!]!;
        const mb = s.cands[pincers[b]!]!;
        if ((ma | mb) !== pm) continue;
        const z = ma & mb;
        if (popcount(z) !== 1) continue;
        const zNum = maskDigits(z)[0]!;
        const elims: DigitAt[] = [];
        for (let i = 0; i < 81; i++) {
          if (i === pivot || i === pincers[a] || i === pincers[b]) continue;
          if (s.board[i] !== 0 || !(s.cands[i]! & z)) continue;
          if (
            s.peers[pivot]!.includes(i) &&
            s.peers[pincers[a]!]!.includes(i) &&
            s.peers[pincers[b]!]!.includes(i)
          ) {
            elims.push({ ...rc(i), num: zNum });
          }
        }
        if (elims.length) {
          yield {
            technique: "xyz-wing",
            tier: 5,
            eliminations: elims,
            triggers: [rc(pivot), rc(pincers[a]!), rc(pincers[b]!)],
            digits: [zNum],
          };
        }
      }
    }
  }
}

export const sees = (s: SolveState, a: number, b: number) => a !== b && s.peers[a]!.includes(b);
const boxOf = (i: number) => Math.floor(Math.floor(i / 9) / 3) * 3 + Math.floor((i % 9) / 3);

/** Every unit where digit v has exactly two candidates: its strong links, as cell pairs. */
function strongLinks(
  s: SolveState,
  v: number,
): { kind: "row" | "col" | "box"; a: number; b: number }[] {
  const b = bit(v);
  const links: { kind: "row" | "col" | "box"; a: number; b: number }[] = [];
  for (const [kind, units] of [
    ["row", ROWS],
    ["col", COLS],
    ["box", BOXES],
  ] as const) {
    for (const unit of units) {
      const cells = unit.filter((i) => s.board[i] === 0 && s.cands[i]! & b);
      if (cells.length === 2) links.push({ kind, a: cells[0]!, b: cells[1]! });
    }
  }
  return links;
}

/** Empty cells holding v that see every cell in `of` (and are none of them). */
function seeingAll(s: SolveState, v: number, of: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < 81; i++) {
    if (s.board[i] !== 0 || !(s.cands[i]! & bit(v)) || of.includes(i)) continue;
    if (of.every((o) => sees(s, i, o))) out.push(i);
  }
  return out;
}

// --- Skyscraper / 2-String Kite ---
// Two strong links on one digit whose near ends see each other: the near ends can't both be v,
// so one of the far ends is. Any cell seeing both far ends loses v.
//   Skyscraper: two row links (or two column links) whose near ends share a column (row).
//   2-String Kite: a row link and a column link whose near ends share a box.
function* findTurbotMove(s: SolveState, kite: boolean): Generator<SolveMove> {
  for (let v = 1; v <= 9; v++) {
    const links = strongLinks(s, v).filter((l) => l.kind !== "box");
    for (let x = 0; x < links.length; x++) {
      for (let y = x + 1; y < links.length; y++) {
        const l1 = links[x]!;
        const l2 = links[y]!;
        if (kite ? l1.kind === l2.kind : l1.kind !== l2.kind) continue;
        for (const [n1, f1] of [
          [l1.a, l1.b],
          [l1.b, l1.a],
        ] as const) {
          for (const [n2, f2] of [
            [l2.a, l2.b],
            [l2.b, l2.a],
          ] as const) {
            if (new Set([n1, f1, n2, f2]).size !== 4) continue;
            if (kite) {
              if (boxOf(n1) !== boxOf(n2) || boxOf(f1) === boxOf(n1) || boxOf(f2) === boxOf(n2))
                continue;
            } else {
              // Near ends on one line across the links, far ends off it (else it's an X-Wing).
              const line =
                l1.kind === "row" ? (i: number) => i % 9 : (i: number) => Math.floor(i / 9);
              if (line(n1) !== line(n2) || line(f1) === line(f2)) continue;
            }
            const elims = seeingAll(s, v, [f1, f2]).filter((i) => i !== n1 && i !== n2);
            if (elims.length) {
              yield {
                technique: kite ? "two-string-kite" : "skyscraper",
                tier: 4,
                eliminations: elims.map((i) => ({ ...rc(i), num: v })),
                triggers: [n1, f1, n2, f2].map(rc),
                digits: [v],
              };
            }
          }
        }
      }
    }
  }
}

// --- Empty Rectangle ---
// In a box, v's spots all lie on one row r and one column c of it (an L or a cross, not a single
// line). Take a strong link on v in a column outside the box with one end on row r: if the cell
// where the link's other end's row meets column c were v, the link's row-r end would be v too, and
// between them they'd leave the box no spot for v. So that cell loses v. Likewise with a row link
// and one end on column c.
function* findEmptyRectangleMove(s: SolveState): Generator<SolveMove> {
  const row = (i: number) => Math.floor(i / 9);
  const col = (i: number) => i % 9;
  const band = (n: number) => Math.floor(n / 3);
  for (let v = 1; v <= 9; v++) {
    const links = strongLinks(s, v).filter((l) => l.kind !== "box");
    for (const [bx, box] of BOXES.entries()) {
      const cells = box.filter((i) => s.board[i] === 0 && s.cands[i]! & bit(v));
      if (cells.length < 2) continue;
      for (const hinge of box) {
        const r = row(hinge);
        const c = col(hinge);
        if (!cells.every((i) => row(i) === r || col(i) === c)) continue;
        if (cells.every((i) => row(i) === r) || cells.every((i) => col(i) === c)) continue;
        for (const l of links) {
          const byCol = l.kind === "col";
          for (const [near, far] of [
            [l.a, l.b],
            [l.b, l.a],
          ] as const) {
            // The near end on the box's row (column), outside the box; the far end off its band.
            const fits = byCol
              ? row(near) === r && band(row(far)) !== band(r)
              : col(near) === c && band(col(far)) !== band(c);
            if (!fits || boxOf(near) === bx) continue;
            const target = byCol ? idx(row(far), c) : idx(r, col(far));
            if (s.board[target] !== 0 || !(s.cands[target]! & bit(v))) continue;
            yield {
              technique: "empty-rectangle",
              tier: 4,
              eliminations: [{ ...rc(target), num: v }],
              // The link's ends first (near, far), then the box's cells: patternMarks reads them so.
              triggers: [near, far, ...cells].map(rc),
              digits: [v],
            };
          }
        }
      }
    }
  }
}

// --- Unique Rectangle (type 1) ---
// Four cells on two rows, two columns and two boxes. If three hold exactly {x, y}, the fourth
// can't be x or y: that would leave a rectangle that swaps freely, i.e. two solutions.
function* findUniqueRectangleMove(s: SolveState): Generator<SolveMove> {
  // X-Sudoku: a diagonal through a corner can forbid the swap, so the argument fails there.
  if (s.x) return;
  for (let r1 = 0; r1 < 9; r1++) {
    for (let r2 = r1 + 1; r2 < 9; r2++) {
      for (let c1 = 0; c1 < 9; c1++) {
        for (let c2 = c1 + 1; c2 < 9; c2++) {
          // Exactly two boxes: the rows share a band or the columns share a stack, not both.
          const sameBand = Math.floor(r1 / 3) === Math.floor(r2 / 3);
          const sameStack = Math.floor(c1 / 3) === Math.floor(c2 / 3);
          if (sameBand === sameStack) continue;
          const corners = [idx(r1, c1), idx(r1, c2), idx(r2, c1), idx(r2, c2)];
          if (corners.some((i) => s.board[i] !== 0)) continue;
          // The pair sits in three corners, so in one of the first two. The fourth may hold two
          // digits as well, one of them the pair's.
          const xy = [0, 1]
            .map((k) => s.cands[corners[k]!]!)
            .find((m) => popcount(m) === 2 && corners.filter((i) => s.cands[i] === m).length === 3);
          if (!xy) continue;
          const pairs = corners.filter((i) => s.cands[i] === xy);
          const odd = corners.find((i) => !pairs.includes(i))!;
          if ((s.cands[odd]! & xy) === 0) continue;
          yield {
            technique: "unique-rectangle",
            tier: 4,
            eliminations: maskDigits(s.cands[odd]! & xy).map((num) => ({ ...rc(odd), num })),
            triggers: pairs.map(rc),
            digits: maskDigits(xy),
          };
        }
      }
    }
  }
}

// --- Simple Coloring ---
// Follow one digit's strong links into a chain and colour it in two alternating colours: exactly
// one colour is the true one. Two cells of one colour seeing each other make that colour false
// (wrap); a cell outside the chain that sees both colours can't hold the digit (trap).
function* findSimpleColoringMove(s: SolveState): Generator<SolveMove> {
  for (let v = 1; v <= 9; v++) {
    const links = strongLinks(s, v);
    const adj = new Map<number, number[]>();
    for (const { a, b } of links) {
      adj.set(a, [...(adj.get(a) ?? []), b]);
      adj.set(b, [...(adj.get(b) ?? []), a]);
    }
    const color = new Map<number, 0 | 1>();
    for (const start of adj.keys()) {
      if (color.has(start)) continue;
      const chain: number[] = [];
      color.set(start, 0);
      const queue = [start];
      while (queue.length) {
        const cur = queue.shift()!;
        chain.push(cur);
        for (const next of adj.get(cur)!) {
          if (color.has(next)) continue;
          color.set(next, color.get(cur) === 0 ? 1 : 0);
          queue.push(next);
        }
      }
      if (chain.length < 4) continue; // shorter chains are pointing/claiming in disguise
      const side = [
        chain.filter((i) => color.get(i) === 0),
        chain.filter((i) => color.get(i) === 1),
      ];
      let elims: number[] = [];
      for (const cells of side) {
        if (cells.some((a) => cells.some((b) => sees(s, a, b)))) elims = cells;
      }
      if (!elims.length) {
        for (let i = 0; i < 81; i++) {
          if (s.board[i] !== 0 || !(s.cands[i]! & bit(v)) || chain.includes(i)) continue;
          if (side[0]!.some((a) => sees(s, i, a)) && side[1]!.some((b) => sees(s, i, b)))
            elims.push(i);
        }
      }
      if (elims.length) {
        yield {
          technique: "simple-coloring",
          tier: 5,
          eliminations: elims.map((i) => ({ ...rc(i), num: v })),
          triggers: chain.filter((i) => !elims.includes(i)).map(rc),
          digits: [v],
        };
      }
    }
  }
}

// --- Finned X-Wing / Finned Swordfish (and Sashimi) ---
// A fish on v in k rows (or columns), except for extra candidates, the fin, all in one box.
// If no fin cell is v, the fish is real and clears v from its k cover columns; if one is, v is
// gone from the rest of the fin's box. Cover-column cells inside that box, off the base rows, lose v
// either way. Sashimi (a corner already missing) follows the same logic.
const FINNED_TECH = {
  2: "finned-x-wing",
  3: "finned-swordfish",
  4: "finned-jellyfish",
} as const;
function* findFinnedFishMove(s: SolveState, k: 2 | 3 | 4): Generator<SolveMove> {
  for (const baseIsRow of [true, false]) {
    const cell = (u: number, p: number) => (baseIsRow ? idx(u, p) : idx(p, u));
    for (let v = 1; v <= 9; v++) {
      const pos = Array.from({ length: 9 }, (_, u) =>
        [0, 1, 2, 3, 4, 5, 6, 7, 8].filter(
          (p) => s.board[cell(u, p)] === 0 && s.cands[cell(u, p)]! & bit(v),
        ),
      );
      const lines = [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((u) => pos[u]!.length >= 2);
      const mask = pos.map((ps) => ps.reduce((m, p) => m | (1 << p), 0));
      for (const base of combos(lines, k)) {
        // k columns is a plain fish; fins fit in one box, so at most three more columns, and at
        // most k columns outside the fin's stack. Checked on bitmasks first: this runs often.
        let m = 0;
        for (const u of base) m |= mask[u]!;
        const n = popcount(m);
        if (n <= k || n > k + 3) continue;
        if ([0o7, 0o70, 0o700].every((stack) => popcount(m & ~stack) > k)) continue;
        const union = [...new Set(base.flatMap((u) => pos[u]!))];
        for (const cover of combos(union, k)) {
          let c = 0;
          for (const p of cover) c |= 1 << p;
          if (!base.every((u) => mask[u]! & c)) continue;
          // Fins in one box: in one stack of columns, on base rows of one band.
          const fin = m & ~c;
          if ([0o7, 0o70, 0o700].every((stack) => fin & ~stack)) continue;
          const finRows = base.filter((u) => mask[u]! & fin);
          if (finRows.some((u) => Math.floor(u / 3) !== Math.floor(finRows[0]! / 3))) continue;
          const isCover = (p: number) => (c >> p) & 1;
          const fins = base.flatMap((u) =>
            pos[u]!.filter((p) => !isCover(p)).map((p) => cell(u, p)),
          );
          const finBox = boxOf(fins[0]!);
          const elims: DigitAt[] = [];
          for (const p of cover) {
            for (let u = 0; u < 9; u++) {
              const i = cell(u, p);
              if (base.includes(u) || boxOf(i) !== finBox) continue;
              if (s.board[i] === 0 && s.cands[i]! & bit(v)) elims.push({ ...rc(i), num: v });
            }
          }
          if (elims.length) {
            yield {
              technique: FINNED_TECH[k],
              tier: k === 4 ? 6 : k === 3 ? 5 : 4,
              eliminations: elims,
              triggers: base.flatMap((u) => pos[u]!.map((p) => rc(cell(u, p)))),
              digits: [v],
            };
          }
        }
      }
    }
  }
}

// --- W-Wing ---
// Two cells holding only {x, y} that don't see each other, and a strong link on x (a unit where x
// has two spots) with one end seen by each cell. If neither cell were y, both would be x and the
// link would lose x at both ends, so one of them is y: any cell seeing both loses y.
function* findWWingMove(s: SolveState): Generator<SolveMove> {
  const bivalue: number[] = [];
  for (let i = 0; i < 81; i++) if (s.board[i] === 0 && popcount(s.cands[i]!) === 2) bivalue.push(i);
  const linksOf: ReturnType<typeof strongLinks>[] = [];
  for (const [a, b] of combos(bivalue, 2) as Iterable<[number, number]>) {
    if (s.cands[a] !== s.cands[b] || sees(s, a, b)) continue;
    for (const x of maskDigits(s.cands[a]!)) {
      const y = maskDigits(s.cands[a]! & ~bit(x))[0]!;
      const elims = seeingAll(s, y, [a, b]);
      if (!elims.length) continue;
      for (const link of (linksOf[x] ??= strongLinks(s, x))) {
        // sees() rules out the link ending on a or b, since a and b don't see each other.
        const ends =
          sees(s, a, link.a) && sees(s, b, link.b)
            ? [link.a, link.b]
            : sees(s, a, link.b) && sees(s, b, link.a)
              ? [link.b, link.a]
              : null;
        if (!ends) continue;
        yield {
          technique: "w-wing",
          tier: 4,
          eliminations: elims.map((i) => ({ ...rc(i), num: y })),
          triggers: [a, b, ...ends].map(rc),
          digits: [y],
        };
      }
    }
  }
}

// --- BUG+1 (bivalue universal grave + 1) ---
// Every empty cell holds two candidates except one, which holds three. Take away the right one of
// its three and each digit would sit in exactly two cells of every unit that lacks it: a "grave"
// where switching every cell to its other candidate is a second solution. The puzzle has one
// solution, so the cell must be that digit (the one it adds a third copy of in its units).
function* findBugPlusOneMove(s: SolveState): Generator<SolveMove> {
  if (s.x) return; // like the Unique Rectangle: the diagonals can forbid the switch
  let odd = -1;
  for (let i = 0; i < 81; i++) {
    if (s.board[i] !== 0 || popcount(s.cands[i]!) === 2) continue;
    if (popcount(s.cands[i]!) !== 3 || odd !== -1) return;
    odd = i;
  }
  if (odd === -1) return;
  for (const v of maskDigits(s.cands[odd]!)) {
    const mask = (i: number) => (i === odd ? s.cands[i]! & ~bit(v) : s.cands[i]!);
    const grave = ALL_UNITS.every((unit) =>
      maskDigits(ALL_MASK).every((d) => {
        const n = unit.filter((i) => s.board[i] === 0 && mask(i) & bit(d)).length;
        return n === 0 || n === 2;
      }),
    );
    if (grave) {
      const rest: number[] = [];
      for (let i = 0; i < 81; i++) if (s.board[i] === 0 && i !== odd) rest.push(i);
      yield {
        technique: "bug-plus-one",
        tier: 5,
        placement: { ...rc(odd), num: v },
        eliminations: [],
        triggers: rest.map(rc),
        digits: [v],
      };
    }
  }
}

// --- XY-Chain ---
// Cells holding exactly two candidates, each seeing the next and sharing a digit with it. The
// first cell holds z: if it isn't z it's its other digit, so the next cell isn't that digit and is
// its own other one, and so on down the chain. If the last cell's other digit is z, one of the two
// ends is z, and any cell seeing both loses it. Breadth-first from every start, so the shortest
// chain wins; capped at 8 cells for speed. Three cells is an XY-Wing, which is tried first.
const XY_CHAIN_MAX = 8;
// Ways kept to reach a cell with the same digit left: with only the shortest, a longer chain that
// needs a cell this one already used went missing. A second way found every chain the audit knows.
const XY_CHAIN_ROUTES = 2;
function* findXYChainMove(s: SolveState, all = false): Generator<SolveMove> {
  const bivalue: number[] = [];
  for (let i = 0; i < 81; i++) if (s.board[i] === 0 && popcount(s.cands[i]!) === 2) bivalue.push(i);
  const next = new Map(bivalue.map((i) => [i, bivalue.filter((j) => sees(s, i, j))]));
  const other = (i: number, d: number) => maskDigits(s.cands[i]! & ~bit(d))[0]!;
  let best: SolveMove | null = null;
  for (const start of bivalue) {
    for (const z of maskDigits(s.cands[start]!)) {
      // Each path: its cells, and the digit its last cell must be when the first isn't z.
      let paths = [{ cells: [start], d: other(start, z) }];
      const seen = new Map<string, number>();
      for (let len = 2; len <= XY_CHAIN_MAX && paths.length; len++) {
        if (!all && best && len >= best.triggers.length) break;
        const grown: typeof paths = [];
        for (const { cells, d } of paths) {
          for (const i of next.get(cells.at(-1)!)!) {
            if (!(s.cands[i]! & bit(d)) || cells.includes(i)) continue;
            const e = other(i, d);
            const routes = seen.get(`${i}-${e}`) ?? 0;
            if (routes >= XY_CHAIN_ROUTES) continue;
            seen.set(`${i}-${e}`, routes + 1);
            const chain = [...cells, i];
            if (e === z && len >= 3) {
              const elims = s.peers[start]!.filter(
                (p) => p !== i && s.board[p] === 0 && s.cands[p]! & bit(z) && sees(s, p, i),
              );
              if (elims.length) {
                const move: SolveMove = {
                  technique: "xy-chain",
                  tier: 5,
                  eliminations: elims.map((p) => ({ ...rc(p), num: z })),
                  // The chain's cells in order, from one z end to the other: patternMarks reads them so.
                  triggers: chain.map(rc),
                  digits: [z],
                };
                if (all) yield move;
                else if (!best || len < best.triggers.length) best = move;
              }
            }
            grown.push({ cells: chain, d: e });
          }
        }
        paths = grown;
      }
    }
  }
  if (best) yield best;
}

// Easiest-first dispatch — mirrors the grading tier order.
const FINDERS: ((s: SolveState, all?: boolean) => Iterable<SolveMove>)[] = [
  findNakedSingleMove,
  findHiddenSingleMove,
  findBoxLineMove,
  (s) => findNakedSubsetMove(s, 2),
  (s) => findHiddenSubsetMove(s, 2),
  (s) => findNakedSubsetMove(s, 3),
  (s) => findHiddenSubsetMove(s, 3),
  (s) => findFishMove(s, 2),
  (s) => findNakedSubsetMove(s, 4),
  (s) => findHiddenSubsetMove(s, 4),
  (s) => findFishMove(s, 3),
  (s) => findTurbotMove(s, false),
  (s) => findTurbotMove(s, true),
  (s) => findFinnedFishMove(s, 2),
  findUniqueRectangleMove,
  findXYWingMove,
  findWWingMove,
  findEmptyRectangleMove,
  (s) => findFishMove(s, 4),
  (s) => findFinnedFishMove(s, 3),
  findXYZWingMove,
  findSimpleColoringMove,
  findBugPlusOneMove,
  findXYChainMove,
];

// Tried only when nothing above is on the board: they're slower, and chains are on nearly every one.
const ADVANCED: { tier: Grade; find: (s: SolveState) => Iterable<SolveMove> }[] = [
  { tier: 6, find: findUniqueRectangle2Move },
  { tier: 6, find: findUniqueRectangle4Move },
  { tier: 6, find: findHiddenRectangleMove },
  { tier: 6, find: findXChainMove },
  { tier: 6, find: (s) => findFinnedFishMove(s, 4) },
  { tier: 6, find: findWxyzWingMove },
  { tier: 6, find: findAlsXzMove },
  { tier: 6, find: findSueDeCoqMove },
  { tier: 6, find: findAicMove },
  { tier: 7, find: findAlsXyWingMove },
  { tier: 7, find: findCellForcingMove },
  { tier: 7, find: findUnitForcingMove },
];

/** The first move a finder sees, the rest never worked out. */
function first(moves: Iterable<SolveMove>): SolveMove | null {
  for (const move of moves) return move;
  return null;
}

function findNextMove(s: SolveState): SolveMove | null {
  for (const find of [...FINDERS, ...ADVANCED.map((a) => a.find)]) {
    const move = first(find(s));
    if (move) return move;
  }
  return null;
}

/** Grading runs the structured finders too: apply a found move's placement or eliminations. */
function applyMove(s: SolveState, move: SolveMove | null): boolean {
  if (!move) return false;
  if (move.placement) place(s, idx(move.placement.r, move.placement.c), move.placement.num);
  for (const e of move.eliminations) s.cands[idx(e.r, e.c)]! &= ~bit(e.num);
  return true;
}

function stateWith(board: Grid, eliminations: DigitAt[], variant: Variant): SolveState {
  const s = initState(board, variant);
  for (const e of eliminations) {
    const i = idx(e.r, e.c);
    if (s.board[i] === 0) s.cands[i]! &= ~bit(e.num);
  }
  return s;
}

/**
 * The next logically-justified move for the current board, or null if no
 * implemented technique applies. `appliedEliminations` are candidate removals
 * already shown to the player in earlier hint steps — replayed so an
 * elimination chain progresses to the placement it unlocks.
 */
export function nextHint(
  board: Grid,
  appliedEliminations: DigitAt[] = [],
  variant: Variant = "classic",
): SolveMove | null {
  const s = stateWith(board, appliedEliminations, variant);
  return findNextMove(s);
}

/**
 * Every technique that applies to the board right now, easiest first: what the game's side panel
 * lists, names only. Same candidates as `nextHint`.
 */
export function availableTechniques(
  board: Grid,
  appliedEliminations: DigitAt[] = [],
  variant: Variant = "classic",
): TechniqueId[] {
  return [...new Set(movesNow(board, appliedEliminations, variant).map((m) => m.technique))];
}

/**
 * The first move of every technique up to tier 5 on the board, easiest first. The advanced ones are
 * `allMoves`' alone: this reads the player's notes, so a search per pencil mark for a name that
 * only their marks give.
 */
export function movesNow(
  board: Grid,
  appliedEliminations: DigitAt[] = [],
  variant: Variant = "classic",
): SolveMove[] {
  const s = stateWith(board, appliedEliminations, variant);
  const out: SolveMove[] = [];
  for (const find of FINDERS) {
    for (const move of find(s)) {
      if (out.some((m) => m.technique === move.technique)) continue;
      out.push(move);
      if (find !== findBoxLineMove) break; // the one finder of two techniques
    }
  }
  return out;
}

// The last boards' advanced moves: every edit asks again, mostly about marks that change nothing.
const advancedMoves = new Map<string, SolveMove[]>();
const KEPT = 50;

/**
 * Every move of every kind on the board, easiest first; of the advanced ones only the easiest kind
 * that applies, and only when nothing else does.
 */
export function allMoves(
  board: Grid,
  appliedEliminations: DigitAt[] = [],
  variant: Variant = "classic",
): SolveMove[] {
  const s = stateWith(board, appliedEliminations, variant);
  const moves = FINDERS.flatMap((find) => [...find(s, true)]);
  if (moves.length) return moves;
  const key = `${variant} ${s.board.join("")} ${s.cands.join()}`;
  let found = advancedMoves.get(key);
  if (!found) {
    found = [];
    for (const { find } of ADVANCED) if ((found = [...find(s)]).length) break;
    if (advancedMoves.size >= KEPT) advancedMoves.delete(advancedMoves.keys().next().value!);
    advancedMoves.set(key, found);
  }
  return [...found];
}

const sameMark = (a: DigitAt, b: DigitAt) => a.r === b.r && a.c === b.c && a.num === b.num;

/** The pencil mark that went between two sets of notes; "same" for no change, null for any other. */
function markGone(before: boolean[][][], after: boolean[][][]): DigitAt | "same" | null {
  let gone: DigitAt | null = null;
  for (let r = 0; r < 9; r++)
    for (let c = 0; c < 9; c++)
      for (let num = 1; num <= 9; num++) {
        if (!!before[r]![c]![num] === !!after[r]![c]![num]) continue;
        if (gone || !before[r]![c]![num]) return null;
        gone = { r, c, num };
      }
  return gone ?? "same";
}

// A run is read again with each mark taken out of it: what a step's board held is kept by its
// notes, a history snapshot nothing changes, so a removal works out only the newest step.
const movesOf = new WeakMap<boolean[][][], SolveMove[]>();

/**
 * The technique a player just finished by hand by taking out pencil mark `removed`, or null. The
 * last mark alone fits too many patterns (a hidden pair's often ends some naked triple as well), so
 * it goes by the run of marks taken out one after another, back through `trail` (the notes before
 * each, the latest last): the move that explains the longest end of that run, a tie to the easiest.
 * When that one still has marks to take out, or is a single, nothing is named: better silent than
 * crediting a pattern the player wasn't on. Other techniques that remove exactly the same marks
 * come after it, as nothing can tell which one the player saw. Only removal moves past the singles.
 */
export function spottedMoves(
  board: Grid,
  trail: boolean[][][][],
  removed: DigitAt,
  variant: Variant = "classic",
): SolveMove[] {
  const run = [removed];
  let spotted: SolveMove[] = [];
  for (let i = trail.length - 1; i >= 0; i--) {
    // A single takes every other mark out of its cell.
    const notes = trail[i]!;
    const moves = movesOf.get(notes) ?? allMoves(board, notesEliminations(board, notes), variant);
    movesOf.set(notes, moves);
    const explains = moves.filter((m) =>
      run.every((g) =>
        m.placement
          ? m.placement.r === g.r && m.placement.c === g.c && m.placement.num !== g.num
          : m.eliminations.some((e) => sameMark(e, g)),
      ),
    );
    if (!explains.length) break;
    const done = (m: SolveMove) => !m.placement && m.eliminations.length === run.length;
    spotted = done(explains[0]!) ? explains.filter(done) : [];
    // A step that changed nothing (an erase on an empty cell) doesn't end the run.
    let gone: ReturnType<typeof markGone> = "same";
    while (i && gone === "same") {
      gone = markGone(trail[i - 1]!, trail[i]!);
      if (gone === "same") i--;
    }
    if (!gone || gone === "same") break;
    run.push(gone);
  }
  return spotted.filter((m, i) => spotted.findIndex((o) => o.technique === m.technique) === i);
}

/**
 * "Can this go?": the first of `moves` (a peek's, easiest first) that removes pencil mark `mark`,
 * or null. Only by what the finders see, never by the answer key.
 */
export function removerOf(moves: SolveMove[], mark: DigitAt): SolveMove | null {
  return moves.find((m) => m.eliminations.some((e) => sameMark(e, mark))) ?? null;
}

/**
 * What it took to place `cell` from `board`: the hardest technique the solver used on its way
 * there, or null when it was a single (or the solver got stuck first).
 */
// ponytail: the solver goes easiest-first across the whole board, so a detour it takes elsewhere
// can overstate a placement; replay from the cell's own units if that shows.
export function techniqueFor(
  board: Grid,
  cell: CellRC,
  variant: Variant = "classic",
): TechniqueId | null {
  const s = initState(board, variant);
  let hardest: SolveMove | null = null;
  while (!s.board[idx(cell.r, cell.c)]) {
    const move = findNextMove(s);
    if (!move) return null;
    if (!hardest || move.tier > hardest.tier) hardest = move;
    applyMove(s, move);
  }
  return hardest && hardest.tier > 1 ? hardest.technique : null;
}

/**
 * What a player's pencil marks rule out: in an empty cell with notes, every digit they don't show
 * (a cell without notes rules out nothing). For `availableTechniques`, so its list matches the
 * board the player sees; never fed to hints, which don't take a note's gap as a deduction.
 */
export function notesEliminations(board: Grid, notes: boolean[][][]): DigitAt[] {
  const out: DigitAt[] = [];
  for (let r = 0; r < 9; r++) {
    for (let c = 0; c < 9; c++) {
      const n = notes[r]![c]!;
      if (board[r]![c] || !n.some(Boolean)) continue;
      for (let num = 1; num <= 9; num++) if (!n[num]) out.push({ r, c, num });
    }
  }
  return out;
}

/**
 * Every empty cell in an order where each is a naked or hidden single at its turn, or null when
 * singles run dry first. Behind the Finish button: it only finishes what logic plainly forces.
 */
export function singlesPath(board: Grid, variant: Variant = "classic"): DigitAt[] | null {
  const b = cloneGrid(board);
  const path: DigitAt[] = [];
  while (b.some((row) => row.includes(0))) {
    const move = nextHint(b, [], variant); // tries singles first, so anything else means they ran dry
    if (!move?.placement || move.tier !== 1) return null;
    path.push(move.placement);
    b[move.placement.r]![move.placement.c] = move.placement.num;
  }
  return path;
}

/** A row, column or box (or in X-Sudoku a diagonal: main r = c, anti r + c = 8), named by any of its cells. */
export interface BoardUnit extends CellRC {
  kind: "row" | "col" | "box" | "diag" | "anti";
}

/**
 * Where a move's pattern lives, for a nudge: the one row, column or box holding all its cells,
 * else (a single, a fish, a wing) the box the move acts in.
 */
export function patternUnit(move: SolveMove, variant: Variant = "classic"): BoardUnit {
  const act = move.placement ?? move.eliminations[0] ?? move.triggers[0] ?? { r: 0, c: 0 };
  if (move.unit) return { kind: move.unit, r: act.r, c: act.c };
  const cells: CellRC[] = [...move.triggers, ...move.eliminations, act];
  const x = variant === "x"; // a classic pattern may lie on a diagonal by chance
  const kind = cells.every((p) => p.r === act.r)
    ? "row"
    : cells.every((p) => p.c === act.c)
      ? "col"
      : x && cells.every((p) => p.r === p.c)
        ? "diag"
        : x && cells.every((p) => p.r + p.c === 8)
          ? "anti"
          : "box";
  return { kind, r: act.r, c: act.c };
}

/**
 * The cells a player finds for `move` (a lesson's step 1, a peek's look step): its triggers, but a
 * placement's (a single's or BUG+1's) is the cell it fills, its triggers being every filled cell around.
 */
export function patternCells(move: SolveMove): CellRC[] {
  const p = move.placement;
  if (p) return [{ r: p.r, c: p.c }];
  const cells = move.triggers.map(({ r, c }) => ({ r, c }));
  return cells.filter((a, i) => cells.findIndex((b) => b.r === a.r && b.c === a.c) === i);
}

/** A unit's 1-based number: its row, column or box (boxes count across, then down). */
export const unitNumber = (u: BoardUnit): number =>
  u.kind === "row"
    ? u.r + 1
    : u.kind === "col"
      ? u.c + 1
      : Math.floor(u.r / 3) * 3 + Math.floor(u.c / 3) + 1;

interface LogicalSolveResult {
  grade: Grade;
  solved: boolean;
  board: Grid;
  /** Moves made per tier (index = tier; 0 unused): how much work, where `grade` is only the peak. */
  moves: number[];
}

/**
 * Solve as far as pure logic allows; grade = hardest tier that was needed. A board past `maxTier`
 * is STUCK: the levels up to Master don't pay for the slow finders, only to throw the board away.
 */
export function solveLogically(
  puzzle: Grid,
  variant: Variant = "classic",
  maxTier: Grade = 7,
): LogicalSolveResult {
  const s = initState(puzzle, variant);
  let grade: Grade = 1;
  const moves = [0, 0, 0, 0, 0, 0, 0, 0];

  const tiers: { tier: Grade; run: () => boolean }[] = [
    { tier: 1, run: () => placeNakedSingles(s) || placeHiddenSingles(s) },
    {
      tier: 2,
      run: () => eliminateBoxLine(s) || eliminateNakedSubset(s, 2) || eliminateHiddenSubset(s, 2),
    },
    {
      tier: 3,
      run: () => eliminateNakedSubset(s, 3) || eliminateHiddenSubset(s, 3) || eliminateFish(s, 2),
    },
    {
      tier: 4,
      run: () =>
        eliminateNakedSubset(s, 4) ||
        eliminateHiddenSubset(s, 4) ||
        eliminateFish(s, 3) ||
        applyMove(s, first(findTurbotMove(s, false))) ||
        applyMove(s, first(findTurbotMove(s, true))) ||
        applyMove(s, first(findFinnedFishMove(s, 2))) ||
        applyMove(s, first(findUniqueRectangleMove(s))) ||
        eliminateXYWing(s) ||
        applyMove(s, first(findWWingMove(s))) ||
        applyMove(s, first(findEmptyRectangleMove(s))),
    },
    {
      tier: 5,
      run: () =>
        eliminateFish(s, 4) ||
        applyMove(s, first(findFinnedFishMove(s, 3))) ||
        eliminateXYZWing(s) ||
        applyMove(s, first(findSimpleColoringMove(s))) ||
        applyMove(s, first(findBugPlusOneMove(s))) ||
        applyMove(s, first(findXYChainMove(s))),
    },
    ...ADVANCED.map(({ tier, find }) => ({ tier, run: () => applyMove(s, first(find(s))) })),
  ];

  outer: while (s.board.some((v) => v === 0)) {
    for (const { tier, run } of tiers) {
      if (tier <= maxTier && run()) {
        if (tier > grade) grade = tier;
        moves[tier]!++;
        continue outer;
      }
    }
    grade = STUCK;
    break;
  }

  const board: Grid = [];
  for (let r = 0; r < 9; r++) board.push(s.board.slice(r * 9, r * 9 + 9));
  return { grade, solved: s.board.every((v) => v !== 0), board, moves };
}

export function gradePuzzle(puzzle: Grid, variant: Variant = "classic"): Grade {
  return solveLogically(puzzle, variant).grade;
}

interface GradedPuzzle extends GeneratedPuzzle {
  grade: Grade;
}

interface DifficultyTarget {
  removeTarget: number;
  min: Grade; // lowest acceptable tier (inclusive)
  max: Grade; // highest acceptable tier (inclusive)
  ideal: Grade; // preferred tier; closest-to-ideal solved board is the fallback
  // Acceptable count of moves at tier 3 and up, [min, max]. The tier is only the peak: without
  // this, Hard and Expert were both "one tier-4 move" boards and Master was "one tier-5 move".
  // ponytail: a move is a solver pass, and subsets and fish clear every instance in one pass, so
  // three triples count 1. Count instances if a subset-heavy Hard ever plays too long.
  hard?: [number, number];
  // Acceptable count of cells a single fills at the solve's tightest point (`tightestPoint`),
  // [min, max]: what sets Easy apart from Beginner, both singles only.
  open?: [number, number];
  attempts?: number; // digs to try before falling back (default 60)
}

// All targets are SOLVED tiers (1..7) — STUCK is never acceptable, so every
// generated board is fully solvable by logic alone. Random digging yields
// mostly easy boards even at high clue counts, so harder tiers rely on the
// retry loop keeping the closest-to-ideal solved board.
// Share of digs that fit, from 3000 per depth (attempts keep a miss under 0.5%):
// Medium 2.9%, Hard 11%, Expert 5.1%, Master 3.3%. A dig costs 0.2 ms (50 cells) to 1.3 ms (60).
const DIFFICULTY_TARGETS: Record<string, DifficultyTarget> = {
  beginner: { removeTarget: 38, min: 1, max: 1, ideal: 1, open: [7, 81] },
  // Half the digs fit; Beginner's have about 14 cells open, never as few as an Easy's.
  easy: { removeTarget: 50, min: 1, max: 1, ideal: 1, open: [2, 5] },
  // 60 attempts left 1 Medium in 5 singles-only.
  medium: { removeTarget: 50, min: 2, max: 3, ideal: 2, hard: [0, 1], attempts: 250 },
  hard: { removeTarget: 56, min: 3, max: 4, ideal: 4, hard: [1, 2], attempts: 120 },
  expert: { removeTarget: 58, min: 4, max: 4, ideal: 4, hard: [3, 99], attempts: 150 },
  master: { removeTarget: 60, min: 5, max: 5, ideal: 5, hard: [5, 99], attempts: 300 },
  extreme: { removeTarget: 60, min: 6, max: 6, ideal: 6, hard: [5, 99], attempts: 300 },
  nightmare: { removeTarget: 60, min: 7, max: 7, ideal: 7, hard: [5, 99], attempts: 600 },
};
// X-Sudoku: the diagonals give more away, so the same tiers come from different digs, and it
// grades differently: tier 3 almost never decides a board (Hard is mostly tier 4) and STUCK is
// common. 3000 X digs of 58 cells graded 1/2/3/4/5/STUCK 24/12/0/14/5/44%; Hard fits 9.5% of its
// digs, Expert 4.3%, Master 3.2% (1.7 ms a dig).
const X_TARGETS: Record<string, DifficultyTarget> = {
  beginner: { removeTarget: 46, min: 1, max: 1, ideal: 1, open: [7, 81] },
  easy: { removeTarget: 54, min: 1, max: 1, ideal: 1, open: [2, 5] },
  medium: { removeTarget: 56, min: 2, max: 3, ideal: 2, hard: [0, 1] },
  hard: { removeTarget: 56, min: 3, max: 4, ideal: 4, hard: [1, 2], attempts: 120 },
  expert: { removeTarget: 58, min: 4, max: 4, ideal: 4, hard: [3, 99], attempts: 150 },
  master: { removeTarget: 58, min: 5, max: 5, ideal: 5, hard: [5, 99], attempts: 300 },
  extreme: { removeTarget: 58, min: 6, max: 6, ideal: 6, hard: [5, 99], attempts: 300 },
  nightmare: { removeTarget: 58, min: 7, max: 7, ideal: 7, hard: [5, 99], attempts: 600 },
};

// The last cells always go quickly and few are left to choose from: not what makes a board tight.
const ENDGAME_CELLS = 12;
/**
 * The fewest cells a single fills at any moment of a singles-only solve, before its endgame: many
 * means there's something to find wherever the player looks. 0 when singles run dry first.
 */
export function tightestPoint(puzzle: Grid, variant: Variant = "classic"): number {
  const s = initState(puzzle, variant);
  let left = s.board.filter((v) => !v).length;
  let fewest = Infinity;
  for (; left > ENDGAME_CELLS; left--) {
    const cells = new Map<number, number>();
    for (const { placement: p } of [...findNakedSingleMove(s), ...findHiddenSingleMove(s)])
      cells.set(idx(p!.r, p!.c), p!.num);
    fewest = Math.min(fewest, cells.size);
    const [next] = cells;
    if (!next) return 0;
    place(s, ...next);
  }
  return fewest;
}

/**
 * Generate a puzzle matching the requested difficulty. Always returns a board
 * that is fully solvable by logic (never STUCK): the first attempt that fits the
 * target (its tier in [min, max], its count of hard moves in `hard`) wins;
 * otherwise the closest SOLVED board seen is returned (nearest tier, then nearest
 * amount), so difficulty degrades gracefully rather than ever shipping a
 * guess-only puzzle.
 */
export function generateGradedPuzzle(
  difficulty: string,
  rng: Rng = Math.random,
  maxAttempts?: number,
  variant: Variant = "classic",
): GradedPuzzle {
  const target: DifficultyTarget = (variant === "x" ? X_TARGETS : DIFFICULTY_TARGETS)[
    difficulty
  ] ?? { removeTarget: 42, min: 1, max: STUCK, ideal: 3 };
  const removeTarget = target.removeTarget;
  const [minHard, maxHard] = target.hard ?? [0, Infinity];
  const [minOpen, maxOpen] = target.open ?? [0, Infinity];
  maxAttempts ??= target.attempts ?? 60;

  let best: GradedPuzzle | null = null;
  let bestDist = Infinity;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const gp = generatePuzzle(removeTarget, rng, variant);
    const { grade, moves } = solveLogically(gp.puzzle, variant, Math.max(5, target.max) as Grade);
    const hard = moves.slice(3).reduce((n, m) => n + m, 0);
    const open = target.open && grade === 1 ? tightestPoint(gp.puzzle, variant) : minOpen;
    const off = Math.max(minHard - hard, hard - maxHard, minOpen - open, open - maxOpen, 0);
    const graded: GradedPuzzle = { ...gp, puzzle: cloneGrid(gp.puzzle), grade };
    if (grade >= target.min && grade <= target.max && off === 0) return graded;
    // Only solved boards (grade < STUCK) are eligible fallbacks.
    if (grade < STUCK) {
      const dist = Math.abs(grade - target.ideal) * 100 + off;
      if (dist < bestDist) {
        bestDist = dist;
        best = graded;
      }
    }
  }

  if (best) return best;

  // No solved board appeared (pathological for deep digs). Fall back to a
  // shallow dig, which is virtually always singles-solvable, and keep digging
  // until one grades as solvable so we never return a STUCK board.
  for (;;) {
    const gp = generatePuzzle(30, rng, variant);
    const grade = gradePuzzle(gp.puzzle, variant);
    if (grade < STUCK) return { ...gp, puzzle: cloneGrid(gp.puzzle), grade };
  }
}

/**
 * Every technique the logical solver needs to finish `puzzle`, easiest-first
 * (so a technique appears only if the easier ones ran dry before it), or null
 * when logic alone can't solve the board, or not without a technique past `maxTier`.
 */
export function techniquesRequired(
  puzzle: Grid,
  variant: Variant = "classic",
  maxTier: Grade = 7,
): Set<TechniqueId> | null {
  const board = cloneGrid(puzzle);
  const elims: DigitAt[] = [];
  const used = new Set<TechniqueId>();
  // 81 cells; eliminations add a handful of steps each, so this cap is never the limiter.
  for (let step = 0; step < 600; step++) {
    if (board.every((row) => row.every((v) => v !== 0))) return used;
    const move = nextHint(board, elims, variant);
    if (!move || move.tier > maxTier) return null;
    used.add(move.technique);
    if (move.placement) board[move.placement.r]![move.placement.c] = move.placement.num;
    else elims.push(...move.eliminations);
  }
  return null;
}

// findNextMove's dispatch order, easiest first (pointing and box-line share one finder).
// `satisfies` makes tsc fail when a TechniqueId is added without a rank here.
const SOLVER_RANK = {
  "naked-single": 0,
  "hidden-single": 1,
  pointing: 2,
  "box-line": 3,
  "naked-pair": 4,
  "hidden-pair": 5,
  "naked-triple": 6,
  "hidden-triple": 7,
  "x-wing": 8,
  "naked-quad": 9,
  "hidden-quad": 10,
  swordfish: 11,
  skyscraper: 12,
  "two-string-kite": 13,
  "finned-x-wing": 14,
  "unique-rectangle": 15,
  "xy-wing": 16,
  "w-wing": 17,
  "empty-rectangle": 18,
  jellyfish: 19,
  "finned-swordfish": 20,
  "xyz-wing": 21,
  "simple-coloring": 22,
  "bug-plus-one": 23,
  "xy-chain": 24,
  "unique-rectangle-2": 25,
  "unique-rectangle-4": 26,
  "hidden-rectangle": 27,
  "x-chain": 28,
  "finned-jellyfish": 29,
  "wxyz-wing": 30,
  "als-xz": 31,
  "sue-de-coq": 32,
  aic: 33,
  "als-xy-wing": 34,
  "cell-forcing": 35,
  "unit-forcing": 36,
} satisfies Record<TechniqueId, number>;

/** Past tier 5: the techniques of advancedFinders.ts, for Extreme and Nightmare boards. */
export const isAdvanced = (id: TechniqueId) => SOLVER_RANK[id] >= SOLVER_RANK["unique-rectangle-2"];

/**
 * The distinct techniques `puzzle`'s givens need, hardest first, for the win screen. Singles are
 * left out unless nothing harder was needed; empty when logic alone can't finish the board.
 */
export function neededTechniques(puzzle: Grid, variant: Variant = "classic"): TechniqueId[] {
  const used = techniquesRequired(puzzle, variant);
  if (!used) return [];
  const all = [...used].toSorted((a, b) => SOLVER_RANK[b] - SOLVER_RANK[a]);
  const hard = all.filter((id) => id !== "naked-single" && id !== "hidden-single");
  return hard.length ? hard : all;
}

/**
 * The technique a game names at its start ("This board hides: X-Wing"): the hardest the board's
 * solve needs, so the win screen's first chip. SOLVER_RANK runs in tier order, so the highest tier
 * wins and a tie goes to the later finder (the rarer one). Null when singles are enough, or logic
 * alone can't finish the board.
 */
export function featuredTechnique(puzzle: Grid, variant: Variant = "classic"): TechniqueId | null {
  const [hardest] = neededTechniques(puzzle, variant);
  return hardest && hardest !== "naked-single" && hardest !== "hidden-single" ? hardest : null;
}
