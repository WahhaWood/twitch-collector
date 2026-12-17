import { sql, type SQL } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { hashToken } from "./crypto";

// The token is shown once; only its hash is stored.
export function issueToken() {
  const token = randomBytes(24).toString("base64url");
  return { token, tokenHash: hashToken(token) };
}


// Vercel overwrites this header at its edge. Do not trust arbitrary forwarded
// headers when self-hosting: those requests share a fail-closed bucket.
export function loginThrottleKey(headers: Headers, onVercel: boolean): string {
  if (!onVercel) return "unknown";
  const ip = headers.get("x-vercel-forwarded-for")?.trim();
  if (!ip || ip.includes("%")) return "unknown"; // no scope zone in public client addresses
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family === 6) return new URL(`http://[${ip}]`).hostname;
  return "unknown";
}

// Shared by the admin endpoint and operator CLI. Historical duplicates stay
// intact; writes through either entry point cannot add more.
export async function lockUserName(tx: { execute(query: SQL): PromiseLike<unknown> }, name: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(184064272, hashtext(${name}))`);
}
