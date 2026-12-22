import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";

import type { Variant } from "../types/sudoku";

import en from "../../i18n/locales/en.json";
import { useSudokuEngine } from "../composables/useSudokuEngine";
import { getGridCandidates, generatePuzzle, makeRng } from "../utils/sudokuCore";
import {
  allMoves,
  availableTechniques,
  notesEliminations,
  patternCells,
  type SolveMove,
} from "../utils/sudokuGrader";

// Real copy: a missing key or an unfilled {placeholder} in a hint is a problem too.
const words = en as Record<string, string>;
const badCopy = new Set<string>();
vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string, params: Record<string, unknown> = {}) => {
      if (!(key in words)) badCopy.add(`no key ${key}`);
      const text = (words[key] ?? key).replace(/\{(\w+)\}/g, (_, p) =>
        params[p] === undefined ? `{${p}}` : String(params[p]),
      );
      if (/\{\w+\}|undefined|NaN/.test(text)) badCopy.add(`${key}: ${text}`);
      return text;
    },
  }),
}));

// Plays games through the engine the way people do (marks taken out in any order and only partly,
// guesses, wrong digits, undo, Fill notes, hints, peeks, turns) and checks the engine after each
// step. solverAudit covers the finders; this covers what the engine makes of them.
// `ENGINE_GAMES=1000 pnpm test engineAudit` for a long run; ENGINE_FROM moves the seeds.
// 50042: a mark justified only by the notes as they were before an older proof came back.
const LONG = Number(process.env.ENGINE_GAMES ?? 0);
const FROM = Number(process.env.ENGINE_FROM ?? 0);
const SEEDS = LONG ? Array.from({ length: LONG }, (_, i) => FROM + i + 1) : [1, 2, 50042];

