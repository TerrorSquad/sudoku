// The techniques past the grader's tier 5: rectangles, chains and almost locked sets (tier 6),
// then ALS-XY-Wing and forcing chains (tier 7). The grader runs them only when nothing easier is on
// the board, so they never change a board it could already solve, nor crowd a hint list. Each move
// carries its proof (`chains`, `sets`), which the drawing, the narration and the audit all read.
// Every finder yields its shortest move first.

import {
  ALL_UNITS,
  BOXES,
  COLS,
  ROWS,
  bit,
  combos,
  maskDigits,
  popcount,
  rc,
  sees,
  type CellRC,
  type DigitAt,
  type SolveMove,
  type SolveState,
} from "./sudokuGrader";

const has = (s: SolveState, i: number, v: number) => s.board[i] === 0 && !!(s.cands[i]! & bit(v));
const at = (i: number, num: number): DigitAt => ({ ...rc(i), num });
const uniq = (cells: number[]): CellRC[] => [...new Set(cells)].map(rc);
const maskOf = (s: SolveState, cells: number[]) => cells.reduce((m, i) => m | s.cands[i]!, 0);

// --- Unique Rectangle types 2 and 4, Hidden Rectangle ---
// Four corners on two rows, two columns and two boxes that all could be {x, y}. They can't end up
// being only x and y: the two would swap freely, a second solution.
interface Rect {
  /** The corners going round, so q[k + 2] is opposite q[k]. */
  q: number[];
  x: number;
  y: number;
}
function* rectangles(s: SolveState): Generator<Rect> {
  if (s.x) return; // a diagonal can forbid the swap
  for (const [r1, r2] of combos([0, 1, 2, 3, 4, 5, 6, 7, 8], 2) as Iterable<[number, number]>)
    for (const [c1, c2] of combos([0, 1, 2, 3, 4, 5, 6, 7, 8], 2) as Iterable<[number, number]>) {
      const sameBand = Math.floor(r1 / 3) === Math.floor(r2 / 3);
      if (sameBand === (Math.floor(c1 / 3) === Math.floor(c2 / 3))) continue;
      const q = [r1 * 9 + c1, r1 * 9 + c2, r2 * 9 + c2, r2 * 9 + c1];
      if (q.some((i) => s.board[i] !== 0)) continue;
      const shared = q.reduce((m, i) => m & s.cands[i]!, 0x1ff);
      for (const [x, y] of combos(maskDigits(shared), 2) as Iterable<[number, number]>)
        yield { q, x, y };
    }
}
/** a and b are v's only two spots in a unit they share. */
const linked = (s: SolveState, a: number, b: number, v: number) =>
  ALL_UNITS.some(
    (u) => u.includes(a) && u.includes(b) && u.every((i) => i === a || i === b || !has(s, i, v)),
  );

// Type 2: two corners are {x, y}, the other two {x, y, z} with the same z: one of them is z.
export function* findUniqueRectangle2Move(s: SolveState): Generator<SolveMove> {
  for (const { q, x, y } of rectangles(s)) {
    const pair = bit(x) | bit(y);
    const plain = q.filter((i) => s.cands[i] === pair);
    const [a, b] = q.filter((i) => s.cands[i] !== pair);
    if (plain.length !== 2 || !sees(s, a!, b!) || s.cands[a!] !== s.cands[b!]) continue;
    const extra = maskDigits(s.cands[a!]! & ~pair);
    if (extra.length !== 1) continue;
    const z = extra[0]!;
    const elims = s.peers[a!]!.filter((i) => i !== b && has(s, i, z) && sees(s, i, b!));
    if (elims.length)
      yield {
        technique: "unique-rectangle-2",
        tier: 6,
        eliminations: elims.map((i) => at(i, z)),
        triggers: [...plain, a!, b!].map(rc),
        digits: [x, y],
      };
  }
}

// Type 4: two corners are {x, y}, and between the other two one must be u (its only spots in a unit).
// If either were v, the other would be u and all four would swap, so neither is v.
export function* findUniqueRectangle4Move(s: SolveState): Generator<SolveMove> {
  for (const { q, x, y } of rectangles(s)) {
    const pair = bit(x) | bit(y);
    const plain = q.filter((i) => s.cands[i] === pair);
    const [a, b] = q.filter((i) => s.cands[i] !== pair);
    if (plain.length !== 2 || !sees(s, a!, b!)) continue;
    for (const [u, v] of [
      [x, y],
      [y, x],
    ] as const)
      if (linked(s, a!, b!, u))
        yield {
          technique: "unique-rectangle-4",
          tier: 6,
          eliminations: [at(a!, v), at(b!, v)],
          triggers: [...plain, a!, b!].map(rc),
          digits: [x, y],
        };
  }
}

