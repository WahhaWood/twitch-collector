// Watch worker: a long-running process (scripts/worker.mts) that keeps up to MAX_WATCH live channels "open"
// per account: the most urgent drops campaign, streak channels until the goal is reached on the current broadcast,
// then channels picked for channel points in the slots left. Bonus chests are claimed on every open channel.
// Every account touch goes through the DB, so the web app sees what the worker does via twitch_accounts.watching / worker_status.
//
// Adaptive behaviour (each piece is a small pure function below, covered by tests):
// - accounts run in parallel; an account that fails backs off exponentially (backoffMs) without holding up the others
//   and keeps watching what it already has open;
// - syncs run in the background, so watching never waits for them; every connected account is synced, watching or not,
//   because GitHub drops most runs of the sync cron;
// - a lost stream is tolerated for MAX_MISSES beats, then its channel rests for OFFLINE_TTL_MS;
// - a drops campaign whose minutes do not grow is retried on another channel (stallAction), then skipped for a cooldown;
//   only a sync that succeeded after the window closed can prove that;
// - the account is synced when the next reward should be earned (syncDueAt), so it is claimed within minutes;
// - the plan is refreshed faster while a followed streamer is offline (planInterval).
import { createHmac } from "node:crypto";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { skippedCampaigns, streakChannels, twitchAccounts, type WatchTarget, type WorkerStatus } from "@/db/schema";
import { loadItems, loadLive, loadSkipped, loadWanted } from "./stats-data";
import { campaignKey, type FarmFilter, farmFilter, onlyWanted, plan, type StatItem, watchableIds } from "./stats";
import { env } from "./env";
import { errorCode, errorLog, publicLog } from "./errors";
import { notify } from "./notify";
import { syncAccount, withFreshToken } from "./sync";
import { TwitchError } from "./twitch";
import { type Channel, claimPoints, fetchChannel, fetchChannels, fetchPlaylistUrl, headNewSegments, sendMinuteWatched } from "./watch";

export const TICK_MS = 20_000;
const ACCOUNTS_REFRESH_MS = 60_000; // account list is re-read this often: the DB egress cap is the real limit
const ACCOUNTS_MAX_AGE_MS = 10 * 60_000; // while the DB is down, the last list is good for this long
const HEARTBEAT_MS = 45_000; // an unchanged status is written this often; the UI calls the worker dead after 3 minutes
export const MAX_WATCH = 2; // Twitch counts watch time on at most two channels at once
export const STREAK_GOAL_SECONDS = 7 * 60;
const PLAN_MS = 5 * 60_000;
const PLAN_WAITING_MS = 2 * 60_000;
const RETRY_MS = 60_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const SYNC_MS = 15 * 60_000;
const SYNC_MIN_GAP_MS = 3 * 60_000;
const ETA_LEAD_MS = 60_000;
export const STALL_FIRST_MS = 10 * 60_000; // first check of a fresh channel; later windows are STALL_MS
export const STALL_MS = 20 * 60_000;
export const MAX_CHANNEL_TRIES = 2;
export const MAX_MISSES = 3;
export const MINUTE_MS = 60_000; // Twitch counts one minute-watched per channel per minute; the tick is faster
const OFFLINE_TTL_MS = 10 * 60_000;
const CHEST_CHECK_MS = 2 * 60_000; // a bonus chest appears every ~15 minutes of watching
const MAX_OFFLINE_TTL_MS = 2 * 60 * 60_000;

type Account = typeof twitchAccounts.$inferSelect;
type Streak = typeof streakChannels.$inferSelect;

