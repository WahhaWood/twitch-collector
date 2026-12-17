import { expect, it, vi } from "vitest";
import { syncAccount } from "./sync";

const mock = vi.hoisted(() => ({ transaction: vi.fn(), gql: vi.fn() }));
vi.mock("@/db", () => ({ db: () => ({ transaction: mock.transaction }) }));
vi.mock("./crypto", () => ({ decrypt: () => "mock-token" }));
vi.mock("./env", () => ({ env: () => ({ TOKEN_ENC_KEY: "mock-key" }) }));
vi.mock("./watch", () => ({ claimDrop: vi.fn() }));
vi.mock("./twitch", () => ({
  gql: mock.gql,
  TwitchError: class extends Error {},
}));

it("does not persist an obsolete snapshot after a disconnect or lease replacement", async () => {
  const savedRun = vi.fn().mockReturnValue({ where: () => undefined });
  const writeSnapshot = vi.fn();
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
  expect(savedRun).toHaveBeenCalledWith(expect.objectContaining({ status: "partial", errorCode: "stale_sync" }));
});
