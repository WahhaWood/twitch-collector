// What the worker is doing with an account, in plain Russian for the UI (pure, so the wording is tested).
import { type Account, workerUp } from "./client";

export type WorkerLine = {
  tone: "ok" | "idle" | "warn" | "bad" | "off";
  title: string;
  detail: string | null;
};

const KIND = { drop: "дропсы", streak: "серия просмотра", points: "баллы" } as const;
const targetKind = (w: { kind: keyof typeof KIND; itemKind?: "drop" | "badge" | null }) =>
  w.kind === "drop" && w.itemKind === "badge" ? "значок" : KIND[w.kind];

const time = (iso: string) => new Date(iso).toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });

export function workerLine(
  a: Pick<Account, "autoWatch" | "watching" | "watchingAt" | "workerStatus"> & Partial<Pick<Account, "farmSelected" | "farmBadges">>,
  now: number,
  hasStreaks = false,
): WorkerLine {
  const up = workerUp(a, now);
  const farmBadges = !!a.farmBadges;
  const farming = a.autoWatch || farmBadges;
  if (!farming && !hasStreaks) return { tone: "off", title: "Автопросмотр выключен", detail: "Награды копятся только если вы сами смотрите стримы." };
  if (!up) {
    return {
      tone: "warn",
      title: "Воркер не запущен",
      detail: "Просмотр стоит. Воркер — отдельная программа, которая смотрит стримы за вас; пока она не запущена, ничего не набегает.",
    };
  }
  const s = a.workerStatus;
  if (s?.state === "error") {
    return {
      tone: "bad",
      title: "Ошибка связи с Twitch",
      detail: `Воркер повторит попытку${s.retryAt ? ` в ${time(s.retryAt)}` : " позже"}${s.detail ? ` (${s.detail})` : ""}.`,
    };
  }
  // A drops channel can linger for a minute after the switch is turned off, until the worker re-reads the account.
  const watching = (a.watching ?? []).filter((w) => w.kind !== "drop" || (w.itemKind === "badge" ? farmBadges : a.autoWatch));
  if (watching.length) {
    const parts = watching.map((w) => `${w.displayName} (${targetKind(w)})`);
    const off = [
      !a.autoWatch ? "Дропсы не смотрит: автопросмотр дропсов выключен." : null,
      !farmBadges ? "Значки не фармит: фарм значков выключен." : null,
    ]
      .filter(Boolean)
      .join(" ");
    const fromStreaks = watching.every((w) => w.kind !== "drop");
    return {
      tone: "ok",
      title: `Смотрит: ${parts.join(", ")}`,
      detail: a.autoWatch && farmBadges ? null : `${off}${fromStreaks ? " Эти каналы — со страницы «Серии»." : ""}`,
    };
  }
  switch (s?.reason) {
    case "no_campaigns":
      return {
        tone: "idle",
        title: "Воркер работает, смотреть пока нечего",
        detail: a.farmSelected
          ? "Включено «только отмеченные»: среди отмеченных наград нечего набирать (не отмечено, уже получено, пропущено или не успеть). Отметьте награды на странице аккаунта."
          : !a.autoWatch
            ? "Автопросмотр дропсов выключен: нет значков, которые имеет смысл фармить (всё получено, пропущено или не успеть)."
            : !farmBadges
              ? "Фарм значков выключен: нет дропсов, которые имеет смысл смотреть (всё получено, пропущено или не успеть)."
              : "Нет кампаний, которые имеет смысл смотреть (всё получено, пропущено или не успеть).",
      };
    case "no_live":
      return { tone: "idle", title: "Ждём живые стримы", detail: `Подходящие кампании есть, но канал для них не нашёлся или стример не в эфире. Воркер проверяет каждые несколько минут.${s.detail ? ` Ждут канал: ${s.detail}.` : ""}` };
    case "waiting_streamers":
      return {
        tone: "idle",
        title: a.autoWatch ? "Ждём эфир стримеров из серий" : "Дропсы выключены, ждём эфир стримеров из серий",
        detail: s.detail ? `Не в эфире: ${s.detail}.` : null,
      };
    default:
      return { tone: "idle", title: "Воркер работает", detail: "Определяет, что смотреть." };
  }
}
