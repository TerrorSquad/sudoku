import { describe, expect, it } from "vitest";

import type { Grid, Variant } from "../types/sudoku";

import { generatePuzzle, getGridCandidates, makeRng } from "../utils/sudokuCore";
import {
  allMoves,
  movesNow,
  nextHint,
  type DigitAt,
  type SolveMove,
  type TechniqueId,
} from "../utils/sudokuGrader";

// Plays generated games hint by hint and checks every move the solver sees on the way: that it is
// true (against the solution) and possible (on marks still there), and that none is missing, against
// a second search written here from each technique's definition, as plainly as possible and sharing
// no code with the finders. The techniques past tier 5 have their proof checked instead. `AUDIT_GAMES=2000 pnpm test solverAudit` for a long run.
// Seeds 2, 11 and 27 each held a move the finders once missed (a colouring trap on another chain's
// cell, an XY-Chain, a Unique Rectangle whose fourth corner has two marks).
const LONG = Number(process.env.AUDIT_GAMES ?? 0);
const SEEDS = LONG ? Array.from({ length: LONG }, (_, i) => i + 1) : [1, 2, 3, 4, 5, 11, 13, 27];

const CELLS = Array.from({ length: 81 }, (_, i) => i);
const NINE = [0, 1, 2, 3, 4, 5, 6, 7, 8];
const DIGITS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const row = (i: number) => Math.floor(i / 9);
const col = (i: number) => i % 9;
const box = (i: number) => Math.floor(row(i) / 3) * 3 + Math.floor(col(i) / 3);

function choose<T>(items: T[], k: number): T[][] {
  if (k === 0) return [[]];
  return items.flatMap((x, i) => choose(items.slice(i + 1), k - 1).map((rest) => [x, ...rest]));
}

/** Per technique, what each of its moves does: the marks it removes, or the digit it places. */
type Found = Map<TechniqueId, Set<string>>;
const mark = (i: number, d: number) => `r${row(i) + 1}c${col(i) + 1}=${d}`;

