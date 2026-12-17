import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";

const m = vi.hoisted(() => ({
  db: vi.fn(), user: vi.fn(), poll: vi.fn(), identity: vi.fn(), sync: vi.fn(),
}));
vi.mock("@/db", () => ({ db: m.db }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => ({ value: "fixture" }), delete: vi.fn() }) }));
vi.mock("@/lib/device-state", () => ({ DEVICE_COOKIE: "test-device", openDeviceState: () => "synthetic-device" }));
vi.mock("@/lib/twitch", () => ({ pollDevice: m.poll, fetchIdentity: m.identity }));
vi.mock("@/lib/sync", () => ({ syncAccount: m.sync }));
vi.mock("@/lib/env", () => ({ env: () => ({ TOKEN_ENC_KEY: Buffer.alloc(32, 7).toString("base64") }) }));
vi.mock("@/lib/auth", () => ({
  getCurrentUser: m.user,
  apiError: (status: number, code: string, message: string) => Response.json({ error: { code, message } }, { status }),
}));

type Sql = Parameters<PgDialect["sqlToQuery"]>[0];

function fixture({ owner = 7, existingStatus = "active", count = 5, conflict = false }:
  { owner?: number | null; existingStatus?: string; count?: number; conflict?: boolean } = {}) {
  const events: string[] = [];
  const lock = vi.fn(async (mode: string) => { events.push(mode); return [{ id: 7 }]; });
  const rows = [owner === null ? [] : [{ userId: owner, status: existingStatus }], [{ n: count }]];
  type Update = { setWhere: Sql; set: { credentialGeneration: Sql; lockedUntil: Date | null } };
  const put = vi.fn<(update: Update) => { returning: () => Promise<{ id: number }[]> }>(() => {
    events.push("upsert");
    return { returning: async () => conflict ? [] : [{ id: 19 }] };
  });
  const audit = vi.fn(async () => { events.push("audit"); });
  let selections = 0;
  let inserts = 0;
  const tx = {
    select: vi.fn(() => ({
      from: () => ({ where: () => {
        if (++selections === 1) return { for: lock };
        events.push("select");
        return Promise.resolve(rows.shift() ?? []);
      } }),
    })),
    insert: vi.fn(() => ++inserts === 1
      ? { values: () => ({ onConflictDoUpdate: put }) }
      : { values: audit }),
  };
  m.db.mockReturnValue({
    transaction: async (work: (transaction: typeof tx) => Promise<unknown>) => {
      const result = await work(tx);
      events.push("commit");
      return result;
    },
  });
  m.sync.mockImplementation(async () => { events.push("sync"); return { ok: true }; });
  return { tx, put, audit, events };
}

describe("device link account persistence (mocked)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    m.user.mockResolvedValue({ id: 7 });
    m.poll.mockResolvedValue({
      kind: "connected",
      tokens: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", expiresAt: new Date(123456) },
    });
    m.identity.mockResolvedValue({ id: "123", login: "synthetic", displayName: "Synthetic" });
  });

  it("locks the owner, preserves same-owner reconnect, increments generation, and syncs after commit", async () => {
    const { put, events } = fixture();
    expect((await POST()).status).toBe(200);
    expect(events).toEqual(["update", "select", "upsert", "audit", "commit", "sync"]);
    expect(m.sync).toHaveBeenCalledWith(19);
    const update = put.mock.calls[0][0];
    const dialect = new PgDialect();
    expect(dialect.sqlToQuery(update.setWhere).params).toEqual([7]);
    expect(dialect.sqlToQuery(update.setWhere).sql).toContain('"user_id"');
    expect(dialect.sqlToQuery(update.set.credentialGeneration).sql).toContain('"credential_generation" + 1');
    expect(update.set.lockedUntil).toBeNull();
  });

  it.each([
    [{ owner: 8 }, "account_taken"],
    [{ owner: null, count: 5 }, "account_limit"],
    [{ existingStatus: "revoked", count: 5 }, "account_limit"],
    [{ owner: null, count: 4, conflict: true }, "account_taken"],
  ] as const)("does not sync or audit a denied account write", async (config, expected) => {
    const { audit, events } = fixture(config);
    const response = await POST();
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe(expected);
    expect(events[0]).toBe("update");
    expect(audit).not.toHaveBeenCalled();
    expect(m.sync).not.toHaveBeenCalled();
  });
});
