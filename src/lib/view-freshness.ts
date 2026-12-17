export const REWARD_VIEW_MAX_AGE_MS = 30 * 60_000;
export const CHANNEL_VIEW_MAX_AGE_MS = 5 * 60_000;

export type Freshness = "waiting" | "missing" | "recent" | "stale";

function timestamp(value: string | null | undefined) {
  return value ? Date.parse(value) : NaN;
}

export function readFreshness(value: string | null | undefined, now: number, maxAge: number): Freshness {
  const at = timestamp(value);
  if (!Number.isFinite(at)) return "missing";
  if (!now) return "waiting";
  return at > now + 60_000 || now - at > maxAge ? "stale" : "recent";
}

export function newestTwitchProgress(items: readonly { source: string; fetchedAt?: string | null }[]): string | null {
  let best = -Infinity;
  let value: string | null = null;
  for (const item of items) {
    if (item.source !== "twitch" || !item.fetchedAt) continue;
    const at = timestamp(item.fetchedAt);
    if (at > best) {
      best = at;
      value = item.fetchedAt;
    }
  }
  return value;
}
