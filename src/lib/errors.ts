import { TwitchError } from "./twitch";

// Safe to show and to log anywhere: a code only. Drizzle puts the query with its parameters into `message`
// and postgres.js puts the database host there; the reason is the `code` of the error or of its `cause`.
export function errorCode(e: unknown): string {
  if (e instanceof TwitchError) return e.code;
  if (!(e instanceof Error)) return "internal";
  const cause = e.cause instanceof Error ? e.cause : null;
  const code = ((cause ?? e) as Error & { code?: unknown }).code;
  if (typeof code === "string" && /^\w{3,40}$/.test(code)) return cause ? `db ${code}` : code;
  return `internal ${(cause ?? e).name}`;
}

// GitHub Actions logs of this public repository are readable by anyone.
export const publicLog = () => !!process.env.GITHUB_ACTIONS;

// For logs: adds the message where the log is private; never the query, which carries parameters.
export function errorLog(e: unknown): string {
  const code = errorCode(e);
  if (publicLog() || !(e instanceof Error)) return code;
  const { message } = e.cause instanceof Error ? e.cause : e;
  return message.startsWith("Failed query") ? code : `${code}: ${message.slice(0, 200)}`;
}