// `reward`: the drop watching earns next; the campaign is often named after a sub-only reward.
// `etaMin`: minutes of watching until that reward.
type Candidate = WatchTarget & { streakId?: number; campaignKey?: string; etaMin?: number | null };
// `baseline`: campaign minutes when the current check window began at `checkFrom` (drops only).
type Watch = Candidate & {
  channelId: string;
  broadcastId: string;
  game: Channel["game"];
  playlistUrl: string;
  beatAt: number;
  checkFrom: number;
  checkAfter: number;
  baseline: number | null;
  etaAt: number | null;
  misses: number;
  minuteAt: number; // when minute-watched was last sent for this channel
  seen: Set<string>; // segments of the playlist already requested
};
type State = {
  watches: Watch[];
  plannedAt: number;
  // Start of the last sync, and of the last one that succeeded.
  syncedAt: number;
  okSyncAt: number;
  syncing: Promise<void> | null;
  // Progress rows change only with a sync; `key` tells which data they were read from.
  items: { key: string; rows: StatItem[] } | null;
  // What was last written to the account row, to skip repeated writes.
  saved: { json: string; at: number };
  chestsAt: number;
  // login -> until when it is considered offline
  offline: Map<string, number>;
  // login -> how many times in a row it failed (reset when watching it moves a campaign)
  strikes: Map<string, number>;
  // campaign key -> channels where watching did not move the campaign
  tried: Map<string, Set<string>>;
  lastDrops: Candidate[];
  // `config` = what the user asked for; a change replans right away instead of waiting for the plan interval.
  config: string;
  failures: number;
  alerted: boolean;
  expired: boolean;
  retryAt: number;
  error: string | null;
  idle: { reason: WorkerStatus["reason"]; detail: string | null };
};

// Streak channels that still need watching on their current broadcast, earliest broadcast first.
export function streakCandidates(streaks: Streak[]): Candidate[] {
  return streaks
    .filter((s) => s.live && s.broadcastId && s.watchedSeconds < STREAK_GOAL_SECONDS)
    .sort((a, b) => (a.liveSince?.getTime() ?? 0) - (b.liveSince?.getTime() ?? 0))
    .map((s) => ({ kind: "streak", login: s.login, displayName: s.displayName, avatarUrl: s.avatarUrl, streakId: s.id }));
}

// Live channels picked for channel points, oldest first; `offline` holds logins that failed recently.
export function pointsCandidates(streaks: Streak[], offline: ReadonlySet<string>): Candidate[] {
  return streaks
    .filter((s) => s.points && s.live && s.broadcastId && !offline.has(s.login))
    .sort((a, b) => a.id - b.id)
    .map((s) => ({ kind: "points", login: s.login, displayName: s.displayName, avatarUrl: s.avatarUrl }));
}

// Channels of the most urgent watchable campaigns, in plan order; `offline` holds logins that failed recently,
// `tried` the channels of a campaign where watching did not count.
export function dropCandidates(
  items: ReturnType<typeof plan>,
  offline: ReadonlySet<string>,
  tried: ReadonlyMap<string, ReadonlySet<string>> = new Map(),
): Candidate[] {
  return items
    .filter((i) => i.action === "watch" && i.risk !== "impossible")
    .flatMap((i) =>
      i.channels.map((c) => ({
        kind: "drop" as const,
        login: c.login,
        displayName: c.displayName,
        avatarUrl: c.avatarUrl,
        campaignName: i.campaignName,
        campaignKey: i.key,
        reward: i.next?.name,
        etaMin: i.next?.remainingMinutes ?? null,
      })),
    )
    .filter((c) => !offline.has(c.login) && !tried.get(c.campaignKey)?.has(c.login));
}

// Watched minutes across the campaign's watch-based drops (they progress together); null when any is unknown.
export function campaignMinutes(items: StatItem[], key: string): number | null {
  const own = items.filter((i) => campaignKey(i) === key && i.requiredMinutes);
  if (!own.length || own.some((i) => i.minutesWatched === null)) return null;
  return own.reduce((sum, i) => sum + i.minutesWatched!, 0);
}

