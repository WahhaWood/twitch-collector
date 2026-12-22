"use client";

import { type FormEvent, useState } from "react";
import useSWR from "swr";
import { api, ApiError, fetcher, type StreakChannel, type StreaksResponse, workerUp } from "@/lib/client";
import { errorText, timeAgo } from "@/lib/format";
import { CHANNEL_VIEW_MAX_AGE_MS, readFreshness } from "@/lib/view-freshness";
import { useNow } from "./progress-row";
import { Button, Card, Empty, ErrorBox, Notice, PageHead, Pill, Skeleton, Switch, Thumb } from "./ui";

const INPUT = "rounded-lg border border-line bg-sf px-3 py-2 text-sm";
const STREAK_POLL_MS = 20_000;
const POINTS = new Intl.NumberFormat("ru", { notation: "compact", maximumFractionDigits: 1 });

export function StreaksView() {
  const { data, error, mutate } = useSWR<StreaksResponse>("/api/streaks", fetcher, { refreshInterval: STREAK_POLL_MS });
  const now = useNow();

  const head = (
    <PageHead title="Серии просмотра">
      Список стримеров, чьи эфиры воркер будет смотреть сам, чтобы не терялась серия просмотра, а при желании — копились баллы канала. Работает
      отдельно от автопросмотра дропсов.
    </PageHead>
  );
  if (error && !data) return <ErrorBox>Не удалось загрузить серии просмотра</ErrorBox>;
  if (!data) return <><div>{head}</div><Skeleton /></>;
  if (!data.accounts.length) {
    return (
      <>
        {head}
        <Empty>Сначала подключите Twitch-аккаунт на странице «Аккаунты».</Empty>
      </>
    );
  }

  const goal = Math.round(data.goalSeconds / 60);
  return (
    <div className="flex flex-col gap-4">
      {head}
      <details className="rounded-lg border border-line px-4 py-3 text-sm">
        <summary className="cursor-pointer font-medium">Что такое серия просмотра и как это работает</summary>
        <div className="mt-2 flex flex-col gap-2 text-mut">
          <p>
            Twitch считает, сколько эфиров подряд вы смотрели у одного стримера. Чтобы серия шла, нужно побывать на его трансляции — достаточно
            открыть её на несколько минут.
          </p>
          <p>
            Добавьте стримера ниже. Когда он выйдет в эфир, воркер откроет трансляцию и посмотрит {goal} минут, а затем освободит место для дропсов.
            Эфир должен идти от 10 минут, а с прошлого эфира должно пройти больше 30 минут.
          </p>
          <p>«Время набрано» относится к текущему эфиру и не означает, что Twitch уже засчитал серию. Число эфиров и баллы показаны по последней проверке.</p>
          <p>
            Переключатель «баллы» оставляет стрим открытым и после серии, чтобы копились баллы канала. Twitch засчитывает просмотр не больше чем на
            двух каналах сразу, поэтому места идут по очереди: дропсы, серии, затем баллы. Сундучки с баллами воркер забирает сам, если это
            включено на странице «Аккаунты».
          </p>
        </div>
      </details>
      {data.accounts.map((a) => (
        <AccountStreaks
          key={a.id}
          account={a}
          channels={data.channels.filter((c) => c.accountId === a.id)}
          goalSeconds={data.goalSeconds}
          now={now}
          onChange={() => mutate()}
        />
      ))}
    </div>
  );
}

