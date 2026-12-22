import { and, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { campaigns, liveChannels, loginAttempts, progress, progressHistory, rewards, syncRuns, twitchAccounts, wantedRewards } from "@/db/schema";
import { decrypt, encrypt } from "./crypto";
import {
  allowedLive,
  channelCampaigns,
  claimId,
  type ChannelsData,
  CHANNELS_PER_QUERY,
  channelsQuery,
  type GqlCampaign,
  INVENTORY_QUERY,
  type InventoryData,
  type LiveChannelRow,
  liveChannels as toLiveChannels,
  parseDrops,
  type ProgressStatus,
  pickChannels,
  type StreamEdge,
  type StreamsData,
  streamsQuery,
} from "./drops";
import { env } from "./env";
import { errorLog } from "./errors";
import { gql, refreshTokens, TwitchError } from "./twitch";
import { claimDrop } from "./watch";

const LOCK_MS = 60_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
const STREAM_PAGES = 45; // ~1300 live drops-enabled streams (~12 s): reaches every game that has drops, not just the biggest
const MAX_CHANNELS = 250;
const CHANNEL_QUERIES_AT_ONCE = 4;
const REFRESH_RACE_MS = 2000;
const STREAMS_TTL_MS = 5 * 60_000; // the stream list is the same for everyone; the worker syncs far more often than it changes

export type SyncResult = { status: "ok" | "failed" | "skipped"; code?: string; claimed?: number };

type Account = typeof twitchAccounts.$inferSelect;

export async function fetchDrops(accessToken: string, now = new Date()) {
  const { inventory, campaigns, live } = await fetchDropSources(accessToken);
  return { ...parseDrops(inventory, campaigns, now), live };
}

export async function fetchDropSources(accessToken: string) {
  const inventory = await gql<InventoryData>(accessToken, INVENTORY_QUERY);

  const edges = await fetchStreams(accessToken);
  const channels = pickChannels(edges).slice(0, MAX_CHANNELS);
  const campaigns: GqlCampaign[] = [];
  const live: LiveChannelRow[] = [];
  const batches: string[][] = [];
  for (let i = 0; i < channels.length; i += CHANNELS_PER_QUERY) batches.push(channels.slice(i, i + CHANNELS_PER_QUERY));
  for (let i = 0; i < batches.length; i += CHANNEL_QUERIES_AT_ONCE) {
    const group = batches.slice(i, i + CHANNEL_QUERIES_AT_ONCE);
    const answers = await Promise.all(group.map((ids) => gql<ChannelsData>(accessToken, channelsQuery(ids))));
    answers.forEach((data, n) => {
      campaigns.push(...channelCampaigns(data));
      live.push(...toLiveChannels(edges, group[n], data));
    });
  }
  const known = [...(inventory.currentUser?.inventory?.dropCampaignsInProgress ?? []), ...campaigns];
  live.push(...allowedLive(known, edges));
  return { inventory, campaigns, live };
}

let streamsCache: { at: number; edges: StreamEdge[] } | null = null;
let streamsLoading: Promise<StreamEdge[]> | null = null;

// Accounts syncing at the same time share one load. When it fails, the next one retries with its own token:
// the error may be about the first account only.
export async function fetchStreams(accessToken: string): Promise<StreamEdge[]> {
  for (;;) {
    if (streamsCache && Date.now() - streamsCache.at < STREAMS_TTL_MS) return streamsCache.edges;
    if (!streamsLoading) {
      streamsLoading = loadStreams(accessToken).finally(() => {
        streamsLoading = null;
      });
      return streamsLoading;
    }
    await streamsLoading.catch(() => undefined);
  }
}

async function loadStreams(accessToken: string): Promise<StreamEdge[]> {
  const edges: StreamEdge[] = [];
  let after: string | undefined;
  for (let page = 0; page < STREAM_PAGES; page++) {
    const { streams } = await gql<StreamsData>(accessToken, streamsQuery(after));
    edges.push(...(streams?.edges ?? []));
    after = edges.at(-1)?.cursor ?? undefined;
    if (!streams?.pageInfo?.hasNextPage || !after) break;
  }
  streamsCache = { at: Date.now(), edges };
  return edges;
}

export async function syncAccount(accountId: number): Promise<SyncResult> {
  const now = new Date();
  const lease = new Date(now.getTime() + LOCK_MS);
  const acquired = await db().transaction(async (tx) => {
    const [account] = await tx.update(twitchAccounts)
      .set({ lockedUntil: lease })
      .where(and(eq(twitchAccounts.id, accountId), isNotNull(twitchAccounts.accessTokenEnc),
        or(isNull(twitchAccounts.lockedUntil), lt(twitchAccounts.lockedUntil, now))))
      .returning();
    if (!account) return null;
    const [run] = await tx.insert(syncRuns).values({ accountId }).returning({ id: syncRuns.id });
    return { account, run };
  });
  if (!acquired) return { status: "skipped" };
  const { account, run } = acquired;
  const fence = and(eq(twitchAccounts.id, accountId),
    eq(twitchAccounts.credentialGeneration, account.credentialGeneration), eq(twitchAccounts.lockedUntil, lease));
  let result: SyncResult = { status: "failed", code: "internal" };
  try {
    const { parsed, claimed } = await withFreshToken(account, async (token) => {
      const parsed = await fetchDrops(token, now);
      return { parsed, claimed: await claimReady(token, account.twitchUserId, parsed, account) };
    });
    const saved = await db().transaction(async (tx) => {
      // The guarded row update locks this generation through the whole snapshot.
      const [owner] = await tx.update(twitchAccounts)
        .set({ status: "active", lastSyncedAt: now, lockedUntil: null }).where(fence)
        .returning({ id: twitchAccounts.id });
      if (owner) await store(tx, accountId, parsed, now);
      await tx.update(syncRuns).set({
        finishedAt: new Date(), status: owner ? "ok" : "partial",
        errorCode: owner ? null : "stale_sync",
      }).where(eq(syncRuns.id, run.id));
      return Boolean(owner);
    });
    result = saved ? { status: "ok", ...(claimed ? { claimed } : {}) } : { status: "skipped", code: "stale_sync" };

  } catch (e) {
    const code = e instanceof TwitchError ? e.code : "internal";
    const expired = code === "unauthorized";
    // Failed accounts still count as synced so a broken one does not hog every cron batch.
    await db().transaction(async (tx) => {
      const [owner] = await tx.update(twitchAccounts)
        .set({ status: expired ? "expired" : "error", lastSyncedAt: now, lockedUntil: null }).where(fence)
        .returning({ id: twitchAccounts.id });
      result = owner ? { status: "failed", code: expired ? "token_expired" : code } : { status: "skipped", code: "stale_sync" };
      await tx.update(syncRuns).set({ finishedAt: new Date(), status: owner ? "failed" : "partial",
        errorCode: result.code, errorSummary: owner ? summary(e) : null }).where(eq(syncRuns.id, run.id));
    });
    if (!(e instanceof TwitchError)) console.error("sync failed", accountId, errorLog(e));
  }
  return result;
}

// Claims every watched-out drop; a confirmed claim turns its progress row into `claimed` before it is stored.
// A failed claim leaves the row as is, so the next sync retries it. Kinds the account turned off are left unclaimed.
async function claimReady(
  token: string,
  twitchUserId: string,
  parsed: ReturnType<typeof parseDrops>,
  allow: { autoClaimDrops: boolean; autoClaimBadges: boolean },
): Promise<number> {
  let claimed = 0;
  for (const c of parsed.claimable) {
    if (c.kind === "badge" ? !allow.autoClaimBadges : !allow.autoClaimDrops) continue;
    const ok = await claimDrop(token, claimId(c, twitchUserId)).catch((e) => {
      if (e instanceof TwitchError && e.code === "unauthorized") throw e;
      return false;
    });
    const row = parsed.progress.find((p) => p.externalId === c.externalId);
    if (ok && row) {
      row.status = "claimed";
      claimed++;
    }
  }
  return claimed;
}

// Refreshes ahead of expiry, and once more on a 401; a second rejection means the account must reconnect.
// The site, the cron and the worker share the tokens and Twitch may accept a refresh token only once, so tokens
// another process has already saved are taken from the database instead of refreshing or giving up.
export async function withFreshToken<T>(account: Account, fn: (token: string) => Promise<T>): Promise<T> {
  const key = env().TOKEN_ENC_KEY;
  let token = decrypt(account.accessTokenEnc!, key);
  let refreshed = false;
  const owner = and(eq(twitchAccounts.id, account.id),
    eq(twitchAccounts.credentialGeneration, account.credentialGeneration), isNotNull(twitchAccounts.accessTokenEnc));
  const adoptSaved = async () => {
    const [current] = await db().select().from(twitchAccounts).where(owner);
    if (!current?.accessTokenEnc) throw new Error("Account connection changed during token refresh");
    if (current.accessTokenEnc === account.accessTokenEnc) return false;
    Object.assign(account, current);
    token = decrypt(current.accessTokenEnc, key);
    return true;
  };
  const refresh = async () => {
    if (await adoptSaved()) return;
    if (!account.refreshTokenEnc) throw new TwitchError("unauthorized", "No refresh token");
    let tokens;
    try {
      tokens = await refreshTokens(decrypt(account.refreshTokenEnc, key));
    } catch (e) {
      if (!(e instanceof TwitchError) || e.code !== "unauthorized") throw e;
      await new Promise((r) => setTimeout(r, REFRESH_RACE_MS)); // the process that won the race may still be saving
      if (!(await adoptSaved())) throw e;
      refreshed = true;
      return;
    }
    const fresh = {
      accessTokenEnc: encrypt(tokens.accessToken, key),
      refreshTokenEnc: tokens.refreshToken ? encrypt(tokens.refreshToken, key) : account.refreshTokenEnc,
      tokenExpiresAt: tokens.expiresAt,
    };
    const [saved] = await db().update(twitchAccounts).set(fresh)
      .where(and(owner, eq(twitchAccounts.accessTokenEnc, account.accessTokenEnc!))).returning({ id: twitchAccounts.id });
    refreshed = true;
    if (!saved) {
      await adoptSaved();
      return;
    }
    Object.assign(account, fresh); // the worker keeps accounts cached between ticks
    token = tokens.accessToken;
  };

  if (account.tokenExpiresAt && account.tokenExpiresAt.getTime() - Date.now() < REFRESH_MARGIN_MS) await refresh();
  for (;;) {
    try {
      return await fn(token);
    } catch (e) {
      if (!(e instanceof TwitchError) || e.code !== "unauthorized" || refreshed) throw e;
      await refresh();
    }
  }
}

type Parsed = ReturnType<typeof parseDrops> & { live: LiveChannelRow[] };
type Prev = { minutesWatched: number | null; status: ProgressStatus };

// History row for a changed progress row; null when nothing changed. The first sighting of a drop has no
// baseline, so its watched minutes are not counted as gained (they may be from before the account was connected).
export function historyEntry(prev: Prev | undefined, next: Prev): { delta: number } | null {
  if (!prev) return next.status === "claimed" || (next.minutesWatched ?? 0) > 0 ? { delta: 0 } : null;
  if (prev.minutesWatched === next.minutesWatched && prev.status === next.status) return null;
  const gained = prev.minutesWatched !== null && next.minutesWatched !== null ? next.minutesWatched - prev.minutesWatched : 0;
  return { delta: Math.max(0, gained) };
}

type Transaction = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];

