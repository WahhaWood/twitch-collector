import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { campaigns, progress, twitchAccounts, wantedRewards } from "@/db/schema";
import { accountIdParam, ownedAccount } from "@/lib/accounts";
import { apiError, getCurrentUser } from "@/lib/auth";
import { effectiveStatus, watchableIds } from "@/lib/stats";
import { loadLive, loadRewards, relevantRewards } from "@/lib/stats-data";

// `?all=1` adds what the page hides by default: untouched campaigns that ended or that Twitch has not shown for a week.
export async function GET(req: Request, ctx: RouteContext<"/api/accounts/[id]/progress">) {
  const user = await getCurrentUser();
  if (!user) return apiError(401, "unauthorized", "Login required");
  const id = await accountIdParam(ctx.params);
  if (!id) return apiError(400, "bad_request", "Invalid account id");

  const [account] = await db()
    .select({
      id: twitchAccounts.id,
      login: twitchAccounts.login,
      displayName: twitchAccounts.displayName,
      status: twitchAccounts.status,
      lastSyncedAt: twitchAccounts.lastSyncedAt,
      farmSelected: twitchAccounts.farmSelected,
      farmWatchBadges: twitchAccounts.farmWatchBadges,
    })
    .from(twitchAccounts)
    .where(ownedAccount(user.id, id));
  if (!account) return apiError(404, "not_found", "Account not found");

  const now = new Date();
  const rows = await db()
    .select({
      campaignId: campaigns.id,
      kind: campaigns.kind,
      name: campaigns.name,
      campaignName: campaigns.campaignName,
      campaignExternalId: campaigns.campaignExternalId,
      accountLinkUrl: campaigns.accountLinkUrl,
      gameName: campaigns.gameName,
      imageUrl: campaigns.imageUrl,
      endsAt: campaigns.endsAt,
      requiredMinutes: campaigns.requiredMinutes,
      requiredSubs: campaigns.requiredSubs,
      minutesWatched: progress.minutesWatched,
      subsCurrent: progress.subsCurrent,
      status: progress.status,
      source: progress.source,
      accountConnected: progress.accountConnected,
      fetchedAt: progress.fetchedAt,
      wanted: sql<boolean>`${wantedRewards.campaignId} is not null`,
    })
    .from(progress)
    .innerJoin(campaigns, eq(campaigns.id, progress.campaignId))
    .leftJoin(wantedRewards, and(eq(wantedRewards.accountId, progress.accountId), eq(wantedRewards.campaignId, progress.campaignId)))
    .where(and(eq(progress.accountId, account.id), new URL(req.url).searchParams.has("all") ? undefined : relevantRewards(now)))
    .orderBy(asc(campaigns.endsAt), asc(campaigns.id));
  const items = rows.map((r) => ({ ...r, status: effectiveStatus(r.status, r.endsAt, now) }));
  const [channels, awarded] = await Promise.all([loadLive(watchableIds(items), now), loadRewards([account.id], 50)]);
  const live: Record<string, Omit<(typeof channels)[number], "campaignExternalId">[]> = {};
  for (const { campaignExternalId, ...c } of channels.sort((a, b) => (b.viewers ?? 0) - (a.viewers ?? 0))) {
    (live[campaignExternalId] ??= []).push(c);
  }
  return Response.json({ account, items, live, rewards: awarded.map((r) => ({ name: r.name, imageUrl: r.imageUrl, awardedAt: r.awardedAt })) });
}