function bruteForce(marks: number[][], variant: Variant): Found {
  const found: Found = new Map();
  const add = (id: TechniqueId, changes: string[]) => {
    if (!changes.length) return;
    if (!found.has(id)) found.set(id, new Set());
    found.get(id)!.add([...new Set(changes)].toSorted().join(" "));
  };
  const rows = NINE.map((u) => CELLS.filter((i) => row(i) === u));
  const cols = NINE.map((u) => CELLS.filter((i) => col(i) === u));
  const boxes = NINE.map((u) => CELLS.filter((i) => box(i) === u));
  const diags =
    variant === "x"
      ? [CELLS.filter((i) => row(i) === col(i)), CELLS.filter((i) => row(i) + col(i) === 8)]
      : [];
  const units = [...rows, ...cols, ...boxes, ...diags];
  const peers = CELLS.map(
    (i) => new Set(units.filter((u) => u.includes(i)).flatMap((u) => u.filter((j) => j !== i))),
  );
  const sees = (a: number, b: number) => peers[a]!.has(b);
  const has = (i: number, d: number) => marks[i]!.includes(d);
  const spots = (unit: number[], d: number) => unit.filter((i) => has(i, d));
  // The cells off the pattern that hold d and see all of `ends`.
  const hit = (d: number, ends: number[], not: number[] = []) =>
    CELLS.filter((i) => has(i, d) && !not.includes(i) && ends.every((e) => sees(i, e))).map((i) =>
      mark(i, d),
    );
  const twos = CELLS.filter((i) => marks[i]!.length === 2);

  for (const i of CELLS) if (marks[i]!.length === 1) add("naked-single", [mark(i, marks[i]![0]!)]);
  for (const unit of units) {
    for (const d of DIGITS) {
      const s = spots(unit, d);
      if (s.length === 1) add("hidden-single", [mark(s[0]!, d)]);
    }
    for (const [k, size] of [
      [2, "pair"],
      [3, "triple"],
      [4, "quad"],
    ] as const) {
      const open = unit.filter((i) => marks[i]!.length >= 2 && marks[i]!.length <= k);
      for (const cells of choose(open, k)) {
        const ds = new Set(cells.flatMap((i) => marks[i]!));
        if (ds.size === k)
          add(
            `naked-${size}`,
            unit
              .filter((i) => !cells.includes(i))
              .flatMap((i) => marks[i]!.filter((d) => ds.has(d)).map((d) => mark(i, d))),
          );
      }
      for (const ds of choose(
        DIGITS.filter((d) => spots(unit, d).length),
        k,
      )) {
        const cells = unit.filter((i) => ds.some((d) => has(i, d)));
        if (cells.length === k)
          add(
            `hidden-${size}`,
            cells.flatMap((i) => marks[i]!.filter((d) => !ds.includes(d)).map((d) => mark(i, d))),
          );
      }
    }
  }

  for (const d of DIGITS) {
    for (const b of boxes)
      for (const line of [...rows, ...cols, ...diags])
        for (const [id, from, to] of [
          ["pointing", b, line],
          ["box-line", line, b],
        ] as const) {
          const s = spots(from, d);
          if (s.length < 2 || !s.every((i) => to.includes(i))) continue;
          add(
            id,
            spots(to, d)
              .filter((i) => !s.includes(i))
              .map((i) => mark(i, d)),
          );
        }

    for (const [bases, covers] of [
      [rows, cols],
      [cols, rows],
    ] as const) {
      const open = bases.filter((u) => spots(u, d).length >= 2);
      for (const [k, plain, finned] of [
        [2, "x-wing", "finned-x-wing"],
        [3, "swordfish", "finned-swordfish"],
        [4, "jellyfish", null],
      ] as const)
        for (const base of choose(open, k)) {
          const body = base.flatMap((u) => spots(u, d));
          const touched = covers.filter((u) => u.some((i) => body.includes(i)));
          if (touched.length < k || touched.length > k + 3) continue;
          for (const cover of choose(touched, k)) {
            const fins = body.filter((i) => !cover.some((u) => u.includes(i)));
            const off = cover.flatMap((u) => spots(u, d)).filter((i) => !body.includes(i));
            if (!fins.length)
              add(
                plain,
                off.map((i) => mark(i, d)),
              );
            else if (
              finned &&
              fins.every((i) => box(i) === box(fins[0]!)) &&
              base.every((u) => spots(u, d).some((i) => !fins.includes(i)))
            )
              add(
                finned,
                off.filter((i) => box(i) === box(fins[0]!)).map((i) => mark(i, d)),
              );
          }
        }
    }

    // Strong links, each way round.
    const linksIn = (us: number[][]) =>
      us
        .map((u) => spots(u, d))
        .filter((s) => s.length === 2)
        .flatMap(([a, b]) => [[a!, b!] as const, [b!, a!] as const]);
    const inRows = linksIn(rows);
    const inCols = linksIn(cols);
    for (const [links, across, along] of [
      [inRows, col, row],
      [inCols, row, col],
    ] as const)
      for (const [n1, f1] of links)
        for (const [n2, f2] of links)
          if (along(n1) < along(n2) && across(n1) === across(n2) && across(f1) !== across(f2))
            add("skyscraper", hit(d, [f1, f2], [n1, n2]));
    for (const [n1, f1] of inRows)
      for (const [n2, f2] of inCols)
        if (
          new Set([n1, f1, n2, f2]).size === 4 &&
          box(n1) === box(n2) &&
          box(f1) !== box(n1) &&
          box(f2) !== box(n2)
        )
          add("two-string-kite", hit(d, [f1, f2], [n1, n2]));

    for (const b of boxes) {
      const s = spots(b, d);
      for (const hinge of b) {
        const r = row(hinge);
        const c = col(hinge);
        if (!s.every((i) => row(i) === r || col(i) === c)) continue;
        if (s.every((i) => row(i) === r) || s.every((i) => col(i) === c)) continue;
        const bx = box(hinge);
        for (const [near, far] of inCols)
          if (row(near) === r && box(near) !== bx && Math.floor(row(far) / 3) !== Math.floor(r / 3))
            if (has(row(far) * 9 + c, d)) add("empty-rectangle", [mark(row(far) * 9 + c, d)]);
        for (const [near, far] of inRows)
          if (col(near) === c && box(near) !== bx && Math.floor(col(far) / 3) !== Math.floor(c / 3))
            if (has(r * 9 + col(far), d)) add("empty-rectangle", [mark(r * 9 + col(far), d)]);
      }
    }

    const links = [...inRows, ...inCols, ...linksIn(boxes)];
    const colour = new Map<number, boolean>();
    for (const [start] of links) {
      if (colour.has(start)) continue;
      const chain = new Map([[start, true]]);
      for (let size = 0; size !== chain.size;) {
        size = chain.size;
        for (const [a, b] of links) if (chain.has(a) && !chain.has(b)) chain.set(b, !chain.get(a));
      }
      for (const [i, c] of chain) colour.set(i, c);
      if (chain.size < 4) continue;
      const sides = [true, false].map((c) => [...chain.keys()].filter((i) => chain.get(i) === c));
      const clash = sides.find((s) => s.some((a) => s.some((b) => sees(a, b))));
      add(
        "simple-coloring",
        (
          clash ??
          CELLS.filter(
            (i) => has(i, d) && !chain.has(i) && sides.every((s) => s.some((a) => sees(i, a))),
          )
        ).map((i) => mark(i, d)),
      );
    }
  }

  for (const pivot of CELLS) {
    const size = marks[pivot]!.length;
    if (size !== 2 && size !== 3) continue;
    for (const [a, b] of choose(
      twos.filter((i) => sees(i, pivot)),
      2,
    ) as [number, number][]) {
      const all = new Set([pivot, a, b].flatMap((i) => marks[i]!));
      const z = marks[a]!.filter((d) => has(b, d));
      if (all.size !== 3 || z.length !== 1) continue;
      if (size === 2 && !has(pivot, z[0]!)) add("xy-wing", hit(z[0]!, [a, b], [pivot]));
      if (size === 3) add("xyz-wing", hit(z[0]!, [pivot, a, b]));
    }
  }

  for (const [a, b] of choose(twos, 2) as [number, number][]) {
    if (sees(a, b) || marks[a]!.join() !== marks[b]!.join()) continue;
    for (const [x, y] of [marks[a]!, marks[a]!.toReversed()] as [number, number][])
      for (const unit of [...rows, ...cols, ...boxes]) {
        const s = spots(unit, x);
        if (s.length !== 2) continue;
        if ((sees(a, s[0]!) && sees(b, s[1]!)) || (sees(a, s[1]!) && sees(b, s[0]!)))
          add("w-wing", hit(y, [a, b]));
      }
  }

  if (variant === "classic") {
    for (const [r1, r2] of choose(NINE, 2) as [number, number][])
      for (const [c1, c2] of choose(NINE, 2) as [number, number][]) {
        const four = [r1 * 9 + c1, r1 * 9 + c2, r2 * 9 + c1, r2 * 9 + c2];
        if (new Set(four.map(box)).size !== 2) continue;
        for (const odd of four) {
          const rest = four.filter((i) => i !== odd);
          const pair = marks[rest[0]!]!;
          if (pair.length !== 2 || rest.some((i) => marks[i]!.join() !== pair.join())) continue;
          if (marks[odd]!.join() === pair.join()) continue; // no unique solution: can't happen
          add(
            "unique-rectangle",
            marks[odd]!.filter((d) => pair.includes(d)).map((d) => mark(odd, d)),
          );
        }
      }
    const open = CELLS.filter((i) => marks[i]!.length);
    const odd = open.filter((i) => marks[i]!.length !== 2);
    if (odd.length === 1 && marks[odd[0]!]!.length === 3)
      for (const d of marks[odd[0]!]!)
        if (
          units.every((u) =>
            DIGITS.every((v) => {
              const n = spots(u, v).filter((i) => i !== odd[0] || v !== d).length;
              return n === 0 || n === 2;
            }),
          )
        )
          add("bug-plus-one", [mark(odd[0]!, d)]);
  }

  // Every chain of up to 6 cells (the solver's go to 8, so this one may only be a part of its).
  const walk = (chain: number[], d: number, z: number) => {
    const last = chain.at(-1)!;
    if (d === z && chain.length >= 3) add("xy-chain", hit(z, [chain[0]!, last]));
    if (chain.length === 6) return;
    for (const i of twos)
      if (sees(last, i) && has(i, d) && !chain.includes(i))
        walk(
          [...chain, i],
          marks[i]!.find((n) => n !== d)!,
          z,
        );
  };
  for (const i of twos)
    for (const z of marks[i]!)
      walk(
        [i],
        marks[i]!.find((n) => n !== z)!,
        z,
      );
  return found;
}

