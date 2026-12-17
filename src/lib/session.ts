import { createHmac, randomBytes } from "node:crypto";

export const SESSION_COOKIE = "session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

// Only the keyed digest is stored. Legacy userId.expiry.signature cookies never
// grant access because they have no server-side session that can be revoked.
export function sessionDigest(value: string | undefined, secret: string): string | null {
  if (!value || !/^v2\.[A-Za-z0-9_-]{43}$/.test(value)) return null;
  return createHmac("sha256", secret).update(value).digest("hex");
}

export function createSession(secret: string, now = Date.now()) {
  const value = `v2.${randomBytes(32).toString("base64url")}`;
  return { value, digest: sessionDigest(value, secret)!, expiresAt: new Date(now + SESSION_TTL_MS) };
}
