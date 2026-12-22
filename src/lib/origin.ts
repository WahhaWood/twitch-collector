// CSRF guard shared by proxy.ts and the public auth endpoints. No server-only imports: it runs before the app.
export function isSameOriginRequest(request: Request) {
  const origin = request.headers.get("origin");
  if (!origin || origin === "null") return false;
  if (origin === new URL(request.url).origin) return true;

  // A reverse proxy can cause Next to construct an internal request URL.
  // Accept the browser's non-script-settable same-origin signal in that case,
  // only when the origin also matches the incoming Host, not forwarded hints.
  if (request.headers.get("sec-fetch-site") !== "same-origin") return false;
  try {
    const url = new URL(origin);
    return (url.protocol === "https:" || url.protocol === "http:") &&
      url.origin === origin && url.host === request.headers.get("host");
  } catch {
    return false;
  }
}
