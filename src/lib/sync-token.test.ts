import { beforeEach, expect, it, vi } from "vitest";
import { withFreshToken } from "./sync";
import { TwitchError } from "./twitch";

const m = vi.hoisted(() => ({ saved: "old", refresh: vi.fn(), updated: true }));
vi.mock("@/db", () => ({
  db: () => ({
    select: () => ({ from: () => ({ where: async () => [{ id: 1, credentialGeneration: 0, accessTokenEnc: m.saved, refreshTokenEnc: `r-${m.saved}` }] }) }),
    update: () => ({ set: (v: { accessTokenEnc: string }) => ({ where: () => ({ returning: async () => { m.saved = v.accessTokenEnc; return [{ id: 1 }]; } }) }) }),
  }),
}));
vi.mock("./env", () => ({ env: () => ({ TOKEN_ENC_KEY: "k" }) }));
vi.mock("./crypto", () => ({ encrypt: (v: string) => v, decrypt: (v: string) => v }));
vi.mock("./twitch", async (original) => ({ ...(await original<typeof import("./twitch")>()), refreshTokens: m.refresh }));

type Account = Parameters<typeof withFreshToken>[0];
const account = () => ({ id: 1, credentialGeneration: 0, accessTokenEnc: "old", refreshTokenEnc: "r-old", tokenExpiresAt: null }) as Account;
const accepts = (good: string) => async (token: string) => {
  if (token !== good) throw new TwitchError("unauthorized", "x");
  return token;
};
const rejected = () => new TwitchError("unauthorized", "refresh rejected");

beforeEach(() => {
  m.saved = "old";
  m.refresh.mockReset();
});

it("uses tokens another process has already saved instead of spending the refresh token", async () => {
  m.saved = "new";
  expect(await withFreshToken(account(), accepts("new"))).toBe("new");
  expect(m.refresh).not.toHaveBeenCalled();
});

it("survives losing the refresh race", async () => {
  m.refresh.mockImplementation(async () => {
    m.saved = "new";
    throw rejected();
  });
  expect(await withFreshToken(account(), accepts("new"))).toBe("new");
});

it("still refreshes when the saved tokens are stale too, and gives up after one refresh", async () => {
  m.saved = "stale";
  m.refresh.mockResolvedValue({ accessToken: "fresh", refreshToken: null, expiresAt: null });
  expect(await withFreshToken(account(), accepts("fresh"))).toBe("fresh");
  await expect(withFreshToken(account(), accepts("never"))).rejects.toMatchObject({ code: "unauthorized" });
  expect(m.refresh.mock.calls.length).toBeLessThanOrEqual(2);
});
