import { apiError, getCurrentUser } from "@/lib/auth";
import { buildBadges } from "@/lib/stats-data";

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return apiError(401, "unauthorized", "Login required");
  return Response.json(await buildBadges(user.id));
}
