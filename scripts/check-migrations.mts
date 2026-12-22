import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres, { type Sql } from "postgres";

const url = process.env.TEST_DATABASE_URL;
if (url !== "postgresql://collector_ci:collector_ci@127.0.0.1:55439/collector_ci") {
  throw new Error("This check only accepts the disposable CI database URL given in .github/workflows/ci.yml.");
}

const folder = mkdtempSync(join(tmpdir(), "collector-migrations-"));
const admin = postgres(url, { max: 1, connect_timeout: 5 });
const prefix = "collector_check_" + process.pid;
const names = [prefix + "_fresh", prefix + "_upgrade"];
const created: string[] = [];

try {
  const journal = JSON.parse(readFileSync("drizzle/meta/_journal.json", "utf8")) as {
    entries: { idx: number; tag: string }[];
  };
  const previousEntries = journal.entries.filter((e) => e.idx <= 16);
  assert.equal(previousEntries.length, 17);
  mkdirSync(join(folder, "meta"));
  writeFileSync(join(folder, "meta/_journal.json"), JSON.stringify({ ...journal, entries: previousEntries }));
  for (const e of previousEntries) copyFileSync(join("drizzle", e.tag + ".sql"), join(folder, e.tag + ".sql"));

  for (const [i, name] of names.entries()) {
    await admin`create database ${admin(name)}`;
    created.push(name);
    const sql: Sql = postgres(new URL(name, url).toString(), { max: 1, connect_timeout: 5 });
    try {
      const db = drizzle(sql);
      if (i === 1) {
        await migrate(db, { migrationsFolder: folder });
        const [user] = await sql`insert into users (name, token_hash) values ('FixtureOwner', 'fixture-hash') returning id`;
        const [account] = await sql`insert into twitch_accounts
          (user_id, twitch_user_id, login, display_name, auto_watch, auto_claim_drops, auto_claim_badges, auto_claim_points, farm_selected)
          values (${user.id}, 'fixture-id', 'fixture_login', 'Fixture', true, false, true, true, true) returning id`;
        await sql`insert into streak_channels (account_id, channel_id, login, display_name, points, streak_count)
          values (${account.id}, 'fixture-channel', 'fixture_channel', 'Fixture Channel', true, 3)`;
        const [campaign] = await sql`insert into campaigns (external_id, kind, name) values ('fixture-campaign', 'drop', 'Fixture') returning id`;
        await sql`insert into progress (account_id, campaign_id, minutes_watched, status, source)
          values (${account.id}, ${campaign.id}, 21, 'in_progress', 'manual')`;
      }
      await migrate(db, { migrationsFolder: "drizzle" });
      await migrate(db, { migrationsFolder: "drizzle" });
      const [count] = await sql<{ n: number }[]>`select count(*)::int as n from drizzle.__drizzle_migrations`;
      assert.equal(count.n, journal.entries.length);
      assert.deepEqual(
        (await sql<{ minutes_watched: number; source: string }[]>`select minutes_watched, source from progress`).map((r) => [r.minutes_watched, r.source]),
        i === 1 ? [[21, "manual"]] : [],
      );
      if (i === 1) {
        const [account] = await sql`select auto_watch, auto_claim_drops, auto_claim_badges, auto_claim_points, farm_selected from twitch_accounts`;
        assert.deepEqual([account.auto_watch, account.auto_claim_drops, account.auto_claim_badges, account.auto_claim_points, account.farm_selected], [true, false, true, true, true]);
        const [streak] = await sql`select points, streak_count from streak_channels`;
        assert.deepEqual([streak.points, streak.streak_count], [true, 3]);
      }
      const exposed = await sql<{ relname: string }[]>`select relname from pg_class
        where relnamespace = 'public'::regnamespace and relkind = 'r' and not relrowsecurity`;
      assert.deepEqual(exposed.map((t) => t.relname), []);
      console.log(i === 0 ? "Fresh database: OK" : "Upgrade and preserved progress: OK");
    } finally {
      await sql.end({ timeout: 5 });
    }
  }
} finally {
  await Promise.allSettled(created.map((name) => admin`drop database ${admin(name)} with (force)`));
  await admin.end({ timeout: 5 });
  rmSync(folder, { recursive: true, force: true });
}
