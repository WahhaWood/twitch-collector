"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { api, ApiError } from "@/lib/client";
import { errorText } from "@/lib/format";
import { Button, Card, ErrorBox } from "./ui";

type Device = { userCode: string; verificationUri: string; expiresIn: number; interval: number };
type State =
  | { step: "idle" }
  | { step: "starting" }
  | { step: "waiting"; device: Device }
  | { step: "done" }
  | { step: "error"; message: string };

const message = (e: unknown) => (e instanceof ApiError ? errorText(e.code) : errorText(""));

export function ConnectTwitch({ disabled, onConnected }: { disabled?: boolean; onConnected: () => void }) {
  const [state, setState] = useState<State>({ step: "idle" });

  async function start() {
    setState({ step: "starting" });
    try {
      setState({ step: "waiting", device: await api<Device>("/api/twitch/device", { method: "POST" }) });
    } catch (e) {
      setState({ step: "error", message: message(e) });
    }
  }

  const device = state.step === "waiting" ? state.device : null;
  // Not an effect dependency: a parent re-render during the last poll would drop its answer, and the code works only once.
  const connected = useEffectEvent(() => onConnected());
  useEffect(() => {
    if (!device) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const deadline = Date.now() + device.expiresIn * 1000;
    const again = () => {
      timer = setTimeout(poll, device.interval * 1000);
    };
    const poll = async () => {
      try {
        const res = await api<{ status: string }>("/api/twitch/device/poll", { method: "POST" });
        if (cancelled) return;
        if (res.status === "pending") {
          again();
          return;
        }
        setState({ step: "done" });
        connected();
      } catch (e) {
        if (cancelled) return;
        // A hiccup of the network or of Twitch: the code is still valid.
        const temporary = !(e instanceof ApiError) || e.code === "twitch_error";
        if (temporary && Date.now() < deadline) again();
        else setState({ step: "error", message: message(e) });
      }
    };
    again();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [device]);

  if (device) {
    return (
      <Card className="flex flex-col gap-3">
        <p className="text-sm">
          1. Откройте страницу активации Twitch и войдите в тот аккаунт, который хотите подключить. 2. Введите код:
        </p>
        <p className="select-all text-center font-mono text-3xl font-bold tracking-widest text-acc-t">{device.userCode}</p>
        <div className="flex flex-wrap gap-2">
          <a
            href={device.verificationUri}
            target="_blank"
            rel="noreferrer"
            className="inline-flex flex-1 items-center justify-center rounded-lg border border-acc px-3 py-2 text-sm font-medium text-acc-t hover:bg-acc/12"
          >
            Открыть twitch.tv/activate
          </a>
          <Button onClick={() => setState({ step: "idle" })}>Отмена</Button>
        </div>
        <p className="text-xs text-mut">Ждём подтверждения… Код действует {Math.round(device.expiresIn / 60)} мин.</p>
      </Card>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      <Button variant="primary" className="self-start" disabled={disabled || state.step === "starting"} onClick={start}>
        {state.step === "starting" ? "Получаем код…" : "Подключить Twitch"}
      </Button>
      {state.step === "done" && <p className="text-sm text-ok">Аккаунт подключён, данные загружены.</p>}
      {state.step === "error" && <ErrorBox>{state.message}</ErrorBox>}
    </div>
  );
}
