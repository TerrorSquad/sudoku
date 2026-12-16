import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Two devices on one Wavedash account: each its own storage and its own run of utils/wavedash.ts.
class Store {
  map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  key = (i: number) => [...this.map.keys()][i] ?? null;
  getItem = (k: string) => this.map.get(k) ?? null;
  setItem = (k: string, v: string) => void this.map.set(k, v);
  removeItem = (k: string) => void this.map.delete(k);
}

const cloud = { text: null as string | null, delay: 0, online: true };
const ok = <T>(data: T) => ({ success: true, data });
const wait = () => new Promise((resolve) => setTimeout(resolve, cloud.delay));

function makeSdk() {
  let local: Uint8Array | null = null;
  return {
    remoteFileExists: async () => {
      await wait();
      return cloud.online ? ok(cloud.text !== null) : { success: false, data: null };
    },
    downloadRemoteFile: async () => ((local = new TextEncoder().encode(cloud.text!)), ok("")),
    readLocalFile: async () => local,
    writeLocalFile: async (_: string, data: Uint8Array) => ((local = data), true),
    uploadRemoteFile: async () => {
      if (!cloud.online) return { success: false, data: null };
      cloud.text = new TextDecoder().decode(local!);
      return ok("");
    },
  };
}

async function device() {
  const store = new Store();
  const sdk = makeSdk();
  const use = () => {
    vi.stubGlobal("window", globalThis);
    vi.stubGlobal("localStorage", store);
    vi.stubGlobal("Wavedash", sdk);
  };
  // Starting the app: module state is fresh, storage stays.
  let app: typeof import("../utils/wavedash");
  const during = async <T>(run: () => T) => {
    use();
    const out = run();
    await vi.advanceTimersByTimeAsync(cloud.delay * 3 + 10);
    return out;
  };
  return {
    open: async () => {
      vi.resetModules();
      app = await import("../utils/wavedash");
      await during(() => void app.syncFromCloud());
    },
    checkpoint: () => during(() => app.saveToCloud(true)),
    move: () => during(() => app.saveGameToCloud()),
    resume: () => during(() => app.resumeFromCloud()),
    set: (key: string, v: unknown) => store.setItem(`sudoku_v1_${key}`, JSON.stringify(v)),
    remove: (key: string) => store.removeItem(`sudoku_v1_${key}`),
    get: (key: string) => JSON.parse(store.getItem(`sudoku_v1_${key}`) ?? "null"),
  };
}

const grid = Array.from({ length: 9 }, () => Array(9).fill(0));
const game = (extra: object) => ({
  currentBoard: grid,
  initialBoard: grid,
  solvedBoard: grid,
  notesBoard: grid,
  savedAt: Date.now(),
  ...extra,
});
const later = () => vi.advanceTimersByTimeAsync(120_000);

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-12-16T12:00:00Z") });
  Object.assign(cloud, { text: null, delay: 0, online: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("one account on two devices", () => {
  it("a game started on one goes on on the other: classic, Daily and X-Sudoku", async () => {
    const linux = await device();
    await linux.open();
    linux.set("save_hard", game({ difficulty: "hard", mistakes: 2 }));
    linux.set("save_daily", game({ difficulty: "medium", daily: "2026-12-16" }));
    linux.set("save_x_easy", game({ difficulty: "easy", variant: "x" }));
    await linux.move(); // no win and no hidden tab: moves alone reach the cloud
    await later();

    const mac = await device();
    await mac.open();
    expect(mac.get("save_hard").mistakes).toBe(2);
    expect(mac.get("save_daily").daily).toBe("2026-12-16");
    expect(mac.get("save_x_easy").variant).toBe("x");

    // Finished on the Mac, it doesn't come back from the Linux copy, even after a change there.
    await later();
    mac.remove("save_hard");
    await mac.checkpoint();
    linux.set("pref_sound", false);
    await linux.open();
    expect(linux.get("save_hard")).toBeNull();
    expect(linux.get("save_daily")).not.toBeNull();
  });

  it("an app left open on one never overwrites what the other earned", async () => {
    const mac = await device();
    const linux = await device();
    mac.set("achievements", { "first-win": 1 });
    await mac.open();
    await linux.open();
    await later();
    linux.set("achievements", { "first-win": 1, flawless: 2 });
    linux.set("score", { total: 500, perDifficulty: { medium: { wins: 3 } } });
    await linux.checkpoint();
    await later();

    // The Mac never restarted, and has a little of its own.
    mac.set("achievements", { "first-win": 1, "night-owl": 3 });
    await mac.checkpoint();
    const all = { "first-win": 1, flawless: 2, "night-owl": 3 };
    expect(mac.get("achievements")).toEqual(all);
    expect(mac.get("score").perDifficulty.medium.wins).toBe(3);
    await linux.open();
    expect(linux.get("achievements")).toEqual(all);
    expect(linux.get("score").total).toBe(500);
  });

  it("coming back to an open app takes in the other's play, and says so only then", async () => {
    const mac = await device();
    const linux = await device();
    mac.set("achievements", { "first-win": 1 });
    await mac.open();
    await linux.open();
    expect(await mac.resume()).toBe(false);
    linux.set("save_hard", game({ difficulty: "hard" }));
    await linux.checkpoint();
    await later();
    await linux.checkpoint();
    expect(await mac.resume()).toBe(true);
    expect(mac.get("save_hard")).not.toBeNull();
    expect(await mac.resume()).toBe(false);
  });

  it("a slow or failed first sync still catches up, without losing either side", async () => {
    const linux = await device();
    linux.set("achievements", { flawless: 2 });
    await linux.open();

    cloud.delay = 8000; // past the boot's wait
    const phone = await device();
    await phone.open();
    expect(phone.get("achievements")).toEqual({ flawless: 2 });

    cloud.delay = 0;
    cloud.online = false;
    const offline = await device();
    await offline.open();
    offline.set("achievements", { "night-owl": 3 });
    cloud.online = true;
    await offline.checkpoint();
    expect(offline.get("achievements")).toEqual({ flawless: 2, "night-owl": 3 });
  });
});
