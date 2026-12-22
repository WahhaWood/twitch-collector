import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { db } from "@/db";
import { webSessions } from "@/db/schema";
import { apiError, apiJson } from "@/lib/auth";
import { env } from "@/lib/env";
import { isSameOriginRequest } from "@/lib/origin";
import { SESSION_COOKIE, sessionDigest } from "@/lib/session";

export async function POST(req: Request) {
  if (!isSameOriginRequest(req)) return apiError(403, "wrong_origin", "Same-origin request required");
  const jar = await cookies();
  const value = jar.get(SESSION_COOKIE)?.value;
  if (value) {
    const digest = sessionDigest(value, env().SESSION_SECRET);
    if (digest !== null) await db().delete(webSessions).where(eq(webSessions.digest, digest));
  }
  jar.delete(SESSION_COOKIE);
  return apiJson({ ok: true });
}
