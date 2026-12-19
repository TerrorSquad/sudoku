import { ref, watch, type Ref } from "vue";

import type { BoardTheme, UiScale } from "../utils/preferenceValues";

import { LADDER } from "../utils/progression";
import { readJSON, writeJSON } from "../utils/safeJson";

// One place for every player preference, persisted per key under sudoku_v1_pref_*. The refs are
// module-level singletons so the game and the Settings screen always share the same state.

export type MistakeLimit = 0 | 3 | 5; // 0 = unlimited
export type HintStyle = "full" | "nudge";

function pref<T>(name: string, fallback: T): Ref<T> {
  const state = ref(readJSON<T>(`sudoku_v1_pref_${name}`, fallback)) as Ref<T>;
  watch(state, (v) => writeJSON(`sudoku_v1_pref_${name}`, v));
  return state;
}

// Someone who has won (a scored or Zen game) or saved a game knows the controls: an upgrade
// doesn't show them the tour.
function isNewPlayer() {
  const won = readJSON<{ gamesWon?: number } | null>("sudoku_v1_score", null)?.gamesWon;
  const saved = [...LADDER, "custom", "daily"].some((d) => readJSON(`sudoku_v1_save_${d}`, null));
  return !won && !readJSON("sudoku_v1_zen_wins", null) && !saved;
}

let shared: ReturnType<typeof create> | null = null;

function create() {
  return {
    // Keys kept from before this composable existed, so nobody loses their settings.
    colorMode: pref("color_mode", false),
    soundEnabled: pref("sound", true),
    hapticsEnabled: pref("haptics", true),
    /** Tap a digit first, then tap cells to place it (faster on touch screens). */
    digitFirst: pref("digit_first", false),
    showTimer: pref("show_timer", true),
    /** The hints used, beside the mistakes, from the first one on. */
    showHints: pref("show_hints", true),
    /** The line along the dashboard that fills with the board, and the cells left. */
    showProgress: pref("show_progress", true),
    /** The badge for right digits placed quickly one after another. */
    showCombos: pref("show_combos", true),
    /** The idle hint panel: the techniques on the board and "Can this go?". An open hint shows anyway. */
    showHintPanel: pref("show_hint_panel", true),
    /** The wide-screen sidebar with the game keys and what the colours mean. */
    showShortcuts: pref("show_shortcuts", true),
    mistakeLimit: pref<MistakeLimit>("mistake_limit", 3),
    /** Off = wrong entries are not marked; mistakes still count toward the score. */
    highlightErrors: pref("highlight_errors", true),
    hintStyle: pref<HintStyle>("hint_style", "full"),
    /** A game starts by naming the hardest technique its board needs ("This board hides: …"). */
    announceTechnique: pref("announce_technique", true),
    /** Selecting a digit outlines the empty cells where it can still go. */
    showCandidates: pref("show_candidates", true),
    /** The focused digit is marked in pencil marks too. */
    noteHighlight: pref("note_highlight", true),
    /** Tapping a pencil mark lights its digit up everywhere (off: the tap only selects the cell). */
    noteTap: pref("note_tap", true),
    /** New games start in Zen: no timer, no mistake limit, no score. */
    zen: pref("zen", false),
    /** New games are X-Sudoku: both long diagonals hold 1–9 too. */
    diagonal: pref("diagonal", false),
    boardTheme: pref<BoardTheme>("board_theme", "tiles"),
    uiScale: pref<UiScale>("ui_scale", 1),
    /** The menu's "New to sudoku?" prompt, until dismissed (or the basics are done). */
    basicsPrompt: pref("basics_prompt", true),
    /** The controls tour, until it has played once (Settings queues it again). */
    controlsTour: pref("controls_tour", isNewPlayer()),
  };
}

export function usePreferences() {
  shared ??= create();
  return shared;
}
