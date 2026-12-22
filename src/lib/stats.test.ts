import { describe, expect, it } from "vitest";
import {
  byGame,
  calendarRange,
  campaignActive,
  dailySeries,
  dayKey,
  effectiveStatus,
  farmFilter,
  NO_PROGRESS_COOLDOWN_MS,
  onlyWanted,
  plan,
  risk,
  skipActive,
  skipRetryAt,
  type StatItem,
  streak,
  summarizeCampaigns,
  syncHealth,
  totals,
  validTimeZone,
  watchedPerSync,
} from "./stats";

const now = new Date("2026-10-30T12:00:00Z");
const h = (hours: number) => new Date(now.getTime() + hours * 3_600_000);

function item(over: Partial<StatItem>): StatItem {
  return {
    accountId: 1,
    campaignId: 1,
    campaignExternalId: "camp-a",
    campaignName: "Camp A",
    gameName: "Game A",
    name: "Reward",
    kind: "drop",
    imageUrl: null,
    requiredMinutes: 60,
    requiredSubs: null,
    minutesWatched: 0,
    subsCurrent: null,
    status: "not_started",
    endsAt: h(48),
    accountConnected: null,
    accountLinkUrl: null,
    ...over,
  };
}

describe("time buckets", () => {
  it("splits days at the viewer's midnight", () => {
    const late = new Date("2026-10-30T22:30:00Z");
    expect(dayKey(late, "UTC")).toBe("2026-10-30");
    expect(dayKey(late, "Europe/Moscow")).toBe("2026-10-31");
  });

  it("uses civil days for both DST transitions and the exact lower query boundary", () => {
    const zone = "America/New_York";
    const spring = new Date("2026-03-09T04:30:00Z");
    const autumn = new Date("2026-11-02T05:30:00Z");
    expect(dailySeries([], [], 3, spring, zone).map((p) => p.day)).toEqual(["2026-03-07", "2026-03-08", "2026-03-09"]);
    expect(dailySeries([], [], 3, autumn, zone).map((p) => p.day)).toEqual(["2026-10-31", "2026-11-01", "2026-11-02"]);
    expect(calendarRange(2, spring, zone).since.toISOString()).toBe("2026-03-08T05:00:00.000Z");
    expect(calendarRange(2, autumn, zone).since.toISOString()).toBe("2026-11-01T04:00:00.000Z");
  });

  it("treats campaign bounds as start-inclusive and end-exclusive", () => {
    expect(campaignActive(item({ startsAt: now }), now)).toBe(true);
    expect(campaignActive(item({ endsAt: now }), now)).toBe(false);
    const future = item({ startsAt: h(1), status: "in_progress", minutesWatched: 60 });
    expect(plan([future], [], now, new Set(), true)).toEqual([]);
    expect(totals([future], now)).toMatchObject({ activeCampaigns: 0, ready: 0 });
  });

  it("falls back to UTC for bad zones", () => {
    expect(validTimeZone("Mars/Base")).toBe("UTC");
    expect(validTimeZone(null)).toBe("UTC");
    expect(validTimeZone("Europe/Kyiv")).toBe("Europe/Kyiv");
  });
});

