// Which way a Wavedash cloud sync goes, decided on boot. Pure; unit-tested in
// tests/cloudSync.test.ts. The SDK calls live in utils/wavedash.ts. Design:
// docs/specs/2026-10-27-wavedash-platform-design.md, phase 3.

import { BASICS_KEY, mergeBasics } from "./basics";
import { BACKUP_PREFIX, parseBackup, validEntry, type Backup } from "./progressBackup";
import { LESSON_STARS_KEYS, mergeStars } from "./progression";
import { RECORDS_KEY, mergeRecords, readRecords } from "./records";
import { POSITIONS_KEY, REVIEW_KEY, mergePositions, mergeReview } from "./review";
import { RUSH_BEST_KEY, SPOT_BEST_KEY, mergeSpotBest } from "./spotIt";

/** The one cloud file: a progressBackup export plus when it was uploaded. */
export const CLOUD_FILE = "progress.json";
// Both keys sit outside the sudoku_v1_ prefix, so they are never exported, imported or synced.
/** The cloud copy this device last uploaded or restored: its `updatedAt` and a hash of its data. */
export const META_KEY = "sudoku_cloud_meta";
/** Whichever copy a sync replaced, kept so a bad restore or conflict can be undone by hand. */
export const SYNC_BACKUP_KEY = "sudoku_sync_backup";

// Display size is per device: a TV and a phone want different ones.
const localOnly = (key: string) => key === "sudoku_v1_pref_ui_scale";

/** The local data as it is synced: everything but the localOnly keys. */
export function cloudData(local: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(local).filter(([k]) => !localOnly(k)));
}

const parseJson = (text: string | undefined): unknown => {
  try {
    return JSON.parse(text ?? "null");
  } catch {
    return null;
  }
};

type Merge = (kept: unknown, replaced: unknown) => unknown;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const obj = (v: unknown) =>
  (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;

/** Unlocked achievements: all of either copy's, each with its first unlock time. */
const mergeUnlocked: Merge = (kept, replaced) => {
  const out = { ...obj(kept) };
  for (const [id, at] of Object.entries(obj(replaced)))
    out[id] = id in out ? Math.min(num(out[id]), num(at)) : at;
  return out;
};

/**
 * The lifetime score. Both copies grew from a common one, so counts take the larger, never the
 * sum: that could count a win twice.
 */
// ponytail: wins made apart on two devices count as the larger share; keep a count per device if
// that undercount matters.
const mergeScore: Merge = (kept, replaced) => {
  const [a, b] = [obj(kept), obj(replaced)];
  const [rowsA, rowsB] = [obj(a.perDifficulty), obj(b.perDifficulty)];
  const rows: Record<string, unknown> = { ...rowsA };
  for (const [key, raw] of Object.entries(rowsB)) {
    const [x, y] = [obj(rowsA[key]), obj(raw)];
    const times = [num(x.bestTime), num(y.bestTime)].filter((t) => t > 0);
    rows[key] = {
      ...y,
      ...x,
      best: Math.max(num(x.best), num(y.best)),
      wins: Math.max(num(x.wins), num(y.wins)),
      bestTime: times.length ? Math.min(...times) : 0,
    };
  }
  return {
    ...b,
    ...a,
    total: Math.max(num(a.total), num(b.total)),
    gamesWon: Math.max(num(a.gamesWon), num(b.gamesWon)),
    best: mergeStars(a.best, b.best),
    perDifficulty: rows,
  };
};

/** How each progress entry both copies hold becomes one. Any other entry stays the kept copy's. */
const MERGES: Record<string, Merge> = {
  [RECORDS_KEY]: (kept, replaced) => mergeRecords(readRecords(replaced), readRecords(kept)),
  ...Object.fromEntries(Object.values(LESSON_STARS_KEYS).map((key) => [key, mergeStars])),
  [SPOT_BEST_KEY]: (kept, replaced) => mergeSpotBest(kept, replaced),
  [RUSH_BEST_KEY]: (kept, replaced) => mergeSpotBest(kept, replaced, Math.max),
  [REVIEW_KEY]: mergeReview,
  [POSITIONS_KEY]: mergePositions,
  [BASICS_KEY]: mergeBasics,
  sudoku_v1_achievements: mergeUnlocked,
  sudoku_v1_score: mergeScore,
  // Counts and lists that only grow, like the stars and the basics.
  sudoku_v1_zen_wins: mergeStars,
  sudoku_v1_technique_stats: mergeStars,
  sudoku_v1_technique_path: mergeBasics,
  sudoku_v1_weekly_done: mergeBasics,
};

const sorted = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(sorted)
    : v && typeof v === "object"
      ? Object.entries(v)
          .toSorted(([a], [b]) => (a < b ? -1 : 1))
          .map(([k, x]) => [k, sorted(x)])
      : v;
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

/**
 * Both copies' progress as entries to write over `kept`, so neither direction of a sync costs any:
 * MERGES, and finished Dailies `kept` lacks. Only what changes `kept`: an entry rewritten with the
 * same content would read as a change on every device in turn.
 */
export function mergedBests(kept: Record<string, string>, replaced: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(replaced)) {
    const merge = MERGES[key];
    if (merge) {
      const before = parseJson(kept[key]);
      const after = merge(before, parseJson(raw));
      if (!same(before, after)) out[key] = JSON.stringify(after);
    } else if (key.startsWith("sudoku_v1_daily_") && !(key in kept)) out[key] = raw;
  }
  return out;
}

const SAVE_PREFIX = "sudoku_v1_save_";
const savedAt = (raw: string) => {
  const at = obj(parseJson(raw)).savedAt;
  return typeof at === "number" ? at : Infinity;
};

