import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { syncRuns, twitchAccounts, users } from "@/db/schema";
import { accountIdParam, ownedAccount } from "@/lib/accounts";
import { apiError, getCurrentUser } from "@/lib/auth";

// Disconnect: tokens are wiped, progress rows stay for history.
export async function DELETE(_req: Request, ctx: RouteContext<"/api/accounts/[id]">) {
  const user = await getCurrentUser();
  if (!user) return apiError(401, "unauthorized", "Login required");
  const id = await accountIdParam(ctx.params);
  if (!id) return apiError(400, "bad_request", "Invalid account id");
  const revoked = await db().transaction(async (tx) => {
    const [owner] = await tx.select({ id: users.id }).from(users).where(eq(users.id, user.id)).for("update");
    if (!owner) return false;
    const [row] = await tx.update(twitchAccounts)
      .set({ accessTokenEnc: null, refreshTokenEnc: null, tokenExpiresAt: null, status: "revoked", lockedUntil: null,
        credentialGeneration: sql`${twitchAccounts.credentialGeneration} + 1` })
      .where(ownedAccount(user.id, id)).returning({ id: twitchAccounts.id });
    if (!row) return false;
    await tx.insert(syncRuns).values({ accountId: id, finishedAt: new Date(), status: "ok", errorCode: "account_revoked" });
    return true;
  });
  if (!revoked) return apiError(404, "not_found", "Account not found");
  return new Response(null, { status: 204 });
}

const patch = z
  .object({ autoWatch: z.boolean(), autoClaimDrops: z.boolean(), autoClaimBadges: z.boolean(), autoClaimPoints: z.boolean(), farmSelected: z.boolean(), farmWatchBadges: z.boolean() })
  .partial()
  .refine((v) => Object.keys(v).length > 0 && !(v.farmSelected && v.farmWatchBadges));

// Account switches: the watch worker, what it farms and what gets claimed automatically.
export async function PATCH(req: Request, ctx: RouteContext<"/api/accounts/[id]">) {
  const user = await getCurrentUser();
  if (!user) return apiError(401, "unauthorized", "Login required");
  const id = await accountIdParam(ctx.params);
  if (!id) return apiError(400, "bad_request", "Invalid account id");
  const parsed = patch.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return apiError(400, "bad_request", "Invalid body");
  const updated = await db()
    .update(twitchAccounts)
    // The two farm modes exclude each other: turning one on turns the other off.
    .set({ ...parsed.data, ...(parsed.data.farmSelected && { farmWatchBadges: false }), ...(parsed.data.farmWatchBadges && { farmSelected: false }) })
    .where(ownedAccount(user.id, id))
    .returning({ id: twitchAccounts.id, autoWatch: twitchAccounts.autoWatch, autoClaimDrops: twitchAccounts.autoClaimDrops, autoClaimBadges: twitchAccounts.autoClaimBadges, autoClaimPoints: twitchAccounts.autoClaimPoints, farmSelected: twitchAccounts.farmSelected, farmWatchBadges: twitchAccounts.farmWatchBadges });
  if (!updated.length) return apiError(404, "not_found", "Account not found");
  return Response.json(updated[0]);
}
