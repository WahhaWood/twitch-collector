// Unofficial Twitch "watching" protocol, as used by TwitchDropsMiner and Twitch-Channel-Points-Miner-v2:
// the live HLS chunks are requested (HEAD, no video downloaded) and spade "minute-watched" events are sent.
// Raw GQL accepts the TV client token here; no client integrity is needed (Plan.md, stage 6 spike).
import { fetchWithRetry, gql, TwitchError } from "./twitch";

export type Channel = {
  channelId: string;
  login: string;
  displayName: string;
  avatarUrl: string | null;
  // null when offline
  broadcastId: string | null;
  liveSince: Date | null;
  watchStreak: number; // Twitch watch streak of this account on the channel, 0 when none
  game: { id: string; name: string } | null;
  // Channel points of this account; null when the channel has none. `claimId`: a bonus chest waiting to be claimed.
  points: { balance: number; claimId: string | null } | null;
  // The channel's own points icon (Twitch's default orb when it has none) and name, e.g. "черепа"; null name = default.
  pointsLook: { iconUrl: string | null; name: string | null };
};

const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
const SPADE_TTL_MS = 60 * 60_000;
const CLAIM_OK = new Set(["ELIGIBLE_FOR_ALL", "DROP_INSTANCE_ALREADY_CLAIMED"]);

export const LOGIN_RE = /^[a-zA-Z0-9_]{2,25}$/;

// True only when Twitch confirms the reward is (now or already) claimed.
export async function claimDrop(accessToken: string, instanceId: string): Promise<boolean> {
  const data = await gql<{ claimDropRewards: { status?: string | null } | null }>(
    accessToken,
    `mutation { claimDropRewards(input: { dropInstanceID: ${JSON.stringify(instanceId)} }) { status } }`,
  );
  return CLAIM_OK.has(data.claimDropRewards?.status ?? "");
}

type User = { id: string; login: string; displayName?: string | null; profileImageURL?: string | null; stream?: { id?: string; createdAt?: string; game?: { id?: string; name?: string } | null } | null; channel?: { communityPointsSettings?: { name?: string | null; image?: { url2x?: string | null } | null; defaultImage?: { url2x?: string | null } | null } | null; self?: { viewerMilestones?: { category?: string; value?: string }[] | null; communityPoints?: { balance?: number | null; availableClaim?: { id?: string | null } | null } | null } | null } | null };

const USER_FIELDS = "id login displayName profileImageURL(width: 70) stream { id createdAt game { id name } } channel { communityPointsSettings { name image { url2x } defaultImage { url2x } } self { viewerMilestones { category value } communityPoints { balance availableClaim { id } } } }";
const USERS_PER_QUERY = 15; // GQL root alias limit

// null when there is no such user.
export async function fetchChannel(accessToken: string, login: string): Promise<Channel | null> {
  return (await fetchChannels(accessToken, [login])).get(login) ?? null;
}

// By the login as given; null when there is no such user.
export async function fetchChannels(accessToken: string, logins: string[]): Promise<Map<string, Channel | null>> {
  const out = new Map<string, Channel | null>();
  for (let i = 0; i < logins.length; i += USERS_PER_QUERY) {
    const part = logins.slice(i, i + USERS_PER_QUERY);
    const fields = part.map((login, n) => `c${n}: user(login: ${JSON.stringify(login)}) { ${USER_FIELDS} }`);
    const data = await gql<Record<string, User | null>>(accessToken, `query { ${fields.join("\n")} }`);
    part.forEach((login, n) => out.set(login, toChannel(data[`c${n}`])));
  }
  return out;
}

function toChannel(u: User | null | undefined): Channel | null {
  if (!u?.id) return null;
  const since = u.stream?.createdAt ? new Date(u.stream.createdAt) : null;
  return {
    channelId: u.id,
    login: u.login,
    displayName: u.displayName || u.login,
    avatarUrl: u.profileImageURL ?? null,
    broadcastId: u.stream?.id ?? null,
    liveSince: since && !Number.isNaN(since.getTime()) ? since : null,
    watchStreak: Number(u.channel?.self?.viewerMilestones?.find((m) => m.category === "WATCH_STREAK")?.value) || 0,
    game: u.stream?.game?.id && u.stream.game.name ? { id: u.stream.game.id, name: u.stream.game.name } : null,
    points: toPoints(u.channel?.self?.communityPoints),
    pointsLook: toPointsLook(u.channel?.communityPointsSettings),
  };
}

export function toPoints(cp: { balance?: number | null; availableClaim?: { id?: string | null } | null } | null | undefined): Channel["points"] {
  if (typeof cp?.balance !== "number") return null;
  return { balance: cp.balance, claimId: cp.availableClaim?.id || null };
}

export function toPointsLook(
  s: { name?: string | null; image?: { url2x?: string | null } | null; defaultImage?: { url2x?: string | null } | null } | null | undefined,
): Channel["pointsLook"] {
  return { iconUrl: s?.image?.url2x || s?.defaultImage?.url2x || null, name: s?.name?.trim() || null };
}