// Hidden: one corner is {x, y}, and from the corner opposite u has only its two neighbours to go to
// in its row and its column. Were that corner v, both neighbours would be u and the first corner v.
export function* findHiddenRectangleMove(s: SolveState): Generator<SolveMove> {
  for (const { q, x, y } of rectangles(s))
    for (const [k, corner] of q.entries()) {
      if (s.cands[corner] !== (bit(x) | bit(y))) continue;
      const [n1, far, n2] = [q[(k + 1) % 4]!, q[(k + 2) % 4]!, q[(k + 3) % 4]!];
      const inLine = (a: number, b: number, v: number) =>
        [...ROWS, ...COLS].some(
          (l) =>
            l.includes(a) && l.includes(b) && l.every((i) => i === a || i === b || !has(s, i, v)),
        );
      for (const [u, v] of [
        [x, y],
        [y, x],
      ] as const)
        if (inLine(far, n1, u) && inLine(far, n2, u))
          yield {
            technique: "hidden-rectangle",
            tier: 6,
            eliminations: [at(far, v)],
            triggers: [corner, n1, far, n2].map(rc),
            digits: [x, y],
          };
    }
}

// --- Chains ---
// A pencil mark is a node, (cell, digit). A strong link: if one mark is false the other is true (a
// cell's only two marks, a digit's only two spots in a unit). A weak link: they can't both be true
// (one cell, or one digit in cells that see each other).
const node = (i: number, v: number) => i * 9 + v - 1;
const cellOf = (n: number) => Math.floor(n / 9);
const digitOf = (n: number) => (n % 9) + 1;
const markAt = (n: number) => at(cellOf(n), digitOf(n));

interface Links {
  strong: number[][];
  weak: number[][];
}
function linksOf(s: SolveState, only?: number): Links {
  const strong: number[][] = Array.from({ length: 729 }, () => []);
  const weak: number[][] = Array.from({ length: 729 }, () => []);
  for (let i = 0; i < 81; i++) {
    if (s.board[i] !== 0) continue;
    const marks = maskDigits(s.cands[i]!);
    for (const v of marks) {
      if (only && v !== only) continue;
      const n = node(i, v);
      if (!only)
        for (const w of marks) {
          if (w === v) continue;
          weak[n]!.push(node(i, w));
          if (marks.length === 2) strong[n]!.push(node(i, w));
        }
      for (const p of s.peers[i]!) if (has(s, p, v)) weak[n]!.push(node(p, v));
    }
  }
  for (const unit of s.units)
    for (let v = 1; v <= 9; v++) {
      if (only && v !== only) continue;
      const spots = unit.filter((i) => has(s, i, v));
      if (spots.length !== 2) continue;
      const [a, b] = spots.map((i) => node(i, v)) as [number, number];
      if (strong[a]!.includes(b)) continue;
      strong[a]!.push(b);
      strong[b]!.push(a);
    }
  return { strong, weak };
}

/**
 * Everything that follows, link by link, from one mark being true (`on`) or false: breadth-first, so
 * `path` is the shortest way to each. `via[0]` holds marks made false, `via[1]` marks made true.
 */
function follow({ strong, weak }: Links, start: number, on: boolean) {
  const via = [new Int16Array(729).fill(-1), new Int16Array(729).fill(-1)] as const;
  const steps = [new Int16Array(729).fill(-1), new Int16Array(729).fill(-1)] as const;
  // The start stands for itself both ways, so no path runs back through it.
  steps[0][start] = steps[1][start] = 0;
  let edge = [start];
  let from: 0 | 1 = on ? 1 : 0;
  for (let n = 1; edge.length; n++) {
    const to = from ? 0 : 1;
    const next: number[] = [];
    for (const a of edge)
      for (const b of (from ? weak : strong)[a]!) {
        if (steps[to][b]! >= 0) continue;
        steps[to][b] = n;
        via[to][b] = a;
        next.push(b);
      }
    edge = next;
    from = to;
  }
  const path = (end: number, truth: 0 | 1): DigitAt[] => {
    const out = [end];
    for (let n = end, k = truth; n !== start; k = k ? 0 : 1) out.push((n = via[k][n]!));
    return out.toReversed().map(markAt);
  };
  return { steps, path };
}