/**
 * The techniques past tier 5 aren't searched for again: their proof is checked instead, from the
 * marks alone. Returns what's wrong with it, or null.
 */
const PROVEN = new Set<TechniqueId>([
  "unique-rectangle-2",
  "unique-rectangle-4",
  "hidden-rectangle",
  "x-chain",
  "finned-jellyfish",
  "wxyz-wing",
  "als-xz",
  "sue-de-coq",
  "aic",
  "als-xy-wing",
  "cell-forcing",
  "unit-forcing",
]);
function flaw(m: SolveMove, marks: number[][], variant: Variant): string | null {
  const units = [row, col, box].flatMap((f) => NINE.map((u) => CELLS.filter((i) => f(i) === u)));
  if (variant === "x")
    units.push(
      CELLS.filter((i) => row(i) === col(i)),
      CELLS.filter((i) => row(i) + col(i) === 8),
    );
  const sees = (a: number, b: number) =>
    a !== b && units.some((u) => u.includes(a) && u.includes(b));
  const spots = (u: number[], d: number) => u.filter((i) => marks[i]!.includes(d));
  type M = { i: number; d: number };
  const at = (e: DigitAt): M => ({ i: e.r * 9 + e.c, d: e.num });
  const weak = (a: M, b: M) => (a.i === b.i ? a.d !== b.d : a.d === b.d && sees(a.i, b.i));
  const strong = (a: M, b: M) =>
    a.i === b.i
      ? a.d !== b.d && marks[a.i]!.length === 2
      : a.d === b.d &&
        units.some((u) => u.includes(a.i) && u.includes(b.i) && spots(u, a.d).length === 2);
  const linked = (c: M[], strongFirst: boolean) =>
    c.every((x, k) => !k || ((k % 2 === 1) === strongFirst ? strong : weak)(c[k - 1]!, x));
  const gone = m.eliminations.map(at);
  const chains = (m.chains ?? []).map((c) => c.map(at));
  const sets = (m.sets ?? []).map((s) => s.map((p) => p.r * 9 + p.c));
  const digits = (s: number[]) => [...new Set(s.flatMap((i) => marks[i]!))];
  const together = (s: number[]) => units.some((u) => s.every((i) => u.includes(i)));

  // A filled cell has no marks, and would pass the checks below for want of any.
  if ([...m.triggers.map((p) => p.r * 9 + p.c), ...sets.flat()].some((i) => !marks[i]!.length))
    return "a filled cell";
  switch (m.technique) {
    case "x-chain":
    case "aic": {
      const c = chains[0]!;
      if (c.length % 2 || !linked(c, true)) return "a broken link";
      if (m.technique === "x-chain" && new Set(c.map((x) => x.d)).size > 1) return "two digits";
      return gone.every((e) => weak(e, c[0]!) && weak(e, c.at(-1)!)) ? null : "misses an end";
    }
    case "cell-forcing":
    case "unit-forcing": {
      const starts = chains.map((c) => c[0]!);
      const all =
        m.technique === "cell-forcing"
          ? starts.every((x) => x.i === starts[0]!.i) &&
            starts.length === marks[starts[0]!.i]!.length
          : starts.every((x) => x.d === starts[0]!.d) &&
            units.some(
              (u) =>
                spots(u, starts[0]!.d).length === starts.length &&
                starts.every((x) => u.includes(x.i)),
            );
      if (!all || new Set(starts.map((x) => `${x.i} ${x.d}`)).size !== starts.length)
        return "a case left out";
      return chains.every(
        (c) =>
          c.length % 2 === 0 &&
          linked(c, false) &&
          c.at(-1)!.i === gone[0]!.i &&
          c.at(-1)!.d === gone[0]!.d,
      )
        ? null
        : "a broken chain";
    }
    case "wxyz-wing":
    case "als-xz":
    case "als-xy-wing": {
      const cells = sets.flat();
      if (new Set(cells).size !== cells.length) return "overlapping sets";
      if (!sets.every((s) => together(s) && digits(s).length === s.length + 1)) return "not an ALS";
      const [z, x, y] = m.digits as [number, number, number];
      const [a, b, mid] = sets as [number[], number[], number[]];
      const notBoth = (p: number[], q: number[], d: number) =>
        spots(p, d).length > 0 &&
        spots(q, d).length > 0 &&
        spots(p, d).every((i) => spots(q, d).every((j) => sees(i, j)));
      if (mid ? x === y || !notBoth(a, mid, x) || !notBoth(b, mid, y) : !notBoth(a, b, x))
        return "the shared digit fits in both";
      if (z === x || z === y || !spots(a, z).length || !spots(b, z).length) return "no z";
      if (m.technique === "wxyz-wing" && (cells.length !== 4 || digits(cells).length !== 4))
        return "not four cells of four digits";
      return gone.every(
        (e) =>
          e.d === z &&
          !cells.includes(e.i) &&
          [...spots(a, z), ...spots(b, z)].every((i) => sees(i, e.i)),
      )
        ? null
        : "a removal misses a z";
    }
    case "sue-de-coq": {
      const cells = sets.flat();
      if (digits(cells).length !== cells.length) return "not locked";
      // No digit fits twice, so each goes once, and a cell that sees all its spots loses it.
      for (const d of digits(cells))
        if (spots(cells, d).some((i) => spots(cells, d).some((j) => i !== j && !sees(i, j))))
          return "a digit fits twice";
      return gone.every((e) => !cells.includes(e.i) && spots(cells, e.d).every((i) => sees(i, e.i)))
        ? null
        : "a removal misses a spot";
    }
    case "finned-jellyfish": {
      const d = m.digits[0]!;
      const body = m.triggers.map((p) => p.r * 9 + p.c);
      return [
        [row, col],
        [col, row],
      ].some(([base, across]) => {
        const lines = [...new Set(body.map(base!))];
        if (lines.length !== 4) return false;
        const all = CELLS.filter((i) => lines.includes(base!(i)) && marks[i]!.includes(d));
        if (all.length !== body.length) return false;
        return choose([...new Set(body.map(across!))], 4).some((cover) => {
          const fins = body.filter((i) => !cover.includes(across!(i)));
          return gone.every(
            (e) =>
              e.d === d &&
              cover.includes(across!(e.i)) &&
              !lines.includes(base!(e.i)) &&
              fins.every((f) => box(f) === box(e.i)),
          );
        });
      })
        ? null
        : "not a finned fish";
    }
    default: {
      // The rectangles: fill the four corners every way the marks and units allow. Each way that
      // uses a removed mark, or (type 2) no extra digit, leaves only the pair in all four.
      if (variant === "x") return "a rectangle in X-Sudoku";
      const q = m.triggers.map((p) => p.r * 9 + p.c);
      if (new Set(q).size !== 4 || new Set(q.map(row)).size !== 2 || new Set(q.map(col)).size !== 2)
        return "not a rectangle";
      if (new Set(q.map(box)).size !== 2) return "not in two boxes";
      const [x, y] = m.digits as [number, number];
      const deadly = (v: number[]) => v.every((d) => d === x || d === y);
      const fits = (v: number[]) =>
        q.every((a, j) => q.every((b, k) => j === k || !sees(a, b) || v[j] !== v[k])) &&
        // A digit whose only spots in a unit are corners is on one of them.
        [x, y].every((d) =>
          units.every((u) => {
            const s = spots(u, d);
            return (
              !s.length || !s.every((i) => q.includes(i)) || s.some((i) => v[q.indexOf(i)] === d)
            );
          }),
        );
      const ways = q
        .reduce<number[][]>((out, i) => out.flatMap((v) => marks[i]!.map((d) => [...v, d])), [[]])
        .filter(fits);
      if (m.technique === "unique-rectangle-2")
        return gone.every((e) =>
          ways.every(
            (v) => deadly(v) || v.some((d, k) => d === e.d && (q[k] === e.i || sees(q[k]!, e.i))),
          ),
        )
          ? null
          : "the extra digit isn't needed";
      return gone.every((e) => ways.every((v) => v[q.indexOf(e.i)] !== e.d || deadly(v)))
        ? null
        : "a way without the swap";
    }
  }
}

