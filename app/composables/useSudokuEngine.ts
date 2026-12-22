import { ref, computed, onScopeDispose, watch, type Ref } from "vue";
import { useI18n } from "vue-i18n";

import type { Grid, NotesGrid, CellCoord, HintCoordinate, Variant } from "../types/sudoku";

import { turnCell, turnHas, turnMove, turnUnit } from "../utils/boardTurn";
import { narrate, unitCells } from "../utils/explain";
import { emptyNotes } from "../utils/gridNav";
import { circled, patternMarks, strikes, withGhosts, type Mark } from "../utils/patternMarks";
import { digitLabel } from "../utils/sudokuColors";
import {
  solveBoard,
  cloneGrid,
  getGridCandidates,
  getConflictCells as findConflictCells,
} from "../utils/sudokuCore";
import {
  generateGradedPuzzle,
  allMoves,
  patternCells,
  patternUnit,
  unitNumber,
  type SolveMove,
  type BoardUnit,
  type DigitAt,
} from "../utils/sudokuGrader";

export interface ExplanationStep {
  label: string;
  description: string;
  /** This move told with its real rows, columns and boxes, under the general description. */
  detail?: string[];
  highlightCoords: HintCoordinate[];
}

export interface ComplexHint {
  title: string;
  /** The cell a placement fills; null for a hint that only removes candidates. */
  targetCell: CellCoord | null;
  steps: ExplanationStep[];
  /** Points at a wrong entry instead of a technique; applying it clears targetCell. */
  wrongEntry?: boolean;
}

