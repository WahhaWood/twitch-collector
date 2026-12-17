import { describe, expect, it } from "vitest";
import { isWatchBadge } from "./catalog-filters";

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
