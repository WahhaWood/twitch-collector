import { afterEach, describe, expect, it, vi } from "vitest";
import { errorCode, errorLog } from "./errors";
import { TwitchError } from "./twitch";

const dbError = () => new Error("Failed query: select secret\nparams: token-value", {
  cause: Object.assign(new Error("write CONNECT_TIMEOUT db.host.invalid:5432"), { code: "CONNECT_TIMEOUT" }),
});

describe("error reporting", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("reduces errors to a code without queries, parameters or hosts", () => {
    expect(errorCode(dbError())).toBe("db CONNECT_TIMEOUT");
    expect(errorCode(new TwitchError("rate_limited", "x"))).toBe("rate_limited");
    expect(errorCode(new TypeError("https://host.invalid/?token=1"))).toBe("internal TypeError");
    expect(errorCode("boom")).toBe("internal");
  });

  it("keeps the message out of public GitHub logs and the query out of every log", () => {
    vi.stubEnv("GITHUB_ACTIONS", "true");
    expect(errorLog(dbError())).toBe("db CONNECT_TIMEOUT");
    vi.stubEnv("GITHUB_ACTIONS", "");
    expect(errorLog(dbError())).toBe("db CONNECT_TIMEOUT: write CONNECT_TIMEOUT db.host.invalid:5432");
    expect(errorLog(new Error("Failed query: select 1\nparams: x"))).toBe("internal Error");
  });
});
