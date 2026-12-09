import { parsePositiveInt } from "./validators.js";

/** Catalog scope id = distributors.id (depletion retail). */
export async function listDistributors(pool) {
  const { rows } = await pool.query(
    `
    SELECT id, distributor_name
    FROM distributors
    WHERE deleted_at IS NULL
    ORDER BY distributor_name ASC NULLS LAST, id ASC
    `,
  );
  return rows.map((row) => ({
    id: Number(row.id),
    name: String(row.distributor_name || "").trim(),
  }));
}

export async function assertDistributorExists(pool, distributorId) {
  const id = parsePositiveInt(distributorId);
  if (!id) {
    const err = new Error("Invalid distributor id");
    err.statusCode = 400;
    throw err;
  }
  const { rows } = await pool.query(
    `
    SELECT id, distributor_name
    FROM distributors
    WHERE id = $1::bigint AND deleted_at IS NULL
    LIMIT 1
    `,
    [id],
  );
  if (!rows.length) {
    const err = new Error("Distributor not found");
    err.statusCode = 404;
    throw err;
  }
  return {
    id: Number(rows[0].id),
    name: String(rows[0].distributor_name || "").trim(),
  };
}