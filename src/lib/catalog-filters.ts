import type { CatalogItem } from "./client";

export function isWatchBadge({ kind, requiredMinutes, requiredSubs }: Pick<CatalogItem, "kind" | "requiredMinutes" | "requiredSubs">) {
  return kind === "badge"
    && typeof requiredMinutes === "number" && Number.isFinite(requiredMinutes) && requiredMinutes > 0
    && (requiredSubs === null || requiredSubs === 0);
}
