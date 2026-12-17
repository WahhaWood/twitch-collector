import { and, eq, gt, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { db } from "@/db";
import { users, webSessions } from "@/db/schema";
import { env } from "./env";
import { SESSION_COOKIE, sessionDigest } from "./session";

export async function getCurrentUser() {
  await connection(); // request and expiring session must not run during prerender
  const value = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!value) return null;
  const digest = sessionDigest(value, env().SESSION_SECRET);
  if (digest === null) return null;
  const [user] = await db()
    .select({ id: users.id, name: users.name, isAdmin: users.isAdmin })
    .from(webSessions)
    .innerJoin(users, eq(webSessions.userId, users.id))
    .where(and(eq(webSessions.digest, digest), gt(webSessions.expiresAt, sql`now()`)));
  return user ?? null;
}

export const NO_STORE = { "Cache-Control": "private, no-store" } as const;

export function isSameOriginRequest(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return false;
  if (origin === new URL(request.url).origin) return true;

  // A reverse proxy can cause Next to construct an internal request URL.
  // Accept the browser's non-script-settable same-origin signal in that case,
  // only when the origin also matches the incoming Host, not forwarded hints.
  if (request.headers.get("sec-fetch-site") !== "same-origin") return false;
  try {
    const url = new URL(origin);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === origin && url.host === request.headers.get("host");
  } catch {
    return false;
  }
}

export function apiJson(data: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", NO_STORE["Cache-Control"]);
  return Response.json(data, { ...init, headers });
}

export function apiError(status: number, code: string, message: string, headers?: HeadersInit) {
  return apiJson({ error: { code, message } }, { status, headers });
}
