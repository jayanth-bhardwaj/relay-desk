import { pool, env } from "./core.js";
import { readFileSync } from "node:fs";
import { seed } from "./seed/index.js";
if (process.argv[2] === "migrate") {
  const c = await pool.connect();
  try {
    await c.query("begin");
    await c.query("select pg_advisory_xact_lock(2416)");
    if (
      !(await c.query("select to_regclass('public.schema_version') as v"))
        .rows[0].v
    )
      await c.query(readFileSync("db/migrations/001.sql", "utf8"));
    if (env.RUNTIME_PASSWORD) {
      if (!/^[a-f0-9]{48}$/.test(env.RUNTIME_PASSWORD))
        throw Error("Invalid runtime password");
      if (
        !(await c.query("select from pg_roles where rolname='relay'")).rowCount
      )
        await c.query(
          "create role relay login password '" + env.RUNTIME_PASSWORD + "'",
        );
      await c.query(
        "grant select,insert,update,delete on all tables in schema public to relay; revoke update,delete on audit_events from relay; revoke insert,update,delete on schema_version from relay",
      );
    }
    await c.query("commit");
  } finally {
    c.release();
  }
} else {
  if (
    env.APP_ENV !== "staging" ||
    new URL(env.DATABASE_URL).pathname !== "/relay_staging"
  )
    throw Error("Staging only");
  await seed(env.DEMO_PASSWORD);
}
await pool.end();