function play(seed: number, variant: Variant, honest: boolean) {
  const rng = makeRng(seed * 7919);
  const pick = <T>(items: T[]): T => items[Math.floor(rng() * items.length)]!;
  const { puzzle, solution } = generatePuzzle(62 - (seed % 3) * 7, makeRng(seed), variant);
  const color = ref(false);
  const e = useSudokuEngine(color, ref(false), ref(variant));
  e.startNewGame("expert", { puzzle, solution });
  const problems: string[] = [];
  let step = 0;
  let last = "";
  const say = (what: string) =>
    problems.push(
      `${variant} ${honest ? "honest" : "wild"} seed ${seed} step ${step} (${last}): ${what}`,
    );

  const shows = (r: number, c: number, n: number) => {
    const notes = e.notesBoard.value[r]![c]!;
    return !notes.some(Boolean) || notes[n]!;
  };
  function checkMove(m: SolveMove, from: string) {
    if (m.placement) {
      const { r, c, num } = m.placement;
      if (solution[r]![c] !== num) say(`${from} ${m.technique} places a wrong digit`);
      if (e.currentBoard.value[r]![c]) say(`${from} ${m.technique} fills a filled cell`);
    } else if (!m.eliminations.length) say(`${from} ${m.technique} does nothing`);
    for (const x of m.eliminations) {
      if (solution[x.r]![x.c] === x.num) say(`${from} ${m.technique} removes the right digit`);
      if (!shows(x.r, x.c, x.num)) say(`${from} ${m.technique} removes a mark that's gone`);
      if (e.currentBoard.value[x.r]![x.c]) say(`${from} ${m.technique} removes from a filled cell`);
    }
  }
  function check() {
    if (e.findWrongEntry()) return;
    const before = JSON.stringify([e.currentBoard.value, e.notesBoard.value]);
    const peeks = e.peekMoves();
    for (const m of peeks) checkMove(m, "peek");
    const next = e.peekHint()?.move ?? null;
    if (JSON.stringify(next) !== JSON.stringify(peeks[0] ?? null))
      say("the hint isn't the first peek");
    // A hint may stand only on removals the player can see have been made.
    for (const x of e.appliedEliminations.value)
      if (!e.currentBoard.value[x.r]![x.c] && shows(x.r, x.c, x.num)) {
        say(`the hint stands on r${x.r + 1}c${x.c + 1}-${x.num}, still pencilled in`);
        break;
      }
    // The Daily review turns down a stored position with a removal from a filled cell.
    if (e.appliedEliminations.value.some((x) => e.currentBoard.value[x.r]![x.c]))
      say("the hint stands on a removal from a filled cell");
    if (JSON.stringify([e.currentBoard.value, e.notesBoard.value]) !== before)
      say("looking changed the board");
    // Every mark gone for a reason: all the notes show is there to open.
    if (honest) {
      const listed = availableTechniques(
        e.currentBoard.value,
        notesEliminations(e.currentBoard.value, e.notesBoard.value),
        variant,
      );
      const open = new Set(peeks.map((m) => m.technique));
      const shut = listed.filter((id) => !open.has(id));
      if (shut.length) say(`only names: ${shut.join(", ")}`);
    }
  }

  const empties = () =>
    e.currentBoard.value.flatMap((row, r) => row.flatMap((v, c) => (v ? [] : [{ r, c }])));
  function edit(change: () => void) {
    // What app.vue's handleInputNumber does around an entry.
    if (e.activeComplexHint.value) e.cancelComplexHint();
    e.resetHintChain();
    e.saveHistory();
    change();
  }
  const place = (r: number, c: number, n: number) =>
    edit(() => {
      e.currentBoard.value[r]![c] = n;
      e.clearRelationalNotes(r, c, n);
    });

  function byMarks() {
    const board = e.currentBoard.value;
    const moves = allMoves(board, notesEliminations(board, e.notesBoard.value), variant);
    if (!moves.length) return hint();
    const m = pick(moves);
    last = m.technique;
    if (m.placement) return place(m.placement.r, m.placement.c, m.placement.num);
    // Often only some of them.
    for (const x of m.eliminations)
      if (rng() < 0.7) edit(() => (e.notesBoard.value[x.r]![x.c]![x.num] = false));
  }
  function hint() {
    last = "hint";
    const m = e.peekHint()?.move;
    e.triggerComplexHint();
    if (!e.activeComplexHint.value) return;
    if (m) checkMove(m, "hint");
    if (rng() < 0.3) e.turn.value++;
    e.nextHintStep(() => {});
    e.nextHintStep(() => {});
    if (e.activeComplexHint.value) say("two steps didn't apply the hint");
  }
  function peek() {
    const peeks = e.peekMoves();
    if (!peeks.length || e.findWrongEntry()) return;
    const m = pick(peeks);
    last = `peek ${m.technique}`;
    e.peekMove(m);
    if (!e.lookUnit.value) return say("a peek doesn't say where to look");
    const cells = patternCells(m);
    if (rng() < 0.3) e.tapPeek({ r: Math.floor(rng() * 9), c: Math.floor(rng() * 9) });
    for (const p of cells) if (e.lookUnit.value) e.tapPeek(p);
    if (e.lookUnit.value && rng() < 0.5) return e.cancelComplexHint();
    while (e.activeComplexHint.value) e.nextHintStep(() => {});
  }
  function wild() {
    const at = empties();
    const roll = rng();
    const { r, c } = pick(at);
    const n = 1 + Math.floor(rng() * 9);
    if (roll < 0.35) {
      last = "note";
      edit(() => (e.notesBoard.value[r]![c]![n] = !e.notesBoard.value[r]![c]![n]));
    } else if (roll < 0.5) {
      last = "digit";
      edit(() => (e.currentBoard.value[r]![c] = n));
    } else if (roll < 0.6) {
      last = "erase";
      e.eraseCell({ r: Math.floor(rng() * 9), c: Math.floor(rng() * 9) });
    } else if (roll < 0.75) {
      last = "undo";
      const was = JSON.stringify([e.currentBoard.value, e.notesBoard.value]);
      const could = e.boardHistory.value.length > 0;
      e.undoMove();
      if (could && rng() < 0.5) {
        e.redoMove();
        if (JSON.stringify([e.currentBoard.value, e.notesBoard.value]) !== was)
          say("redo isn't undo's inverse");
      }
    } else if (roll < 0.8) {
      last = "history";
      e.jumpTo(Math.floor(rng() * 26));
    } else if (roll < 0.85) {
      last = "fill notes";
      e.autoFillNotes();
    } else color.value = !color.value;
  }

  e.autoFillNotes();
  check();
  for (step = 1; step < 400 && !e.checkWinCondition(); step++) {
    const roll = rng();
    if (!honest && roll < 0.4 && step < 150 && empties().length) wild();
    else if (e.findWrongEntry()) hint();
    else if (roll < 0.6) byMarks();
    else if (roll < 0.7) peek();
    else if (roll < 0.72) {
      last = "fill notes";
      e.autoFillNotes();
    } else hint();
    check();
    if (!e.peekHint() && !e.checkWinCondition()) break; // the solver is stuck too
    if (problems.length > 3) break;
  }
  for (let r = 0; r < 9; r++)
    for (let c = 0; c < 9; c++)
      if (puzzle[r]![c] && e.currentBoard.value[r]![c] !== puzzle[r]![c]) say("a given changed");
  if (e.checkWinCondition() && getGridCandidates(e.currentBoard.value, variant).flat(2).length)
    say("a won board has room left");
  return { problems, won: e.checkWinCondition() };
}

describe("the engine keeps its word however the game is played", () => {
  for (const variant of ["classic", "x"] as const)
    for (const honest of [true, false])
      it(
        `${variant}, ${honest ? "marks only taken out for a reason" : "anything goes"}`,
        () => {
          const games = SEEDS.map((seed) => play(seed, variant, honest));
          const problems = games.flatMap((g) => g.problems);
          if (LONG)
            console.log(
              variant,
              honest,
              games.filter((g) => g.won).length,
              "won,",
              problems.length,
              "problems\n" + problems.slice(0, 25).join("\n"),
            );
          expect(problems.slice(0, 20)).toEqual([]);
          expect([...badCopy]).toEqual([]);
          expect(games.some((g) => g.won)).toBe(true);
        },
        Math.max(60_000, SEEDS.length * 30_000),
      );
});
