import { describe, expect, it } from "vitest";
import { workerLine } from "./worker-text";

const now = Date.parse("2026-10-30T12:00:00Z");
const fresh = new Date(now - 20_000).toISOString();
const base = { autoWatch: true, watching: null, watchingAt: fresh, workerStatus: null };

describe("workerLine", () => {
  it("says automatic watching is off when nothing asks for it", () => {
    expect(workerLine({ ...base, autoWatch: false }, now).tone).toBe("off");
    expect(workerLine({ ...base, autoWatch: false }, now, true).tone).not.toBe("off");
    expect(workerLine({ ...base, autoWatch: false, farmBadges: true }, now).tone).not.toBe("off");
  });

  it("reports a worker that stopped writing its heartbeat", () => {
    const l = workerLine({ ...base, watchingAt: new Date(now - 5 * 60_000).toISOString() }, now);
    expect(l).toMatchObject({ tone: "warn", title: "Воркер не запущен" });
    expect(workerLine({ ...base, watchingAt: null }, now).tone).toBe("warn");
  });

  it("points to marking rewards when only selected ones are farmed and none is left", () => {
    const status = { state: "idle" as const, reason: "no_campaigns" as const };
    expect(workerLine({ ...base, workerStatus: status, farmSelected: true }, now).detail).toContain("только отмеченные");
    expect(workerLine({ ...base, workerStatus: status }, now).detail).not.toContain("отмеченные");
  });

  it("lists what is being watched", () => {
    const l = workerLine({ ...base, watching: [{ kind: "drop", itemKind: "drop", login: "a", displayName: "A" }, { kind: "streak", login: "b", displayName: "B" }] }, now, false);
    expect(l.title).toBe("Смотрит: A (дропсы), B (серия просмотра)");
    const badge = workerLine(
      { ...base, autoWatch: false, farmBadges: true, watching: [{ kind: "drop", itemKind: "badge", login: "c", displayName: "C" }] },
      now,
    );
    expect(badge.title).toBe("Смотрит: C (значок)");
    expect(badge.detail).toContain("Дропсы не смотрит");
    expect(badge.detail).not.toContain("Значки не фармит");
  });

  it("tells badge-only and drops-only idle accounts which kind is off", () => {
    const idle = (flags: { autoWatch: boolean; farmBadges: boolean }) =>
      workerLine({ ...base, ...flags, workerStatus: { state: "idle", reason: "no_campaigns", detail: null } }, now);
    expect(idle({ autoWatch: false, farmBadges: true }).detail).toContain("нет значков");
    expect(idle({ autoWatch: true, farmBadges: false }).detail).toContain("Фарм значков выключен");
    expect(idle({ autoWatch: true, farmBadges: true }).detail).not.toContain("выключен");
  });

  it("hides a lingering drops channel and says drops are off when only streak channels are watched", () => {
    const watching = [{ kind: "drop" as const, login: "a", displayName: "A" }, { kind: "points" as const, login: "b", displayName: "B" }];
    const l = workerLine({ ...base, autoWatch: false, watching }, now, true);
    expect(l.title).toBe("Смотрит: B (баллы)");
    expect(l.detail).toContain("Дропсы не смотрит");
    const idle = workerLine({ ...base, autoWatch: false, workerStatus: { state: "idle", reason: "waiting_streamers", detail: null } }, now, true);
    expect(idle.title).toContain("Дропсы выключены");
  });

  it("explains why it is idle", () => {
    const idle = (reason: "no_campaigns" | "no_live" | "waiting_streamers", detail: string | null = null) =>
      workerLine({ ...base, workerStatus: { state: "idle", reason, detail } }, now);
    expect(idle("no_campaigns").title).toContain("смотреть пока нечего");
    expect(idle("no_live", "Roier").detail).toContain("Ждут канал: Roier");
    expect(idle("waiting_streamers", "Roier").detail).toBe("Не в эфире: Roier.");
  });

  it("shows the retry time after an error", () => {
    const l = workerLine({ ...base, workerStatus: { state: "error", reason: "error", retryAt: new Date(now + 120_000).toISOString(), detail: "unavailable" } }, now);
    expect(l.tone).toBe("bad");
    expect(l.detail).toContain("unavailable");
  });
});