// Watching for a whole window did not move a known baseline: Twitch is not counting this view.
export function stalled(baseline: number | null, current: number | null): boolean {
  return baseline !== null && current !== null && current <= baseline;
}

// A stalled campaign gets another channel first (the streamer may not run drops); after MAX_CHANNEL_TRIES it is skipped.
export function stallAction(tried: number, alternatives: number): "rotate" | "skip" {
  return tried < MAX_CHANNEL_TRIES && alternatives > 0 ? "rotate" : "skip";
}

// One drops channel first, then streaks (a few minutes each, tied to the broadcast), then points channels take what is left.
// One channel serves one purpose; a streak still counts while its channel is open for drops.
export function chooseTargets(streaks: Candidate[], drops: Candidate[], points: Candidate[] = [], max = MAX_WATCH): Candidate[] {
  const out: Candidate[] = drops.slice(0, Math.min(1, max));
  for (const c of [...streaks, ...points]) if (out.length < max && !out.some((o) => o.login === c.login)) out.push(c);
  return out;
}

export function backoffMs(failures: number): number {
  return Math.min(RETRY_MS * 2 ** Math.max(0, failures - 1), MAX_BACKOFF_MS);
}

// When the account should be synced next: SYNC_MS after the last sync, or a minute after the next reward is due, if sooner.
export function syncDueAt(syncedAt: number, etas: (number | null)[]): number {
  let due = syncedAt + SYNC_MS;
  for (const eta of etas) if (eta !== null && eta + ETA_LEAD_MS > syncedAt) due = Math.min(due, eta + ETA_LEAD_MS);
  return Math.max(due, syncedAt + SYNC_MIN_GAP_MS);
}

// Look for a followed streamer's broadcast more often than the plan otherwise changes.
export function planInterval(waitingForStreamer: boolean): number {
  return waitingForStreamer ? PLAN_WAITING_MS : PLAN_MS;
}

// A channel that keeps failing rests longer each time, so a broken top-priority channel cannot keep stealing the slot.
export function offlineTtl(strikes: number): number {
  return Math.min(OFFLINE_TTL_MS * 2 ** Math.max(0, strikes), MAX_OFFLINE_TTL_MS);
}

export function activeOffline(offline: Map<string, number>, now: number): Set<string> {
  for (const [login, until] of offline) if (until <= now) offline.delete(login);
  return new Set(offline.keys());
}

const states = new Map<number, State>();
let syncQueue: Promise<void> = Promise.resolve();
const newState = (): State => ({
  watches: [],
  plannedAt: 0,
  syncedAt: 0,
  okSyncAt: 0,
  syncing: null,
  items: null,
  saved: { json: "", at: 0 },
  chestsAt: 0,
  offline: new Map(),
  strikes: new Map(),
  tried: new Map(),
  lastDrops: [],
  config: "",
  failures: 0,
  alerted: false,
  expired: false,
  retryAt: 0,
  error: null,
  idle: { reason: "ok", detail: null },
});
function rest(state: State, login: string, now: number) {
  const strikes = state.strikes.get(login) ?? 0;
  state.offline.set(login, now + offlineTtl(strikes));
  state.strikes.set(login, strikes + 1);
}
const ALERT_AFTER_FAILURES = 5;

