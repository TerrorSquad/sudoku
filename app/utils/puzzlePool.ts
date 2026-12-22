// Puzzles are generated in a Web Worker, so the main thread never blocks on the generator (Master
// can dig 300 boards): new games, with one per difficulty kept ready, the Dailies, practice puzzles
// and lessons (Spot it's too). Without workers (tests, or a host that blocks them) it generates in
// place, on demand, as before; both paths run utils/puzzleJobs.ts, so a seed gives the same board.
import type { Difficulty, Grid, Variant } from "../types/sudoku";
import type { Lesson } from "./lesson";
import type { generatePracticePuzzle } from "./practice";
import type { Level } from "./progression";
import type { PuzzleJob } from "./puzzleJobs";
import type { hardMoves } from "./replay";
import type { StuckPosition } from "./review";
import type { Placement, StuckMoment } from "./stuckMoments";
import type { TechniqueId } from "./sudokuGrader";

interface NewPuzzle {
  puzzle: Grid;
  solution: Grid;
  technique: TechniqueId | null;
}

// Two workers: new games, mostly boards made ahead (a Nightmare can take seconds), and everything
// someone is waiting for, so it never queues behind those.
type Lane = "games" | "asked";
const workers: { [lane in Lane]?: Worker | null } = {}; // unset: not tried yet; null: unavailable
let nextId = 0;
interface Waiting {
  lane: Lane;
  job: PuzzleJob;
  resolve: (result: unknown) => void;
  reject: (err: unknown) => void;
}
const waiting = new Map<number, Waiting>();
const ready = new Map<string, Promise<NewPuzzle>>();

// Async (a generator that throws rejects instead of throwing at the caller) and loaded on first
// use, which keeps the lesson and practice generators out of the page's first load.
const inPlace = async (job: PuzzleJob) => (await import("./puzzleJobs")).runPuzzleJob(job);
const retryInPlace = ({ job, resolve, reject }: Waiting) => void inPlace(job).then(resolve, reject);

function getWorker(lane: Lane): Worker | null {
  const running = workers[lane];
  if (running !== undefined) return running;
  let worker: Worker;
  try {
    worker = workers[lane] = new Worker(new URL("./puzzleWorker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    return (workers[lane] = null);
  }
  worker.onmessage = (e: MessageEvent<{ id: number; result?: unknown; error?: string }>) => {
    const { id, result, error } = e.data;
    const w = waiting.get(id);
    waiting.delete(id);
    if (!w) return;
    // The worker's generator threw: one more try here, which rejects if it fails again.
    if (error) retryInPlace(w);
    else w.resolve(result);
  };
  // A worker that fails to load (e.g. a CSP) must not strand the player: finish here instead.
  worker.onerror = () => {
    worker.terminate();
    workers[lane] = null;
    for (const [id, w] of waiting) {
      if (w.lane !== lane) continue;
      waiting.delete(id);
      retryInPlace(w);
    }
  };
  return worker;
}

function run<T>(job: PuzzleJob, lane: Lane = "asked"): Promise<T> {
  const w = typeof Worker === "undefined" ? null : getWorker(lane);
  if (!w) return inPlace(job) as Promise<T>;
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { lane, job, resolve: resolve as (result: unknown) => void, reject });
    w.postMessage({ id, ...job });
  });
}

const generate = (difficulty: string, variant: Variant) =>
  run<NewPuzzle>({ difficulty, variant }, "games");

/**
 * Start generating a puzzle for `difficulty` now, if one isn't already on its way. Only with a
 * worker: generating in place would freeze the page for boards that may never be played.
 */
export function prefetchPuzzle(difficulty: string, variant: Variant = "classic"): void {
  if (typeof Worker === "undefined" || !getWorker("games")) return;
  const key = `${variant}:${difficulty}`;
  if (ready.has(key)) return;
  const next = generate(difficulty, variant);
  // A failed one isn't kept (or reported, unless someone takes it).
  next.catch(() => ready.get(key) === next && ready.delete(key));
  ready.set(key, next);
}

/** A fresh puzzle for `difficulty` (instant when prefetched); the next one starts right away. */
export function takePuzzle(difficulty: string, variant: Variant = "classic"): Promise<NewPuzzle> {
  const key = `${variant}:${difficulty}`;
  const next = ready.get(key) ?? generate(difficulty, variant);
  ready.delete(key);
  prefetchPuzzle(difficulty, variant);
  return next;
}

/** The `level` Daily of the date key `daily` (generateDailyBoard), with its featured technique. */
export const makeDailyBoard = (daily: string, level: Difficulty) =>
  run<{ puzzle: Grid; technique: TechniqueId | null }>({ daily, level });

/** A board's featured technique (featuredTechnique), for one that didn't come from a job. */
export const featuredOf = (board: Grid, variant: Variant) =>
  run<TechniqueId | null>({ featured: board, variant });

// Plain copies: a reactive proxy can't be posted to a worker.
const plain = <T extends object>(rows: T[]): T[] =>
  rows.map((row) => (Array.isArray(row) ? [...row] : { ...row }) as T);

/** What a won board's givens needed (neededTechniques). */
export const neededOf = (board: Grid, variant?: Variant) =>
  run<TechniqueId[]>({ needed: plain(board), variant });

/** Where a won game's player got stuck (stuckMoments). */
export const stuckOf = (board: Grid, placements: Placement[], variant?: Variant) =>
  run<StuckMoment[]>({ stuckOn: plain(board), placements: plain(placements), variant });

/** A replay's moves past a single (hardMoves). */
export const hardMovesOf = (start: Grid, moves: Placement[], variant?: Variant) =>
  run<ReturnType<typeof hardMoves>>({ hard: plain(start), moves: plain(moves), variant });

/** A practice puzzle for `technique` (generatePracticePuzzle), the same for the same seed. */
export const practicePuzzle = (technique: TechniqueId, seed: number) =>
  run<Awaited<ReturnType<typeof generatePracticePuzzle>>>({ practice: technique, seed });

/** A guided lesson for `technique` at `level` (generateLesson), the same for the same seed. */
export const guidedLesson = (technique: TechniqueId, seed: number, level: Level) =>
  run<Lesson>({ lesson: technique, seed, level });

/** A Spot it position for `technique` (quickLesson), the same for the same seed. */
export const makeLesson = (technique: TechniqueId, seed: number) =>
  run<Lesson>({ lesson: technique, seed, quick: true });

/** A review position for `technique` on the player's own (lessonFromPosition): null if unsound. */
export const lessonFrom = (technique: TechniqueId, from: StuckPosition) =>
  run<Lesson | null>({ lesson: technique, from });
