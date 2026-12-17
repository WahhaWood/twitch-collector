import { parseArgs } from "node:util";
import { eq } from "drizzle-orm";
import { db } from "../src/db/index";
import { users, webSessions } from "../src/db/schema";
import { issueToken, lockUserName } from "../src/lib/users";

const { values } = parseArgs({ options: { name: { type: "string" }, admin: { type: "boolean" } } });
if (!values.name) {
  console.error('Usage: npm run user:create -- --name "Name" [--admin]');
  process.exit(1);
}

const { token, tokenHash } = issueToken();
const admin = values.admin ? { isAdmin: true } : {};
const name = values.name;
const action = await db().transaction(async (tx) => {
  await lockUserName(tx, name);
  const matching = await tx.select({ id: users.id }).from(users).where(eq(users.name, name)).limit(2);
  if (matching.length > 1) return "ambiguous";
  if (matching[0]) {
    await tx.update(users).set({ tokenHash, ...admin }).where(eq(users.id, matching[0].id));
    await tx.delete(webSessions).where(eq(webSessions.userId, matching[0].id));
    return "rotated";
  }
  await tx.insert(users).values({ name, tokenHash, ...admin });
  return "created";
});

if (action === "ambiguous") {
  console.error("Multiple users have that name. Use the admin UI to reissue a token for a specific user.");
  process.exit(1);
}
if (action === "rotated") console.log(`Token reissued for "${name}" (old token and sessions revoked)`);
else console.log(`User "${name}" created`);
console.log(`Token (shown once): ${token}`);
