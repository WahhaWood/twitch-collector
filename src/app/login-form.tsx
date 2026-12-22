"use client";

import { useState } from "react";
import { errorText } from "@/lib/format";

export function LoginForm() {
  const [token, setToken] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy || !token) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) {
        setError(errorText((await res.json().catch(() => null))?.error?.code, "Ошибка входа"));
      } else {
        // A new document discards caches and UI state from any previous session.
        window.location.reload();
        return;
      }
    } catch {
      setError("Нет связи с сервером. Попробуйте ещё раз.");
    }
    setBusy(false);
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-3">
      <label htmlFor="login-token" className="text-sm">Токен доступа</label>
      <input
        id="login-token"
        type="password"
        value={token}
        onChange={(e) => setToken(e.target.value)}
        placeholder="Токен"
        autoComplete="off"
        required
        disabled={busy}
        className="rounded-lg border border-line bg-sf px-3 py-2"
      />
      <button type="submit" disabled={busy} className="rounded-lg bg-acc px-3 py-2 font-medium text-white disabled:opacity-50">
        {busy ? "Входим…" : "Войти"}
      </button>
      {error && <p role="alert" className="text-sm text-bad">{error}</p>}
    </form>
  );
}
