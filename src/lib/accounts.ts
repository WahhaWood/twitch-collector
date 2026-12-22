import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { twitchAccounts } from "@/db/schema";

export const MAX_ACCOUNTS = 5;

// Every per-account query goes through this condition, so another user's account id matches nothing.
export function ownedAccount(userId: number, accountId: number) {
  return and(eq(twitchAccounts.id, accountId), eq(twitchAccounts.userId, userId));
}

export const MAX_ID = 2_147_483_647; // Postgres integer: a larger value is a failed query, not "not found"

export async function accountIdParam(params: Promise<{ id: string }>): Promise<number | null> {
  const { id } = await params;
  if (!/^[1-9]\d{0,9}$/.test(id)) return null;
  return Number(id) <= MAX_ID ? Number(id) : null;
}

export function isCronAuthorized(header: string | null, secret: string): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(header.slice(7)), digest(secret));
}
