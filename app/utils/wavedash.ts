// The only code that touches the Wavedash SDK (https://docs.wavedash.com/sdk). On Wavedash the
// platform injects `Wavedash` before the app starts; everywhere else (dev, tests) it is
// absent and every export here is a no-op. Design: docs/specs/2026-10-27-wavedash-platform-design.md.

import {
  CLOUD_FILE,
  META_KEY,
  SYNC_BACKUP_KEY,
  cloudData,
  decide,
  hashData,
  mergeData,
  readCloud,
  savesSince,
  withLocal,
  type CloudFile,
  type CloudRead,
  type SyncMeta,
} from "./cloudSync";
import { applyBackup, createBackup } from "./progressBackup";
import { LADDER } from "./progression";
import { readJSON, writeJSON } from "./safeJson";

type Response<T> = { success: true; data: T } | { success: false; data: null; message: string };

interface LeaderboardEntry {
  userId: string;
  username: string;
  score: number;
  globalRank: number;
}

interface WavedashSDK {
  init(config?: { debug?: boolean }): boolean;
  requestStats(): Promise<{ success: boolean }>;
  getAchievement(id: string): boolean;
  setAchievement(id: string, storeNow?: boolean): boolean;
  getStat(id: string): number;
  setStat(id: string, value: number, storeNow?: boolean): boolean;
  storeStats(): boolean;
  getOrCreateLeaderboard(
    name: string,
    sortOrder: 0 | 1,
    displayType: 0 | 1,
  ): Promise<Response<{ id: string }>>;
  uploadLeaderboardScore(
    id: string,
    score: number,
    keepBest: boolean,
    ugcId?: string,
    metadata?: Record<string, number | string | boolean>,
  ): Promise<Response<unknown>>;
  listLeaderboardEntries(
    id: string,
    offset: number,
    limit: number,
    friendsOnly?: boolean,
  ): Promise<Response<LeaderboardEntry[]>>;
  getMyLeaderboardEntries(id: string): Promise<Response<LeaderboardEntry[]>>;
  writeLocalFile(path: string, data: Uint8Array): Promise<boolean>;
  readLocalFile(path: string): Promise<Uint8Array | null>;
  uploadRemoteFile(path: string): Promise<Response<string>>;
  downloadRemoteFile(path: string): Promise<Response<string>>;
  remoteFileExists(path: string): Promise<Response<boolean>>;
}

const sdk = () => (globalThis as { Wavedash?: WavedashSDK }).Wavedash;

/** Our ids are kebab-case; Wavedash identifiers are UPPER_SNAKE (`first-win` → `FIRST_WIN`). */
export const wavedashId = (id: string) => id.toUpperCase().replaceAll("-", "_");

/**
 * Sends each pending achievement; returns the ones still pending. A write returns false (and is
 * dropped) until both halves of the stats load have arrived, or for an id the portal lacks.
 */
export function flush(
  pending: Iterable<string>,
  wd: Pick<WavedashSDK, "getAchievement" | "setAchievement">,
): { left: string[]; wrote: boolean } {
  const left: string[] = [];
  let wrote = false;
  for (const id of pending) {
    const wid = wavedashId(id);
    if (wd.getAchievement(wid)) continue;
    if (wd.setAchievement(wid, false)) wrote = true;
    else left.push(id);
  }
  return { left, wrote };
}

/** Player stats mirrored to Wavedash (portal → In-Game Stats): identifier → display name. */
export const STAT_NAMES = {
  GAMES_WON: "Games won",
  DAILIES_WON: "Dailies won",
  LONGEST_DAILY_STREAK: "Longest Daily streak",
  LIFETIME_SCORE: "Lifetime score",
  LEVEL: "Level",
  TECHNIQUES_LEARNED: "Techniques learned",
  ACHIEVEMENTS_UNLOCKED: "Achievements unlocked",
} as const;
export type PlayerStats = Record<keyof typeof STAT_NAMES, number>;

/**
 * The same for stats: sends each value above Wavedash's. Every stat only grows, so a lower local
 * value (a lost sync conflict, an older backup imported) never drags the platform's copy back.
 */
export function flushStats(
  pending: Map<string, number>,
  wd: Pick<WavedashSDK, "getStat" | "setStat">,
): { left: Map<string, number>; wrote: boolean } {
  const left = new Map<string, number>();
  let wrote = false;
  for (const [id, value] of pending) {
    if (wd.getStat(id) >= value) continue;
    if (wd.setStat(id, value, false)) wrote = true;
    else left.set(id, value);
  }
  return { left, wrote };
}

