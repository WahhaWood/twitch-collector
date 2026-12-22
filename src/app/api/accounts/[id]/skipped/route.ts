import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/db";
import { campaigns, progress, skippedCampaigns, twitchAccounts } from "@/db/schema";
import { accountIdParam, ownedAccount } from "@/lib/accounts";
import { apiError, getCurrentUser } from "@/lib/auth";

const key = z.string().min(1).max(300).refine((v) => !v.includes("\0")); // Postgres text cannot hold NUL
const body = z.object({ key, name: z.string().min(1).max(300) });
const keyOnly = z.object({ key });

async function owned(ctx: RouteContext<"/api/accounts/[id]/skipped">) {
  const user = await getCurrentUser();
  if (!user) return apiError(401, "unauthorized", "Login required");
  const id = await accountIdParam(ctx.params);
  if (!id) return apiError(400, "bad_request", "Invalid account id");
  const [account] = await db().select({ id: twitchAccounts.id }).from(twitchAccounts).where(ownedAccount(user.id, id));
  if (!account) return apiError(404, "not_found", "Account not found");
  return id;
}

// Hides a campaign from the overview plan for this account.
export async function POST(req: Request, ctx: RouteContext<"/api/accounts/[id]/skipped">) {
  const id = await owned(ctx);
  if (id instanceof Response) return id;
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return apiError(400, "bad_request", "Invalid body");
  const [entry] = await db()
    .select({ campaignName: campaigns.campaignName, rewardName: campaigns.name })
    .from(progress)
    .innerJoin(campaigns, eq(progress.campaignId, campaigns.id))
    .where(and(
      eq(progress.accountId, id),
      sql`coalesce(${campaigns.campaignExternalId}, 'name:' || coalesce(${campaigns.campaignName}, ${campaigns.name})) = ${parsed.data.key}`,
    ))
    .limit(1);
  if (!entry) return apiError(404, "not_found", "Campaign not found");
  const name = entry.campaignName ?? entry.rewardName;
  await db()
    .insert(skippedCampaigns)
    .values({ accountId: id, campaignKey: parsed.data.key, campaignName: name, reason: "user" })
    .onConflictDoUpdate({
      target: [skippedCampaigns.accountId, skippedCampaigns.campaignKey],
      set: { campaignName: name, reason: "user", createdAt: new Date() },
    });
  return new Response(null, { status: 204 });
}

// Brings a skipped campaign back.
export async function DELETE(req: Request, ctx: RouteContext<"/api/accounts/[id]/skipped">) {
  const id = await owned(ctx);
  if (id instanceof Response) return id;
  const parsed = keyOnly.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return apiError(400, "bad_request", "Invalid body");
  await db()
    .delete(skippedCampaigns)
    .where(and(eq(skippedCampaigns.accountId, id), eq(skippedCampaigns.campaignKey, parsed.data.key)));
  return new Response(null, { status: 204 });
}