// X-Chain (one digit) and AIC (any): if the first mark is false, the last is true, so one of the two
// ends is true and a mark that can't go with either end is out.
function* chains(s: SolveState, technique: "x-chain" | "aic"): Generator<SolveMove> {
  const found: { steps: number; end: number; elims: number[]; path: () => DigitAt[] }[] = [];
  for (const only of technique === "x-chain" ? [1, 2, 3, 4, 5, 6, 7, 8, 9] : [undefined]) {
    const links = linksOf(s, only);
    for (let start = 0; start < 729; start++) {
      if (!links.strong[start]!.length) continue;
      const { steps, path } = follow(links, start, false);
      const clash = new Set(links.weak[start]);
      // A chain reads the same from both ends: keep one.
      for (let end = start + 1; end < 729; end++) {
        if (steps[1][end]! < 3) continue;
        const elims = links.weak[end]!.filter((n) => clash.has(n));
        if (elims.length)
          found.push({ steps: steps[1][end]!, end, elims, path: () => path(end, 1) });
      }
    }
  }
  for (const { elims, path } of found.toSorted((a, b) => a.steps - b.steps)) {
    const chain = path();
    yield {
      technique,
      tier: 6,
      eliminations: elims.map(markAt),
      triggers: uniq(chain.map((m) => m.r * 9 + m.c)),
      digits: [...new Set(chain.map((m) => m.num))],
      chains: [chain],
    };
  }
}
export const findXChainMove = (s: SolveState) => chains(s, "x-chain");
export const findAicMove = (s: SolveState) => chains(s, "aic");

// Forcing chains: one of a cell's marks (or of a digit's spots in a unit) is true, and a chain from
// each of them makes the same mark false.
function* forcing(s: SolveState, technique: "cell-forcing" | "unit-forcing") {
  const links = linksOf(s);
  const known = new Map<number, ReturnType<typeof follow>>();
  const from = (n: number) => {
    if (!known.has(n)) known.set(n, follow(links, n, true));
    return known.get(n)!;
  };
  const cases: number[][] = [];
  if (technique === "cell-forcing") {
    for (let i = 0; i < 81; i++)
      if (s.board[i] === 0) cases.push(maskDigits(s.cands[i]!).map((v) => node(i, v)));
  } else
    for (const unit of s.units)
      for (let v = 1; v <= 9; v++)
        cases.push(unit.filter((i) => has(s, i, v)).map((i) => node(i, v)));
  const found: { steps: number; starts: number[]; end: number }[] = [];
  for (const starts of cases) {
    if (starts.length < 3) continue; // two is an AIC
    const ways = starts.map((n) => from(n).steps[0]);
    for (let end = 0; end < 729; end++) {
      if (starts.includes(end) || ways.some((w) => w[end]! < 0)) continue;
      found.push({ steps: ways.reduce((sum, w) => sum + w[end]!, 0), starts, end });
    }
  }
  for (const { starts, end } of found.toSorted((a, b) => a.steps - b.steps)) {
    const paths = starts.map((n) => from(n).path(end, 0));
    // The cells the chains run through; the mark they all rule out isn't one of them.
    const through = paths.flatMap((p) => p.slice(0, -1));
    yield {
      technique,
      tier: 7,
      eliminations: [markAt(end)],
      triggers: uniq(through.map((m) => m.r * 9 + m.c)),
      digits: [...new Set(starts.map(digitOf))],
      chains: paths,
    } satisfies SolveMove;
  }
}
export const findCellForcingMove = (s: SolveState) => forcing(s, "cell-forcing");
export const findUnitForcingMove = (s: SolveState) => forcing(s, "unit-forcing");

