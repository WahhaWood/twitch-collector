import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StatItem } from "./stats";
import { TwitchError } from "./twitch";
import { STALL_FIRST_MS, stopAll, streakChanges, tick, TICK_MS } from "./worker";

// The worker loop with the database, Twitch and the sync replaced; time is the `now` given to tick().
const m = vi.hoisted(() => ({
  accounts: [] as Record<string, unknown>[],
  streaks: [] as Record<string, unknown>[],
  items: [] as unknown[],
  updates: [] as { table: string; set: Record<string, unknown> }[],
  inserts: [] as Record<string, unknown>[],
  listFails: false,
  streakUpdateFails: false,
  sync: vi.fn(),
  fetchChannels: vi.fn(),
  head: vi.fn(),
  notify: vi.fn(),
  loadItems: vi.fn(),
}));

vi.mock("@/db", async () => {
  const { getTableName } = await import("drizzle-orm");
  type Table = Parameters<typeof getTableName>[0];
  return {
    db: () => ({
      select: () => ({
        from: (t: Table) => ({
          where: async () => {
            if (m.listFails) throw new Error("db down");
            return structuredClone(getTableName(t) === "twitch_accounts" ? m.accounts : m.streaks);
          },
        }),
      }),
      update: (t: Table) => ({
        set: (set: Record<string, unknown>) => {
          const table = getTableName(t);
          m.updates.push({ table, set });
          const done = table === "streak_channels" && m.streakUpdateFails
            ? Promise.reject(Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("timeout"), { code: "57014" }) }))
            : Promise.resolve([{ id: 1 }]);
          return { where: () => Object.assign(done, { returning: () => done }) };
        },
      }),
      insert: () => ({ values: (v: Record<string, unknown>) => (m.inserts.push(v), { onConflictDoNothing: async () => undefined }) }),
    }),
  };
});
vi.mock("./env", () => ({ env: () => ({ SESSION_SECRET: "fixture-secret-0123" }) }));
vi.mock("./notify", () => ({ notify: m.notify }));
vi.mock("./sync", () => ({ syncAccount: m.sync, withFreshToken: (_: unknown, fn: (t: string) => unknown) => fn("token") }));
vi.mock("./stats-data", () => ({
  loadItems: m.loadItems,
  loadLive: async (ids: string[]) =>
    ids.flatMap((id) => ["one", "two"].map((login, i) => ({ campaignExternalId: id, login, displayName: login, viewers: 9 - i, title: null, avatarUrl: null }))),
  loadSkipped: async () => [],
  loadWanted: async () => new Map(),
}));
vi.mock("./watch", () => ({
  claimPoints: vi.fn(),
  fetchChannels: m.fetchChannels,
  fetchChannel: async (_: string, login: string) => channel(login),
  fetchPlaylistUrl: async () => "https://playlist.invalid/",
  headNewSegments: m.head,
  sendMinuteWatched: async () => true,
}));

const channel = (login: string) => ({
  channelId: `id-${login}`, login, displayName: login, avatarUrl: null, broadcastId: "b1", liveSince: null, watchStreak: 0,
  game: null, points: null, pointsLook: { iconUrl: null, name: null },
});
const T0 = Date.parse("2026-12-22T12:00:00Z");
const account = (over = {}) => ({
  id: 1, login: "private_login", twitchUserId: "5", autoWatch: true, autoClaimPoints: false, farmSelected: false, farmWatchBadges: false,
  credentialGeneration: 3, lastSyncedAt: null, watching: null, workerStatus: null, ...over,
});
const drop = (minutesWatched: number): StatItem => ({
  accountId: 1, campaignId: 1, campaignExternalId: "camp", campaignName: "Camp", gameName: "G", name: "R", kind: "drop", imageUrl: null,
  requiredMinutes: 600, requiredSubs: null, minutesWatched, subsCurrent: null, status: "in_progress", endsAt: new Date(T0 + 48 * 3_600_000),
  accountConnected: null, accountLinkUrl: null,
});
const statuses = () => m.updates.filter((u) => u.table === "twitch_accounts" && "workerStatus" in u.set).map((u) => u.set as { watching: { login: string }[] | null; workerStatus: { state: string; detail: string | null } | null });
const settle = () => new Promise((r) => setTimeout(r, 0));

let now: number;
async function run(ms: number) {
  for (const end = now + ms; now < end; now += TICK_MS) {
    await tick(now);
    await settle();
  }
}