// Claims a bonus chest; the new balance, or null when Twitch refused (already claimed, expired).
export async function claimPoints(accessToken: string, channelId: string, claimId: string): Promise<number | null> {
  const data = await gql<{ claimCommunityPoints: { currentPoints?: number | null; error?: { code?: string } | null } | null }>(
    accessToken,
    `mutation { claimCommunityPoints(input: { channelID: ${JSON.stringify(channelId)}, claimID: ${JSON.stringify(claimId)} }) { currentPoints error { code } } }`,
  );
  const r = data.claimCommunityPoints;
  return r && !r.error && typeof r.currentPoints === "number" ? r.currentPoints : null;
}

// Lowest-quality variant playlist of a live channel; null when it is offline.
export async function fetchPlaylistUrl(accessToken: string, login: string): Promise<string | null> {
  const data = await gql<{ streamPlaybackAccessToken: { value: string; signature: string } | null }>(
    accessToken,
    `query { streamPlaybackAccessToken(channelName: ${JSON.stringify(login)}, params: { platform: "web", playerBackend: "mediaplayer", playerType: "site" }) { value signature } }`,
  );
  const pat = data.streamPlaybackAccessToken;
  if (!pat) return null;
  const qs = new URLSearchParams({ sig: pat.signature, token: pat.value });
  const res = await fetchWithRetry(`https://usher.ttvnw.net/api/channel/hls/${encodeURIComponent(login)}.m3u8?${qs}`, {});
  if (!res.ok) return null;
  return lastUrl(await res.text());
}

// Playlists list URLs in ascending order: the master ends with the lowest quality, a media playlist with the newest chunk.
export function lastUrl(m3u8: string): string | null {
  return m3u8.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("https://")).at(-1) ?? null;
}

export const SEEN_SEGMENTS_MAX = 256;

// Every https line of a media playlist: its segments, oldest first.
export function segmentUrls(m3u8: string): string[] {
  return m3u8.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("https://"));
}

// One watch beat: fetch the media playlist and HEAD every segment not requested yet (what TwitchDropsMiner does).
// Twitch counts the watched minute from the segments requested, so asking for the newest one only credits a fraction of it.
// False when the stream is gone, the URL expired or a segment failed.
export async function headNewSegments(playlistUrl: string, seen: Set<string>): Promise<boolean> {
  const res = await fetchWithRetry(playlistUrl, { headers: { Connection: "close" } });
  if (!res.ok) return false;
  const segments = segmentUrls(await res.text());
  if (!segments.length) return false;
  let ok = true;
  for (const url of segments) {
    if (seen.has(url)) continue;
    if ((await fetchWithRetry(url, { method: "HEAD" })).ok) seen.add(url);
    else ok = false;
  }
  for (const url of seen) {
    if (seen.size <= SEEN_SEGMENTS_MAX) break;
    seen.delete(url);
  }
  return ok;
}

let spade: { url: string; at: number } | null = null;

// The spade endpoint is published in the web client's settings script.
async function spadeUrl(login: string): Promise<string> {
  if (spade && Date.now() - spade.at < SPADE_TTL_MS) return spade.url;
  const page = await (await fetchWithRetry(`https://www.twitch.tv/${encodeURIComponent(login)}`, { headers: { "User-Agent": BROWSER_UA } })).text();
  const settings = page.match(/https:\/\/(?:static\.twitchcdn\.net|assets\.twitch\.tv)\/config\/settings\.[^"]*?\.js/)?.[0];
  if (!settings) throw new TwitchError("bad_response", "Twitch settings script not found");
  const url = (await (await fetchWithRetry(settings, { headers: { "User-Agent": BROWSER_UA } })).text()).match(/"spade_url":"(.*?)"/)?.[1];
  if (!url) throw new TwitchError("bad_response", "Twitch spade url not found");
  spade = { url, at: Date.now() };
  return url;
}

// `game` ties the minute to drops campaigns of that game (as Twitch-Channel-Points-Miner-v2 does with claim_drops).
export type MinuteWatched = { userId: string; channelId: string; login: string; broadcastId: string; game?: { id: string; name: string } | null };

export function minuteWatchedBody(e: MinuteWatched): URLSearchParams {
  const event = [
    {
      event: "minute-watched",
      properties: {
        channel_id: e.channelId,
        broadcast_id: e.broadcastId,
        player: "site",
        user_id: e.userId,
        live: true,
        channel: e.login,
        ...(e.game ? { game: e.game.name, game_id: e.game.id } : {}),
      },
    },
  ];
  return new URLSearchParams({ data: Buffer.from(JSON.stringify(event)).toString("base64") });
}

export async function sendMinuteWatched(e: MinuteWatched): Promise<boolean> {
  const res = await fetchWithRetry(await spadeUrl(e.login), {
    method: "POST",
    headers: { "User-Agent": BROWSER_UA },
    body: minuteWatchedBody(e),
  });
  return res.status === 204;
}