// --- Almost locked sets ---
// n cells of one unit with n + 1 digits between them: take one digit away and the rest are locked in.
interface Als {
  cells: number[];
  mask: number;
  /** Per digit, as 81 bits in three words from v * 3: its spots here, and the cells that see all of them. */
  spots: Int32Array;
  seen: Int32Array;
}
// Every pair of sets is compared (hundreds of thousands), so cells are bits there.
const setBit = (words: Int32Array, from: number, i: number) => {
  words[from + Math.floor(i / 27)]! |= 1 << (i % 27);
};
const peerBits = new WeakMap<number[][], Int32Array[]>();
function peerBitsOf(s: SolveState): Int32Array[] {
  let bits = peerBits.get(s.peers);
  if (!bits) {
    bits = s.peers.map((peers) => {
      const words = new Int32Array(3);
      for (const p of peers) setBit(words, 0, p);
      return words;
    });
    peerBits.set(s.peers, bits);
  }
  return bits;
}
function alsOf(s: SolveState, cells: number[], mask: number): Als {
  const peers = peerBitsOf(s);
  const spots = new Int32Array(30);
  const seen = new Int32Array(30).fill((1 << 27) - 1);
  for (const i of cells)
    for (const v of maskDigits(s.cands[i]!)) {
      setBit(spots, v * 3, i);
      for (let k = 0; k < 3; k++) seen[v * 3 + k]! &= peers[i]![k]!;
    }
  return { cells, mask, spots, seen };
}
function almostLockedSets(s: SolveState, max: number): Als[] {
  const out = new Map<string, Als>();
  for (const unit of s.units) {
    const open = unit.filter((i) => s.board[i] === 0);
    for (let k = 1; k <= Math.min(max, open.length - 1); k++)
      for (const cells of combos(open, k)) {
        const mask = maskOf(s, cells);
        if (popcount(mask) !== k + 1) continue;
        const sorted = cells.toSorted((a, b) => a - b);
        if (!out.has(sorted.join())) out.set(sorted.join(), alsOf(s, sorted, mask));
      }
  }
  return [...out.values()];
}
const spotsOf = (s: SolveState, a: Als, v: number) => a.cells.filter((i) => has(s, i, v));
/** Digits the two sets share that can be in only one of them: all their spots see each other. */
const restricted = (a: Als, b: Als) =>
  maskDigits(a.mask & b.mask).filter((v) => {
    for (let k = v * 3; k < v * 3 + 3; k++) if (b.spots[k]! & ~a.seen[k]!) return false;
    return true;
  });
/** Every mark on the board, per digit, as an Als has its spots. */
const marksOf = (s: SolveState) => alsOf(s, [...s.board.keys()], 0).spots;
/** Whether some mark of v sees every v in both: the quick test before `seeingBoth`. */
const anySeesBoth = (marks: Int32Array, v: number, a: Als, b: Als) => {
  for (let k = v * 3; k < v * 3 + 3; k++) if (marks[k]! & a.seen[k]! & b.seen[k]!) return true;
  return false;
};
const apart = (a: Als, b: Als) => !a.cells.some((i) => b.cells.includes(i));
/** Marks of v outside the sets that see every v in both ends. */
const seeingBoth = (s: SolveState, v: number, a: Als, b: Als, not: number[] = []) => {
  const spots = [...spotsOf(s, a, v), ...spotsOf(s, b, v)];
  const skip = new Set([...a.cells, ...b.cells, ...not]);
  return s.peers[spots[0]!]!.filter(
    (i) => has(s, i, v) && !skip.has(i) && spots.every((j) => sees(s, i, j)),
  );
};

// ALS-XZ: two sets that can't both hold x, so one of them is locked without it and holds its z: a
// cell that sees every z in both loses z. Four cells with four digits make it a WXYZ-Wing.
function* alsPairs(s: SolveState, wing: boolean): Generator<SolveMove> {
  const sets = almostLockedSets(s, wing ? 3 : 5);
  const marks = marksOf(s);
  const found: SolveMove[] = [];
  for (const [i, a] of sets.entries())
    for (let j = i + 1; j < sets.length; j++) {
      const b = sets[j]!;
      const size = a.cells.length + b.cells.length;
      // Three cells are an XY- or XYZ-Wing.
      if (size < 4 || (size === 4 && popcount(a.mask | b.mask) === 4) !== wing) continue;
      if (popcount(a.mask & b.mask) < 2 || !apart(a, b)) continue;
      for (const x of restricted(a, b))
        for (const z of maskDigits(a.mask & b.mask & ~bit(x))) {
          if (!anySeesBoth(marks, z, a, b)) continue;
          const elims = seeingBoth(s, z, a, b);
          if (elims.length)
            found.push({
              technique: wing ? "wxyz-wing" : "als-xz",
              tier: 6,
              eliminations: elims.map((e) => at(e, z)),
              triggers: [...a.cells, ...b.cells].map(rc),
              digits: [z, x],
              sets: [a.cells.map(rc), b.cells.map(rc)],
            });
        }
    }
  yield* found.toSorted((m, n) => m.triggers.length - n.triggers.length);
}
export const findWxyzWingMove = (s: SolveState) => alsPairs(s, true);
export const findAlsXzMove = (s: SolveState) => alsPairs(s, false);

