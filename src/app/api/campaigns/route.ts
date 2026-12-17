import { apiError, apiJson, getCurrentUser } from "@/lib/auth";
import { campaignActive } from "@/lib/stats";
import { getCatalog } from "@/lib/cached";

export async function GET(req: Request) {
  const user = await getCurrentUser();
  if (!user) return apiError(401, "unauthorized", "Login required");
  const kind = new URL(req.url).searchParams.get("kind");
  if (kind !== null && kind !== "drop" && kind !== "badge") return apiError(400, "bad_request", "kind must be drop or badge");
  const now = new Date();
  // The catalog may be served from cache; date boundaries are evaluated for this request.
  const rows = await getCatalog(kind);
  const active = rows.filter((item) => campaignActive(item, now));
  const upcoming = rows.filter((item) => item.startsAt && item.startsAt > now && (!item.endsAt || item.endsAt > item.startsAt));
  // Keep the legacy catalog list for clients without period controls.
  const items = rows.filter((item) => !item.endsAt || item.endsAt > now);
  return apiJson({ items, active, upcoming, generatedAt: now });
}