describe("worker loop", () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

  beforeEach(async () => {
    await stopAll();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    Object.assign(m, { accounts: [account()], streaks: [], updates: [], inserts: [], listFails: false, streakUpdateFails: false });
    m.sync.mockReset().mockResolvedValue({ status: "ok" });
    m.head.mockReset().mockResolvedValue(true);
    m.fetchChannels.mockReset().mockImplementation(async (_: string, logins: string[]) => new Map(logins.map((l) => [l, channel(l)])));
    m.loadItems.mockReset().mockImplementation(async () => [drop(10)]);
    now = T0;
  });

  it("does not blame a channel for frozen minutes while syncs fail, and does once a sync succeeds", async () => {
    await run(TICK_MS);
    expect(statuses().at(-1)?.watching?.map((w) => w.login)).toEqual(["one"]);
    m.sync.mockResolvedValue({ status: "failed", code: "unavailable" });
    await run(STALL_FIRST_MS * 2);
    expect(statuses().at(-1)?.watching?.map((w) => w.login)).toEqual(["one"]);
    m.sync.mockResolvedValue({ status: "ok" });
    await run(5 * 60_000);
    expect(statuses().at(-1)?.watching?.map((w) => w.login)).toEqual(["two"]);
    expect(m.inserts).toEqual([]);
  });

  it("keeps watching while a sync is still running", async () => {
    await run(TICK_MS);
    let finish = () => {};
    m.sync.mockImplementation(() => new Promise((r) => { finish = () => r({ status: "ok" }); }));
    await run(20 * 60_000);
    expect(m.sync).toHaveBeenCalledTimes(2);
    expect(m.head.mock.calls.length).toBeGreaterThan(55);
    finish();
  });

  it("keeps open channels through planning errors and a database outage", async () => {
    await run(TICK_MS);
    m.loadItems.mockRejectedValue(new Error("db down"));
    m.listFails = true;
    m.sync.mockResolvedValue({ status: "failed", code: "internal" });
    m.head.mockClear();
    await run(9 * 60_000);
    expect(m.head.mock.calls.length).toBeGreaterThan(24);
    expect(statuses().at(-1)?.workerStatus?.state).toBe("watching");
  });

  it("syncs an account that watches nothing, four times an hour", async () => {
    m.accounts = [account({ autoWatch: false })];
    await run(60 * 60_000);
    expect(m.sync).toHaveBeenCalledTimes(4);
    expect(m.head).not.toHaveBeenCalled();
  });

  it("expires a rejected account within its credential generation and alerts once", async () => {
    m.accounts = [account({ autoWatch: false })];
    m.streaks = [{ id: 4, accountId: 1, login: "s", live: false, watchedSeconds: 0, points: false }];
    m.fetchChannels.mockRejectedValue(new TwitchError("unauthorized", "x"));
    m.sync.mockResolvedValue({ status: "failed", code: "token_expired" });
    await run(TICK_MS);
    expect(m.updates.some((u) => u.set.status === "expired")).toBe(true);
    expect(m.notify).toHaveBeenCalledTimes(1);
  });

  it("writes an unchanged status about once a minute", async () => {
    await run(10 * 60_000);
    expect(statuses().length).toBeLessThanOrEqual(12);
    expect(statuses().length).toBeGreaterThanOrEqual(9);
  });

  it("prints no account or channel names in public logs", async () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    m.loadItems.mockImplementation(async () => [drop(10)]);
    await run(STALL_FIRST_MS + 5 * 60_000);
    const text = [...log.mock.calls, ...error.mock.calls].flat().join("\n");
    expect(text).toMatch(/\[#1\] watching ch-[0-9a-f]{6}/);
    expect(text).not.toMatch(/private_login|\bone\b|\btwo\b/);
  });

  it("serializes background syncs across accounts", async () => {
    m.accounts = [account({ id: 1, autoWatch: false }), account({ id: 2, login: "second", autoWatch: false })];
    let inFlight = 0;
    let maxInFlight = 0;
    const finishes: (() => void)[] = [];
    m.sync.mockImplementation(() => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        finishes.push(() => {
          inFlight--;
          resolve({ status: "ok" });
        });
      });
    });
    await tick(now);
    await settle();
    expect(m.sync).toHaveBeenCalledTimes(1);
    expect(maxInFlight).toBe(1);
    finishes.shift()!();
    await settle();
    await settle();
    expect(m.sync).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(1);
    finishes.shift()!();
    await settle();
  });

  it("does not escalate failures during backoff when streak saves fail", async () => {
    m.streaks = [{ id: 4, accountId: 1, login: "s", displayName: "s", avatarUrl: null, live: true, broadcastId: "b1", liveSince: new Date(T0), watchedSeconds: 0, points: false }];
    await run(TICK_MS);
    m.streakUpdateFails = true;
    m.loadItems.mockRejectedValue(Object.assign(new Error("Failed query"), { cause: Object.assign(new Error("timeout"), { code: "57014" }) }));
    m.head.mockClear();
    // 4 minutes covers backoff windows of 60 s + 120 s (at most 2 planning retries, never 5 alerts).
    await run(4 * 60_000);
    expect(m.head.mock.calls.length).toBeGreaterThan(20);
    expect(m.notify).not.toHaveBeenCalled();
  });
});

describe("streakChanges", () => {
  const row = { live: true, displayName: "s", avatarUrl: null, streakCount: 0, pointsBalance: null, pointsIconUrl: null, pointsName: null, broadcastId: "b1", liveSince: new Date(T0), watchedSeconds: 300 } as Parameters<typeof streakChanges>[0];

  it("is empty when nothing moved, resets the time on a new broadcast, keeps it when the stream ends", () => {
    expect(streakChanges(row, { ...channel("s"), liveSince: new Date(T0) })).toEqual({});
    expect(streakChanges(row, { ...channel("s"), broadcastId: "b2", liveSince: new Date(T0 + 1) })).toEqual({ broadcastId: "b2", liveSince: new Date(T0 + 1), watchedSeconds: 0 });
    expect(streakChanges(row, { ...channel("s"), broadcastId: null })).toEqual({ live: false });
    expect(streakChanges(row, null)).toEqual({ live: false });
  });
});
