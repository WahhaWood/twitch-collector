import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiError, getCurrentUser } from "./auth";
import { createSession } from "./session";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as login } from "@/app/api/auth/login/route";
import { PATCH as patchUser } from "@/app/api/admin/users/[id]/route";

const f = vi.hoisted(() => ({
  value: undefined as string | undefined,
  rows: [] as Array<{ id: number; name: string; isAdmin: boolean }>,
  get: vi.fn(),
  clear: vi.fn(),
  select: vi.fn(),
  remove: vi.fn(),
  selectWhere: vi.fn(),
  deleteWhere: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("next/headers", () => ({ cookies: async () => ({ get: f.get, delete: f.clear }) }));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("./env", () => ({ env: () => ({ SESSION_SECRET: "dummy-session-secret" }) }));
vi.mock("@/db", () => ({ db: () => ({ select: f.select, delete: f.remove, transaction: f.transaction }) }));

const dialect = new PgDialect();
const session = createSession("dummy-session-secret");
const fixtureOrigin = "https://fixture.invalid";

function authRequest(path: "login" | "logout", init?: RequestInit) {
  const headers = new Headers(init?.headers);
  if (!headers.has("Origin")) headers.set("Origin", fixtureOrigin);
  return new Request(`${fixtureOrigin}/api/auth/${path}`, { ...init, method: "POST", headers });
}

beforeEach(() => {
  vi.resetAllMocks();
  f.value = session.value;
  f.rows = [{ id: 7, name: "fixture", isAdmin: true }];
  f.get.mockImplementation(() => f.value === undefined ? undefined : { value: f.value });
  f.select.mockReturnValue({ from: () => ({ innerJoin: () => ({ where: f.selectWhere }) }) });
  f.selectWhere.mockImplementation(async () => f.rows);
  f.remove.mockReturnValue({ where: f.deleteWhere });
  f.deleteWhere.mockResolvedValue(undefined);
});

describe("authenticated requests and logout", () => {
  it("requires a matching non-expired DB session and reads the role again on each request", async () => {
    expect((await getCurrentUser())?.isAdmin).toBe(true);
    f.rows = [{ id: 7, name: "fixture", isAdmin: false }];
    expect((await getCurrentUser())?.isAdmin).toBe(false);
    f.rows = [];
    expect(await getCurrentUser()).toBeNull();
    expect(f.selectWhere).toHaveBeenCalledTimes(3);
    const query = dialect.sqlToQuery(f.selectWhere.mock.calls[0][0]);
    expect(query.params).toEqual([session.digest]);
    expect(query.sql).toContain('"web_sessions"."expires_at" > now()');
  });

  it("does not query the DB for legacy or absent cookies", async () => {
    f.value = "1.999999.signature";
    expect(await getCurrentUser()).toBeNull();
    f.value = undefined;
    expect(await getCurrentUser()).toBeNull();
    expect(f.select).not.toHaveBeenCalled();
  });

  it("logout removes just the current digest before clearing the cookie", async () => {
    const result = await logout(authRequest("logout"));
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("private, no-store");
    expect(f.deleteWhere).toHaveBeenCalledTimes(1);
    expect(dialect.sqlToQuery(f.deleteWhere.mock.calls[0][0]).params).toEqual([session.digest]);
    expect(f.clear).toHaveBeenCalledWith("session");
    expect(f.deleteWhere.mock.invocationCallOrder[0]).toBeLessThan(f.clear.mock.invocationCallOrder[0]);
  });

  it("does not report successful logout when server revocation fails", async () => {
    f.deleteWhere.mockRejectedValue(new Error("fixture DB unavailable"));
    await expect(logout(authRequest("logout"))).rejects.toThrow("fixture DB unavailable");
    expect(f.clear).not.toHaveBeenCalled();
  });

  it("marks authentication errors private and non-cacheable", () => {
    const response = apiError(429, "too_many_attempts", "Fixture", { "Retry-After": "900" });
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Retry-After")).toBe("900");
  });

  it("rejects a non-JSON login before touching the database", async () => {
    const response = await login(authRequest("login", {
      headers: { "Content-Type": "text/plain" },
      body: '{"token":"dummy-token"}',
    }));
    expect(response.status).toBe(415);
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it("rejects missing and foreign origins before handling cookies or database", async () => {
    for (const [path, handler] of [["login", login], ["logout", logout]] as const) {
      const url = `${fixtureOrigin}/api/auth/${path}`;
      expect((await handler(new Request(url, { method: "POST" }))).status).toBe(403);
      expect((await handler(authRequest(path, { headers: { Origin: "https://foreign.invalid" } }))).status).toBe(403);
    }
    expect(f.get).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
    expect(f.remove).not.toHaveBeenCalled();
  });

  it("accepts browser same-origin metadata when Next uses an internal URL", async () => {
    f.value = undefined;
    const result = await logout(new Request("http://internal:3000/api/auth/logout", {
      method: "POST",
      headers: { Origin: fixtureOrigin, Host: "fixture.invalid", "Sec-Fetch-Site": "same-origin" },
    }));
    expect(result.status).toBe(200);
    expect(f.clear).toHaveBeenCalledWith("session");
  });

  it("checks attempts after acquiring the shared transaction lock, without guessing a token at the limit", async () => {
    const execute = vi.fn().mockResolvedValue(undefined);
    const countWhere = vi.fn().mockResolvedValue([{ n: 10 }]);
    const select = vi.fn().mockReturnValue({ from: () => ({ where: countWhere }) });
    f.transaction.mockImplementation(async (run) => run({ execute, select }));
    const response = await login(authRequest("login", {
      headers: { "Content-Type": "application/json; charset=UTF-8" },
      body: '{"token":"dummy-token"}',
    }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("900");
    expect(dialect.sqlToQuery(execute.mock.calls[0][0]).sql).toContain("pg_advisory_xact_lock");
    expect(execute.mock.invocationCallOrder[0]).toBeLessThan(countWhere.mock.invocationCallOrder[0]);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("revokes all of the target's sessions in the credential rotation transaction", async () => {
    const set = vi.fn();
    const returning = vi.fn().mockResolvedValue([{ id: 11 }]);
    set.mockReturnValue({ where: () => ({ returning }) });
    f.transaction.mockImplementation(async (run) => run({
      update: () => ({ set }),
      delete: f.remove,
    }));
    const request = new Request("https://fixture.invalid/api/admin/users/11", {
      method: "PATCH",
      body: JSON.stringify({ reissueToken: true }),
      headers: { "Content-Type": "application/json" },
    });
    const result = await patchUser(request, { params: Promise.resolve({ id: "11" }) });
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("private, no-store");
    const { token } = await result.json();
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(set).toHaveBeenCalledWith({ tokenHash: expect.any(String) });
    expect(set.mock.calls[0][0].tokenHash).not.toBe(token);
    expect(f.transaction).toHaveBeenCalledTimes(1);
    expect(f.deleteWhere).toHaveBeenCalledTimes(1);
    const deletion = dialect.sqlToQuery(f.deleteWhere.mock.calls[0][0]);
    expect(deletion.sql).toContain('"web_sessions"."user_id"');
    expect(deletion.params).toEqual([11]);
    expect(returning.mock.invocationCallOrder[0]).toBeLessThan(f.deleteWhere.mock.invocationCallOrder[0]);
  });

  it("keeps the admin's own session when they reissue their own token", async () => {
    f.transaction.mockImplementation(async (run) => run({
      update: () => ({ set: () => ({ where: () => ({ returning: async () => [{ id: 7 }] }) }) }),
      delete: f.remove,
    }));
    const result = await patchUser(new Request("https://fixture.invalid/api/admin/users/7", {
      method: "PATCH",
      body: JSON.stringify({ reissueToken: true }),
    }), { params: Promise.resolve({ id: "7" }) });
    expect(result.status).toBe(200);
    const deletion = dialect.sqlToQuery(f.deleteWhere.mock.calls[0][0]);
    expect(deletion.sql).toContain('"web_sessions"."digest" <> ');
    expect(deletion.params).toEqual([7, session.digest]);
  });
});
