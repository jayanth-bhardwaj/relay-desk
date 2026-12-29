import pg from "pg";
import {
  createHash,
  randomBytes,
  argon2,
  timingSafeEqual,
  createHmac,
} from "node:crypto";
import { promisify } from "node:util";
export const env = process.env;
export const pool = new pg.Pool({
  connectionString: env.DATABASE_URL,
  max: Number(env.PG_POOL_MAX) || 10,
  connectionTimeoutMillis: 3000,
});
pool.on("error", () => console.error("Database connection lost"));
export const hash = (x) => createHash("sha256").update(x).digest("hex");
export const alias = (x) =>
  createHmac("sha256", env.ALIAS_SECRET).update(x).digest("hex").slice(0, 20);
export async function password(message, saved) {
  if (saved !== undefined && !/^[a-f0-9]{32}\.[a-f0-9]{64}$/.test(saved))
    return false;
  const salt = saved?.split(".")[0] || randomBytes(16).toString("hex");
  const key = await promisify(argon2)("argon2id", {
    message,
    nonce: Buffer.from(salt, "hex"),
    memory: 19456,
    passes: 2,
    parallelism: 1,
    tagLength: 32,
  });
  return saved
    ? timingSafeEqual(key, Buffer.from(saved.split(".")[1], "hex"))
    : salt + "." + key.toString("hex");
}
export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query("begin");
    const q = async (sql, ...p) => (await c.query(sql, p)).rows;
    const result = await fn(q, async (...a) => (await q(...a))[0]);
    await c.query("commit");
    return result;
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}
export async function emit(service, data, db = pool) {
  const id = crypto.randomUUID();
  const event = {
    ...data,
    event_id: id,
    timestamp: Math.floor(Date.now() / 1000),
  };
  await db.query(
    "with added as (insert into telemetry_outbox(id,service,event) select $1,$2,$3 where (select count(*) from telemetry_outbox where ack is null)<10000 returning id) update counters set drops=drops+1 where not exists(select from added)",
    [id, service, JSON.stringify(event)],
  );
}
