import { getPool } from "../db.js";
let helmsmanAppIdCache = null;
let radarAppIdCache = null;

function parsePositiveInt(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export async function getHelmsmanAppId(pool = getPool()) {
  const fromEnv = parsePositiveInt(
    process.env.DEPLETION_APP_ID ?? process.env.HELMSMAN_APP_ID,
  );
  if (fromEnv) return fromEnv;
  if (helmsmanAppIdCache) return helmsmanAppIdCache;

  const { rows } = await pool.query(
    `
    SELECT id
    FROM apps
    WHERE deleted_at IS NULL
      AND (
        LOWER(COALESCE(slug, '')) IN ('depletions', 'depletion', 'helmsman')
        OR LOWER(COALESCE(name, '')) LIKE '%depletion%'
      )
    ORDER BY id ASC
    LIMIT 1
    `,
  );
  helmsmanAppIdCache = rows[0]?.id != null ? Number(rows[0].id) : null;
  return helmsmanAppIdCache;
}

export async function getRadarAppId(pool = getPool()) {
  const fromEnv = parsePositiveInt(process.env.RADAR_APP_ID);
  if (fromEnv) return fromEnv;
  if (radarAppIdCache) return radarAppIdCache;

  const { rows } = await pool.query(
    `
    SELECT id
    FROM apps
    WHERE deleted_at IS NULL
      AND (
        LOWER(COALESCE(slug, '')) = 'radar'
        OR LOWER(COALESCE(name, '')) LIKE '%radar%'
      )
    ORDER BY id ASC
    LIMIT 1
    `,
  );
  radarAppIdCache = rows[0]?.id != null ? Number(rows[0].id) : null;
  return radarAppIdCache;
}

const USER_ROLES_SQL = `
  SELECT DISTINCT
    r.id AS role_id,
    r.name AS role_name,
    COALESCE(ur.app_id, r.app_id) AS app_id
  FROM user_role ur
  INNER JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
  WHERE ur.user_id = $1::int
    AND ur.deleted_at IS NULL
    AND ($2::int IS NULL OR COALESCE(ur.app_id, r.app_id, $2) = $2)
  ORDER BY r.name NULLS LAST
`;

const PERMISSIONS_BY_ROLES_SQL = (joinTable) => `
  SELECT DISTINCT
    p.id AS permission_id,
    COALESCE(NULLIF(TRIM(p.code::text), ''), NULLIF(TRIM(p.name::text), '')) AS permission_code,
    p.name AS permission_name
  FROM ${joinTable} rp
  INNER JOIN permissions p ON p.id = rp.permission_id AND p.deleted_at IS NULL
  WHERE rp.role_id = ANY($1::int[])
  ORDER BY permission_code NULLS LAST, permission_name NULLS LAST
`;

async function loadPermissionsForRoles(pool, roleIds) {
  if (!roleIds.length) return [];

  for (const joinTable of ["role_permissions", "role_permission"]) {
    try {
      const { rows } = await pool.query(PERMISSIONS_BY_ROLES_SQL(joinTable), [
        roleIds,
      ]);
      return rows
        .map((row) => {
          const code = String(row.permission_code || "").trim();
          if (!code) return null;
          return {
            id: Number(row.permission_id),
            code,
            name: row.permission_name,
          };
        })
        .filter(Boolean);
    } catch (err) {
      const missingRelation =
        err?.code === "42P01" ||
        /relation .* does not exist/i.test(String(err?.message || ""));
      if (missingRelation) continue;
      throw err;
    }
  }

  return [];
}

export async function loadUserRolesAndPermissions(userId, appId = null, pool = getPool()) {
  const appFilter = appId != null ? Number(appId) : null;

  const { rows } = await pool.query(USER_ROLES_SQL, [userId, appFilter]);
  const roles = rows.map((row) => ({
    id: Number(row.role_id),
    name: row.role_name,
    app_id: row.app_id != null ? Number(row.app_id) : null,
  }));

  const roleIds = roles.map((r) => r.id);
  const permissions = await loadPermissionsForRoles(pool, roleIds);

  return { roles, permissions };
}

export async function assertLoginRoleAccess(userId, pool = getPool()) {
  const requirePermissions =
    String(process.env.AUTH_REQUIRE_ROLE_PERMISSIONS ?? "true").toLowerCase() !==
    "false";
  const skipRoleCheck =
    String(process.env.AUTH_SKIP_ROLE_CHECK || "").toLowerCase() === "true";

  if (skipRoleCheck) {
    return { ok: true, roles: [], permissions: [] };
  }

  // const appId = await getHelmsmanAppId(pool);
  // let { roles, permissions } = await loadUserRolesAndPermissions(
  //   userId,
  //   appId,
  //   pool,
  // );

  if (!roles.length && appId != null) {
    ({ roles, permissions } = await loadUserRolesAndPermissions(userId, null, pool));
  }

  if (!roles.length) {
    return {
      ok: false,
      status: 403,
      error: "No active role is assigned to your account for this application.",
      roles,
      permissions,
    };
  }

  if (requirePermissions && !permissions.length) {
    return {
      ok: false,
      status: 403,
      error: "Your assigned role does not have any permissions configured.",
      roles,
      permissions,
    };
  }

  return { ok: true, roles, permissions };
}