const changesOf = (m: SolveMove) =>
  (m.placement ? [m.placement] : m.eliminations)
    .map((e) => mark(e.r * 9 + e.c, e.num))
    .toSorted()
    .join(" ");

function audit(seed: number, variant: Variant, seen: Map<TechniqueId, number>) {
  const { puzzle, solution } = generatePuzzle(62, makeRng(seed), variant);
  const board: Grid = puzzle.map((r) => [...r]);
  const gone: DigitAt[] = [];
  const problems: string[] = [];
  for (let step = 0; step < 600; step++) {
    const hint = nextHint(board, gone, variant);
    // A run of singles changes little: every fourth is enough.
    if (hint?.tier === 1 && step % 4 !== 3) {
      const { r, c, num } = hint.placement!;
      if (solution[r]![c] !== num) problems.push(`${variant} seed ${seed}: wrong single`);
      board[r]![c] = num;
      continue;
    }
    const marks = getGridCandidates(board, variant).flatMap((cells, r) =>
      cells.map((ds, c) =>
        board[r]![c]
          ? []
          : ds.filter((d) => !gone.some((e) => e.r === r && e.c === c && e.num === d)),
      ),
    );
    const moves = allMoves(board, gone, variant);
    const say = (what: string) => problems.push(`${variant} seed ${seed} step ${step}: ${what}`);

    const found: Found = new Map();
    for (const m of moves) {
      seen.set(m.technique, (seen.get(m.technique) ?? 0) + 1);
      if (!found.has(m.technique)) found.set(m.technique, new Set());
      found.get(m.technique)!.add(changesOf(m));
      const wrong = PROVEN.has(m.technique) && flaw(m, marks, variant);
      if (wrong) say(`${m.technique}: ${wrong}`);
      const p = m.placement;
      if (p && solution[p.r]![p.c] !== p.num) say(`${m.technique} places a wrong digit`);
      for (const e of p ? [p] : m.eliminations) {
        if (!marks[e.r * 9 + e.c]!.includes(e.num)) say(`${m.technique} acts on a mark not there`);
        if (!p && solution[e.r]![e.c] === e.num) say(`${m.technique} removes the right digit`);
      }
    }
    const truth = bruteForce(marks, variant);
    for (const id of new Set([...found.keys(), ...truth.keys()])) {
      if (PROVEN.has(id)) continue;
      const got = found.get(id) ?? new Set<string>();
      const real = truth.get(id) ?? new Set<string>();
      for (const x of real) if (!got.has(x)) say(`${id} missed: ${x}`);
      if (id !== "xy-chain") for (const x of got) if (!real.has(x)) say(`${id} not one: ${x}`);
    }
    // What the game's panel lists: every technique there is, the next hint's first. The advanced
    // ones come from allMoves alone.
    const listed = hint && PROVEN.has(hint.technique) ? moves : movesNow(board, gone, variant);
    if (new Set(listed.map((m) => m.technique)).size !== found.size) say("the list is short");
    if (JSON.stringify(listed[0] ?? null) !== JSON.stringify(hint)) say("the hint isn't first");

    if (!hint) break;
    const p = hint.placement;
    if (p) board[p.r]![p.c] = p.num;
    else gone.push(...hint.eliminations);
  }
  return problems;
}

describe("every hint is possible, and none is missing", () => {
  it.each(["classic", "x"] as const)(
    "%s",
    (variant) => {
      const seen = new Map<TechniqueId, number>();
      const problems: string[] = [];
      for (const seed of SEEDS) problems.push(...audit(seed, variant, seen));
      if (LONG) console.log(variant, Object.fromEntries(seen), problems.length);
      expect(problems.slice(0, 20)).toEqual([]);
      expect(seen.size).toBeGreaterThan(15); // it did look at more than singles
    },
    Math.max(60_000, SEEDS.length * 6_000),
  );
});