// ALS-XY-Wing: a middle set that shares x with one set and y with another, neither fitting in both.
// The middle can go without only one of the two, so one outer set gives its digit up and holds z.
export function* findAlsXyWingMove(s: SolveState): Generator<SolveMove> {
  const sets = almostLockedSets(s, 4);
  const marks = marksOf(s);
  const near: { to: number; x: number }[][] = sets.map(() => []);
  for (const [i, a] of sets.entries())
    for (let j = i + 1; j < sets.length; j++) {
      if (!(a.mask & sets[j]!.mask) || !apart(a, sets[j]!)) continue;
      for (const x of restricted(a, sets[j]!)) {
        near[i]!.push({ to: j, x });
        near[j]!.push({ to: i, x });
      }
    }
  const found: { size: number; move: SolveMove }[] = [];
  let least = Infinity;
  for (const [m, middle] of sets.entries())
    for (const { to: i, x } of near[m]!)
      for (const { to: j, x: y } of near[m]!) {
        if (j <= i || x === y) continue;
        const [a, b] = [sets[i]!, sets[j]!];
        const size = middle.cells.length + a.cells.length + b.cells.length;
        // ponytail: only the smallest wings: there can be thousands, and one is enough for a hint.
        if (size > least || !apart(a, b)) continue;
        for (const z of maskDigits(a.mask & b.mask & ~bit(x) & ~bit(y))) {
          if (!anySeesBoth(marks, z, a, b)) continue;
          const elims = seeingBoth(s, z, a, b, middle.cells);
          if (!elims.length) continue;
          least = size;
          found.push({
            size,
            move: {
              technique: "als-xy-wing",
              tier: 7,
              eliminations: elims.map((e) => at(e, z)),
              triggers: [...a.cells, ...b.cells, ...middle.cells].map(rc),
              digits: [z, x, y],
              sets: [a, b, middle].map((t) => t.cells.map(rc)),
            },
          });
        }
      }
  for (const { size, move } of found) if (size === least) yield move;
}

// --- Sue de Coq ---
// Cells where a line meets a box, plus some of the rest of the line and some of the rest of the box:
// as many digits as cells, the line's and the box's having none in common. Every digit then goes
// exactly once: the line's leave the rest of the line, the box's the rest of the box, and the
// others, which can only be where the two meet, leave both.
export function* findSueDeCoqMove(s: SolveState): Generator<SolveMove> {
  for (const line of [...ROWS, ...COLS])
    for (const box of BOXES) {
      const open = (cells: number[]) => cells.filter((i) => s.board[i] === 0);
      const meet = open(line.filter((i) => box.includes(i)));
      if (meet.length < 2) continue;
      const onLine = open(line.filter((i) => !box.includes(i)));
      const inBox = open(box.filter((i) => !line.includes(i)));
      const parts = (cells: number[]) =>
        [1, 2, 3].flatMap((k) => [...combos(cells, k)]).map((c) => ({ c, mask: maskOf(s, c) }));
      const lines = parts(onLine);
      const boxes = parts(inBox);
      for (const k of [2, 3])
        for (const mid of combos(meet, k)) {
          const m = maskOf(s, mid);
          if (popcount(m) < k + 2) continue;
          for (const l of lines)
            for (const b of boxes) {
              const all = m | l.mask | b.mask;
              if (l.mask & b.mask || popcount(all) !== k + l.c.length + b.c.length) continue;
              const gone = (cells: number[], used: number[], mask: number) =>
                cells
                  .filter((i) => !used.includes(i))
                  .flatMap((i) => maskDigits(s.cands[i]! & mask).map((v) => at(i, v)));
              const eliminations = [
                ...gone(onLine, l.c, l.mask | (m & ~b.mask)),
                ...gone(inBox, b.c, b.mask | (m & ~l.mask)),
                ...gone(meet, mid, all),
              ];
              if (eliminations.length)
                yield {
                  technique: "sue-de-coq",
                  tier: 6,
                  eliminations,
                  triggers: [...mid, ...l.c, ...b.c].map(rc),
                  digits: maskDigits(all),
                  sets: [mid, l.c, b.c].map((c) => c.map(rc)),
                };
            }
        }
    }
}
