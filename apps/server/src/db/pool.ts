import { Pool } from "pg";
import { env } from "../config/env.js";

const databaseUrl = new URL(env.DATABASE_URL);
const isLocalDatabase = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
  databaseUrl.hostname,
);

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  ssl: isLocalDatabase ? false : { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000,
  max: 10,
});

pool.on("error", (err) => console.error("[db] idle client error:", err.message));
