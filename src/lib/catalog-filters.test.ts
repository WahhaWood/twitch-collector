import { describe, expect, it } from "vitest";
import { catalogPeriod, isWatchBadge } from "./catalog-filters";

describe("catalog watch badge filter", () => {
  it.each([null, 0])("includes a badge with positive watch minutes and %s required subscriptions", (requiredSubs) => {
    expect(isWatchBadge({ kind: "badge", requiredMinutes: 30, requiredSubs })).toBe(true);
  });

  it.each([null, 0, -1, NaN, Infinity])("does not infer that %s minutes are required", (requiredMinutes) => {
    expect(isWatchBadge({ kind: "badge", requiredMinutes, requiredSubs: null })).toBe(false);
  });

  it("excludes drops and badges that also require subscriptions", () => {
    expect(isWatchBadge({ kind: "drop", requiredMinutes: 30, requiredSubs: null })).toBe(false);
    expect(isWatchBadge({ kind: "badge", requiredMinutes: 30, requiredSubs: 1 })).toBe(false);
  });
});

it("splits the catalog into running and upcoming campaigns", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const at = (h: number) => new Date(now + h * 3_600_000).toISOString();
  expect(catalogPeriod({ startsAt: null, endsAt: null }, now)).toBe("active");
  expect(catalogPeriod({ startsAt: at(-1), endsAt: at(1) }, now)).toBe("active");
  expect(catalogPeriod({ startsAt: at(0), endsAt: at(1) }, now)).toBe("active");
  expect(catalogPeriod({ startsAt: at(1), endsAt: at(2) }, now)).toBe("upcoming");
  expect(catalogPeriod({ startsAt: at(2), endsAt: at(1) }, now)).toBeNull();
  expect(catalogPeriod({ startsAt: at(-2), endsAt: at(0) }, now)).toBeNull();
});
