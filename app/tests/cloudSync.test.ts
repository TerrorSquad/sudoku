import { describe, it, expect } from "vitest";

import {
  cloudData,
  decide,
  hashData,
  mergeData,
  mergedBests,
  readCloud,
  savesSince,
  withLocal,
  type CloudFile,
} from "../utils/cloudSync";

const score = (total: number) => JSON.stringify({ total });
const file = (data: Record<string, string>, updatedAt: number): CloudFile => ({
  app: "sudoku-pro",
  version: 1,
  exportedAt: "2026-10-27T00:00:00.000Z",
  data,
  updatedAt,
});
const synced = (data: Record<string, string>, at: number) => ({
  syncedAt: at,
  syncedHash: hashData(data),
});

const A = { sudoku_v1_score: score(100) };
const B = { sudoku_v1_score: score(250) };

describe("hashData", () => {
  it("ignores key order and sees any value change", () => {
    expect(hashData({ a: "1", b: "2" })).toBe(hashData({ b: "2", a: "1" }));
    expect(hashData({ a: "1" })).not.toBe(hashData({ a: "2" }));
  });
});

describe("readCloud", () => {
  it("accepts a valid export with updatedAt", () => {
    expect(readCloud(JSON.stringify(file(A, 5)))).toEqual({ kind: "ok", file: file(A, 5) });
  });

  it("treats garbage, an empty export or a missing updatedAt as corrupt", () => {
    expect(readCloud("{not json").kind).toBe("corrupt");
    expect(readCloud(JSON.stringify(file({}, 5))).kind).toBe("corrupt");
    const { updatedAt: _, ...noTime } = file(A, 5);
    expect(readCloud(JSON.stringify(noTime)).kind).toBe("corrupt");
  });

  it("recognises a file from a later version", () => {
    expect(readCloud(JSON.stringify({ ...file(A, 5), version: 2 })).kind).toBe("newer");
  });

  it("holds a v1 file whose only unknown entries are preferences from a later version", () => {
    const newPref = { ...A, sudoku_v1_pref_ui_scale: "3", sudoku_v1_pref_future: '"x"' };
    expect(readCloud(JSON.stringify(file(newPref, 5))).kind).toBe("newer");
    // A broken score or a non-JSON value is still corruption, not a newer version.
    const broken = { ...newPref, sudoku_v1_score: "5" };
    expect(readCloud(JSON.stringify(file(broken, 5))).kind).toBe("corrupt");
    expect(readCloud(JSON.stringify(file({ ...A, sudoku_v1_pref_x: "{" }, 5))).kind).toBe(
      "corrupt",
    );
  });
});

describe("decide", () => {
  it("restores the cloud on a fresh device", () => {
    expect(decide({}, { kind: "ok", file: file(A, 5) }, null)).toEqual({
      action: "restore",
      file: file(A, 5),
    });
  });

  it("uploads local data when the cloud is missing or corrupt, but never empty data", () => {
    expect(decide(A, { kind: "missing" }, null)).toEqual({ action: "upload" });
    expect(decide(A, { kind: "corrupt" }, synced(A, 5))).toEqual({ action: "upload" });
    expect(decide({}, { kind: "missing" }, null)).toEqual({ action: "none" });
    expect(decide({}, { kind: "corrupt" }, null)).toEqual({ action: "none" });
  });

  it("leaves a later version's file alone", () => {
    expect(decide(A, { kind: "newer" }, null)).toEqual({ action: "hold" });
  });

  it("only records the sync when both sides already match", () => {
    expect(decide(A, { kind: "ok", file: file(A, 9) }, null)).toEqual({
      action: "in-sync",
      file: file(A, 9),
    });
  });

  it("uploads local changes made since the last sync", () => {
    expect(decide(B, { kind: "ok", file: file(A, 5) }, synced(A, 5))).toEqual({ action: "upload" });
  });

  it("restores cloud changes made elsewhere since the last sync", () => {
    expect(decide(A, { kind: "ok", file: file(B, 7) }, synced(A, 5))).toEqual({
      action: "restore",
      file: file(B, 7),
    });
  });

  it("judges cloud changes by the cloud's own timestamp, not by which clock is ahead", () => {
    // Another device with a slow clock uploaded "earlier" than our last sync: still a change.
    expect(decide(A, { kind: "ok", file: file(B, 3) }, synced(A, 5)).action).toBe("restore");
  });

  it("does nothing when local data was cleared after the last sync", () => {
    expect(decide({}, { kind: "ok", file: file(A, 5) }, synced(A, 5))).toEqual({ action: "none" });
  });

  it("in a conflict keeps the side with the higher lifetime score; a tie goes to the cloud", () => {
    const meta = synced({ sudoku_v1_score: score(50) }, 5);
    expect(decide(B, { kind: "ok", file: file(A, 7) }, meta)).toEqual({ action: "upload" });
    expect(decide(A, { kind: "ok", file: file(B, 7) }, meta).action).toBe("restore");
    const sameScore = { ...A, sudoku_v1_pref_sound: "true" };
    expect(decide(sameScore, { kind: "ok", file: file(A, 7) }, meta).action).toBe("restore");
  });

  it("treats a device that never synced, with its own progress, as a conflict", () => {
    expect(decide(B, { kind: "ok", file: file(A, 7) }, null)).toEqual({ action: "upload" });
  });
});