export function useSudokuEngine(
  colorMode: Ref<boolean> = ref(false),
  // "Highlight mistakes" off: remaining-digit counts must not reveal which entries are wrong.
  countWrongDigits: Ref<boolean> = ref(false),
  // X-Sudoku: the diagonals join conflicts, candidates, notes clearing, completions and hints.
  variant: Ref<Variant> = ref("classic"),
) {
  const { t } = useI18n();

  const emptyGrid = (): Grid => Array.from({ length: 9 }, () => Array(9).fill(0));

  const currentBoard = ref<Grid>(emptyGrid());
  const initialBoard = ref<Grid>(emptyGrid());
  const solvedBoard = ref<Grid>(emptyGrid());
  const notesBoard = ref<NotesGrid>(emptyNotes());
  const boardHistory = ref<{ board: Grid; notes: NotesGrid }[]>([]);
  // Undone states, newest first to redo; cleared by any fresh edit or a new game.
  const redoHistory = ref<{ board: Grid; notes: NotesGrid }[]>([]);

  const selectedCell = ref<CellCoord | null>(null);
  // Quarter turns of the board on screen (utils/boardTurn), clockwise, back to 0 on every board.
  // Display only: the words for a position (hints) follow it, nothing stored does.
  const turn = ref(0);

  const activeComplexHint = ref<ComplexHint | null>(null);
  const currentStepIndex = ref<number>(0);

  const activeHintCell = ref<CellCoord | null>(null);
  const hintTriggers = ref<CellCoord[]>([]);
  const hintEliminations = ref<CellCoord[]>([]);

  // The structured move backing the active hint, and the candidate eliminations
  // already shown to the player this hint-chain — replayed by nextHint so an
  // elimination unlocks the placement it leads to. Cleared on any board change
  // the player makes (new game, load, undo, erase, manual entry).
  const activeMove = ref<SolveMove | null>(null);
  const appliedEliminations = ref<DigitAt[]>([]);
  // The open hint is a technique picked from the panel's list (`peekMove`), not the next hint: it
  // opens a step earlier, on where to look.
  const peeking = ref(false);
  /** While a peek is on its first step: the row, column or box to search, for the board to frame. */
  const lookUnit = computed<BoardUnit | null>(() =>
    peeking.value && activeMove.value && currentStepIndex.value === 0
      ? patternUnit(activeMove.value, variant.value)
      : null,
  );
  // On the look step the player may tap the pattern's cells (`tapPeek`), as a lesson's step 1 asks.
  // Found without a miss or a look at the pattern first, applying it is free (`peekFree`): they did
  // the finding. `peekNote` is the last tap's verdict, for the hint panel.
  const peekTaps = ref<CellCoord[]>([]);
  const peekFree = ref(false);
  const peekNote = ref("");
  let peekEarned = true;
  // Moves whose free apply is gone (a miss, or the pattern shown), until the next board: else
  // Cancel and a fresh pick would bring it back, and a single could be had by trying each cell.
  const burnt = new Set<string>();
  const burnKey = (m: SolveMove) =>
    JSON.stringify([m.technique, m.digits, m.triggers, m.placement ?? null]);
  function burn() {
    peekEarned = false;
    if (activeMove.value) burnt.add(burnKey(activeMove.value));
  }

  // The hint's pattern in pen on the board once a step shows it (what it removes or places only on
  // the step that says so). Applying a hint strikes the removed marks through, or circles the placed
  // digit, for a moment.
  const appliedMarks = ref<Mark[]>([]);
  let appliedTimer: ReturnType<typeof setTimeout> | undefined;
  const hintMarks = computed<Mark[]>(() => {
    const move = activeMove.value;
    const hint = activeComplexHint.value;
    // The last step is the one that says what to remove or place.
    const showsResult = !!hint && currentStepIndex.value === hint.steps.length - 1;
    // The look step's triggers are only the player's taps: the pattern stays undrawn.
    if (!move || lookUnit.value || (!hintTriggers.value.length && !showsResult))
      return appliedMarks.value;
    const cands = getGridCandidates(currentBoard.value, variant.value);
    const has = (r: number, c: number, n: number) => {
      const notes = notesBoard.value[r]![c]!;
      return notes.some(Boolean) ? !!notes[n] : cands[r]![c]!.includes(n);
    };
    const showsNotes = (r: number, c: number) => notesBoard.value[r]![c]!.some(Boolean);
    return withGhosts(patternMarks(move, has, showsResult), showsNotes);
  });
  // A new or resumed board, and undo/redo, start clean.
  function clearApplied() {
    clearTimeout(appliedTimer);
    appliedMarks.value = [];
  }
  function showApplied(move: SolveMove | null) {
    if (!move) return;
    appliedMarks.value = move.placement ? [circled(move.placement)] : strikes(move.eliminations);
    clearTimeout(appliedTimer);
    appliedTimer = setTimeout(() => (appliedMarks.value = []), 1400);
  }
  // Silently: unit tests run the engine outside any component.
  onScopeDispose(() => clearTimeout(appliedTimer), true);

  // Whether the player still sees (r, c) as able to hold num. A cell without notes shows them all.
  const shows = ({ r, c, num }: DigitAt) => {
    const notes = notesBoard.value[r]![c]!;
    return !notes.some(Boolean) || !!notes[num];
  };

  // Removals a technique has justified in this game, each with the board it was seen on. The
  // pattern may be gone later (a cell of it filled in), so they're kept; each counts only while the
  // notes don't show its mark and every digit it was seen with is still there. An erased guess
  // takes what followed from it along, or the next hint would tell that it was right.
  const proven = new Map<string, DigitAt & { on: Grid }>();
  const still = (on: Grid, board: Grid) =>
    on.every((row, r) => row.every((v, c) => !v || v === board[r]![c]));
  function prove(removals: DigitAt[], board: Grid) {
    if (!removals.length) return;
    const on = cloneGrid(board);
    for (const e of removals) {
      const key = `${e.r}${e.c}${e.num}`;
      const had = proven.get(key);
      if (!had || !still(had.on, board)) proven.set(key, { ...e, on });
    }
  }
  // The chain the last look ended on, and its board: the next one goes on from there.
  let lastLook: { chain: DigitAt[]; on: Grid } = { chain: [], on: emptyGrid() };

  // The moves left to show, easiest first, and the chain of removals they stand on. A gap in the
  // player's notes is never fed to the solver as a deduction (it may be a guess, or just unfinished
  // notes, and reading it could smuggle in the answer). Instead, a mark that's gone counts as
  // removed once some move on the board removes it, whichever move and whatever else that one still
  // has to take out: it joins the chain silently and the solver looks again, so a hint never asks
  // to remove what's gone. Changes nothing the player sees: `peekMoves` reads it on every move.
  function findUsefulMoves(board: Grid): { moves: SolveMove[]; chain: DigitAt[] } {
    const gone = (e: DigitAt) => !board[e.r]![e.c] && !shows(e);
    const chain = still(lastLook.on, board) ? lastLook.chain.filter(gone) : [];
    // What follows from a wrong digit isn't proven.
    const sound = board.every((row, r) =>
      row.every((v, c) => !v || v === solvedBoard.value[r]![c]),
    );
    for (;;) {
      const moves = allMoves(board, chain, variant.value);
      let more = moves.flatMap((m) => m.eliminations).filter(gone);
      if (sound) prove(more, board);
      // What was proven before comes last: taking it in first could break the very pattern that
      // justifies a mark taken out since.
      if (!more.length)
        more = [...proven.values()].filter(
          (e) =>
            gone(e) &&
            !chain.some((x) => x.r === e.r && x.c === e.c && x.num === e.num) &&
            still(e.on, board),
        );
      if (!more.length) {
        if (sound) lastLook = { chain: [...chain], on: cloneGrid(board) };
        return { moves, chain };
      }
      chain.push(...more); // each round takes candidates out, so it ends
    }
  }

  /** The first move of each technique; of XY-Chains the shortest, as `nextHint` picks. */
  function firstOfEach(moves: SolveMove[]): SolveMove[] {
    const firsts = new Map<string, SolveMove>();
    for (const m of moves) {
      const had = firsts.get(m.technique);
      if (!had || (m.technique === "xy-chain" && m.triggers.length < had.triggers.length))
        firsts.set(m.technique, m);
    }
    return [...firsts.values()];
  }

  function nextUsefulHint(): SolveMove | null {
    const { moves, chain } = findUsefulMoves(currentBoard.value);
    appliedEliminations.value = chain;
    return firstOfEach(moves)[0] ?? null;
  }

  // A wrong entry the player made (kept on the board when "Highlight mistakes" is off). The
  // solver takes every digit on the board as true, so it must come out before any hint is sound.
  function findWrongEntry(): CellCoord | null {
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        const val = currentBoard.value[r]![c]!;
        const sol = solvedBoard.value[r]![c]!;
        if (initialBoard.value[r]![c] === 0 && val !== 0 && sol !== 0 && val !== sol)
          return { r, c };
      }
    }
    return null;
  }

  function buildWrongEntryHint({ r, c }: CellCoord): ComplexHint {
    const at = turnCell({ r, c }, turn.value);
    const params = {
      num: digitLabel(currentBoard.value[r]![c]!, colorMode.value, t),
      row: at.r + 1,
      col: at.c + 1,
    };
    return {
      title: t("hint.wrong.name"),
      targetCell: { r, c },
      wrongEntry: true,
      steps: [
        {
          label: t("hint.wrong.findLabel"),
          description: t("hint.wrong.desc", params),
          highlightCoords: [],
        },
        {
          label: t("hint.wrong.clearLabel"),
          description: t("hint.wrong.clearStep", params),
          highlightCoords: [],
        },
      ],
    };
  }

  function resetHintChain() {
    appliedEliminations.value = [];
    activeMove.value = null;
  }

  const numberCounts = computed(() => {
    const counts = Array(10).fill(0) as number[];
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        const val = currentBoard.value[r]![c]!;
        if (val !== 0 && (countWrongDigits.value || val === solvedBoard.value[r]![c]!))
          counts[val]!++;
      }
    }
    return counts;
  });

  const conflictCells = computed<CellCoord[]>(() => {
    if (!selectedCell.value) return [];
    const { r, c } = selectedCell.value;
    const val = currentBoard.value[r]![c]!;
    return getConflictCells(r, c, val);
  });

  const currentStep = computed<ExplanationStep | null>(() => {
    if (!activeComplexHint.value) return null;
    return activeComplexHint.value.steps[currentStepIndex.value] ?? null;
  });

  // Conflicts and candidates live in utils/sudokuCore (pure, unit-tested).
  function getConflictCells(row: number, col: number, num: number): CellCoord[] {
    return findConflictCells(currentBoard.value, row, col, num, variant.value);
  }

  // --- GAME MANAGEMENT ---
  // What every fresh board (new, custom or restored) starts without.
  function resetGameState() {
    boardHistory.value = [];
    redoHistory.value = [];
    selectedCell.value = null;
    turn.value = 0;
    burnt.clear();
    proven.clear();
    lastLook = { chain: [], on: emptyGrid() };
    cancelComplexHint();
    resetHintChain();
    clearApplied();
  }

  /** `generated` comes from utils/puzzlePool in the app; tests let it generate in place. */
  function startNewGame(
    difficulty: string,
    generated: { puzzle: Grid; solution: Grid } = generateGradedPuzzle(
      difficulty,
      undefined,
      undefined,
      variant.value,
    ),
  ) {
    const { puzzle, solution } = generated;

    initialBoard.value = puzzle.map((row) => row.concat());
    currentBoard.value = puzzle.map((row) => row.concat());
    solvedBoard.value = solution;

    notesBoard.value = emptyNotes();
    resetGameState();
  }

  function loadCustomBoard(board: Grid) {
    initialBoard.value = board.map((row) => [...row]);
    currentBoard.value = board.map((row) => [...row]);

    const solved = solveBoard(board);
    solvedBoard.value = solved ?? cloneGrid(board);

    notesBoard.value = emptyNotes();
    resetGameState();
  }

  function eraseCell(coord: CellCoord | null) {
    if (!coord) return;
    const { r, c } = coord;
    if (initialBoard.value[r]![c] !== 0) return;
    // Nothing there: no undo step, and what could be redone stays.
    if (!currentBoard.value[r]![c] && !notesBoard.value[r]![c]!.some(Boolean)) return;

    saveHistory();
    currentBoard.value[r]![c] = 0;
    notesBoard.value[r]![c] = Array(10).fill(false);
    cancelComplexHint();
    resetHintChain();
  }

  function clearRelationalNotes(row: number, col: number, num: number) {
    for (let i = 0; i < 9; i++) {
      notesBoard.value[row]![i]![num] = false;
      notesBoard.value[i]![col]![num] = false;
    }
    const startRow = row - (row % 3);
    const startCol = col - (col % 3);
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        notesBoard.value[startRow + i]![startCol + j]![num] = false;
      }
    }
    for (const unit of diagonalsAt(row, col))
      for (const p of unit) notesBoard.value[p.r]![p.c]![num] = false;
  }

  // The long diagonals through (r, c) in X-Sudoku (none in classic, both at the centre).
  function diagonalsAt(r: number, c: number): CellCoord[][] {
    if (variant.value !== "x") return [];
    const out: CellCoord[][] = [];
    if (r === c) out.push(Array.from({ length: 9 }, (_, i) => ({ r: i, c: i })));
    if (r + c === 8) out.push(Array.from({ length: 9 }, (_, i) => ({ r: i, c: 8 - i })));
    return out;
  }

  function saveHistory() {
    boardHistory.value.push(snapshot());
    if (boardHistory.value.length > 25) boardHistory.value.shift();
    redoHistory.value = [];
  }

  function snapshot() {
    return {
      board: currentBoard.value.map((row) => [...row]),
      notes: notesBoard.value.map((row) => row.map((cell) => [...cell])),
    };
  }

  function undoMove() {
    clearApplied();
    const prevState = boardHistory.value.pop();
    if (!prevState) return;
    redoHistory.value.push(snapshot());
    currentBoard.value = prevState.board;
    notesBoard.value = prevState.notes;
    cancelComplexHint();
    resetHintChain();
  }

  function redoMove() {
    clearApplied();
    const nextState = redoHistory.value.pop();
    if (!nextState) return;
    boardHistory.value.push(snapshot());
    currentBoard.value = nextState.board;
    notesBoard.value = nextState.notes;
    cancelComplexHint();
    resetHintChain();
  }

  // The history scrubber: undo or redo until `step` states lie behind (0 = the oldest kept).
  function jumpTo(step: number) {
    while (boardHistory.value.length > step) undoMove();
    while (boardHistory.value.length < step && redoHistory.value.length) redoMove();
  }

  // Every empty cell's notes become exactly its candidates; filled cells keep theirs.
  // An open hint goes: marks it stands on may be back.
  function autoFillNotes() {
    cancelComplexHint();
    resetHintChain();
    saveHistory();
    const cands = getGridCandidates(currentBoard.value, variant.value);
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        if (currentBoard.value[r]![c] !== 0) continue;
        const notes = Array(10).fill(false);
        for (const n of cands[r]![c]!) notes[n] = true;
        notesBoard.value[r]![c] = notes;
      }
    }
  }

  // What the digit at (r, c) completes: each row, column, box (or X diagonal) through it whose every cell
  // matches the solution (not just non-empty: a wrong-but-unconflicting digit can sit unflagged),
  // and the digit itself once all nine are in and right. A cell in two of them is listed twice.
  function completedAt(r: number, c: number) {
    const board = currentBoard.value;
    const solved = solvedBoard.value;
    const boxR = r - (r % 3);
    const boxC = c - (c % 3);
    const units: [BoardUnit["kind"], CellCoord[]][] = [
      ["row", Array.from({ length: 9 }, (_, i) => ({ r, c: i }))],
      ["col", Array.from({ length: 9 }, (_, i) => ({ r: i, c }))],
      [
        "box",
        Array.from({ length: 9 }, (_, i) => ({ r: boxR + Math.floor(i / 3), c: boxC + (i % 3) })),
      ],
      ...diagonalsAt(r, c).map((d): [BoardUnit["kind"], CellCoord[]] => [
        d[0]!.c === 0 ? "diag" : "anti",
        d,
      ]),
    ];
    const done = units.filter(([, unit]) =>
      unit.every((p) => board[p.r]![p.c] === solved[p.r]![p.c]),
    );
    const num = board[r]![c]!;
    const digitCells = solved.flatMap((row, sr) =>
      row.flatMap((v, sc) => (v === num ? [{ r: sr, c: sc }] : [])),
    );
    const digitDone = digitCells.every((p) => board[p.r]![p.c] === num);
    return {
      units: done.length,
      /** Each finished unit, for its pen stroke. */
      done: done.map(([kind]): BoardUnit => ({ kind, r, c })),
      digitDone,
      cells: [...done.flatMap(([, unit]) => unit), ...(digitDone ? digitCells : [])],
    };
  }

  function checkWinCondition(): boolean {
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        if (currentBoard.value[r]![c] !== solvedBoard.value[r]![c]) return false;
      }
    }
    return true;
  }

  // --- MAIN HINT DISPATCHER ---
  // Hints come from the grader's logical solver (sudokuGrader.nextHint), which
  // returns the next genuinely-justified move: a placement of a forced single,
  // or the removal of specific candidates. We never read the answer key, so a
  // hint can never place a digit its own explanation didn't justify.
  function buildHintFromMove(move: SolveMove): ComplexHint {
    const tech = move.technique;
    const digit = (n: number) => digitLabel(n, colorMode.value, t);
    const digitsStr = move.digits.map(digit).join(", ");
    // Told against the solver's own marks: the board's candidates less the removals made so far.
    const cands = getGridCandidates(currentBoard.value, variant.value);
    const has = (r: number, c: number, n: number) =>
      cands[r]![c]!.includes(n) &&
      !appliedEliminations.value.some((e) => e.r === r && e.c === c && e.num === n);
    // Told on the board as the player sees it: turned, its rows and columns are named as shown.
    const story = narrate(
      turnMove(move, turn.value),
      turnHas(has, turn.value),
      t,
      digit,
      variant.value,
    );
    // The last step names the cells to change: the result, and reasoning that already names them.
    const told = (last: boolean) =>
      story.filter((s) => (s.step === "result" || !!s.answer) === last).map((s) => s.text);
    // In X a naked single's other digits may sit on a diagonal too.
    const descKey =
      tech === "naked-single" && variant.value === "x"
        ? "hint.move.naked-single.descX"
        : `hint.move.${tech}.desc`;
    const findDesc = t(descKey, {
      num: digitLabel(move.digits[0] ?? 0, colorMode.value, t),
      digits: digitsStr,
      count: move.eliminations.length,
    });
    const triggerCoords: HintCoordinate[] = move.triggers.map((c) => ({
      r: c.r,
      c: c.c,
      type: "trigger",
    }));

    let targetCell: CellCoord | null = null;
    let actionStep: ExplanationStep;
    if (move.placement) {
      targetCell = { r: move.placement.r, c: move.placement.c };
      const at = turnCell(targetCell, turn.value);
      actionStep = {
        label: t("hint.move.placeLabel"),
        description: t("hint.move.placeStep", {
          num: digitLabel(move.placement.num, colorMode.value, t),
          row: at.r + 1,
          col: at.c + 1,
        }),
        detail: told(true),
        highlightCoords: [], // the target is drawn on its own, in the legend's green
      };
    } else {
      actionStep = {
        label: t("hint.move.eliminateLabel"),
        description: t("hint.move.eliminateStep", {
          // The digits removed (for hidden subsets, the other candidates, not the subset).
          digits: [...new Set(move.eliminations.map((e) => e.num))]
            .map((d) => digitLabel(d, colorMode.value, t))
            .join(", "),
          count: move.eliminations.length,
        }),
        detail: told(true),
        highlightCoords: move.eliminations.map((e) => ({
          r: e.r,
          c: e.c,
          type: "elimination" as const,
        })),
      };
    }

    // A peek starts with only where to look, so the player can try to find it first.
    const lookStep: ExplanationStep[] = [];
    if (peeking.value) {
      const u = turnUnit(patternUnit(move, variant.value), turn.value);
      lookStep.push({
        label: t("hint.peek.lookLabel"),
        description: t("hint.peek.look", {
          technique: t(`hint.move.${tech}.name`),
          unit: t(`hint.nudge.unit.${u.kind}`, { n: unitNumber(u) }),
        }),
        highlightCoords: [],
      });
    }

    return {
      title: t(`hint.move.${tech}.name`),
      targetCell,
      steps: [
        ...lookStep,
        {
          label: t("hint.move.findLabel"),
          description: findDesc,
          detail: told(false),
          highlightCoords: triggerCoords,
        },
        actionStep,
      ],
    };
  }

  /**
   * The next hint without starting it: where it acts (a placement, else the first removal) and
   * its move, which is null when the hint is about a wrong entry.
   */
  function peekHint(): { at: CellCoord; move: SolveMove | null } | null {
    const wrong = findWrongEntry();
    if (wrong) return { at: wrong, move: null };
    const move = nextUsefulHint();
    const at = move?.placement ?? move?.eliminations[0] ?? move?.triggers[0];
    return at && move ? { at: { r: at.r, c: at.c }, move } : null;
  }

  /** Starts the next hint; returns the status line to announce. */
  function triggerComplexHint(): string {
    const wrong = findWrongEntry();
    const move = wrong ? null : nextUsefulHint();
    if (!wrong && !move) {
      activeMove.value = null;
      return t("hint.move.none");
    }
    activeMove.value = move;
    const hint = wrong ? buildWrongEntryHint(wrong) : buildHintFromMove(move!);
    activeComplexHint.value = hint;
    currentStepIndex.value = 0;
    // The selection's yellow would cover a hint cell's colour, so clear it while the hint shows.
    selectedCell.value = null;
    updateStepHighlights();
    return hint.title;
  }

  /**
   * The first move of each kind that can be opened as a peek: by the solver's own candidates, like
   * a hint (never the answer key, and never a gap in the player's notes, which may be a guess),
   * less the removals their notes already show. Looks from where the next hint does, past the
   * moves their notes have finished, so the first one is always that hint. `all`: every move of
   * each kind, for "Can this go?", whose mark may be only a second X-Wing's to remove.
   */
  function peekMoves(board: Grid = currentBoard.value, all = false): SolveMove[] {
    const { moves } = findUsefulMoves(board);
    return all ? moves : firstOfEach(moves);
  }

  /**
   * Opens `move` (one of `peekMoves`) as a hint that starts at where to look. A wrong entry comes
   * first, as for any hint. Returns the status line.
   */
  function peekMove(move: SolveMove): string {
    if (findWrongEntry()) return triggerComplexHint();
    nextUsefulHint(); // the move stands on the same chain of finished removals: keep it
    peeking.value = true;
    peekEarned = !burnt.has(burnKey(move));
    activeMove.value = move;
    const hint = buildHintFromMove(move);
    activeComplexHint.value = hint;
    currentStepIndex.value = 0;
    selectedCell.value = null;
    updateStepHighlights();
    return hint.title;
  }

  /**
   * A tap on the board during a peek's look step: marks (or unmarks) the cell as part of the
   * pattern (patternCells: a lesson's step 1), and once all are marked moves on to the pattern step.
   * A miss costs no hint but makes applying this one a hint again. Returns the line to announce.
   */
  function tapPeek(cell: CellCoord): string {
    const move = activeMove.value;
    if (!lookUnit.value || !move) return "";
    const pattern = patternCells(move);
    const same = (p: CellCoord) => p.r === cell.r && p.c === cell.c;
    if (peekTaps.value.some(same)) peekTaps.value = peekTaps.value.filter((p) => !same(p));
    else if (pattern.some(same)) peekTaps.value = [...peekTaps.value, cell];
    else {
      burn();
      return (peekNote.value = peekMiss(move, pattern, cell));
    }
    if (peekTaps.value.length === pattern.length) {
      peekFree.value = peekEarned;
      currentStepIndex.value++;
      peekNote.value = t(peekEarned ? "hint.peek.found" : "hint.peek.foundLate");
    } else {
      peekNote.value = peekTaps.value.length
        ? t("lesson.found", { n: peekTaps.value.length, total: pattern.length })
        : "";
    }
    updateStepHighlights();
    return peekNote.value;
  }

  // Why a tap missed, from checks that are true of any cell and name nothing the look step didn't:
  // a filled cell, one outside the named unit, a naked single's cell with more than one candidate.
  function peekMiss(move: SolveMove, pattern: CellCoord[], { r, c }: CellCoord): string {
    if (currentBoard.value[r]![c]) return t("lesson.why.filled");
    const u = patternUnit(move, variant.value);
    if (u.kind === "row" || u.kind === "col" || u.kind === "box") {
      const cells = unitCells(u.kind, u);
      const inside = (p: CellCoord) => cells.some((q) => q.r === p.r && q.c === p.c);
      if (pattern.every(inside) && !inside({ r, c })) {
        const v = turnUnit(u, turn.value);
        return t("lesson.why.outside", {
          where: t(`lesson.where.${v.kind}`, { n: unitNumber(v) }),
        });
      }
    }
    const n = getGridCandidates(currentBoard.value, variant.value)[r]![c]!.length;
    if (move.technique === "naked-single" && n > 1) return t("lesson.why.manyMarks", { n });
    return t("lesson.miss");
  }

  // Turning the board retells an open hint in the rows and columns the player now sees.
  watch(turn, () => {
    const hint = activeComplexHint.value;
    if (hint?.wrongEntry && hint.targetCell)
      activeComplexHint.value = buildWrongEntryHint(hint.targetCell);
    else if (hint && activeMove.value)
      activeComplexHint.value = buildHintFromMove(activeMove.value);
  });

  function nextHintStep(onComplete: () => void) {
    if (!activeComplexHint.value) return;
    // Shown the pattern rather than finding it: applying is a hint, even if tapped in later.
    if (lookUnit.value) burn();
    peekNote.value = "";

    if (currentStepIndex.value < activeComplexHint.value.steps.length - 1) {
      currentStepIndex.value++;
      updateStepHighlights();
    } else {
      applyComplexHint();
      onComplete();
    }
  }

  function prevHintStep() {
    if (!activeComplexHint.value || currentStepIndex.value === 0) return;
    peekNote.value = "";
    currentStepIndex.value--;
    updateStepHighlights();
  }

  function applyComplexHint() {
    const hint = activeComplexHint.value;
    if (hint?.wrongEntry && hint.targetCell) {
      eraseCell(hint.targetCell); // also cancels the hint and resets the chain
      return;
    }
    const move = activeMove.value;
    if (!move) return;

    saveHistory();
    if (move.placement) {
      const { r, c, num } = move.placement;
      currentBoard.value[r]![c] = num;
      clearRelationalNotes(r, c, num);
    } else {
      // Elimination: cross the digit out of the player's notes. A cell without notes first
      // gets its candidates (minus earlier removals) so the deduction is visible. The removal
      // persists via appliedEliminations (replayed by the next hint).
      const baseCands = getGridCandidates(currentBoard.value, variant.value);
      for (const { r, c, num } of move.eliminations) {
        const notes = notesBoard.value[r]![c]!;
        // Nor may the removal leave a cell blank, which would show every candidate again.
        const left = notes.some(
          (on, n) => on && !move.eliminations.some((e) => e.r === r && e.c === c && e.num === n),
        );
        if (!left) {
          for (const n of baseCands[r]![c]!) {
            notes[n] = !appliedEliminations.value.some(
              (p) => p.r === r && p.c === c && p.num === n,
            );
          }
        }
        notes[num] = false;
      }
      appliedEliminations.value.push(...move.eliminations);
      prove(move.eliminations, currentBoard.value);
    }
    cancelComplexHint();
  }

  function cancelComplexHint() {
    activeComplexHint.value = null;
    activeMove.value = null;
    peeking.value = false;
    peekTaps.value = [];
    peekFree.value = false;
    peekNote.value = "";
    peekEarned = true;
    currentStepIndex.value = 0;
    activeHintCell.value = null;
    hintTriggers.value = [];
    hintEliminations.value = [];
  }

  function updateStepHighlights() {
    if (!activeComplexHint.value) {
      hintTriggers.value = [];
      hintEliminations.value = [];
      activeHintCell.value = null;
      return;
    }
    const step = activeComplexHint.value.steps[currentStepIndex.value];
    if (!step) return;
    // Where to look doesn't give the target away.
    activeHintCell.value = lookUnit.value ? null : activeComplexHint.value.targetCell;
    hintTriggers.value = lookUnit.value
      ? peekTaps.value.map((p) => ({ ...p, type: "trigger" as const }))
      : step.highlightCoords.filter((c) => c.type === "trigger");
    hintEliminations.value = step.highlightCoords.filter((c) => c.type === "elimination");
  }

  function restoreGame(save: {
    currentBoard: Grid;
    initialBoard: Grid;
    solvedBoard: Grid;
    notesBoard: NotesGrid;
  }): void {
    currentBoard.value = save.currentBoard.map((row) => [...row]) as Grid;
    initialBoard.value = save.initialBoard.map((row) => [...row]) as Grid;
    solvedBoard.value = save.solvedBoard.map((row) => [...row]) as Grid;
    notesBoard.value = save.notesBoard.map((row) => row.map((cell) => [...cell])) as NotesGrid;
    resetGameState();
  }

  return {
    variant,
    currentBoard,
    initialBoard,
    solvedBoard,
    notesBoard,
    selectedCell,
    turn,
    conflictCells,
    numberCounts,
    activeHintCell,
    hintTriggers,
    hintEliminations,
    activeComplexHint,
    currentStepIndex,
    currentStep,
    getConflictCells,
    getGridCandidates,
    startNewGame,
    loadCustomBoard,
    restoreGame,
    eraseCell,
    clearRelationalNotes,
    saveHistory,
    undoMove,
    redoMove,
    jumpTo,
    redoHistory,
    boardHistory,
    checkWinCondition,
    autoFillNotes,
    completedAt,
    triggerComplexHint,
    peekMove,
    peekMoves,
    lookUnit,
    tapPeek,
    peekFree,
    peekNote,
    peekHint,
    findWrongEntry,
    nextHintStep,
    prevHintStep,
    applyComplexHint,
    cancelComplexHint,
    resetHintChain,
    activeMove,
    appliedEliminations,
    hintMarks,
    showApplied,
  };
}
