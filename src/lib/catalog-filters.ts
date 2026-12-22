import type { CatalogItem } from "./client";

// `now` is the server's time of the answer: the list and its periods must agree.
export function catalogPeriod({ startsAt, endsAt }: Pick<CatalogItem, "startsAt" | "endsAt">, now: number): "active" | "upcoming" | null {
  const start = startsAt ? Date.parse(startsAt) : -Infinity;
  const end = endsAt ? Date.parse(endsAt) : Infinity;
  if (start > now) return end > start ? "upcoming" : null;
  return end > now ? "active" : null;
}

export function isWatchBadge({ kind, requiredMinutes, requiredSubs }: Pick<CatalogItem, "kind" | "requiredMinutes" | "requiredSubs">) {
  return kind === "badge"
    && typeof requiredMinutes === "number" && Number.isFinite(requiredMinutes) && requiredMinutes > 0
    && (requiredSubs === null || requiredSubs === 0);
}