function AccountStreaks({ account, channels, goalSeconds, now, onChange }: {
  account: StreaksResponse["accounts"][number];
  channels: StreakChannel[];
  goalSeconds: number;
  now: number;
  onChange: () => unknown;
}) {
  const [login, setLogin] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const up = workerUp(account, now);

  async function add(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api("/api/streaks", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: account.id, login: login.trim().replace(/^.*twitch\.tv\//, "").replace(/^@/, "").replace(/[/?#].*$/, "") }),
      });
      setLogin("");
    } catch (e) {
      setErr(e instanceof ApiError ? errorText(e.code, "Не удалось добавить") : "Не удалось добавить");
    } finally {
      setBusy(false);
      await onChange();
    }
  }

  async function change(request: Promise<unknown>) {
    setErr(null);
    await request.catch(() => setErr("Не удалось сохранить изменение"));
    await onChange();
  }

  async function setPoints(c: StreakChannel, points: boolean) {
    await change(api(`/api/streaks/${c.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ points }) }));
  }

  async function remove(c: StreakChannel) {
    await change(api(`/api/streaks/${c.id}`, { method: "DELETE" }));
  }

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">{account.displayName}</h2>
      </div>
      {channels.length > 0 && !up && (
        <Notice tone="warn" title="Воркер не запущен">
          Пока он выключен, серии не набираются: стримеры ниже будут ждать запуска.
        </Notice>
      )}
      <form onSubmit={add} className="flex flex-wrap gap-2">
        <input
          value={login}
          onChange={(e) => setLogin(e.target.value)}
          placeholder="Логин, напр. shroud"
          aria-label="Логин стримера"
          className={`${INPUT} min-w-0 flex-1 sm:max-w-80`}
        />
        <Button type="submit" variant="primary" disabled={busy || !login.trim()}>
          Добавить
        </Button>
      </form>
      {err && <ErrorBox>{err}</ErrorBox>}
      {channels.length === 0 ? (
        <p className="text-sm text-mut">Пока никого. Вставьте логин стримера выше — например, того, чьи эфиры вы смотрите регулярно.</p>
      ) : (
        <ul className="flex flex-col divide-y divide-line">
          {channels.map((c) => {
            const freshness = readFreshness(c.checkedAt, now, CHANNEL_VIEW_MAX_AGE_MS);
            const fresh = freshness === "recent";
            return (
              <li key={c.id} className="flex items-center gap-3 py-2">
                <Thumb src={c.avatarUrl} alt="" size="sm" />
                <div className="flex min-w-0 flex-1 flex-col">
                  <a href={`https://www.twitch.tv/${c.login}`} target="_blank" rel="noreferrer" className="truncate font-medium hover:text-acc-t">
                    {c.displayName}
                  </a>
                  <span className="text-xs text-mut">
                    {!fresh ? "Эфир не подтверждён" : c.live && c.liveSince ? `в эфире с ${new Date(c.liveSince).toLocaleTimeString("ru", { hour: "2-digit", minute: "2-digit" })}` : "не в эфире"}
                    {c.checkedAt && now > 0 && ` · проверено ${timeAgo(c.checkedAt, now)}`}
                  </span>
                </div>
                <div className="flex shrink-0 flex-col items-end text-sm leading-tight tabular-nums text-mut">
                  <span title="Серия Twitch по последней проверке">
                    {freshness === "missing" ? "Серия: —" : `Серия: ${c.streakCount}`}
                  </span>
                  {freshness !== "missing" && c.pointsBalance != null && (
                    <span className="flex items-center gap-1" title={`${c.pointsName ?? "Баллы канала"}: ${c.pointsBalance.toLocaleString("ru")}`}>
                      {c.pointsIconUrl ? (
                        // Twitch CDN icon, 36 px source for 18 px on retina; next/image would need a remote pattern.
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={c.pointsIconUrl} alt="" className="size-[1.1em] object-contain" loading="lazy" />
                      ) : (
                        "💎"
                      )}
                      {POINTS.format(c.pointsBalance)}
                    </span>
                  )}
                </div>
                <label className="flex items-center gap-1.5 text-xs text-mut" title="Смотреть и после серии, чтобы копились баллы канала">
                  <Switch checked={c.points} onChange={(v) => setPoints(c, v)} label={`Баллы канала ${c.displayName}`} />
                  <span className="hidden sm:inline">баллы</span>
                </label>
                {fresh ? <StreakState channel={c} goalSeconds={goalSeconds} />
                  : <Pill tone="bg-sf2 text-mut">{freshness === "stale" ? "устарело" : "нет свежих данных"}</Pill>}
                <Button variant="danger" onClick={() => remove(c)} aria-label={`Убрать ${c.displayName}`}>
                  ✕
                </Button>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function StreakState({ channel, goalSeconds }: { channel: StreakChannel; goalSeconds: number }) {
  const minutes = Math.floor(channel.watchedSeconds / 60);
  const goal = Math.round(goalSeconds / 60);
  if (channel.watchedSeconds >= goalSeconds) {
    return <Pill tone="bg-ok-bg text-ok">время набрано</Pill>;
  }
  if (channel.live) {
    return (
      <Pill tone="bg-acc-bg text-acc-t">
        {minutes} из {goal} мин
      </Pill>
    );
  }
  return <Pill tone="bg-sf2 text-mut">ждём эфир</Pill>;
}