describe("watched minutes", () => {
  it("counts a campaign's drops once and overlapping campaigns once per sync", () => {
    const at = h(-1);
    const points = watchedPerSync([
      { accountId: 1, campaignKey: "a", at, delta: 15 },
      { accountId: 1, campaignKey: "a", at, delta: 15 },
      { accountId: 1, campaignKey: "b", at, delta: 10 },
      { accountId: 2, campaignKey: "a", at, delta: 5 },
      { accountId: 1, campaignKey: "a", at: h(-2), delta: 0 },
    ]);
    expect(points.sort((x, y) => x.accountId - y.accountId).map((p) => p.minutes)).toEqual([15, 5]);
  });

  it("builds a zero-filled daily series and a streak", () => {
    const daily = dailySeries(
      [
        { accountId: 1, campaignKey: "a", at: h(-1), delta: 30 },
        { accountId: 1, campaignKey: "a", at: h(-25), delta: 20 },
        { accountId: 1, campaignKey: "a", at: h(-24 * 40), delta: 99 },
      ],
      [{ accountId: 1, awardedAt: h(-2) }],
      7,
      now,
      "UTC",
    );
    expect(daily).toHaveLength(7);
    expect(daily.at(-1)).toEqual({ day: "2026-10-30", minutes: 30, rewards: 1 });
    expect(daily.at(-2)?.minutes).toBe(20);
    expect(daily.reduce((s, d) => s + d.minutes, 0)).toBe(50);
    expect(streak(daily)).toBe(2);
  });

  it("keeps a streak alive before today's first watch", () => {
    const d = (minutes: number) => ({ day: "", minutes, rewards: 0 });
    expect(streak([d(5), d(5), d(0)])).toBe(2);
    expect(streak([d(5), d(0), d(0)])).toBe(0);
  });
});

describe("campaign summary and risk", () => {
  it("rates deadlines", () => {
    expect(risk(120, h(1), now)).toBe("impossible");
    expect(risk(120, h(4), now)).toBe("tight");
    expect(risk(120, h(48), now)).toBe("ok");
    expect(risk(null, h(48), now)).toBeNull();
  });

  it("groups drops by campaign and finds the next reward", () => {
    const [c] = summarizeCampaigns(
      [
        item({ campaignId: 1, name: "Part 1", requiredMinutes: 60, minutesWatched: 60, status: "claimed" }),
        item({ campaignId: 2, name: "Part 2", requiredMinutes: 120, minutesWatched: 70, status: "in_progress" }),
        item({ campaignId: 3, name: "Part 3", requiredMinutes: 240, minutesWatched: 70, status: "in_progress" }),
      ],
      now,
    );
    expect(c).toMatchObject({ drops: 3, claimed: 1, ready: 0, started: true, remainingMinutes: 170, next: { name: "Part 2", remainingMinutes: 50 }, risk: "ok" });
    expect(summarizeCampaigns([item({ endsAt: h(0.5) })], now)[0]).toMatchObject({ started: false, risk: "impossible" });
  });

  it("keeps sub rewards apart from the watch goal", () => {
    const [c] = summarizeCampaigns(
      [
        item({ campaignId: 1, name: "Melissa 1", imageUrl: "sub.png", requiredMinutes: 0, requiredSubs: 1, subsCurrent: 0 }),
        item({ campaignId: 2, name: "Melissa 2", imageUrl: "watch.png", requiredMinutes: 60 }),
      ],
      now,
    );
    expect(c).toMatchObject({ pending: 1, remainingMinutes: 60, next: { name: "Melissa 2", imageUrl: "watch.png" } });
    expect(c.subDrops).toEqual([{ name: "Melissa 1", imageUrl: "sub.png", subs: 0, requiredSubs: 1 }]);
    const [subbed] = summarizeCampaigns([item({ requiredMinutes: 0, requiredSubs: 1, subsCurrent: 1, status: "in_progress" })], now);
    expect(subbed).toMatchObject({ ready: 1, subDrops: [] });
  });

  it("does not guess remaining time when progress is unknown", () => {
    const [c] = summarizeCampaigns([item({ status: "unknown", minutesWatched: null })], now);
    expect(c.remainingMinutes).toBeNull();
    expect(c.risk).toBeNull();
  });
});

