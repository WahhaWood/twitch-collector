import { and, eq, gt, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { db } from "@/db";
import { users, webSessions } from "@/db/schema";
import { env } from "./env";
import { SESSION_COOKIE, sessionDigest } from "./session";

export async function currentSessionDigest(): Promise<string | null> {
  const value = (await cookies()).get(SESSION_COOKIE)?.value;
  return value ? sessionDigest(value, env().SESSION_SECRET) : null;
}

export async function getCurrentUser() {
  await connection(); // request and expiring session must not run during prerender
  const digest = await currentSessionDigest();
  if (digest === null) return null;
  const [user] = await db()
    .select({ id: users.id, name: users.name, isAdmin: users.isAdmin })
    .from(webSessions)
    .innerJoin(users, eq(webSessions.userId, users.id))
    .where(and(eq(webSessions.digest, digest), gt(webSessions.expiresAt, sql`now()`)));
  return user ?? null;
}

export const NO_STORE = { "Cache-Control": "private, no-store" } as const;

export function apiJson(data: unknown, init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", NO_STORE["Cache-Control"]);
  return Response.json(data, { ...init, headers });
}

export function apiError(status: number, code: string, message: string, headers?: HeadersInit) {
  return apiJson({ error: { code, message } }, { status, headers });
}
