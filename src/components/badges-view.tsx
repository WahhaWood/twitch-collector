"use client";

import Link from "next/link";
import { useState } from "react";
import useSWR from "swr";
import { api, ApiError, type BadgeItem, type BadgesResponse, fetcher, POLL_MS } from "@/lib/client";
import { errorText, timeAgo } from "@/lib/format";
import { sortProgress } from "./account-view";
import { ProgressRow, useNow } from "./progress-row";
import { AccountBadge, Button, Card, Empty, ErrorBox, Notice, Skeleton, Switch } from "./ui";
import { useSync } from "./use-sync";

export function BadgesView() {
  const { data, error, mutate } = useSWR<BadgesResponse>("/api/badges", fetcher, { refreshInterval: POLL_MS });
  const now = useNow();

  if (error) return <ErrorBox>Не удалось загрузить значки</ErrorBox>;
  if (!data) return <Skeleton rows={4} />;
  if (!data.accounts.length) {
    return (
      <Empty>
        Сначала{" "}
        <Link href="/accounts" className="font-medium text-acc-t underline">
          подключите Twitch-аккаунт
        </Link>
        .
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm text-mut">
        Доступные значки (в том числе недавно вышедшие) для ваших аккаунтов. Включите «Фарм значков» — воркер сам подберёт стрим нужной
        категории и наберёт минуты, выбирать стримера вручную не нужно. Нужен конкретный значок? Отметьте его ★, а в аккаунте включите
        «Только отмеченные награды».
      </p>
      {data.accounts.map((account) => (
        <AccountBadges
          key={account.id}
          account={account}
          live={data.live}
          now={now}
          onChange={(updated) =>
            mutate(
              (cur) =>
                cur && {
                  ...cur,
                  accounts: cur.accounts.map((a) => (a.id === account.id ? { ...a, ...(updated ?? {}) } : a)),
                },
              { revalidate: false },
            )
          }
          onReload={() => mutate()}
        />
      ))}
    </div>
  );
}

function AccountBadges({ account, live, now, onChange, onReload }: {
  account: BadgesResponse["accounts"][number];
  live: BadgesResponse["live"];
  now: number;
  onChange: (patch?: Partial<BadgesResponse["accounts"][number]>) => unknown;
  onReload: () => unknown;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const canFarm = account.status === "active" || account.status === "error";
  const sync = useSync(account.id, onReload);
  const items = sortProgress(account.items);
  const open = items.filter((i) => i.status !== "claimed");

  async function updateFlag(patch: { farmBadges?: boolean; farmSelected?: boolean }) {
    setBusy(true);
    setErr(null);
    onChange(patch); // optimistic: the switch reacts at once
    try {
      await api(`/api/accounts/${account.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      });
    } catch (e) {
      onChange(
        patch.farmBadges !== undefined ? { farmBadges: !patch.farmBadges } : { farmSelected: !patch.farmSelected },
      );
      setErr(errorText(e instanceof ApiError ? e.code : "", "Не удалось переключить фарм"));
    } finally {
      setBusy(false);
      await onReload();
    }
  }

  async function toggleWanted(item: BadgeItem) {
    const wanted = !item.wanted;
    onChange({
      items: account.items.map((i) => (i.campaignId === item.campaignId ? { ...i, wanted } : i)),
    });
    try {
      await api(`/api/accounts/${account.id}/wanted`, {
        method: wanted ? "POST" : "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ campaignId: item.campaignId }),
      });
    } catch {
      onChange({ items: account.items.map((i) => (i.campaignId === item.campaignId ? { ...i, wanted: !wanted } : i)) });
    } finally {
      await onReload();
    }
  }

  return (
    <Card className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Link href={`/accounts/${account.id}`} className="text-lg font-semibold hover:text-acc-t">
          {account.displayName}
        </Link>
        <span className="text-sm text-mut">@{account.login}</span>
        <AccountBadge status={account.status} />
        <span className="ml-auto text-xs text-mut">данные обновлены {timeAgo(account.lastSyncedAt, now)}</span>
        <Button
          onClick={sync.run}
          disabled={!canFarm || sync.busy}
          title="Заново спросить у Twitch прогресс и забрать готовые значки"
        >
          {sync.busy ? "Обновляем…" : "Обновить"}
        </Button>
      </div>
      {sync.error && <ErrorBox>{sync.error}</ErrorBox>}

      {account.status === "expired" && (
        <Notice tone="warn" title="Доступ к аккаунту истёк">
          Переподключите аккаунт на странице «Аккаунты», чтобы воркер снова мог фармить значки.
        </Notice>
      )}

      <div className="flex flex-col gap-3 rounded-lg bg-sf2 p-3">
        <div className="flex items-start gap-3">
          <Switch
            checked={account.farmBadges}
            busy={busy || !canFarm}
            onChange={(farmBadges) => updateFlag({ farmBadges })}
            label={`Фарм значков для ${account.displayName}`}
          />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Фарм значков</div>
            <p className="text-xs text-mut">
              {!canFarm
                ? "Недоступно, пока аккаунт не переподключён."
                : account.farmBadges
                  ? account.farmSelected
                    ? "Включён вместе с «только отмеченные»: воркер фармит отмеченные ★ значки и сам выбирает для них стрим."
                    : "Включён: воркер сам смотрит подходящие стримы для доступных значков и забирает готовые."
                  : "Выключен: значки не фармятся, даже если включён автопросмотр дропсов."}
            </p>
          </div>
        </div>
        <div className="flex items-start gap-3 border-t border-line pt-3">
          <Switch
            checked={account.farmSelected}
            busy={busy || !canFarm}
            onChange={(farmSelected) => updateFlag({ farmSelected })}
            label={`Только отмеченные награды для ${account.displayName}`}
          />
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium">Только отмеченные ★</div>
            <p className="text-xs text-mut">
              Воркер берёт только отмеченные значки (и дропсы на странице аккаунта), остальные не смотрит. Кликните ☆ у нужного значка ниже.
            </p>
          </div>
        </div>
      </div>

      {err && <ErrorBox>{err}</ErrorBox>}

      {items.length === 0 ? (
        <p className="text-sm text-mut">
          Значков пока нет. Они появятся после синхронизации — обновите аккаунт на{" "}
          <Link href="/accounts" className="text-acc-t hover:text-fg">
            странице «Аккаунты»
          </Link>
          .
        </p>
      ) : (
        <>
          <p className="text-xs text-mut">
            {open.length} доступно · {account.items.filter((i) => i.wanted).length} отмечено
          </p>
          <div className="divide-y divide-line">
            {items.map((item) => (
              <ProgressRow
                key={item.campaignId}
                item={item}
                now={now}
                channels={item.campaignExternalId ? live[item.campaignExternalId] : undefined}
                onWanted={item.status === "claimed" ? undefined : () => toggleWanted(item)}
              />
            ))}
          </div>
        </>
      )}
    </Card>
  );
}
