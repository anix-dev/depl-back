import express from "express";
import { getPool } from "../db.js";

export const router = express.Router();
const pool = getPool();

const MAPPINGS_SQL = `
  SELECT
    sd.id AS mapping_id,
    sd.state_id,
    sd.distributor_id,
    sd.source_state_label,
    sd.source_partner_name,
    sd.drive_folder_url,
    sd.is_active AS mapping_is_active,
    sd.updated_at AS mapping_updated_at,
    sd.created_at AS mapping_created_at,
    s.state_name,
    s.state_code,
    s.is_active AS state_is_active,
    d.distributor_name,
    d.distributor_code,
    d.is_active AS distributor_is_active,
    d.updated_at AS distributor_updated_at
  FROM state_distributors sd
  INNER JOIN states s
    ON s.id = sd.state_id
   AND s.deleted_at IS NULL
  INNER JOIN distributors d
    ON d.id = sd.distributor_id
   AND d.deleted_at IS NULL
  WHERE sd.deleted_at IS NULL
  ORDER BY d.distributor_name ASC NULLS LAST, s.state_code ASC NULLS LAST, sd.id ASC
`;

const STATS_SQL = `
  SELECT
    (SELECT COUNT(*)::int FROM distributors WHERE deleted_at IS NULL) AS distributors,
    (SELECT COUNT(*)::int FROM states WHERE deleted_at IS NULL) AS states_regions,
    (SELECT COUNT(*)::int FROM state_distributors WHERE deleted_at IS NULL) AS mappings
`;

function formatDisplayDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function displayStateName(row) {
  return (
    String(row.state_name || "").trim() ||
    String(row.source_state_label || "").trim() ||
    String(row.state_code || "").trim() ||
    null
  );
}

function buildSourceLabel(row) {
  const partner = String(row.source_partner_name || row.distributor_name || "").trim();
  const code = String(row.state_code || "").trim().toUpperCase();
  if (partner && code) return `${partner} - ${code}`;
  if (partner) return partner;
  return String(row.source_state_label || "").trim() || code || null;
}

function groupByDistributor(rows) {
  const map = new Map();

  for (const row of rows) {
    const distributorId = Number(row.distributor_id);
    if (!Number.isFinite(distributorId)) continue;

    let entry = map.get(distributorId);
    if (!entry) {
      entry = {
        id: distributorId,
        name: row.distributor_name,
        code: row.distributor_code,
        status: row.distributor_is_active ? "Active" : "Inactive",
        lastUpdated: formatDisplayDate(row.distributor_updated_at),
        states: [],
        mappings: [],
        _latestTs: null,
      };
      map.set(distributorId, entry);
    }

    const stateCode = String(row.state_code || "")
      .trim()
      .toUpperCase();
    if (stateCode && !entry.states.includes(stateCode)) {
      entry.states.push(stateCode);
    }

    entry.mappings.push({
      mapping_id: Number(row.mapping_id),
      state_id: Number(row.state_id),
      state: displayStateName(row),
      code: stateCode || null,
      source_state_label: row.source_state_label ?? null,
      source_partner_name: row.source_partner_name ?? null,
      source_label: buildSourceLabel(row),
      drive_folder_url: row.drive_folder_url ?? null,
      is_active: Boolean(row.mapping_is_active),
      state_is_active: Boolean(row.state_is_active),
      updated_at: row.mapping_updated_at,
    });

    const candidates = [row.mapping_updated_at, row.distributor_updated_at].filter(Boolean);
    for (const ts of candidates) {
      const time = new Date(ts).getTime();
      if (!Number.isFinite(time)) continue;
      if (entry._latestTs == null || time > entry._latestTs) {
        entry._latestTs = time;
        entry.lastUpdated = formatDisplayDate(ts);
      }
    }
  }

  return [...map.values()]
    .map(({ _latestTs, ...rest }) => finalizeDistributorStateCodes(rest))
    .sort((a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""), undefined, {
        sensitivity: "base",
      }),
    );
}

function finalizeDistributorStateCodes(distributor) {
  const codes = new Set(
    (distributor.states || []).map((c) => String(c || "").trim().toUpperCase()).filter(Boolean),
  );
  for (const mapping of distributor.mappings || []) {
    const code = String(mapping.code || "")
      .trim()
      .toUpperCase();
    if (code) codes.add(code);
  }
  return {
    ...distributor,
    states: [...codes].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" })),
  };
}