describe("the display size stays on the device", () => {
  const scale = { sudoku_v1_pref_ui_scale: "1.5" };

  it("is left out of what syncs and survives restoring a cloud copy", () => {
    expect(cloudData({ ...A, ...scale })).toEqual(A);
    expect(withLocal(file(B, 5), scale, 0).data).toEqual({ ...B, ...scale });
  });
});

describe("progress made on two devices", () => {
  const json = (v: unknown) => JSON.stringify(v);
  const one = {
    sudoku_v1_achievements: json({ "first-win": 10, flawless: 50 }),
    sudoku_v1_score: json({
      total: 900,
      gamesWon: 4,
      best: { medium: 300 },
      perDifficulty: { medium: { best: 300, wins: 3, bestTime: 200 } },
    }),
    sudoku_v1_zen_wins: json({ easy: 2 }),
    sudoku_v1_technique_path: json(["naked-single", "hidden-single"]),
    "sudoku_v1_daily_2026-12-01": json({ completed: true, time: 90, mistakes: 0 }),
  };
  const two = {
    sudoku_v1_achievements: json({ "first-win": 99, "night-owl": 60 }),
    sudoku_v1_score: json({
      total: 400,
      gamesWon: 5,
      best: { medium: 100, hard: 250 },
      perDifficulty: {
        medium: { best: 100, wins: 1, bestTime: 150 },
        hard: { best: 250, wins: 2, bestTime: 0 },
      },
    }),
    sudoku_v1_zen_wins: json({ easy: 1, hard: 1 }),
    sudoku_v1_technique_path: json(["naked-single", "pointing"]),
    "sudoku_v1_daily_2026-12-02": json({ completed: true, time: 80, mistakes: 1 }),
  };

  it("keeps every achievement, win and finished Daily, whichever copy is kept", () => {
    for (const [kept, replaced] of [
      [one, two],
      [two, one],
    ] as const) {
      const out = mergeData(kept, replaced, 0);
      const at = (key: string) => JSON.parse(out[key]!);
      expect(at("sudoku_v1_achievements")).toEqual({
        "first-win": 10,
        flawless: 50,
        "night-owl": 60,
      });
      expect(at("sudoku_v1_score")).toEqual({
        total: 900,
        gamesWon: 5,
        best: { medium: 300, hard: 250 },
        perDifficulty: {
          medium: { best: 300, wins: 3, bestTime: 150 },
          hard: { best: 250, wins: 2, bestTime: 0 },
        },
      });
      expect(at("sudoku_v1_zen_wins")).toEqual({ easy: 2, hard: 1 });
      expect(at("sudoku_v1_technique_path").toSorted()).toEqual([
        "hidden-single",
        "naked-single",
        "pointing",
      ]);
      expect(Object.keys(out).filter((k) => k.includes("_daily_"))).toHaveLength(2);
    }
  });

  it("settles: merging the result again changes nothing, on either device", () => {
    const merged = mergeData(one, two, 0);
    expect(mergeData(merged, two, 0)).toEqual(merged);
    expect(mergeData(merged, mergeData(two, one, 0), 0)).toEqual(merged);
  });

  it("keeps the game played last, and one started since the sync, not one finished elsewhere", () => {
    const save = (savedAt: number) => json({ savedAt });
    const kept = { sudoku_v1_save_easy: save(20), sudoku_v1_save_hard: save(5) };
    const replaced = {
      sudoku_v1_save_easy: save(30),
      sudoku_v1_save_daily: save(25),
      sudoku_v1_save_x_medium: save(8),
    };
    const want = { sudoku_v1_save_easy: save(30), sudoku_v1_save_daily: save(25) };
    expect(mergeData(kept, replaced, 10)).toEqual(want);
    expect(mergeData(replaced, kept, 10)).toEqual(want);
    // Last synced before Daily and X games did: a missing one says nothing, so all are kept.
    expect(savesSince({ syncedAt: 10, syncedHash: "" })).toBe(0);
    expect(Object.keys(mergeData(kept, replaced, 0))).toHaveLength(4);
  });
});