// Accounts share the live_channels and campaigns rows. Every sync locks them in key order: two syncs that take
// the same rows in different orders deadlock.
async function store(tx: Transaction, accountId: number, parsed: Parsed, now: Date) {
  if (parsed.rewards.length) {
    await tx
      .insert(rewards)
      .values(parsed.rewards.map((r) => ({ accountId, ...r })))
      .onConflictDoUpdate({
        target: [rewards.accountId, rewards.benefitId],
        set: { name: sql`excluded.name`, imageUrl: sql`excluded.image_url`, awardedAt: sql`excluded.awarded_at` },
      });
  }
  if (parsed.live.length) {
    await tx
      .insert(liveChannels)
      .values(dedupeLive(parsed.live).map((l) => ({ ...l, seenAt: now })))
      .onConflictDoUpdate({
        target: [liveChannels.campaignExternalId, liveChannels.channelId],
        set: {
          login: sql`excluded.login`,
          displayName: sql`excluded.display_name`,
          title: sql`excluded.title`,
          viewers: sql`excluded.viewers`,
          avatarUrl: sql`excluded.avatar_url`,
          seenAt: sql`excluded.seen_at`,
        },
      });
  }
  if (!parsed.drops.length) return;
  const rows = await tx
    .insert(campaigns)
    .values(byKey(parsed.drops, (d) => d.externalId).map((d) => ({ ...d, lastSeenAt: now })))
    .onConflictDoUpdate({
      target: campaigns.externalId,
      set: {
        kind: sql`excluded.kind`,
        name: sql`excluded.name`,
        campaignName: sql`excluded.campaign_name`,
        campaignExternalId: sql`excluded.campaign_external_id`,
        accountLinkUrl: sql`excluded.account_link_url`,
        gameName: sql`excluded.game_name`,
        imageUrl: sql`excluded.image_url`,
        startsAt: sql`excluded.starts_at`,
        endsAt: sql`excluded.ends_at`,
        requiredMinutes: sql`excluded.required_minutes`,
        requiredSubs: sql`excluded.required_subs`,
        lastSeenAt: sql`excluded.last_seen_at`,
      },
    })
    .returning({ id: campaigns.id, externalId: campaigns.externalId });
  const ids = new Map(rows.map((r) => [r.externalId, r.id]));
  const values = parsed.progress.map((p) => ({
    accountId,
    campaignId: ids.get(p.externalId)!,
    minutesWatched: p.minutesWatched,
    subsCurrent: p.subsCurrent,
    status: p.status,
    accountConnected: p.accountConnected,
    source: "twitch" as const,
    fetchedAt: now,
  }));

  const before = await tx
    .select({ campaignId: progress.campaignId, minutesWatched: progress.minutesWatched, status: progress.status })
    .from(progress)
    .where(and(eq(progress.accountId, accountId), inArray(progress.campaignId, values.map((v) => v.campaignId))));
  const prev = new Map(before.map((b) => [b.campaignId, b]));
  const history = values.flatMap((v) => {
    const entry = historyEntry(prev.get(v.campaignId), v);
    return entry ? [{ accountId, campaignId: v.campaignId, minutesWatched: v.minutesWatched, status: v.status, delta: entry.delta, at: now }] : [];
  });
  if (history.length) await tx.insert(progressHistory).values(history);

  await tx
    .insert(progress)
    .values(values)
    .onConflictDoUpdate({
      target: [progress.accountId, progress.campaignId],
      set: {
        minutesWatched: sql`excluded.minutes_watched`,
        subsCurrent: sql`excluded.subs_current`,
        status: sql`excluded.status`,
        source: sql`excluded.source`,
        accountConnected: sql`excluded.account_connected`,
        fetchedAt: sql`excluded.fetched_at`,
      },
    });
}

