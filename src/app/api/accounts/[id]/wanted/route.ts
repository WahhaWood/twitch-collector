import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { progress, twitchAccounts, wantedRewards } from "@/db/schema";
import { accountIdParam, MAX_ID, ownedAccount } from "@/lib/accounts";
import { apiError, getCurrentUser } from "@/lib/auth";

const body = z.object({ campaignId: z.number().int().positive().max(MAX_ID) });

async function owned(req: Request, ctx: RouteContext<"/api/accounts/[id]/wanted">) {
  const user = await getCurrentUser();
  if (!user) return apiError(401, "unauthorized", "Login required");
  const id = await accountIdParam(ctx.params);
  if (!id) return apiError(400, "bad_request", "Invalid account id");
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return apiError(400, "bad_request", "Invalid body");
  const [account] = await db().select({ id: twitchAccounts.id }).from(twitchAccounts).where(ownedAccount(user.id, id));
  if (!account) return apiError(404, "not_found", "Account not found");
  return { id, campaignId: parsed.data.campaignId };
}

// Marks a reward of this account to farm while "only selected" is on.
export async function POST(req: Request, ctx: RouteContext<"/api/accounts/[id]/wanted">) {
  const r = await owned(req, ctx);
  if (r instanceof Response) return r;
  const [row] = await db()
    .select({ id: progress.id })
    .from(progress)
    .where(and(eq(progress.accountId, r.id), eq(progress.campaignId, r.campaignId)));
  if (!row) return apiError(404, "not_found", "Reward not found");
  await db().insert(wantedRewards).values({ accountId: r.id, campaignId: r.campaignId }).onConflictDoNothing();
  return new Response(null, { status: 204 });
}

// Unmarks a reward.
export async function DELETE(req: Request, ctx: RouteContext<"/api/accounts/[id]/wanted">) {
  const r = await owned(req, ctx);
  if (r instanceof Response) return r;
  await db()
    .delete(wantedRewards)
    .where(and(eq(wantedRewards.accountId, r.id), eq(wantedRewards.campaignId, r.campaignId)));
  return new Response(null, { status: 204 });
}