/**
 * Two copies that both moved on, as one: `kept` with both's progress (`mergedBests`), and for each
 * saved game the one played last. A game only one copy has was started there since `since` (when
 * this device last synced), or else finished on the other: that one mustn't come back.
 */
export function mergeData(
  kept: Record<string, string>,
  replaced: Record<string, string>,
  since: number,
): Record<string, string> {
  const out = { ...kept, ...mergedBests(kept, replaced) };
  for (const key of new Set([...Object.keys(kept), ...Object.keys(replaced)])) {
    if (!key.startsWith(SAVE_PREFIX)) continue;
    const [a, b] = [kept[key], replaced[key]];
    if (a && b) out[key] = savedAt(b) > savedAt(a) ? b : a;
    else if (savedAt((a ?? b)!) > since) out[key] = (a ?? b)!;
    else delete out[key];
  }
  return out;
}

/** The last sync's time for `mergeData`. Before `allSaves`, Daily and X games never synced, so a
 * game the cloud lacks says nothing: 0 keeps them all. */
export const savesSince = (meta: SyncMeta | null) => (meta?.allSaves ? meta.syncedAt : 0);

/** A cloud copy to restore, merged with this device's progress and keeping its localOnly entries. */
export function withLocal(
  file: CloudFile,
  local: Record<string, string>,
  since: number,
): CloudFile {
  const own = Object.entries(local).filter(([k]) => localOnly(k));
  const data = { ...mergeData(file.data, cloudData(local), since), ...Object.fromEntries(own) };
  return { ...file, data };
}

export interface CloudFile extends Backup {
  updatedAt: number;
}

export interface SyncMeta {
  syncedAt: number;
  syncedHash: string;
  /** Synced by a version that syncs every saved game (see savesSince). */
  allSaves?: true;
}

export type CloudRead =
  | { kind: "missing" }
  | { kind: "ok"; file: CloudFile }
  /** Written by a later version of the game: leave it alone. */
  | { kind: "newer" }
  | { kind: "corrupt" };

type Decision =
  | { action: "none" }
  /** Local and cloud already hold the same data; just remember that. */
  | { action: "in-sync"; file: CloudFile }
  | { action: "restore"; file: CloudFile }
  /** The upload itself merges a cloud copy that changed (utils/wavedash). */
  | { action: "upload" }
  /** Don't upload this session. */
  | { action: "hold" };

/** Order-independent fingerprint of the game data (FNV-1a over the sorted entries). */
export function hashData(data: Record<string, string>): string {
  const text = JSON.stringify(
    Object.keys(data)
      .toSorted()
      .map((k) => [k, data[k]]),
  );
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${(h >>> 0).toString(16)}:${text.length}`;
}

/**
 * A well-formed v1 file whose only rejected entries are preferences: a later version added a
 * setting or a value this one doesn't know. Calling it corrupt would upload over it with no undo.
 */
function newerPrefsOnly(data: unknown): boolean {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const entries = Object.entries(data);
  if (!entries.every(([k, v]) => k.startsWith(BACKUP_PREFIX) && typeof v === "string"))
    return false;
  const rejected = entries.filter(([k, v]) => !validEntry(k, v as string));
  return (
    rejected.length > 0 &&
    rejected.every(([k, v]) => k.startsWith("sudoku_v1_pref_") && isJson(v as string))
  );
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

export function readCloud(text: string): CloudRead {
  const parsed = parseBackup(text);
  if (parsed.ok) {
    const updatedAt = (parsed.backup as Partial<CloudFile>).updatedAt;
    if (typeof updatedAt === "number") return { kind: "ok", file: { ...parsed.backup, updatedAt } };
  }
  try {
    const raw = JSON.parse(text) as { app?: unknown; version?: unknown; data?: unknown };
    if (raw?.app === "sudoku-pro" && typeof raw.version === "number" && raw.version > 1) {
      return { kind: "newer" };
    }
    if (raw?.app === "sudoku-pro" && raw.version === 1 && newerPrefsOnly(raw.data)) {
      return { kind: "newer" };
    }
  } catch {
    /* corrupt */
  }
  return { kind: "corrupt" };
}

const scoreTotal = (data: Record<string, string>) => {
  const total = (parseJson(data.sudoku_v1_score) as { total?: unknown } | null)?.total;
  return typeof total === "number" ? total : 0;
};

/**
 * Compares local data with the cloud copy and what this device last synced. "Changed" is judged
 * against the last sync (the cloud's own `updatedAt`, never this device's clock), so devices with
 * skewed clocks can't overwrite each other. Empty or unreadable data never replaces real data.
 */
export function decide(
  local: Record<string, string>,
  cloud: CloudRead,
  meta: SyncMeta | null,
): Decision {
  const localEmpty = Object.keys(local).length === 0;
  if (cloud.kind === "newer") return { action: "hold" };
  if (cloud.kind !== "ok") return localEmpty ? { action: "none" } : { action: "upload" };

  const localHash = hashData(local);
  if (localHash === hashData(cloud.file.data)) return { action: "in-sync", file: cloud.file };
  const localChanged = !localEmpty && localHash !== meta?.syncedHash;
  const cloudChanged = cloud.file.updatedAt !== meta?.syncedAt;
  if (!cloudChanged) return localChanged ? { action: "upload" } : { action: "none" };
  if (!localChanged) return { action: "restore", file: cloud.file };
  // Both moved on since the last sync (or this device never synced). Progress is merged either way
  // (mergeData); settings and the running counts come from the copy with more of it, by the
  // lifetime score, which only ever grows. A tie goes to the cloud.
  return scoreTotal(local) > scoreTotal(cloud.file.data)
    ? { action: "upload" }
    : { action: "restore", file: cloud.file };
}
