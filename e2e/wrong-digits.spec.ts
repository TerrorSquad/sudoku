import { expect, test } from "@playwright/test";

import { blank, cell, grid, place, resumeMedium, savedGame } from "./seed";

// SOLVED's first row is 534678912: cells 0-2 are empty, and 3 (cell 1) can wrongly go in cell 0.
const board = grid(blank(0, 1, 2, 40));
const notes = savedGame().notesBoard;
notes[0]![1]![3] = notes[0]![1]![4] = true;
notes[0]![2]![3] = notes[0]![2]![4] = true;
const save = savedGame({ currentBoard: board, initialBoard: board, notesBoard: notes });

const saved = (page: import("@playwright/test").Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem("sudoku_v1_save_medium")!));

test("a right digit that clashes with a wrong one is no mistake, and is in the replay's log", async ({
  page,
}) => {
  await page.addInitScript((s) => {
    localStorage.setItem("sudoku_v1_save_medium", JSON.stringify(s));
  }, save);
  await resumeMedium(page);
  await place(page, 0, "3"); // wrong
  await expect.poll(async () => (await saved(page)).mistakes).toBe(1);
  await place(page, 1, "3"); // right, though the wrong 3 sits in its row
  await expect.poll(async () => (await saved(page)).currentBoard[0][1]).toBe(3);
  const now = await saved(page);
  expect(now.mistakes).toBe(1);
  expect(now.placements).toEqual([expect.objectContaining({ r: 0, c: 1, num: 3 })]);
});

test("with Highlight mistakes off, a wrong digit clears the marks around it as a right one does", async ({
  page,
}) => {
  await page.addInitScript((s) => {
    localStorage.setItem("sudoku_v1_pref_highlight_errors", "false");
    localStorage.setItem("sudoku_v1_save_medium", JSON.stringify(s));
  }, save);
  await resumeMedium(page);
  await place(page, 0, "3"); // wrong, and nothing may say so
  await expect(cell(page, 0)).toHaveText("3");
  await expect(cell(page, 1).locator('[data-note="4"]')).toHaveCount(1);
  await expect(cell(page, 1).locator('[data-note="3"]')).toHaveCount(0);
});
