import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSession, SESSION_TTL_MS, sessionDigest } from "./session";
import { loginThrottleKey } from "./users";

const secret = "test-secret-test-secret";

describe("server-backed session cookies", () => {
  it("issues independent opaque credentials with the configured lifetime", () => {
    const a = createSession(secret, 1000);
    const b = createSession(secret, 1000);
    expect(a.value).toMatch(/^v2\.[A-Za-z0-9_-]{43}$/);
    expect(a.value).not.toBe(b.value);
    expect(a.digest).not.toBe(b.digest);
    expect(a.digest).toBe(sessionDigest(a.value, secret));
    expect(a.digest).not.toBe(sessionDigest(a.value, "different-secret-123"));
    expect(a.expiresAt.getTime()).toBe(1000 + SESSION_TTL_MS);
  });

  it("rejects even a correctly signed legacy cookie and rejects malformed cookies", () => {
    const legacy = "9.9999999999999";
    const mac = createHmac("sha256", secret).update(legacy).digest("base64url");
    for (const value of [`${legacy}.${mac}`, "v2.invalid", "abc", undefined]) {
      expect(sessionDigest(value, secret)).toBeNull();
    }
  });
});

describe("login throttle source", () => {
  it("ignores client-supplied proxy claims outside Vercel", () => {
    const headers = new Headers({ "x-forwarded-for": "192.0.2.1", "x-vercel-forwarded-for": "192.0.2.2" });
    expect(loginThrottleKey(headers, false)).toBe("unknown");
    expect(loginThrottleKey(headers, true)).toBe("192.0.2.2");
  });

  it("canonicalizes IPv6 and falls back to a shared key for invalid or missing headers", () => {
    expect(loginThrottleKey(new Headers({ "x-vercel-forwarded-for": "2001:0DB8:0:0::1" }), true)).toBe("[2001:db8::1]");
    expect(loginThrottleKey(new Headers({ "x-vercel-forwarded-for": "192.0.2.1, 198.51.100.1" }), true)).toBe("unknown");
    expect(loginThrottleKey(new Headers({ "x-vercel-forwarded-for": "fe80::1%eth0" }), true)).toBe("unknown");
    expect(loginThrottleKey(new Headers(), true)).toBe("unknown");
  });
});
