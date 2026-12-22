/* oxlint-disable eslint/no-await-in-loop -- browser steps are inherently sequential */
import { test, expect } from "@playwright/test";

import { BOARD, unlockAllLevels } from "./seed";

test("Master wins open Extreme, not Nightmare, and an Extreme board names its technique", async ({
  page,
}) => {
  await unlockAllLevels(page);
  await page.goto("/");
  await page.getByRole("button", { name: "New game" }).click();
  await expect(page.locator("button", { hasText: "Nightmare" })).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await page.getByRole("button", { name: /^Extreme/ }).click();
  await expect(page.locator(`${BOARD} [data-cell]`)).toHaveCount(81, { timeout: 30_000 });
  await expect(page.getByText("This board hides:")).toContainText(
    /Unique Rectangle [24]|Hidden Rectangle|X-Chain|Finned Jellyfish|WXYZ-Wing|ALS-XZ|Sue de Coq|AIC/,
  );
});

test("an AIC lesson can be walked through with Show me", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Academy/ }).click();
  await page.locator("#lesson-aic").getByRole("button", { name: "Learn it step by step" }).click();
  const coach = page.getByTestId("coach");
  await expect(coach).toContainText("Step 1 of 2", { timeout: 30_000 });
  const show = coach.getByRole("button", { name: "Show me" });
  for (let i = 0; i < 4 && (await coach.textContent())!.includes("Step 1 of 2"); i++)
    await show.click();
  await expect(coach).toContainText("Step 2 of 2");
  await expect(coach.getByTestId("lesson-why")).toContainText("The chain runs from");
  await show.click();
  await expect(page.locator(`${BOARD} [data-cell][class*="bg-rose-500/30"]`)).not.toHaveCount(0);
});
