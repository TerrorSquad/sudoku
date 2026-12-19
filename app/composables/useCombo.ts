import { ref } from "vue";

/** How long after a right digit the next one still continues the combo. */
export const COMBO_MS = 5000;
/** Shorter runs aren't worth a badge. */
export const COMBO_MIN = 3;

/**
 * Right digits placed one quickly after another. Only for show: no score, nothing stored. A cell
 * counts once per run, so taking a digit out and putting it back doesn't build one.
 */
export function useCombo() {
  const combo = ref(0);
  const cells = new Set<string>();
  let timeout: ReturnType<typeof setTimeout> | undefined;

  function endCombo() {
    clearTimeout(timeout);
    cells.clear();
    combo.value = 0;
  }
  /** A right digit went into (r, c); returns the run's length. */
  function hitCombo(r: number, c: number): number {
    cells.add(`${r}-${c}`);
    combo.value = cells.size;
    clearTimeout(timeout);
    timeout = setTimeout(endCombo, COMBO_MS);
    return combo.value;
  }
  return { combo, hitCombo, endCombo };
}