const RETRY_MS = 1000;
// ponytail: fixed 60 retries; an id still rejected after that is probably missing from the portal,
// and the next boot's back-fill tries it again.
const MAX_TRIES = 60;
const pending = new Set<string>();
let pendingStats = new Map<string, number>();
/** Reads the player's stats from local progress; set by initWavedash. */
let readStats: (() => PlayerStats) | undefined;
let ready = false;
let tries = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function send() {
  const wd = sdk();
  if (!wd || !ready) return;
  clearTimeout(timer);
  const { left, wrote } = flush(pending, wd);
  const stats = flushStats(pendingStats, wd);
  // Stats auto-save about once a second and nothing flushes on exit, so store right away.
  if (wrote || stats.wrote) wd.storeStats();
  pending.clear();
  for (const id of left) pending.add(id);
  pendingStats = stats.left;
  if ((pending.size || pendingStats.size) && ++tries < MAX_TRIES)
    timer = setTimeout(send, RETRY_MS);
}

/** Queues the current stats (absolute values, so a resend is harmless) and sends them. */
function reportStats() {
  if (!readStats) return;
  for (const [id, value] of Object.entries(readStats())) pendingStats.set(id, value);
  tries = 0;
  send();
}

/**
 * Hides the platform loader and back-fills achievements unlocked before (or off) Wavedash, and the
 * stats `stats` reads; every checkpoint (`saveToCloud`) sends the stats again.
 */
export function initWavedash(unlocked: string[], stats: () => PlayerStats) {
  const wd = sdk();
  if (!wd) return;
  wd.init();
  for (const id of unlocked) pending.add(id);
  readStats = stats;
  reportStats();
  // A failed load still starts the retries: rejected writes stay pending either way.
  const start = () => {
    ready = true;
    send();
  };
  void wd.requestStats().then(start, start);
}

export function reportAchievements(ids: string[]) {
  if (!sdk() || !ids.length) return;
  for (const id of ids) pending.add(id);
  tries = 0;
  send();
}

/** True on Wavedash, where the SDK is injected; the leaderboard UI shows only then. */
export const hasWavedash = () => !!sdk();

// Leaderboards: every board is a time, sorted ascending and shown as m:ss. There is no lifetime
// score board, since custom puzzles count towards that total and would make it trivial to farm.
export interface Board {
  name: string;
}
/** Medium's Daily keeps the original daily-<date> board; the other levels' are daily-<level>-<date>. */
export const dailyBoard = (dateKey: string, level = "medium"): Board => ({
  name: level === "medium" ? `daily-${dateKey}` : `daily-${level}-${dateKey}`,
});
/** The technique of the week's puzzle, by ISO week (progression's weekOf().key). */
export const weekBoard = (week: string): Board => ({ name: `week-${week}` });
export const timeBoard = (difficulty: string): Board => ({ name: `best-time-${difficulty}` });

export interface Win {
  difficulty: string;
  seconds: number;
  mistakes: number;
  hints: number;
  /** The Daily's date key (`localDateKey`), or null for a regular game. */
  daily: string | null;
  /** The ISO week when this is the technique of the week's puzzle (a practice board). */
  week?: string | null;
}

/**
 * The scores a win posts: the week's puzzle on its week's board, a Daily on its level's Daily
 * board, anything else on its difficulty's. Other custom puzzles (and anything outside the six
 * difficulties) post nothing.
 */
export function scoresFor(win: Win): { board: Board; score: number }[] {
  if (win.seconds <= 0) return [];
  if (win.week) return [{ board: weekBoard(win.week), score: win.seconds }];
  if (!(LADDER as string[]).includes(win.difficulty)) return [];
  const timed = win.daily ? dailyBoard(win.daily, win.difficulty) : timeBoard(win.difficulty);
  return [{ board: timed, score: win.seconds }];
}

const boardIds = new Map<string, Promise<string | null>>();

/** A board's id, created on first use (game-created boards may start hidden on the game page). */
function boardId(wd: WavedashSDK, board: Board): Promise<string | null> {
  let id = boardIds.get(board.name);
  if (!id) {
    // 0 = ascending, 1 = time in seconds.
    id = wd.getOrCreateLeaderboard(board.name, 0, 1).then(
      (r) => (r.success ? r.data.id : null),
      () => null,
    );
    // A failed lookup isn't cached, so the next call tries again.
    void id.then((v) => v ?? boardIds.delete(board.name));
    boardIds.set(board.name, id);
  }
  return id;
}

