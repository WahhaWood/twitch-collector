import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { proxy } from "./proxy";

const url = "https://fixture.invalid/api/accounts/1";
const request = (method: string, headers: Record<string, string> = {}) =>
  new NextRequest(url, { method, headers: { cookie: "session=x", ...headers } });

describe("proxy", () => {
  it.each(["POST", "PATCH", "DELETE", "PUT"])("rejects %s without a matching origin even with a session cookie", (method) => {
    expect(proxy(request(method)).status).toBe(403);
    expect(proxy(request(method, { origin: "https://foreign.invalid" })).status).toBe(403);
    expect(proxy(request(method, { origin: "https://fixture.invalid" })).status).toBe(200);
  });

  it("lets reads through with a cookie and answers 401 without one", () => {
    expect(proxy(request("GET")).status).toBe(200);
    expect(proxy(new NextRequest(url)).status).toBe(401);
    expect(proxy(new NextRequest("https://fixture.invalid/accounts")).headers.get("location")).toBe("https://fixture.invalid/");
  });
});