// Logs of the hosted worker are public: accounts go by id and channels by a keyed tag that only stays the same between lines.
const log = (a: Account, msg: string) => console.log(`${new Date().toISOString()} [${publicLog() ? `#${a.id}` : a.login}] ${msg}`);
const channelName = (login: string) =>
  publicLog() ? `ch-${createHmac("sha256", env().SESSION_SECRET).update(login).digest("hex").slice(0, 6)}` : login;

type Loaded = { at: number; freshAt: number; accounts: Account[]; streaks: Streak[]; wanted: Map<number, Set<number>> };
let cache: Loaded | undefined;

async function loadAccounts(now: number): Promise<Loaded> {
  if (cache && now - cache.at < ACCOUNTS_REFRESH_MS) return cache;
  try {
    const accounts = await db()
      .select()
      .from(twitchAccounts)
      .where(and(inArray(twitchAccounts.status, ["active", "error"]), isNotNull(twitchAccounts.accessTokenEnc)));
    const streaks = accounts.length
      ? await db().select().from(streakChannels).where(inArray(streakChannels.accountId, accounts.map((a) => a.id)))
      : [];
    const wanted = await loadWanted(accounts.filter((a) => a.farmSelected).map((a) => a.id));
    cache = { at: now, freshAt: now, accounts, streaks, wanted };
  } catch (e) {
    if (!cache || now - cache.freshAt > ACCOUNTS_MAX_AGE_MS) throw e;
    console.error("account list not refreshed:", errorLog(e));
    cache.at = now;
  }
  return cache;
}

export async function tick(now = Date.now()) {
  const { accounts, streaks, wanted } = await loadAccounts(now);

  await Promise.allSettled(
    accounts.map((a) => tickAccount(a, streaks.filter((s) => s.accountId === a.id), farmFilter(a, wanted.get(a.id)), now)),
  );
  // Accounts that left the list (disconnected, expired) stop being watched.
  for (const id of [...states.keys()]) {
    if (accounts.some((a) => a.id === id)) continue;
    states.delete(id);
    await setWatching(id, null, null).catch((e) => console.error("status not cleared:", errorLog(e)));
  }
}

// `wanted`: what the account farms, see FarmFilter.
async function tickAccount(a: Account, mine: Streak[], wanted: FarmFilter, now: number) {
  const state = states.get(a.id) ?? newState();
  states.set(a.id, state);
  if (!a.autoWatch && !mine.length) {
    state.watches = [];
    state.plannedAt = 0;
    if (syncDue(a, state, now)) void startSync(a, state, now);
    if (a.watching || a.workerStatus) {
      await setWatching(a.id, null, null).then(
        () => Object.assign(a, { watching: null, workerStatus: null }),
        (e) => log(a, `status not cleared: ${errorLog(e)}`),
      );
    }
    return;
  }
  const planning = now >= state.retryAt;
  try {
    if (planning) await prepare(a, mine, wanted, state, now);
    await keepWatching(a, mine, state, now, planning);
    if (planning) Object.assign(state, { failures: 0, alerted: false, error: null });
  } catch (e) {
    await failed(a, state, e, now);
  }
  await report(a, state, now).catch((e) => log(a, `status not saved: ${errorLog(e)}`));
}

// Open channels survive an error (they are watched while planning backs off); only a rejected token closes them.
async function failed(a: Account, state: State, e: unknown, now: number) {
  state.failures++;
  state.retryAt = now + backoffMs(state.failures);
  state.plannedAt = 0;
  state.error = errorCode(e);
  log(a, `error: ${errorLog(e)}, retry in ${Math.round(backoffMs(state.failures) / 1000)} s`);
  if (e instanceof TwitchError && e.code === "unauthorized") {
    state.watches = [];
    // The generation guards an account the user has reconnected since this copy was read.
    const [expired] = await db()
      .update(twitchAccounts)
      .set({ status: "expired" })
      .where(and(eq(twitchAccounts.id, a.id), eq(twitchAccounts.credentialGeneration, a.credentialGeneration)))
      .returning({ id: twitchAccounts.id })
      .catch(() => []);
    cache = undefined;
    if (expired) await alertExpired(a, state);
  } else if (state.failures >= ALERT_AFTER_FAILURES && !state.alerted) {
    state.alerted = true;
    await notify(`twitch-collector: ${a.login} — ${state.failures} ошибок подряд (${state.error})`);
  }
}

async function alertExpired(a: Account, state: State) {
  if (state.expired) return;
  state.expired = true;
  await notify(`twitch-collector: токен ${a.login} протух, нужен повторный вход`);
}

function syncDue(a: Account, state: State, now: number): boolean {
  if (state.syncing) return false;
  if (a.autoWatch) return now >= syncDueAt(state.syncedAt, state.watches.map((w) => w.etaAt));
  return now >= Math.max(state.syncedAt, a.lastSyncedAt?.getTime() ?? 0) + SYNC_MS;
}

// Never rejects. Syncs run one at a time in this process so accounts share the fresh stream list
// and do not contend for DB connections or shared catalog rows. A finished sync makes the plan stale.
function startSync(a: Account, state: State, now: number): Promise<void> {
  state.syncedAt = now;
  const job = syncQueue.then(() =>
    syncAccount(a.id)
      .then(async (r) => {
        if (r.status !== "skipped") log(a, `sync ${r.status}${r.code ? ` ${r.code}` : ""}${r.claimed ? `, claimed ${r.claimed}` : ""}`);
        if (r.status === "ok") {
          state.okSyncAt = now;
          state.plannedAt = 0;
        }
        if (r.code === "token_expired") {
          cache = undefined;
          await alertExpired(a, state);
        }
      })
      .catch((e) => log(a, `sync error: ${errorLog(e)}`)),
  );
  syncQueue = job;
  state.syncing = job.finally(() => {
    state.syncing = null;
  });
  return state.syncing;
}

async function progressRows(a: Account, state: State, now: number): Promise<StatItem[]> {
  const key = `${a.lastSyncedAt?.getTime()}|${state.okSyncAt}|${state.config}`;
  if (state.items?.key !== key) state.items = { key, rows: await loadItems([a.id], new Date(now), true) };
  return state.items.rows;
}

async function prepare(a: Account, streaks: Streak[], wanted: FarmFilter, state: State, now: number) {
  if (syncDue(a, state, now)) {
    const first = a.autoWatch && !state.syncedAt;
    const sync = startSync(a, state, now);
    if (first) await sync; // the first plan and its minute baselines need current data
  }
  const config = `${a.autoWatch}|${wanted ? [...wanted].sort().join(",") : "all"}|${streaks.map((s) => `${s.id}${s.points ? "p" : ""}`).join(",")}`;
  const waiting = streaks.some((s) => !s.live);
  if (config !== state.config || now - state.plannedAt > planInterval(waiting)) {
    state.config = config;
    await replan(a, streaks, wanted, state, now);
  }
}

async function keepWatching(a: Account, streaks: Streak[], state: State, now: number, planning: boolean) {
  for (const w of [...state.watches]) {
    const ok = await beat(a, w, now);
    const elapsed = Math.min(now - w.beatAt, 2 * TICK_MS) / 1000;
    w.beatAt = now;
    if (!ok) {
      if (++w.misses < MAX_MISSES) continue; // a hiccup, not a lost stream
      log(a, `lost ${channelName(w.login)}`);
      rest(state, w.login, now);
      state.watches = state.watches.filter((x) => x !== w);
      state.plannedAt = 0;
      continue;
    }
    w.misses = 0;
    const s = streaks.find((x) => x.login === w.login);
    if (s && s.watchedSeconds < STREAK_GOAL_SECONDS) {
      s.watchedSeconds = Math.round(s.watchedSeconds + elapsed);
      if (s.watchedSeconds >= STREAK_GOAL_SECONDS) {
        log(a, `streak goal reached on ${channelName(w.login)}`);
        state.plannedAt = 0;
        if (w.kind === "streak" && s.points) w.kind = "points"; // stays open for channel points, no reconnect
        else if (w.kind === "streak") state.watches = state.watches.filter((x) => x !== w);
      }
      await db()
        .update(streakChannels)
        .set({ watchedSeconds: s.watchedSeconds })
        .where(eq(streakChannels.id, s.id))
        .catch((e) => log(a, `streak time not saved: ${errorLog(e)}`));
    }
  }
  if (a.autoClaimPoints && state.watches.length && now - state.chestsAt >= CHEST_CHECK_MS) {
    state.chestsAt = now;
    await claimChests(a, streaks, state.watches);
  }
  if (planning) await checkProgress(a, state, now);
}

async function report(a: Account, state: State, now: number) {
  const targets = state.watches.map(({ kind, login, displayName, campaignName, reward, avatarUrl }) => ({ kind, login, displayName, campaignName, reward, avatarUrl }));
  const status: WorkerStatus = targets.length
    ? { state: "watching", reason: "ok", detail: null }
    : state.error
      ? { state: "error", reason: "error", retryAt: new Date(state.retryAt).toISOString(), detail: state.error }
      : { state: "idle", reason: state.idle.reason, detail: state.idle.detail };
  const json = JSON.stringify([targets, status]);
  if (json === state.saved.json && now - state.saved.at < HEARTBEAT_MS) return;
  await setWatching(a.id, targets, status);
  state.saved = { json, at: now };
}

type StreakUpdate = Partial<Pick<Streak, "live" | "displayName" | "avatarUrl" | "streakCount" | "pointsBalance" | "pointsIconUrl" | "pointsName" | "broadcastId" | "liveSince" | "watchedSeconds">>;

// What a fresh look at the channel changes in its row; a new broadcast starts the watched time over.
export function streakChanges(s: Streak, ch: Channel | null): StreakUpdate {
  const next: StreakUpdate = {
    live: !!ch?.broadcastId,
    ...(ch && {
      displayName: ch.displayName,
      avatarUrl: ch.avatarUrl,
      streakCount: ch.watchStreak,
      pointsBalance: ch.points?.balance ?? null,
      pointsIconUrl: ch.pointsLook.iconUrl,
      pointsName: ch.pointsLook.name,
    }),
    ...(ch?.broadcastId && ch.broadcastId !== s.broadcastId && { broadcastId: ch.broadcastId, liveSince: ch.liveSince, watchedSeconds: 0 }),
  };
  const same = (k: keyof StreakUpdate) => (next[k] instanceof Date ? next[k].getTime() === (s[k] as Date | null)?.getTime() : next[k] === s[k]);
  return Object.fromEntries((Object.keys(next) as (keyof StreakUpdate)[]).filter((k) => !same(k)).map((k) => [k, next[k]]));
}

async function saveStreaks(streaks: Streak[], channels: Map<string, Channel | null>, now: number) {
  const checkedAt = new Date(now);
  const unchanged: number[] = [];
  for (const s of streaks) {
    const update = streakChanges(s, channels.get(s.login) ?? null);
    if (Object.keys(update).length) await db().update(streakChannels).set({ ...update, checkedAt }).where(eq(streakChannels.id, s.id));
    else unchanged.push(s.id);
    Object.assign(s, update, { checkedAt });
  }
  if (unchanged.length) await db().update(streakChannels).set({ checkedAt }).where(inArray(streakChannels.id, unchanged));
}

// Refreshes live state of streak channels, picks targets and opens playlists for the new ones.
async function replan(a: Account, streaks: Streak[], marked: FarmFilter, state: State, now: number) {
  state.plannedAt = now;
  await withFreshToken(a, async (token) => {
    const channels = await fetchChannels(token, streaks.map((s) => s.login));
    await saveStreaks(streaks, channels, now);

    let drops: Candidate[] = [];
    let items: StatItem[] = [];
    let watchable = 0;
    let starving: string[] = []; // watchable campaigns that have no usable live channel right now
    if (a.autoWatch) {
      items = await progressRows(a, state, now);
      const skipped = new Set((await loadSkipped([a.id], new Date(now))).map((s) => s.campaignKey));
      // The stall baseline below needs every drop of the campaign; only the plan sees just the marked ones.
      const candidates = onlyWanted(items, marked).filter((i) => !skipped.has(campaignKey(i)));
      const p = plan(candidates, await loadLive(watchableIds(candidates), new Date(now)), new Date(now));
      watchable = p.filter((i) => i.action === "watch" && i.risk !== "impossible").length;
      drops = dropCandidates(p, activeOffline(state.offline, now), state.tried);
      const served = new Set(drops.map((d) => d.campaignKey));
      starving = p.filter((i) => i.action === "watch" && i.risk !== "impossible" && !served.has(i.key)).map((i) => i.campaignName ?? i.key);
    }
    state.lastDrops = drops;

    const wanted = chooseTargets(streakCandidates(streaks), drops, pointsCandidates(streaks, activeOffline(state.offline, now)));
    const kept = state.watches.filter((w) => wanted.some((c) => c.login === w.login && c.kind === w.kind && c.campaignKey === w.campaignKey));
    for (const w of kept) {
      const c = wanted.find((x) => x.login === w.login && x.kind === w.kind && x.campaignKey === w.campaignKey)!;
      w.reward = c.reward;
      w.etaAt = c.etaMin != null ? now + c.etaMin * 60_000 : null;
    }
    const next: Watch[] = [...kept];
    for (const c of wanted) {
      if (next.length >= MAX_WATCH) break;
      if (next.some((w) => w.login === c.login)) continue;
      const ch = channels.get(c.login) ?? (await fetchChannel(token, c.login));
      const url = ch?.broadcastId ? await fetchPlaylistUrl(token, c.login) : null;
      if (!ch?.broadcastId || !url) {
        if (c.kind !== "streak") rest(state, c.login, now);
        continue;
      }
      const baseline = c.campaignKey ? campaignMinutes(items, c.campaignKey) : null;
      next.push({
        ...c,
        channelId: ch.channelId,
        broadcastId: ch.broadcastId,
        game: ch.game,
        playlistUrl: url,
        beatAt: now,
        checkFrom: now,
        checkAfter: STALL_FIRST_MS,
        baseline,
        etaAt: c.etaMin != null ? now + c.etaMin * 60_000 : null,
        misses: 0,
        minuteAt: 0,
        seen: new Set(),
      });
      log(a, `watching ${channelName(c.login)} (${c.kind === "drop" ? `drops: ${c.reward ?? "?"}, campaign ${c.campaignName ?? "?"}` : c.kind})`);
    }
    state.watches = next;
    state.idle = {
      reason: !a.autoWatch ? "waiting_streamers" : watchable === 0 ? "no_campaigns" : "no_live",
      detail: (watchable > 0 ? [...new Set(starving)].slice(0, 4).join(", ") : streaks.filter((s) => !s.live).map((s) => s.displayName).join(", ")) || null,
    };
  });
}

// Claims bonus chests on the open channels and keeps the balance of streak channels fresh.
// A Twitch hiccup here only skips this round: it must not stop the watching itself.
async function claimChests(a: Account, streaks: Streak[], watches: Watch[]) {
  const unlessRejected = (what: string) => (e: unknown) => {
    if (e instanceof TwitchError && e.code === "unauthorized") throw e;
    log(a, `${what} failed: ${errorLog(e)}`);
    return null;
  };
  await withFreshToken(a, async (token) => {
    const channels = await fetchChannels(token, watches.map((w) => w.login)).catch(unlessRejected("chest check"));
    for (const w of watches) {
      const ch = channels?.get(w.login);
      if (ch?.broadcastId) {
        // The streamer may have switched the game or restarted the broadcast; minutes must be reported for the current one.
        w.broadcastId = ch.broadcastId;
        w.game = ch.game;
      }
      if (!ch?.points) continue;
      let balance = ch.points.balance;
      if (ch.points.claimId) {
        const after = await claimPoints(token, ch.channelId, ch.points.claimId).catch(unlessRejected("chest claim"));
        if (after !== null) {
          balance = after;
          log(a, `bonus chest on ${channelName(w.login)}${publicLog() ? "" : `, balance ${after}`}`);
        }
      }
      const s = streaks.find((x) => x.login === w.login);
      if (s && s.pointsBalance !== balance) {
        s.pointsBalance = balance;
        await db()
          .update(streakChannels)
          .set({ pointsBalance: balance })
          .where(eq(streakChannels.id, s.id))
          .catch((e) => log(a, `points not saved: ${errorLog(e)}`));
      }
    }
  }).catch(unlessRejected("chest check"));
}

// Every check window of drops watching: rotate the channel or skip the campaign if its minutes did not move. The verdict waits
// for a successful sync started after the window closed; a failed or skipped one proves nothing and is retried.
async function checkProgress(a: Account, state: State, now: number) {
  const due = state.watches.filter((w) => w.kind === "drop" && w.campaignKey && now - w.checkFrom >= w.checkAfter);
  const judged = due.filter((w) => state.okSyncAt >= w.checkFrom + w.checkAfter);
  if (judged.length < due.length && !state.syncing && now - state.syncedAt >= SYNC_MIN_GAP_MS) void startSync(a, state, now);
  if (!judged.length) return;
  const items = await progressRows(a, state, now);
  for (const w of judged) {
    const key = w.campaignKey!;
    const current = campaignMinutes(items, key);
    if (!stalled(w.baseline, current)) {
      w.baseline = current;
      w.checkFrom = now;
      w.checkAfter = STALL_MS;
      state.tried.delete(key);
      state.strikes.delete(w.login);
      state.plannedAt = 0; // progress moved: the plan may have changed (reward earned, campaign done)
      continue;
    }
    const tried = state.tried.get(key) ?? new Set<string>();
    tried.add(w.login);
    state.tried.set(key, tried);
    const alternatives = state.lastDrops.filter((c) => c.campaignKey === key && !tried.has(c.login)).length;
    state.watches = state.watches.filter((x) => x !== w);
    state.plannedAt = 0;
    if (stallAction(tried.size, alternatives) === "rotate") {
      log(a, `no progress on ${w.campaignName ?? key} via ${channelName(w.login)}, trying another channel`);
      continue;
    }
    log(a, `no progress on ${w.campaignName ?? key} after ${tried.size} channel(s), skipping for a while`);
    state.tried.delete(key);
    await db()
      .insert(skippedCampaigns)
      .values({ accountId: a.id, campaignKey: key, campaignName: w.campaignName ?? key, reason: "no_progress" })
      .onConflictDoNothing();
  }
}

// HEAD of every new HLS segment is what keeps drops going; minute-watched counts the view for channel points and the streak.
export function minuteDue(lastAt: number, now: number): boolean {
  return now - lastAt >= MINUTE_MS;
}

async function beat(a: Account, w: Watch, now: number): Promise<boolean> {
  try {
    if (!(await headNewSegments(w.playlistUrl, w.seen))) return false;
    if (!minuteDue(w.minuteAt, now)) return true;
    w.minuteAt = now;
    await sendMinuteWatched({ userId: a.twitchUserId, channelId: w.channelId, login: w.login, broadcastId: w.broadcastId, game: w.game }).catch(() => false);
    return true;
  } catch {
    return false;
  }
}

async function setWatching(accountId: number, watching: WatchTarget[] | null, status: WorkerStatus | null) {
  await db()
    .update(twitchAccounts)
    .set({ watching, watchingAt: watching ? new Date() : null, workerStatus: status })
    .where(eq(twitchAccounts.id, accountId));
}

export async function stopAll() {
  await Promise.all([...states.values()].map((s) => s.syncing));
  syncQueue = Promise.resolve();
  for (const id of states.keys()) await setWatching(id, null, null).catch((e) => console.error("status not cleared:", errorLog(e)));
  states.clear();
  cache = undefined;
}
