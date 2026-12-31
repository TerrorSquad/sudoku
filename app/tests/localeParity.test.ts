import { describe, expect, it } from "vitest";

import en from "../../i18n/locales/en.json";
import rs from "../../i18n/locales/rs.json";
import ru from "../../i18n/locales/ru.json";

// Flat dot-keys (CLAUDE.md, i18n): a key or {placeholder} missing from one locale shows the raw key
// or a literal "{n}" to that locale's players.
// A set: a translation may repeat a placeholder or name it only once ("{num} ... it").
const placeholders = (s: string) =>
  [...new Set([...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].toSorted();
const locales = { rs, ru } as Record<string, Record<string, string>>;

describe("locales", () => {
  it("every locale has the same keys as en", () => {
    for (const [name, l] of Object.entries(locales)) {
      expect(Object.keys(l).toSorted(), name).toEqual(Object.keys(en).toSorted());
    }
  });

  it("every key has the same placeholders in every locale", () => {
    const diff: string[] = [];
    for (const [name, l] of Object.entries(locales))
      for (const [k, v] of Object.entries(en as Record<string, string>)) {
        if (k in l && placeholders(v).join() !== placeholders(l[k] ?? "").join())
          diff.push(`${name}:${k}`);
      }
    expect(diff).toEqual([]);
  });

  it("no value is empty", () => {
    const empty = [
      ...Object.entries(en),
      ...Object.values(locales).flatMap((l) => Object.entries(l)),
    ]
      .filter(([, v]) => typeof v !== "string" || !v.trim())
      .map(([k]) => k);
    expect(empty).toEqual([]);
  });
});
