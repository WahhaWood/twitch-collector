import { beforeEach, expect, it, vi } from "vitest";
import { syncAccount } from "./sync";

const mock = vi.hoisted(() => ({
  transaction: vi.fn(),
  select: vi.fn(),
  insert: vi.fn(),
  gql: vi.fn(),
}));
vi.mock("@/db", () => ({
  db: () => ({
    transaction: mock.transaction,
    select: mock.select,
    insert: mock.insert,
  }),
}));
vi.mock("./crypto", () => ({ decrypt: () => "mock-token" }));
vi.mock("./env", () => ({ env: () => ({ TOKEN_ENC_KEY: "mock-key" }) }));
vi.mock("./watch", () => ({ claimDrop: vi.fn() }));
vi.mock("./twitch", () => ({
  gql: mock.gql,
  TwitchError: class extends Error {},
}));

beforeEach(() => {
  vi.clearAllMocks();
});

it("does not persist an obsolete snapshot after a disconnect or lease replacement", async () => {
  const savedRun = vi.fn().mockReturnValue({ where: () => undefined });
  const writeSnapshot = vi.fn();
  mock.select.mockReturnValue({ from: () => ({ where: async () => [] }) });
  mock.transaction.mockImplementationOnce((fn) => fn({
    update: () => ({ set: () => ({ where: () => ({ returning: () => [{
      id: 7, accessTokenEnc: "mock", tokenExpiresAt: null, credentialGeneration: 1,
    }] }) }) }),
    insert: () => ({ values: () => ({ returning: () => [{ id: 8 }] }) }),
  })).mockImplementationOnce((fn) => fn({
    update: vi.fn()
      .mockReturnValueOnce({ set: () => ({ where: () => ({ returning: () => [] }) }) })
      .mockReturnValueOnce({ set: savedRun }),
    insert: writeSnapshot,
  }));
  mock.gql.mockResolvedValueOnce({ currentUser: { inventory: { dropCampaignsInProgress: [] } } })
    .mockResolvedValueOnce({ streams: { edges: [], pageInfo: { hasNextPage: false } } });
  expect(await syncAccount(7)).toEqual({ status: "skipped", code: "stale_sync" });
  expect(writeSnapshot).not.toHaveBeenCalled();
  expect(mock.insert).not.toHaveBeenCalled();
  expect(savedRun).toHaveBeenCalledWith(expect.objectContaining({ status: "partial", errorCode: "stale_sync" }));
});

it("writes shared campaigns outside the account transaction and only account rows inside it", async () => {
  const { getTableName } = await import("drizzle-orm");
  type Table = Parameters<typeof getTableName>[0];
  const outerTables: string[] = [];
  const txTables: string[] = [];
  mock.select
    .mockReturnValueOnce({ from: () => ({ where: async () => [{ id: 7 }] }) })
    .mockReturnValueOnce({ from: () => ({ where: async () => [{ id: 101, externalId: "drop-1" }] }) });
  mock.insert.mockImplementation((t: Table) => {
    outerTables.push(getTableName(t));
    return { values: () => ({ onConflictDoUpdate: async () => undefined }) };
  });
  mock.transaction.mockImplementationOnce((fn) => fn({
    update: () => ({ set: () => ({ where: () => ({ returning: () => [{
      id: 7, twitchUserId: "u7", accessTokenEnc: "mock", tokenExpiresAt: null, credentialGeneration: 1,
      autoClaimDrops: false, autoClaimBadges: false,
    }] }) }) }),
    insert: () => ({ values: () => ({ returning: () => [{ id: 8 }] }) }),
  })).mockImplementationOnce((fn) => fn({
    update: () => ({ set: () => ({ where: () => ({ returning: () => [{ id: 7 }] }) }) }),
    select: () => ({ from: () => ({ where: async () => [] }) }),
    insert: (t: Table) => {
      txTables.push(getTableName(t));
      return { values: () => ({ onConflictDoUpdate: async () => undefined }) };
    },
  }));
  mock.gql.mockResolvedValueOnce({
    currentUser: {
      inventory: {
        dropCampaignsInProgress: [{
          id: "camp-1",
          name: "Camp",
          status: "ACTIVE",
          timeBasedDrops: [{
            id: "drop-1",
            name: "Drop 1",
            requiredMinutesWatched: 60,
            benefitEdges: [{ benefit: { id: "b1", name: "Reward 1" } }],
            self: { currentMinutesWatched: 10, isClaimed: false },
          }],
        }],
      },
    },
  }).mockResolvedValueOnce({ streams: { edges: [], pageInfo: { hasNextPage: false } } });

  expect(await syncAccount(7)).toEqual({ status: "ok" });
  expect(outerTables).toEqual(["campaigns"]);
  expect(txTables).toEqual(["progress_history", "progress"]);
});