/** Posts a win's scores, keeping each player's best. Fire-and-forget: failures only log. */
export function submitWin(win: Win) {
  const wd = sdk();
  if (!wd) return;
  const metadata = { mistakes: win.mistakes, hints: win.hints };
  for (const { board, score } of scoresFor(win)) {
    void boardId(wd, board)
      .then((id) => (id ? wd.uploadLeaderboardScore(id, score, true, undefined, metadata) : null))
      .then(
        (r) => r && !r.success && console.warn(`Wavedash ${board.name}:`, r.message),
        (e) => console.warn(`Wavedash ${board.name}:`, e),
      );
  }
}

export interface BoardView {
  top: LeaderboardEntry[];
  /** The player's own entry, or null if they haven't posted to this board. */
  me: LeaderboardEntry | null;
}

/** The top ten (or top ten friends) and the player's own standing; throws when the SDK fails. */
export async function loadBoard(board: Board, friendsOnly: boolean): Promise<BoardView> {
  const wd = sdk();
  if (!wd) throw new Error("Wavedash is not available");
  const id = await boardId(wd, board);
  if (!id) throw new Error(`No leaderboard ${board.name}`);
  const [top, mine] = await Promise.all([
    wd.listLeaderboardEntries(id, 0, 10, friendsOnly),
    wd.getMyLeaderboardEntries(id),
  ]);
  if (!top.success) throw new Error(top.message);
  return { top: top.data, me: mine.success ? (mine.data[0] ?? null) : null };
}

// Cloud saves: one file holding every sudoku_v1_* key (the Settings export). Pure decisions in
// utils/cloudSync.ts.

/** The cloud copy, or null when we can't tell (offline, SDK error, timeout). */
async function readCloudFile(wd: WavedashSDK): Promise<CloudRead | null> {
  const exists = await wd.remoteFileExists(CLOUD_FILE);
  if (!exists.success) return null;
  if (!exists.data) return { kind: "missing" };
  if (!(await wd.downloadRemoteFile(CLOUD_FILE)).success) return null;
  // Downloads land in the SDK's local store; its listings use absolute keys, so try both.
  const bytes = (await wd.readLocalFile(CLOUD_FILE)) ?? (await wd.readLocalFile(`/${CLOUD_FILE}`));
  return bytes ? readCloud(new TextDecoder().decode(bytes)) : null;
}

const BOOT_WAIT_MS = 5000;
// The limit is 30 uploads a minute; checkpoints stay far below it.
const MIN_GAP_MS = 30_000;
const HIDDEN_GAP_MS = 5_000;
const FAIL_GAP_MS = 60_000;

/** Off until the boot sync starts, and for good once a later version's file is seen. */
let canSync = false;
let lastUpload = 0;
let uploadTimer: ReturnType<typeof setTimeout> | undefined;

// One sync at a time: the next must see what the last one stored. A call the SDK never settles
// (a phone suspending the app) gives way after a while.
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(task: () => Promise<T>): Promise<T | null> {
  const run = queue.then(() =>
    Promise.race([
      task().catch((e) => (console.warn("Wavedash cloud sync:", e), null)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), MIN_GAP_MS)),
    ]),
  );
  queue = run;
  return run;
}

const readMeta = () => readJSON<SyncMeta | null>(META_KEY, null);
const keep = (reason: string, backup: unknown) =>
  writeJSON(SYNC_BACKUP_KEY, { reason, savedAt: Date.now(), backup });

/**
 * Runs before the app mounts (every composable reads localStorage on setup): takes in what other
 * devices uploaded, or uploads newer local data. On a slow connection the app starts after
 * `waitMs` and the sync finishes behind it.
 */
export async function syncFromCloud(waitMs = BOOT_WAIT_MS) {
  if (!sdk()) return;
  canSync = true;
  await Promise.race([serial(reconcile), new Promise((resolve) => setTimeout(resolve, waitMs))]);
}

/**
 * Back in an app left open: takes in what was played elsewhere meanwhile. True when that changed
 * this device's data, so what's on screen is out of date.
 */
export async function resumeFromCloud(): Promise<boolean> {
  return !!sdk() && canSync && (await serial(reconcile)) === true;
}

