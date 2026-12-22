import { and, count, eq, gt, lte, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { z } from "zod";
import { db } from "@/db";
import { loginAttempts, users, webSessions } from "@/db/schema";
import { apiError, apiJson } from "@/lib/auth";
import { hashToken } from "@/lib/crypto";
import { env } from "@/lib/env";
import { isSameOriginRequest } from "@/lib/origin";
import { createSession, SESSION_COOKIE, SESSION_TTL_MS, sessionDigest } from "@/lib/session";
import { loginThrottleKey } from "@/lib/users";

const MAX_ATTEMPTS = 10;
const WINDOW_SECONDS = 15 * 60;
const LOGIN_LOCK_NAMESPACE = 184064271;

const body = z.object({ token: z.string().trim().min(1).max(200) });

export async function POST(req: Request) {
  if (!isSameOriginRequest(req)) return apiError(403, "wrong_origin", "Same-origin request required");
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return apiError(415, "unsupported_media_type", "Expected application/json");
  }
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return apiError(400, "bad_request", "Token is required");

  const ip = loginThrottleKey(req.headers, !!process.env.VERCEL);
  const secret = env().SESSION_SECRET;
  const jar = await cookies();
  const priorDigest = sessionDigest(jar.get(SESSION_COOKIE)?.value, secret);
  const outcome = await db().transaction(async (tx) => {
    // A transaction-level advisory lock serializes the count/write for every
    // instance of this endpoint. Hash collisions only serialize unrelated IPs.
    await tx.execute(sql`select pg_advisory_xact_lock(${LOGIN_LOCK_NAMESPACE}, hashtext(${ip}))`);
    const [{ n }] = await tx.select({ n: count() }).from(loginAttempts)
      .where(and(eq(loginAttempts.ip, ip), gt(loginAttempts.at, sql`clock_timestamp() - ${WINDOW_SECONDS} * interval '1 second'`)));
    if (n >= MAX_ATTEMPTS) return { status: "limited" } as const;

    // Hold the same user row lock used by token reissue: a login with the
    // previous token cannot race rotation and create a surviving session.
    const [user] = await tx.select({ id: users.id, name: users.name }).from(users)
      .where(eq(users.tokenHash, hashToken(parsed.data.token))).for("update");
    if (!user) {
      await tx.insert(loginAttempts).values({ ip, at: sql`clock_timestamp()` });
      return { status: "invalid" } as const;
    }

    const session = createSession(secret);
    await tx.delete(webSessions).where(and(eq(webSessions.userId, user.id), lte(webSessions.expiresAt, sql`now()`)));
    if (priorDigest !== null) await tx.delete(webSessions).where(eq(webSessions.digest, priorDigest));
    await tx.insert(webSessions).values({ digest: session.digest, expiresAt: session.expiresAt, userId: user.id });
    return { status: "ok", user, value: session.value } as const;
  });
  if (outcome.status === "limited") {
    return apiError(429, "too_many_attempts", "Too many attempts, try later", { "Retry-After": String(WINDOW_SECONDS) });
  }
  if (outcome.status === "invalid") return apiError(401, "invalid_token", "Invalid token");

  jar.set(SESSION_COOKIE, outcome.value, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
  return apiJson({ user: outcome.user });
}