describe("personal records on restore", () => {
  const rec = (r: object) => JSON.stringify(r);

  it("keeps a better local best and takes the cloud's running counts", () => {
    const local = { ...A, sudoku_v1_records: rec({ mostInDay: 6, cleanRun: 1, bestCleanRun: 2 }) };
    const cloud = { ...B, sudoku_v1_records: rec({ mostInDay: 2, cleanRun: 4, bestCleanRun: 4 }) };
    const restored = JSON.parse(withLocal(file(cloud, 5), local, 0).data.sudoku_v1_records!);
    expect(restored).toMatchObject({ mostInDay: 6, cleanRun: 4, bestCleanRun: 4 });
  });

  it("keeps the cloud's better best when a conflict uploads local", () => {
    const local = { sudoku_v1_records: rec({ day: "d2", dayWins: 1, mostInDay: 2, cleanRun: 1 }) };
    const cloud = { sudoku_v1_records: rec({ mostInDay: 7, bestCleanRun: 9, cleanRun: 9 }) };
    expect(JSON.parse(mergedBests(local, cloud).sudoku_v1_records!)).toMatchObject({
      day: "d2",
      dayWins: 1,
      mostInDay: 7,
      cleanRun: 1,
      bestCleanRun: 9,
    });
  });

  it("max-merges lesson stars both ways: on restore and when a conflict uploads", () => {
    const local = { ...A, sudoku_v1_lesson_stars: rec({ "x-wing": 3, pointing: 1 }) };
    const cloud = { ...B, sudoku_v1_lesson_stars: rec({ pointing: 2, "xy-wing": 1 }) };
    const best = { "x-wing": 3, pointing: 2, "xy-wing": 1 };
    expect(JSON.parse(withLocal(file(cloud, 5), local, 0).data.sudoku_v1_lesson_stars!)).toEqual(
      best,
    );
    expect(JSON.parse(mergedBests(local, cloud).sudoku_v1_lesson_stars!)).toEqual(best);
    // Nothing to bring in from a copy without stars.
    expect(mergedBests(local, { sudoku_v1_pref_sound: "true" })).toEqual({});
  });

  it("max-merges each lesson level's stars on its own", () => {
    const local = { ...A, sudoku_v1_lesson_stars_2: rec({ "x-wing": 1 }) };
    const cloud = {
      ...B,
      sudoku_v1_lesson_stars_2: rec({ "x-wing": 3 }),
      sudoku_v1_lesson_stars_3: rec({ pointing: 2 }),
    };
    const merged = mergedBests(local, cloud);
    expect(JSON.parse(merged.sudoku_v1_lesson_stars_2!)).toEqual({ "x-wing": 3 });
    expect(JSON.parse(merged.sudoku_v1_lesson_stars_3!)).toEqual({ pointing: 2 });
    expect(merged.sudoku_v1_lesson_stars).toBeUndefined();
  });

  it("min-merges Spot it bests both ways, keeping tiers this version doesn't know", () => {
    const local = { ...A, sudoku_v1_spot_best: rec({ Basic: 30.2, Expert: 90 }) };
    const cloud = { ...B, sudoku_v1_spot_best: rec({ Basic: 41, Expert: 75.5, Master: 120 }) };
    const best = { Basic: 30.2, Expert: 75.5, Master: 120 };
    expect(JSON.parse(withLocal(file(cloud, 5), local, 0).data.sudoku_v1_spot_best!)).toEqual(best);
    expect(JSON.parse(mergedBests(local, cloud).sudoku_v1_spot_best!)).toEqual(best);
  });

  it("max-merges Puzzle rush bests both ways", () => {
    const local = { ...A, sudoku_v1_spot_rush: rec({ Basic: 12, Expert: 2 }) };
    const cloud = { ...B, sudoku_v1_spot_rush: rec({ Basic: 7, Expert: 5, Master: 1 }) };
    const best = { Basic: 12, Expert: 5, Master: 1 };
    expect(JSON.parse(withLocal(file(cloud, 5), local, 0).data.sudoku_v1_spot_rush!)).toEqual(best);
    expect(JSON.parse(mergedBests(local, cloud).sudoku_v1_spot_rush!)).toEqual(best);
  });

  it("keeps each technique's last-reviewed card both ways", () => {
    // Local passed it on Nov 10 (box 4, 14 days); the cloud copy missed it on Nov 15.
    const local = {
      ...A,
      sudoku_v1_review: rec({ "x-wing": { box: 4, next: "2026-11-24" } }),
    };
    const cloud = {
      ...B,
      sudoku_v1_review: rec({
        "x-wing": { box: 1, next: "2026-11-16" },
        "later-technique": { box: 2, next: "2026-11-20" },
      }),
    };
    const merged = {
      "x-wing": { box: 1, next: "2026-11-16" },
      "later-technique": { box: 2, next: "2026-11-20" },
    };
    expect(JSON.parse(withLocal(file(cloud, 5), local, 0).data.sudoku_v1_review!)).toEqual(merged);
    expect(JSON.parse(mergedBests(local, cloud).sudoku_v1_review!)).toEqual(merged);
  });

  it("keeps each technique's newer own review position both ways", () => {
    const pos = (date: string) => ({ board: "0".repeat(81), elims: "", date });
    const local = {
      ...A,
      sudoku_v1_review_positions: rec({ "x-wing": pos("2026-11-20"), pointing: pos("2026-11-01") }),
    };
    const cloud = {
      ...B,
      sudoku_v1_review_positions: rec({ "x-wing": pos("2026-11-10"), pointing: pos("2026-11-12") }),
    };
    const merged = { "x-wing": pos("2026-11-20"), pointing: pos("2026-11-12") };
    const key = "sudoku_v1_review_positions";
    expect(JSON.parse(withLocal(file(cloud, 5), local, 0).data[key]!)).toEqual(merged);
    expect(JSON.parse(mergedBests(local, cloud)[key]!)).toEqual(merged);
  });

  it("unions the basics done both ways", () => {
    const local = { ...A, sudoku_v1_basics_done: rec(["rule", "notes"]) };
    const cloud = { ...B, sudoku_v1_basics_done: rec(["notes", "scan"]) };
    const all = ["notes", "scan", "rule"];
    expect(JSON.parse(withLocal(file(cloud, 5), local, 0).data.sudoku_v1_basics_done!)).toEqual(
      all,
    );
    expect(JSON.parse(mergedBests(local, cloud).sudoku_v1_basics_done!)).toEqual([
      "rule",
      "notes",
      "scan",
    ]);
  });

  it("keeps local records the cloud copy doesn't have yet", () => {
    const local = { ...A, sudoku_v1_records: rec({ mostInDay: 3, hardestNoHint: "hard" }) };
    const restored = JSON.parse(withLocal(file(B, 5), local, 0).data.sudoku_v1_records!);
    expect(restored).toMatchObject({ mostInDay: 3, hardestNoHint: "hard" });
  });
});