const ALL_DISTRIBUTORS_SQL = `
  SELECT
    id,
    distributor_name,
    distributor_code,
    is_active,
    updated_at
  FROM distributors
  WHERE deleted_at IS NULL
  ORDER BY distributor_name ASC NULLS LAST, id ASC
`;

function mergeDistributorCatalog(mappingRows, catalogRows) {
  const byId = new Map(groupByDistributor(mappingRows).map((d) => [d.id, d]));

  for (const row of catalogRows) {
    const id = Number(row.id);
    if (!Number.isFinite(id) || byId.has(id)) continue;

    byId.set(id, {
      id,
      name: row.distributor_name,
      code: row.distributor_code,
      status: row.is_active ? "Active" : "Inactive",
      lastUpdated: formatDisplayDate(row.updated_at),
      states: [],
      mappings: [],
    });
  }

  return [...byId.values()]
    .map((d) => finalizeDistributorStateCodes(d))
    .sort((a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""), undefined, {
        sensitivity: "base",
      }),
    );
}

function mapCreatedDistributor(row) {
  return {
    id: Number(row.id),
    name: row.distributor_name,
    code: row.distributor_code,
    status: row.is_active ? "Active" : "Inactive",
    lastUpdated: formatDisplayDate(row.updated_at),
    states: [],
    mappings: [],
  };
}

router.post("/", async (req, res) => {
  const name = String(req.body?.name ?? req.body?.distributor_name ?? "").trim();
  const code = String(req.body?.code ?? req.body?.distributor_code ?? "")
    .trim()
    .toUpperCase();
  const isActive =
    req.body?.is_active !== false &&
    req.body?.isActive !== false &&
    String(req.body?.status ?? "active").toLowerCase() !== "inactive";

  if (!name) {
    return res.status(400).json({
      success: false,
      error: "Distributor name is required",
    });
  }
  if (!code) {
    return res.status(400).json({
      success: false,
      error: "Distributor code is required",
    });
  }

  try {
    const duplicate = await pool.query(
      `
      SELECT id
      FROM distributors
      WHERE deleted_at IS NULL
        AND (
          LOWER(TRIM(distributor_name)) = LOWER($1)
          OR UPPER(TRIM(distributor_code)) = $2
        )
      LIMIT 1
      `,
      [name, code],
    );

    if (duplicate.rows.length > 0) {
      return res.status(409).json({
        success: false,
        error: "A distributor with this name or code already exists",
      });
    }

    const insert = await pool.query(
      `
      INSERT INTO distributors (distributor_name, distributor_code, is_active, updated_at)
      VALUES ($1, $2, $3, NOW())
      RETURNING id, distributor_name, distributor_code, is_active, updated_at
      `,
      [name, code, isActive],
    );

    const row = insert.rows[0];
    return res.status(201).json({
      success: true,
      data: mapCreatedDistributor(row),
    });
  } catch (err) {
    console.error("POST /api/distributors:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to create distributor",
    });
  }
});

async function findDistributorById(id) {
  const result = await pool.query(
    `
    SELECT id, distributor_name, distributor_code, is_active, updated_at
    FROM distributors
    WHERE id = $1 AND deleted_at IS NULL
    LIMIT 1
    `,
    [id],
  );
  return result.rows[0] ?? null;
}

async function findDuplicateDistributor(name, code, excludeId = null) {
  const result = await pool.query(
    `
    SELECT id
    FROM distributors
    WHERE deleted_at IS NULL
      AND id IS DISTINCT FROM $3
      AND (
        LOWER(TRIM(distributor_name)) = LOWER($1)
        OR UPPER(TRIM(distributor_code)) = $2
      )
    LIMIT 1
    `,
    [name, code, excludeId],
  );
  return result.rows[0] ?? null;
}

