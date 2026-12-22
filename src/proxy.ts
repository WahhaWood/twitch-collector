import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isSameOriginRequest } from "@/lib/origin";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const deny = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status, headers: { "Cache-Control": "private, no-store" } });

// Cheap gate: a same-origin check for every change and cookie presence. The session and the user are verified in getCurrentUser().
export function proxy(req: NextRequest) {
  const api = req.nextUrl.pathname.startsWith("/api/");
  if (api && !SAFE_METHODS.has(req.method) && !isSameOriginRequest(req)) return deny(403, "wrong_origin", "Same-origin request required");
  if (req.cookies.has("session")) return NextResponse.next();
  if (api) return deny(401, "unauthorized", "Login required");
  return NextResponse.redirect(new URL("/", req.url));
}

export const config = {
  matcher: ["/accounts/:path*", "/catalog/:path*", "/stats/:path*", "/admin/:path*", "/help/:path*", "/streaks/:path*", "/api/((?!auth/login|auth/logout|internal/).*)"],
};