/** Compares this device with the cloud and syncs whichever way; true when local data changed. */
async function reconcile(): Promise<boolean> {
  const wd = sdk()!;
  const cloud = await readCloudFile(wd);
  if (!cloud) return false;
  const local = createBackup(localStorage);
  const meta = readMeta();
  const decision = decide(cloudData(local.data), cloud, meta);
  switch (decision.action) {
    case "hold":
      canSync = false;
      return false;
    case "in-sync":
      markSynced(decision.file);
      return false;
    case "restore": {
      if (Object.keys(local.data).length && !keep("restore", local)) return false;
      const merged = withLocal(decision.file, local.data, savesSince(meta));
      applyBackup(localStorage, merged);
      markSynced(decision.file);
      // What this device added goes up now: the next one may open before this one's checkpoint.
      await upload(wd, cloud);
      return hashData(merged.data) !== hashData(local.data);
    }
    case "upload":
      return upload(wd, cloud);
    default:
      return false;
  }
}

const markSynced = (file: CloudFile) =>
  writeJSON(META_KEY, {
    syncedAt: file.updatedAt,
    syncedHash: hashData(file.data),
    allSaves: true,
  } satisfies SyncMeta);

/**
 * Uploads local data if it changed since the last sync. Never over a cloud copy this device hasn't
 * seen: another one's upload since then is merged in first, here too (true when it was). `seen` is
 * the cloud as just read; without it, it's read now.
 */
async function upload(wd: WavedashSDK, seen?: CloudRead): Promise<boolean> {
  const before = cloudData(createBackup(localStorage).data);
  if (!Object.keys(before).length) return false;
  // A missing or corrupt cloud file needs the upload even if local matches the last sync.
  const force = !!seen && seen.kind !== "ok";
  if (hashData(before) === readMeta()?.syncedHash && !force) return false;
  lastUpload = Date.now();
  const cloud = seen ?? (await readCloudFile(wd));
  if (!cloud) {
    lastUpload += FAIL_GAP_MS;
    return false;
  }
  if (cloud.kind === "newer") {
    canSync = false;
    return false;
  }
  // Read again: the player may have moved while the cloud copy loaded.
  let local = createBackup(localStorage);
  let merged = false;
  const meta = readMeta();
  if (cloud.kind === "ok" && cloud.file.updatedAt !== meta?.syncedAt) {
    if (!keep("conflict", cloud.file)) return false;
    const data = mergeData(local.data, cloud.file.data, savesSince(meta));
    merged = hashData(data) !== hashData(local.data);
    if (merged) applyBackup(localStorage, { ...local, data });
    local = { ...local, data };
  }
  const file: CloudFile = { ...local, data: cloudData(local.data), updatedAt: Date.now() };
  const bytes = new TextEncoder().encode(JSON.stringify(file));
  const ok =
    (await wd.writeLocalFile(CLOUD_FILE, bytes)) && (await wd.uploadRemoteFile(CLOUD_FILE)).success;
  // Over the rate limit the SDK fails fast until its wait passes: no retry, the next checkpoint
  // (at least FAIL_GAP_MS later) tries again.
  if (ok) markSynced(file);
  else lastUpload += FAIL_GAP_MS;
  return merged;
}

function uploadIn(wait: number) {
  clearTimeout(uploadTimer);
  uploadTimer = undefined;
  const run = () => {
    uploadTimer = undefined;
    void serial(() => upload(sdk()!));
  };
  if (wait > 0) uploadTimer = setTimeout(run, wait);
  else run();
}

/**
 * A checkpoint (a win, the tab hiding): mirrors the stats, and uploads if the data changed since
 * the last sync, at most once per MIN_GAP_MS, with a trailing upload for changes inside the gap.
 * `hidden` uses a shorter gap, since a hidden tab may never run the trailing timer.
 */
export function saveToCloud(hidden = false) {
  if (!sdk()) return;
  reportStats();
  if (canSync) uploadIn(lastUpload + (hidden ? HIDDEN_GAP_MS : MIN_GAP_MS) - Date.now());
}

/**
 * A move in a game: an upload within MIN_GAP_MS, so closing the app (which may not let the hidden
 * tab's upload finish) costs at most that much of it on the next device.
 */
export function saveGameToCloud() {
  if (sdk() && canSync && !uploadTimer)
    uploadIn(Math.max(MIN_GAP_MS, lastUpload + MIN_GAP_MS - Date.now()));
}
