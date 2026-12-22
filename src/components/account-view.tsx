"use client";

import { useState } from "react";
import useSWR from "swr";
import { api, ApiError, fetcher, POLL_MS, type ProgressItem, type ProgressResponse } from "@/lib/client";
import { dateTimeText, percent } from "@/lib/format";
import { newestTwitchProgress, readFreshness, REWARD_VIEW_MAX_AGE_MS } from "@/lib/view-freshness";
import { isReady, ProgressRow, useNow } from "./progress-row";
import { AccountBadge, Button, Card, Empty, ErrorBox, Notice, Segmented, Skeleton, Switch, Thumb } from "./ui";
import { useSync } from "./use-sync";

type Filter = "active" | "wanted" | "claimed" | "all";
const FILTERS: { value: Filter; label: string }[] = [
  { value: "active", label: "Что ещё можно получить" },
  { value: "wanted", label: "Отмеченные ★" },
  { value: "claimed", label: "Уже получено" },
  { value: "all", label: "Всё" },
];
const ORDER = { in_progress: 0, not_started: 1, unknown: 2, claimed: 3, expired: 4 } as const;

// Every item lands in exactly one section, so a long list reads as "what to do" instead of one wall of rows.
type Bucket = "ready" | "progress" | "waiting" | "link" | "claimed" | "expired";
export function bucketOf(i: ProgressItem): Bucket {
  if (i.status === "claimed") return "claimed";
  if (i.status === "expired") return "expired";
  if (isReady(i)) return "ready";
  if (i.status === "in_progress") return "progress";
  return i.accountConnected === false ? "link" : "waiting";
}

const SECTIONS: { bucket: Bucket; title: string; hint: string; open: boolean; filters: Filter[] }[] = [
  { bucket: "ready", title: "Можно забрать", hint: "Время набрано. Нажмите «Обновить сейчас» — сервис заберёт награды сам. Если у награды предупреждение о привязке, сначала привяжите аккаунт игры.", open: true, filters: ["active", "all"] },
  { bucket: "progress", title: "Начаты", hint: "Часть минут уже набрана. Прирост идёт, только пока вы или воркер смотрите стрим этой игры (см. статус воркера выше).", open: true, filters: ["active", "all"] },
  { bucket: "waiting", title: "Ещё не начаты", hint: "Начнут набираться, когда вы или воркер посмотрите стрим этой игры.", open: false, filters: ["active", "all"] },
  { bucket: "link", title: "Не начаты, нужна привязка аккаунта игры", hint: "Пока аккаунт игры не привязан к Twitch, награды не выдаются, а воркер эти кампании пропускает.", open: false, filters: ["active", "all"] },
  { bucket: "claimed", title: "Получено", hint: "", open: true, filters: ["claimed", "all"] },
  { bucket: "expired", title: "Не успели: кампания закончилась", hint: "", open: false, filters: ["all"] },
];

// In-progress first (closest to done on top), then by status order.
export function sortProgress(items: ProgressItem[]) {
  const score = (i: ProgressItem) => (isReady(i) ? -1 : ORDER[i.status]);
  return [...items].sort(
    (a, b) =>
      score(a) - score(b) ||
      (percent(b.minutesWatched, b.requiredMinutes, b.status) ?? -1) - (percent(a.minutesWatched, a.requiredMinutes, a.status) ?? -1),
  );
}