describe("onlyWanted", () => {
  const items = [
    item({ campaignExternalId: "a", campaignId: 1, requiredMinutes: 30 }),
    item({ campaignExternalId: "a", campaignId: 2, requiredMinutes: 120 }),
    item({ campaignExternalId: "b", campaignId: 3, kind: "badge" }),
  ];

  it("keeps everything while the mode is off", () => {
    expect(onlyWanted(items, null)).toHaveLength(3);
  });

  it("plans only campaigns with a marked reward and stops at the marked reward", () => {
    const p = plan(onlyWanted(items, new Set([1])), [], now);
    expect(p.map((x) => x.key)).toEqual(["a"]);
    expect(p[0].remainingMinutes).toBe(30);
  });

  it("plans nothing when nothing is marked or the marked reward is done", () => {
    expect(plan(onlyWanted(items, new Set()), [], now)).toEqual([]);
    const done = [...items.slice(1), item({ campaignExternalId: "a", campaignId: 1, requiredMinutes: 30, status: "claimed", minutesWatched: 30 })];
    expect(plan(onlyWanted(done, new Set([1])), [], now)).toEqual([]);
  });
});

describe("watch badges only", () => {
  const items = [
    item({ campaignExternalId: "a", campaignId: 1, requiredMinutes: 30 }),
    item({ campaignExternalId: "b", campaignId: 2, kind: "badge", requiredMinutes: 60 }),
    item({ campaignExternalId: "c", campaignId: 3, kind: "badge", requiredMinutes: 0, requiredSubs: 1 }),
    item({ campaignExternalId: "d", campaignId: 4, kind: "badge", requiredMinutes: 60, requiredSubs: 1 }),
  ];

  it("keeps only badges that watch time alone earns", () => {
    expect(onlyWanted(items, "watch-badges").map((i) => i.campaignId)).toEqual([2]);
  });

  it("is chosen by the account switches", () => {
    const off = { farmSelected: false, farmWatchBadges: false };
    expect(farmFilter(off, new Set([1]))).toBeNull();
    expect(farmFilter({ ...off, farmSelected: true }, undefined)).toEqual(new Set());
    expect(farmFilter({ ...off, farmWatchBadges: true }, new Set([1]))).toBe("watch-badges");
  });
});

describe("plan", () => {
  const live = [
    { campaignExternalId: "camp-b", login: "small", displayName: "Small", viewers: 10, title: null, avatarUrl: null },
    { campaignExternalId: "camp-b", login: "big", displayName: "Big", viewers: 1000, title: null, avatarUrl: null },
  ];

  it("puts claims first, then the most urgent feasible campaign, then links", () => {
    const items = [
      item({ campaignExternalId: "relaxed", campaignId: 1, endsAt: h(24 * 10) }),
      item({ campaignExternalId: "camp-b", campaignId: 2, endsAt: h(5) }),
      item({ campaignExternalId: "ready", campaignId: 3, minutesWatched: 60, status: "in_progress" }),
      item({ campaignExternalId: "link", campaignId: 4, accountConnected: false, accountLinkUrl: "https://link" }),
      item({ campaignExternalId: "lost", campaignId: 5, endsAt: h(0.5) }),
      item({ campaignExternalId: "done", campaignId: 6, status: "claimed", minutesWatched: 60 }),
      item({ campaignExternalId: "ended", campaignId: 7, endsAt: h(-1) }),
      item({ campaignExternalId: "sub", campaignId: 8, requiredMinutes: 0, requiredSubs: 1, subsCurrent: 0 }),
    ];
    const p = plan(items, live, now);
    expect(p.map((x) => [x.key, x.action])).toEqual([
      ["ready", "claim"],
      ["camp-b", "watch"],
      ["relaxed", "watch"],
      ["lost", "watch"],
      ["link", "link"],
    ]);
    expect(p[1].channels.map((c) => c.login)).toEqual(["big", "small"]);
    expect(p[3].risk).toBe("impossible");
  });

  it("leaves out skipped campaigns", () => {
    const items = [
      item({ campaignExternalId: "lost", campaignId: 1, endsAt: h(0.5) }),
      item({ campaignExternalId: null, campaignName: "No id", campaignId: 2 }),
      item({ campaignExternalId: "kept", campaignId: 3 }),
    ];
    expect(plan(items, [], now, new Set(["lost", "name:No id"])).map((x) => x.key)).toEqual(["kept"]);
  });
});