router.patch("/:id", async (req, res) => {
  const id = Number.parseInt(String(req.params.id), 10);
  if (!Number.isFinite(id) || id < 1) {
    return res.status(400).json({ success: false, error: "Invalid distributor id" });
  }

  const existing = await findDistributorById(id);
  if (!existing) {
    return res.status(404).json({ success: false, error: "Distributor not found" });
  }

  const name = String(
    req.body?.name ?? req.body?.distributor_name ?? existing.distributor_name,
  ).trim();
  const code = String(
    req.body?.code ?? req.body?.distributor_code ?? existing.distributor_code,
  )
    .trim()
    .toUpperCase();

  let isActive = existing.is_active;
  if (req.body?.is_active !== undefined) {
    isActive = Boolean(req.body.is_active);
  } else if (req.body?.isActive !== undefined) {
    isActive = Boolean(req.body.isActive);
  } else if (req.body?.status !== undefined) {
    isActive = String(req.body.status).toLowerCase() !== "inactive";
  }

  if (!name) {
    return res.status(400).json({ success: false, error: "Distributor name is required" });
  }
  if (!code) {
    return res.status(400).json({ success: false, error: "Distributor code is required" });
  }

  try {
    const duplicate = await findDuplicateDistributor(name, code, id);
    if (duplicate) {
      return res.status(409).json({
        success: false,
        error: "A distributor with this name or code already exists",
      });
    }

    const update = await pool.query(
      `
      UPDATE distributors
      SET distributor_name = $1,
          distributor_code = $2,
          is_active = $3,
          updated_at = NOW()
      WHERE id = $4
        AND deleted_at IS NULL
      RETURNING id, distributor_name, distributor_code, is_active, updated_at
      `,
      [name, code, isActive, id],
    );

    const row = update.rows[0];
    if (!row) {
      return res.status(404).json({ success: false, error: "Distributor not found" });
    }

    const current = mapCreatedDistributor(row);
    const prior = groupByDistributor(
      (
        await pool.query(MAPPINGS_SQL)
      ).rows.filter((r) => Number(r.distributor_id) === id),
    )[0];

    return res.status(200).json({
      success: true,
      data: prior
        ? {
            ...prior,
            name: current.name,
            code: current.code,
            status: current.status,
            lastUpdated: current.lastUpdated,
          }
        : current,
    });
  } catch (err) {
    console.error("PATCH /api/distributors/:id:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to update distributor",
    });
  }
});

router.delete("/:id", async (req, res) => {
  const id = Number.parseInt(String(req.params.id), 10);
  if (!Number.isFinite(id) || id < 1) {
    return res.status(400).json({ success: false, error: "Invalid distributor id" });
  }

  try {
    const existing = await findDistributorById(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: "Distributor not found" });
    }

    await pool.query("BEGIN");
    await pool.query(
      `
      UPDATE state_distributors
      SET deleted_at = NOW(), updated_at = NOW()
      WHERE distributor_id = $1 AND deleted_at IS NULL
      `,
      [id],
    );
    const removed = await pool.query(
      `
      UPDATE distributors
      SET deleted_at = NOW(), updated_at = NOW()
      WHERE id = $1 AND deleted_at IS NULL
      RETURNING id
      `,
      [id],
    );
    await pool.query("COMMIT");

    if (!removed.rows[0]) {
      return res.status(404).json({ success: false, error: "Distributor not found" });
    }

    return res.status(200).json({
      success: true,
      data: { id },
    });
  } catch (err) {
    await pool.query("ROLLBACK").catch(() => {});
    console.error("DELETE /api/distributors/:id:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to delete distributor",
    });
  }
});

router.get("/", async (_req, res) => {
  try {
    const [mappingResult, statsResult, catalogResult] = await Promise.all([
      pool.query(MAPPINGS_SQL),
      pool.query(STATS_SQL),
      pool.query(ALL_DISTRIBUTORS_SQL),
    ]);

    const stats = statsResult.rows[0] ?? {
      distributors: 0,
      states_regions: 0,
      mappings: 0,
    };

    const distributors = mergeDistributorCatalog(
      mappingResult.rows,
      catalogResult.rows,
    );

    return res.status(200).json({
      success: true,
      data: {
        stats: {
          distributors: stats.distributors ?? 0,
          states_regions: stats.states_regions ?? 0,
          mappings: stats.mappings ?? 0,
        },
        distributors,
        mappings: mappingResult.rows.map((row) => ({
          mapping_id: Number(row.mapping_id),
          state_id: Number(row.state_id),
          distributor_id: Number(row.distributor_id),
          state_name: row.state_name,
          state_code: row.state_code,
          distributor_name: row.distributor_name,
          distributor_code: row.distributor_code,
          source_state_label: row.source_state_label,
          source_partner_name: row.source_partner_name,
          source_label: buildSourceLabel(row),
          drive_folder_url: row.drive_folder_url,
          mapping_is_active: row.mapping_is_active,
          distributor_is_active: row.distributor_is_active,
          mapping_updated_at: row.mapping_updated_at,
          distributor_updated_at: row.distributor_updated_at,
        })),
      },
    });
  } catch (err) {
    console.error("GET /api/distributors:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load distributors",
      data: null,
    });
  }
});

export default router;