/* oxlint-disable eslint/no-await-in-loop -- moves are inherently sequential */
import { test, expect, type Page } from "@playwright/test";

import { BOARD, cell, place, resumeMedium, seedMediumSave, SOLVED } from "./seed";

const BLANKS = [0, 1, 2, 12, 13, 14, 24, 25, 26, 30, 31, 32];
const right = (page: Page, n: number) => place(page, n, SOLVED[n]!);

test("the progress line, the combo badge and the hint count follow the game", async ({ page }) => {
  await seedMediumSave(page, BLANKS);
  await resumeMedium(page);
  const progress = page.getByTestId("progress");
  await expect(progress).toHaveAttribute("aria-valuetext", "12 left");
  await expect(page.getByTestId("hints-used")).toHaveCount(0);

  await right(page, 0);
  await right(page, 1);
  await expect(page.getByTestId("combo")).toHaveCount(0);
  await right(page, 2);
  await expect(page.getByTestId("combo")).toHaveText("×3 combo");
  await expect(progress).toHaveAttribute("aria-valuetext", "9 left");

  // A mistake ends it, and isn't progress.
  await place(page, 12, SOLVED[13]!);
  await expect(page.getByTestId("combo")).toHaveCount(0);
  await expect(progress).toHaveAttribute("aria-valuetext", "9 left");
  await right(page, 12);

  await page.getByRole("button", { name: "Hint", exact: true }).click();
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.getByTestId("hints-used")).toContainText("1");
});

test("with mistakes not highlighted, no combo tells which digits are right", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("sudoku_v1_pref_highlight_errors", "false"));
  await seedMediumSave(page, BLANKS);
  await resumeMedium(page);
  for (const n of BLANKS.slice(0, 4)) await right(page, n);
  await expect(page.getByTestId("progress")).toHaveAttribute("aria-valuetext", "8 left");
  await expect(page.getByTestId("combo")).toHaveCount(0);
});

for (const width of [1280, 1920])
  test(`with everything off only the board and its controls are left, at ${width}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript(() => {
      for (const p of ["timer", "hints", "progress", "combos", "hint_panel", "shortcuts"])
        localStorage.setItem(`sudoku_v1_pref_show_${p}`, "false");
    });
    await seedMediumSave(page, BLANKS);
    await resumeMedium(page);
    for (const n of BLANKS.slice(0, 3)) await right(page, n);
    await expect(page.getByTestId("combo")).toHaveCount(0);
    await expect(page.getByTestId("progress")).toHaveCount(0);
    await expect(page.getByText("On the board right now")).toBeHidden();
    await expect(page.getByText("Keyboard")).toBeHidden(); // the closed ? sheet

    const middle = async () => {
      const box = (await page.locator(BOARD).boundingBox())!;
      return box.x + box.width / 2;
    };
    expect(Math.abs((await middle()) - width / 2)).toBeLessThan(12);

    // A hint still has somewhere to open, and ? still lists the keys.
    await page.getByRole("button", { name: "Hint", exact: true }).click();
    await expect(page.getByRole("button", { name: "Next", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await cell(page, 12).click();
    await page.keyboard.press("?");
    await expect(page.getByRole("dialog")).toBeVisible();
  });

test("on a narrow phone the hint count stays inside the top bar", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await seedMediumSave(page, BLANKS, 3600);
  await resumeMedium(page);
  await page.keyboard.press("h");
  await page.keyboard.press("h");
  const hints = (await page.getByTestId("hints-used").boundingBox())!;
  const bar = (await page.locator('[data-tour="pause"]').boundingBox())!;
  expect(hints.x + hints.width).toBeLessThan(bar.x + bar.width);
});
