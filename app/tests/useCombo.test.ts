import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { COMBO_MS, useCombo } from "../composables/useCombo";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("a combo grows with each quick right digit, and a pause ends it", () => {
  const { combo, hitCombo } = useCombo();
  hitCombo(0, 0);
  vi.advanceTimersByTime(COMBO_MS - 1);
  expect(hitCombo(0, 1)).toBe(2);
  vi.advanceTimersByTime(COMBO_MS - 1); // each digit starts the wait again
  expect(hitCombo(0, 2)).toBe(3);
  vi.advanceTimersByTime(COMBO_MS);
  expect(combo.value).toBe(0);
  expect(hitCombo(0, 3)).toBe(1);
});

it("the same cell again doesn't grow it, and a mistake or hint ends it at once", () => {
  const { combo, hitCombo, endCombo } = useCombo();
  hitCombo(4, 4);
  expect(hitCombo(4, 4)).toBe(1);
  endCombo();
  expect(combo.value).toBe(0);
});