// One statement must not touch the same key twice.
function dedupeLive(rows: LiveChannelRow[]) {
  const key = (r: LiveChannelRow) => `${r.campaignExternalId}:${r.channelId}`;
  return byKey([...new Map(rows.map((r) => [key(r), r])).values()], key);
}

function byKey<T>(rows: T[], key: (row: T) => string): T[] {
  return rows.toSorted((a, b) => (key(a) < key(b) ? -1 : 1));
}

function summary(e: unknown): string {
  if (e instanceof TwitchError) return e.message;
  return "Internal error during sync";
}

export async function pruneOldRows(now = new Date()) {
  const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60_000);
  const dayAgo = new Date(now.getTime() - 24 * 60 * 60_000);
  await db().delete(syncRuns).where(lt(syncRuns.startedAt, monthAgo));
  await db().delete(loginAttempts).where(lt(loginAttempts.at, dayAgo));
  await db().delete(liveChannels).where(lt(liveChannels.seenAt, dayAgo));
  // The stats page shows at most 90 days.
  await db().delete(progressHistory).where(lt(progressHistory.at, new Date(now.getTime() - 100 * 24 * 60 * 60_000)));
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60_000);
  const eligible = and(
    lt(campaigns.endsAt, weekAgo),
    sql`not exists (select 1 from ${progress} where ${progress.campaignId} = ${campaigns.id}
      and (${progress.status} in ('claimed', 'in_progress') or coalesce(${progress.minutesWatched}, 0) > 0 or coalesce(${progress.subsCurrent}, 0) > 0))`,
    sql`not exists (select 1 from ${progressHistory} where ${progressHistory.campaignId} = ${campaigns.id})`,
    sql`not exists (select 1 from ${wantedRewards} where ${wantedRewards.campaignId} = ${campaigns.id})`,
  );
  await db().transaction(async (tx) => {
    // Snapshots upsert the parent before writing children, and new associations
    // take a conflicting FK key-share lock. Re-evaluate using a fresh statement
    // snapshot after locking the parent rows, then use its FK cascades.
    const rows = await tx.select({ id: campaigns.id }).from(campaigns).where(eligible)
      .orderBy(campaigns.id).limit(500).for("update", { skipLocked: true });
    if (rows.length) await tx.delete(campaigns)
      .where(and(inArray(campaigns.id, rows.map((row) => row.id)), eligible));
  }, { isolationLevel: "read committed" });
}