describe("effectiveStatus", () => {
  it("expires open rows past the end date but keeps claimed ones", () => {
    expect(effectiveStatus("not_started", h(-1), now)).toBe("expired");
    expect(effectiveStatus("unknown", h(-1), now)).toBe("expired");
    expect(effectiveStatus("claimed", h(-1), now)).toBe("claimed");
    expect(effectiveStatus("in_progress", h(1), now)).toBe("in_progress");
    expect(effectiveStatus("in_progress", null, now)).toBe("in_progress");
  });
});

describe("aggregates", () => {
  it("breaks down by game without double counting campaign minutes", () => {
    const games = byGame(
      [
        item({ campaignId: 1, minutesWatched: 30, status: "in_progress" }),
        item({ campaignId: 2, minutesWatched: 30, status: "in_progress", requiredMinutes: 120 }),
        item({ campaignId: 3, gameName: null, campaignExternalId: "x", status: "claimed", minutesWatched: 60 }),
      ],
      now,
    );
    expect(games.map((g) => g.game)).toEqual(["Без игры (награды каналов)", "Game A"]); // most watched first
    expect(games[1]).toMatchObject({ drops: 2, inProgress: 2, watched: 30, remaining: 90 });
    expect(games[0]).toMatchObject({ claimed: 1, watched: 60, remaining: 0 });
  });

  it("summarizes sync health without connect events", () => {
    const run = (status: "ok" | "failed", sec: number, errorCode: string | null = null) => ({
      status,
      startedAt: h(-1),
      finishedAt: new Date(h(-1).getTime() + sec * 1000),
      errorCode,
    });
    const s = syncHealth([run("ok", 2), run("ok", 4), run("failed", 1, "rate_limited"), run("ok", 0, "account_connected")], now);
    expect(s).toMatchObject({ runs: 3, ok: 2, failed: 1, avgSeconds: 3, lastError: { code: "rate_limited" } });
    expect(s.okRate).toBeCloseTo(2 / 3);
  });

  it("counts an abandoned sync run as failed and ignores one still going", () => {
    const open = (minutesAgo: number) => ({ status: null, startedAt: new Date(now.getTime() - minutesAgo * 60_000), finishedAt: null, errorCode: null });
    expect(syncHealth([open(11), open(1)], now)).toMatchObject({ runs: 1, ok: 0, failed: 1, okRate: 0, lastError: { code: "timeout" } });
  });

  it("totals statuses and remaining work", () => {
    const t = totals(
      [
        item({ campaignId: 1, status: "claimed", minutesWatched: 60 }),
        item({ campaignId: 2, status: "in_progress", minutesWatched: 60 }),
        item({ campaignId: 3, campaignExternalId: "b", status: "in_progress", minutesWatched: 20 }),
        item({ campaignId: 4, campaignExternalId: "c", status: "unknown", minutesWatched: null }),
      ],
      now,
    );
    expect(t).toMatchObject({ drops: 4, claimed: 1, inProgress: 2, ready: 1, unknown: 1, activeCampaigns: 3, remainingMinutes: 40 });
    expect(t.atRisk).toBe(0);
    expect(t.completion).toBeCloseTo(1 / 3);
  });
});

describe("skip cooldown", () => {
  const at = new Date("2026-10-30T10:00:00Z");

  it("keeps user skips forever and no_progress skips for the cooldown", () => {
    const later = new Date(at.getTime() + NO_PROGRESS_COOLDOWN_MS + 1);
    expect(skipActive({ reason: "user", createdAt: at }, later)).toBe(true);
    expect(skipActive({ reason: "no_progress", createdAt: at }, new Date(at.getTime() + 60_000))).toBe(true);
    expect(skipActive({ reason: "no_progress", createdAt: at }, later)).toBe(false);
    expect(skipRetryAt({ reason: "user", createdAt: at })).toBeNull();
    expect(skipRetryAt({ reason: "no_progress", createdAt: at })?.getTime()).toBe(at.getTime() + NO_PROGRESS_COOLDOWN_MS);
  });
});
