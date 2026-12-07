// Watch worker: `npm run worker`. Runs until stopped (Ctrl+C); see src/lib/worker.ts.
import { pruneOldRows } from "../src/lib/sync";
import { stopAll, tick, TICK_MS } from "../src/lib/worker";

const PRUNE_MS = 60 * 60_000;

let running = true;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    running = false;
  });
}

console.log(`watch worker started, tick ${TICK_MS / 1000} s`);
// The cron sync also prunes, but it is not reliable; the worker runs for hours.
let prunedAt = 0;
while (running) {
  const started = Date.now();
  if (started - prunedAt > PRUNE_MS) {
    prunedAt = started;
    await pruneOldRows().then(
      () => console.log("pruned old rows"),
      (e) => console.error("prune failed:", e instanceof Error ? (e.cause instanceof Error ? e.cause.message : e.message.slice(0, 120)) : "unknown"),
    );
  }
  await tick(started).catch((e) => console.error("tick failed:", e instanceof Error ? e.message : "unknown"));
  const wait = TICK_MS - (Date.now() - started);
  for (let t = 0; running && t < wait; t += 500) await new Promise((r) => setTimeout(r, 500));
}
await stopAll();
console.log("watch worker stopped");
