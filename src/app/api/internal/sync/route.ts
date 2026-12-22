import { and, asc, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { twitchAccounts } from "@/db/schema";
import { isCronAuthorized } from "@/lib/accounts";
import { apiError } from "@/lib/auth";
import { env } from "@/lib/env";
import { errorLog } from "@/lib/errors";
import { pruneOldRows, syncAccount, type SyncResult } from "@/lib/sync";

export const maxDuration = 60;

const BATCH = 5;
const STALE_MS = 15 * 60_000;
const BUDGET_MS = 25_000; // no new account after this: one sync takes 10-30 s and Vercel kills the function at maxDuration

// Called by GitHub Actions on a schedule; the next run picks up whatever this one did not reach.
export async function POST(req: Request) {
  if (!isCronAuthorized(req.headers.get("authorization"), env().CRON_SECRET)) {
    return apiError(401, "unauthorized", "Invalid cron secret");
  }
  const started = Date.now();
  const due = await db()
    .select({ id: twitchAccounts.id })
    .from(twitchAccounts)
    .where(
      and(
        inArray(twitchAccounts.status, ["active", "error"]),
        isNotNull(twitchAccounts.accessTokenEnc),
        or(isNull(twitchAccounts.lastSyncedAt), lt(twitchAccounts.lastSyncedAt, new Date(started - STALE_MS))),
      ),
    )
    .orderBy(sql`${twitchAccounts.lastSyncedAt} asc nulls first`, asc(twitchAccounts.id))
    .limit(BATCH);

  const results = [];
  for (const { id } of due) {
    if (Date.now() - started > BUDGET_MS) break;
    const result = await syncAccount(id).catch((e): SyncResult => {
      console.error("cron sync failed", id, errorLog(e));
      return { status: "failed", code: "internal" };
    });
    results.push({ accountId: id, ...result });
  }
  // Housekeeping only; the worker prunes too. A failure here must not turn finished syncs into a 500.
  await pruneOldRows().catch((e) => console.error("prune failed", errorLog(e)));
  return Response.json({ results });
}
