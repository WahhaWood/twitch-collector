// Loads one user's rows and turns them into stats / plan via the pure functions in stats.ts.
import { and, asc, count, desc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { campaigns, liveChannels, progress, progressHistory, rewards, skippedCampaigns, syncRuns, twitchAccounts, wantedRewards } from "@/db/schema";
import {
  byGame,
  calendarRange,
  campaignActive,
  dailySeries,
  effectiveStatus,
  farmFilter,
  onlyWanted,
  plan,
  skipActive,
  skipRetryAt,
  type StatItem,
  streak,
  summarizeCampaigns,
  syncHealth,
  totals,
  watchableIds,
  watchedPerSync,
} from "./stats";

const MIN = 60_000;
const LIVE_FRESH_MS = 45 * MIN; // a channel seen by an older sync may have gone offline

export async function loadAccounts(userId: number) {
  return db()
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
    .where(eq(twitchAccounts.userId, userId))
    .orderBy(asc(twitchAccounts.id));
}

const SEEN_MS = 7 * 24 * 60 * MIN;

const notEnded = (now: Date) => or(isNull(campaigns.endsAt), gt(campaigns.endsAt, now));

// Progress rows worth loading: anything started, claimed or marked, and open campaigns Twitch still shows. The rest
// (thousands of channel badges nobody streams now, or that ended untouched) only cost traffic. Expects progress joined with campaigns.
export function relevantRewards(now: Date) {
  return or(
    inArray(progress.status, ["in_progress", "claimed"]),
    gt(progress.minutesWatched, 0),
    gt(progress.subsCurrent, 0),
    sql`exists (select 1 from ${wantedRewards} where ${wantedRewards.accountId} = ${progress.accountId} and ${wantedRewards.campaignId} = ${progress.campaignId})`,
    and(notEnded(now), gt(campaigns.lastSeenAt, new Date(now.getTime() - SEEN_MS))),
  );
}

// `openOnly`: skip campaigns that already ended (the worker and the plan never act on them).
export async function loadItems(accountIds: number[], now = new Date(), openOnly = false, excludeFuture = false): Promise<StatItem[]> {
  if (!accountIds.length) return [];
  const rows = await db()
    .select({
      accountId: progress.accountId,
      campaignId: campaigns.id,
      campaignExternalId: campaigns.campaignExternalId,
      campaignName: campaigns.campaignName,
      gameName: campaigns.gameName,
      name: campaigns.name,
      kind: campaigns.kind,
      imageUrl: campaigns.imageUrl,
      requiredMinutes: campaigns.requiredMinutes,
      requiredSubs: campaigns.requiredSubs,
      minutesWatched: progress.minutesWatched,
      subsCurrent: progress.subsCurrent,
      status: progress.status,
      startsAt: campaigns.startsAt,
      endsAt: campaigns.endsAt,
      accountConnected: progress.accountConnected,
      accountLinkUrl: campaigns.accountLinkUrl,
    })
    .from(progress)
    .innerJoin(campaigns, eq(campaigns.id, progress.campaignId))
    .where(and(
      inArray(progress.accountId, accountIds),
      relevantRewards(now),
      openOnly ? notEnded(now) : undefined,
      openOnly && excludeFuture ? or(isNull(campaigns.startsAt), lte(campaigns.startsAt, now)) : undefined,
    ));
  return rows.map((r) => ({ ...r, status: effectiveStatus(r.status, r.endsAt, now) }));
}

async function loadHistory(accountIds: number[], since: Date, until: Date) {
  if (!accountIds.length) return [];
  return db()
    .select({
      accountId: progressHistory.accountId,
      campaignKey: sql<string>`coalesce(${campaigns.campaignExternalId}, 'name:' || coalesce(${campaigns.campaignName}, ${campaigns.name}))`,
      at: progressHistory.at,
      delta: progressHistory.delta,
    })
    .from(progressHistory)
    .innerJoin(campaigns, eq(campaigns.id, progressHistory.campaignId))
    .where(and(inArray(progressHistory.accountId, accountIds), gte(progressHistory.at, since), lte(progressHistory.at, until), gt(progressHistory.delta, 0)));
}

export async function loadRewards(accountIds: number[], limit?: number, offset = 0, range?: { since?: Date; until: Date }) {
  if (!accountIds.length) return [];
  const q = db()
    .select({ accountId: rewards.accountId, name: rewards.name, imageUrl: rewards.imageUrl, awardedAt: rewards.awardedAt })
    .from(rewards)
    .where(and(inArray(rewards.accountId, accountIds), range?.since ? gte(rewards.awardedAt, range.since) : undefined, range ? lte(rewards.awardedAt, range.until) : undefined))
    .orderBy(desc(rewards.awardedAt), desc(rewards.id));
  return limit ? q.limit(limit).offset(offset) : q;
}

export async function loadLive(campaignExternalIds: string[], now: Date) {
  if (!campaignExternalIds.length) return [];
  return db()
    .select({
      campaignExternalId: liveChannels.campaignExternalId,
      login: liveChannels.login,
      displayName: liveChannels.displayName,
      viewers: liveChannels.viewers,
      title: liveChannels.title,
      avatarUrl: liveChannels.avatarUrl,
    })
    .from(liveChannels)
    .where(
      and(
        inArray(liveChannels.campaignExternalId, campaignExternalIds),
        gt(liveChannels.seenAt, new Date(now.getTime() - LIVE_FRESH_MS)),
      ),
    );
}

export async function buildStats(userId: number, days: number, tz: string, now = new Date()) {
  const accounts = await loadAccounts(userId);
  const ids = accounts.map((a) => a.id);
  const { since, until } = calendarRange(days, now, tz);
  const [items, history, rewardTimes, rewardTotal, recentRewards, runs] = await Promise.all([
    loadItems(ids, now),
    loadHistory(ids, since, until),
    ids.length ? db().select({ accountId: rewards.accountId, awardedAt: rewards.awardedAt }).from(rewards)
      .where(and(inArray(rewards.accountId, ids), gte(rewards.awardedAt, since), lte(rewards.awardedAt, until))) : [],
    ids.length ? db().select({ count: count() }).from(rewards)
      .where(and(inArray(rewards.accountId, ids), lte(rewards.awardedAt, until))) : [],
    loadRewards(ids, 12, 0, { until }),
    ids.length
      ? db()
          .select({ status: syncRuns.status, startedAt: syncRuns.startedAt, finishedAt: syncRuns.finishedAt, errorCode: syncRuns.errorCode })
          .from(syncRuns)
          .where(and(inArray(syncRuns.accountId, ids), gte(syncRuns.startedAt, since), lte(syncRuns.startedAt, until)))
      : [],
  ]);

  const daily = dailySeries(history, rewardTimes, days, now, tz);
  const watchedByAccount = new Map<number, number>();
  for (const w of watchedPerSync(history)) watchedByAccount.set(w.accountId, (watchedByAccount.get(w.accountId) ?? 0) + w.minutes);

  const names = new Map(accounts.map((a) => [a.id, a.displayName]));
  const active = items.filter((i) => campaignActive(i, now));
  const risks = summarizeCampaigns(active, now)
    .filter((c) => c.started && (c.risk === "impossible" || c.risk === "tight"))
    .sort((a, b) => (a.endsAt?.getTime() ?? Infinity) - (b.endsAt?.getTime() ?? Infinity))
    .map((c) => ({ ...c, accountName: names.get(c.accountId) ?? "" }));

  return {
    days,
    tz,
    generatedAt: now,
    rangeStart: since,
    totals: {
      ...totals(items, now),
      accounts: accounts.filter((a) => a.status !== "revoked").length,
      watchedMinutes: daily.reduce((s, d) => s + d.minutes, 0),
      rewardsInRange: rewardTimes.length,
      rewardsAllTime: rewardTotal[0]?.count ?? 0,
      streak: streak(daily),
    },
    daily,
    byGame: byGame(items, now).slice(0, 12),
    byAccount: accounts.map((a) => {
      const mine = items.filter((i) => i.accountId === a.id);
      const t = totals(mine, now);
      return {
        id: a.id,
        displayName: a.displayName,
        status: a.status,
        lastSyncedAt: a.lastSyncedAt,
        claimed: t.claimed,
        inProgress: t.inProgress,
        ready: t.ready,
        remainingMinutes: t.remainingMinutes,
        watchedMinutes: watchedByAccount.get(a.id) ?? 0,
        rewards: rewardTimes.filter((r) => r.accountId === a.id).length,
      };
    }),
    risks,
    sync: syncHealth(runs, now),
    recentRewards: recentRewards.map((r) => ({ ...r, accountName: names.get(r.accountId) ?? "" })),
  };
}

export type Stats = Awaited<ReturnType<typeof buildStats>>;

const PLAN_PER_ACCOUNT = 6;

// Read-only: a GET must not delete a newly changed explicit user skip.
export async function loadSkipped(accountIds: number[], now = new Date(), readOnly = false) {
  if (!accountIds.length) return [];
  const rows = await db()
    .select()
    .from(skippedCampaigns)
    .where(inArray(skippedCampaigns.accountId, accountIds))
    .orderBy(asc(skippedCampaigns.createdAt));
  if (!readOnly) {
    for (const r of rows.filter((r) => !skipActive(r, now))) {
      await db().delete(skippedCampaigns).where(and(eq(skippedCampaigns.accountId, r.accountId),
        eq(skippedCampaigns.campaignKey, r.campaignKey), eq(skippedCampaigns.reason, "no_progress"),
        lte(skippedCampaigns.createdAt, r.createdAt)));
    }
  }
  return rows.filter((r) => skipActive(r, now));
}

// Marked rewards per account (campaign row ids).
export async function loadWanted(accountIds: number[]): Promise<Map<number, Set<number>>> {
  const out = new Map<number, Set<number>>();
  if (!accountIds.length) return out;
  const rows = await db().select({ accountId: wantedRewards.accountId, campaignId: wantedRewards.campaignId }).from(wantedRewards).where(inArray(wantedRewards.accountId, accountIds));
  for (const r of rows) out.set(r.accountId, (out.get(r.accountId) ?? new Set()).add(r.campaignId));
  return out;
}

// Claims and watch items are the plan; every link reminder follows (the overview groups them by game).
function limitPlan(items: ReturnType<typeof plan>) {
  return [...items.filter((i) => i.action !== "link").slice(0, PLAN_PER_ACCOUNT), ...items.filter((i) => i.action === "link")];
}

export async function buildPlan(userId: number, now = new Date()) {
  const accounts = (await loadAccounts(userId)).filter((a) => a.status === "active" || a.status === "error");
  const items = await loadItems(
    accounts.map((a) => a.id),
    now,
    true,
    true,
  );
  const live = await loadLive(watchableIds(items), now);
  const skipped = await loadSkipped(accounts.map((a) => a.id), now, true);
  const wanted = await loadWanted(accounts.filter((a) => a.farmSelected).map((a) => a.id));
  return {
    generatedAt: now,
    accounts: accounts.map((a) => {
      const own = skipped.filter((s) => s.accountId === a.id);
      return {
        id: a.id,
        displayName: a.displayName,
        lastSyncedAt: a.lastSyncedAt,
        farmSelected: a.farmSelected,
        farmWatchBadges: a.farmWatchBadges,
        wantedCount: wanted.get(a.id)?.size ?? 0,
        items: limitPlan(
          plan(
            onlyWanted(
              items.filter((i) => i.accountId === a.id),
              farmFilter(a, wanted.get(a.id)),
            ),
            live,
            now,
            new Set(own.map((s) => s.campaignKey)),
            true,
          ),
        ),
        skipped: own.map((s) => ({ key: s.campaignKey, campaignName: s.campaignName, reason: s.reason, retryAt: skipRetryAt(s) })),
      };
    }),
  };
}

export type Plan = Awaited<ReturnType<typeof buildPlan>>;