export function AccountView({ id }: { id: string }) {
  const [filter, setFilter] = useState<Filter>("active");
  // The full list runs to thousands of rows; it is fetched only while it is shown.
  const key = `/api/accounts/${id}/progress${filter === "all" ? "?all=1" : ""}`;
  const { data, error, mutate } = useSWR<ProgressResponse>(key, fetcher, { refreshInterval: POLL_MS, keepPreviousData: true });
  const sync = useSync(Number(id), () => mutate());
  const now = useNow();
  const [toggling, setToggling] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  if (error && !data) {
    return <ErrorBox>{error instanceof ApiError && error.status === 404 ? "Аккаунт не найден" : "Не удалось загрузить прогресс"}</ErrorBox>;
  }
  if (!data) return <Skeleton rows={4} />;

  const { account, items, live, rewards } = data;
  const snapshotAt = newestTwitchProgress(items);
  const snapshot = readFreshness(snapshotAt, now, REWARD_VIEW_MAX_AGE_MS);
  const canSync = account.status === "active" || account.status === "error";
  const count = (b: Bucket) => items.filter((i) => bucketOf(i) === b).length;
  const wantedOpen = items.filter((i) => i.wanted && ["progress", "waiting", "link"].includes(bucketOf(i))).length;
  const shown = filter === "wanted" ? items.filter((i) => i.wanted) : items;
  const sections = SECTIONS.filter((x) => x.filters.includes(filter === "wanted" ? "all" : filter))
    .map((x) => ({ ...x, list: sortProgress(shown.filter((i) => bucketOf(i) === x.bucket)) }))
    .filter((x) => x.list.length);

  async function setFarmMode(mode: { farmSelected: boolean } | { farmWatchBadges: boolean }) {
    setToggling(true);
    setActionError(null);
    try {
      await api(`/api/accounts/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(mode) });
      try { await mutate(); } catch { setActionError("Настройки сохранены, но данные не обновились. Перезагрузите страницу."); }
    } catch {
      setActionError("Не удалось сохранить настройки.");
    } finally {
      setToggling(false);
    }
  }

  // Optimistic: the star flips at once, the next fetch confirms it.
  async function toggleWanted(item: ProgressItem) {
    const wanted = !item.wanted;
    setActionError(null);
    try {
      await mutate(
        async (cur) => {
          await api(`/api/accounts/${id}/wanted`, {
            method: wanted ? "POST" : "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ campaignId: item.campaignId }),
          });
          return cur;
        },
        {
          optimisticData: (cur) => (cur ? { ...cur, items: cur.items.map((i) => (i.campaignId === item.campaignId ? { ...i, wanted } : i)) } : cur!),
          rollbackOnError: true,
          populateCache: false,
          revalidate: true,
        },
      );
    } catch {
      setActionError("Не удалось изменить отметку награды.");
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-2xl font-semibold">{account.displayName}</h1>
        <AccountBadge status={account.status} />
        <span className="text-sm text-mut">
          {snapshotAt && now ? <>Последний снимок Twitch: <time dateTime={snapshotAt}>{dateTimeText(snapshotAt)}</time></> : "Нет сохранённого снимка прогресса Twitch"}
        </span>
        {canSync && (
          <Button className="ml-auto" onClick={sync.run} disabled={sync.busy} title="Заново спросить у Twitch прогресс и забрать готовые награды">
            {sync.busy ? "Обновляем…" : "Обновить сейчас"}
          </Button>
        )}
      </div>
      {actionError && <ErrorBox>{actionError}</ErrorBox>}
      {sync.error && <ErrorBox>{sync.error}</ErrorBox>}
      {(snapshot === "stale" || account.status === "error") && (
        <Notice tone="warn" title="Показан сохранённый прогресс">
          {account.status === "error" ? "Последнее обновление завершилось ошибкой. " : "Снимок может быть устаревшим. "}
          Готовность не означает, что награда уже получена. Проверьте текущий статус в{" "}
          <a className="underline" href="https://www.twitch.tv/drops/inventory" target="_blank" rel="noreferrer">инвентаре Twitch</a>.
        </Notice>
      )}
      {account.status === "expired" && (
        <Notice tone="warn" title="Доступ к Twitch истёк, данные не обновляются">
          Переподключите аккаунт на странице «Аккаунты»: прогресс сохранится.
        </Notice>
      )}

      {canSync && (
        <Card className="flex items-start gap-3">
          <Switch checked={account.farmSelected} busy={toggling} onChange={(farmSelected) => setFarmMode({ farmSelected })} label={`Фармить только отмеченные награды для ${account.displayName}`} />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Фармить только отмеченные ★</div>
            <p className="text-xs text-mut">
              {account.farmSelected
                ? wantedOpen
                  ? `Воркер смотрит только кампании отмеченных наград (ещё не получено: ${wantedOpen}) и останавливается, когда они набраны. Остальное готовое всё равно забирается.`
                  : "Включено, но отмеченных наград, которые ещё можно получить, нет — воркер дропсы не смотрит. Отметьте звёздочкой нужные дропсы и значки ниже."
                : account.farmWatchBadges
                  ? "Выключено: сейчас фармятся только значки за просмотр. Включите, чтобы вместо них фармить отмеченные."
                  : "Выключено: воркер фармит все кампании. Отметьте звёздочкой нужные дропсы и значки и включите, чтобы фармить только их."}
            </p>
          </div>
        </Card>
      )}
      {canSync && (
        <Card className="flex items-start gap-3">
          <Switch checked={account.farmWatchBadges} busy={toggling} onChange={(farmWatchBadges) => setFarmMode({ farmWatchBadges })} label={`Фармить только значки за просмотр для ${account.displayName}`} />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Только значки за просмотр</div>
            <p className="text-xs text-mut">
              Воркер смотрит только кампании, где значок дают за минуты просмотра, без подписки. Дропсы и отмеченные награды при этом не фармятся.
            </p>
          </div>
        </Card>
      )}

      <p className="text-sm text-mut">
        {count("ready")} можно забрать · {count("progress")} начато · {count("waiting")} не начато · {count("link")} ждут привязки · {count("claimed")} получено
      </p>

      <Segmented options={FILTERS} value={filter} onChange={setFilter} label="Что показать" />

      {sections.length === 0 ? (
        <Empty>{items.length ? "В этой части пусто." : "Данных пока нет. Нажмите «Обновить сейчас» или дождитесь автоматической синхронизации."}</Empty>
      ) : (
        sections.map((sec) => {
          const groups = new Map<string, ProgressItem[]>();
          for (const item of sec.list) groups.set(item.gameName ?? "Награды каналов", [...(groups.get(item.gameName ?? "Награды каналов") ?? []), item]);
          return (
            <details key={sec.bucket} open={sec.open} className="group flex flex-col gap-3">
              <summary className="flex cursor-pointer list-none items-baseline gap-2">
                <span className="text-mut transition-transform group-open:rotate-90" aria-hidden>
                  ›
                </span>
                <h2 className="text-lg font-semibold">{sec.title}</h2>
                <span className="text-sm text-mut">{sec.list.length}</span>
              </summary>
              <div className="mt-3 flex flex-col gap-3">
                {sec.hint && <p className="text-sm text-mut">{sec.hint}</p>}
                {[...groups].map(([game, list]) => (
                  <Card key={game}>
                    <h3 className="text-sm font-semibold text-mut">
                      {game} · {list.length}
                    </h3>
                    <div className="divide-y divide-line">
                      {list.map((item) => (
                        <ProgressRow
                          key={item.campaignId}
                          item={item}
                          now={now}
                          channels={item.campaignExternalId ? live[item.campaignExternalId] : undefined}
                          onWanted={["progress", "waiting", "link"].includes(bucketOf(item)) || item.wanted ? () => toggleWanted(item) : undefined}
                        />
                      ))}
                    </div>
                  </Card>
                ))}
              </div>
            </details>
          );
        })
      )}

      {rewards.length > 0 && (
        <Card className="flex flex-col gap-3">
          <h2 className="font-semibold">История полученных наград · {rewards.length}</h2>
          <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {rewards.map((r) => (
              <li key={`${r.name}-${r.awardedAt}`} className="flex items-center gap-3">
                <Thumb src={r.imageUrl} alt={r.name} size="sm" />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{r.name}</p>
                  <p className="text-xs text-mut">{dateTimeText(r.awardedAt)}</p>
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
