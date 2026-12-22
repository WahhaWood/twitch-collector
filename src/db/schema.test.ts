import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, it } from "vitest";
import * as schema from "./schema";

// Supabase exposes the public schema to its API roles; a table without RLS is readable and writable through them.
it("keeps row level security on for every table", () => {
  const tables = Object.values(schema).flatMap((v: unknown) => (is(v, PgTable) ? [getTableConfig(v)] : []));
  expect(tables.length).toBeGreaterThan(10);
  expect(tables.filter((t) => !t.enableRLS).map((t) => t.name)).toEqual([]);
});
