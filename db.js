import "./loadEnv.js";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";

const { Pool, types } = pg;
types.setTypeParser(1114, (value) => {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  const iso = s.includes("T") ? s : s.replace(" ", "T");
  return new Date(`${iso}Z`);
});
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolvePoolSsl() {
  const flag = String(process.env.DB_SSL ?? "").trim().toLowerCase();
  if (flag === "false" || flag === "0" || flag === "no") return undefined;
  if (flag === "true" || flag === "1" || flag === "yes") {
    return { rejectUnauthorized: false };
  }
  const host = String(process.env.DB_HOST || "").toLowerCase();
  if (host.includes("amazonaws.com") || host.includes("rds.")) {
    return { rejectUnauthorized: false };
  }
  return undefined;
}

let pool;
export const getPool = function () {
  if (pool) return pool;
  const ssl = resolvePoolSsl();
  pool = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: process.env.DB_PORT || 5432,
    options: "-c timezone=UTC",
    ...(ssl ? { ssl } : {}),
  });
  pool.on("error", (err) => {
    console.error("[db] unexpected client error:", err?.message || err);
  });
  return pool;
};
