import { describe, expect, it } from "vitest";
import { CHANNEL_VIEW_MAX_AGE_MS, newestTwitchProgress, readFreshness, REWARD_VIEW_MAX_AGE_MS } from "./view-freshness";

const now = Date.parse("2026-12-17T03:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("panel freshness", () => {
  it("uses confirmed Twitch snapshots, not manual entries or invalid values", () => {
    expect(newestTwitchProgress([
      { source: "manual", fetchedAt: iso(now) },
      { source: "twitch", fetchedAt: iso(now - 1000) },
      { source: "twitch", fetchedAt: "invalid" },
      { source: "twitch", fetchedAt: iso(now - 5000) },
    ])).toBe(iso(now - 1000));
    expect(newestTwitchProgress([{ source: "manual", fetchedAt: iso(now) }])).toBeNull();
  });

  it("distinguishes stale, unavailable and waiting from recent data", () => {
    expect(readFreshness(null, now, CHANNEL_VIEW_MAX_AGE_MS)).toBe("missing");
    expect(readFreshness("invalid", now, CHANNEL_VIEW_MAX_AGE_MS)).toBe("missing");
    expect(readFreshness(iso(now), 0, CHANNEL_VIEW_MAX_AGE_MS)).toBe("waiting");
    expect(readFreshness(iso(now - CHANNEL_VIEW_MAX_AGE_MS), now, CHANNEL_VIEW_MAX_AGE_MS)).toBe("recent");
    expect(readFreshness(iso(now - CHANNEL_VIEW_MAX_AGE_MS - 1), now, CHANNEL_VIEW_MAX_AGE_MS)).toBe("stale");
    expect(readFreshness(iso(now + 90_000), now, REWARD_VIEW_MAX_AGE_MS)).toBe("stale");
  });
});
