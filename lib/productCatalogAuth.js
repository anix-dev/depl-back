const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const uid = (v) =>
  Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null;

const PLATFORM_ROLE_KEYS = new Set([
  "admin",
  "platform_admin",
  "platform admin",
  "super_admin",
]);

function normalizeRoleKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

async function loadAllowedBrandIds(pool, userId) {
  const { rows } = await pool.query(
    `
    SELECT DISTINCT bw.brand_id
    FROM public.brand_workspace_members bwm
    INNER JOIN public.brand_workspaces bw ON bw.id = bwm.workspace_id
    WHERE bwm.user_id = $1::bigint
      AND bwm.role = 'BRAND_ADMIN'
      AND bwm.membership_status = 'ACTIVE'
      AND bwm.deleted_at IS NULL
      AND bw.deleted_at IS NULL
      AND bw.status = 'ACTIVE'
      AND bw.brand_id IS NOT NULL
    `,
    [userId],
  );
  return rows.map((r) => Number(r.brand_id)).filter((id) => id > 0);
}

async function userHasPlatformRole(pool, userId) {
  const { rows } = await pool.query(
    `
    SELECT r.name
    FROM public.user_role ur
    INNER JOIN public.roles r ON r.id = ur.role_id
    WHERE ur.user_id = $1::bigint AND ur.deleted_at IS NULL
    `,
    [userId],
  );
  return rows.some((row) =>
    PLATFORM_ROLE_KEYS.has(normalizeRoleKey(row.name)),
  );
}

async function assertActiveUser(pool, userId) {
  const { rows: cols } = await pool.query(
    `
    SELECT column_name FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'users'
    `,
  );
  const names = new Set(cols.map((c) => c.column_name));
  const activeSql = names.has("is_active")
    ? "AND is_active = TRUE"
    : "";
  const { rows } = await pool.query(
    `
    SELECT id FROM public.users
    WHERE id = $1::bigint AND deleted_at IS NULL ${activeSql}
    LIMIT 1
    `,
    [userId],
  );
  if (!rows.length) throw err(403, "User is inactive or missing");
}

/**
 * Catalog scope for /api/products (aligned with depletions-products-skus-real).
 * Uses JWT claims when present, otherwise DB roles + brand_workspace_members.
 */
export async function resolveProductCatalogAuth(pool, req) {
  const userId = uid(req.user?.userId ?? req.user?.id ?? req.user?.sub);
  if (!userId) throw err(401, "Unauthorized");

  await assertActiveUser(pool, userId);

  const allowedBrands = await loadAllowedBrandIds(pool, userId);
  const jwtRole = String(req.user?.role || "")
    .trim()
    .toUpperCase();
  const jwtBrandId = uid(req.user?.brand_id ?? req.user?.brandId);

  if (jwtRole === "PLATFORM_ADMIN") {
    return {
      userId,
      role: "PLATFORM_ADMIN",
      brandId: null,
      allowedBrands,
    };
  }

  if (jwtRole === "BRAND_ADMIN") {
    const brandId =
      jwtBrandId ?? (allowedBrands.length === 1 ? allowedBrands[0] : null);
    if (!brandId || !allowedBrands.includes(brandId)) {
      throw err(403, "No active brand workspace access");
    }
    return {
      userId,
      role: "BRAND_ADMIN",
      brandId,
      allowedBrands,
    };
  }

  if (await userHasPlatformRole(pool, userId)) {
    return {
      userId,
      role: "PLATFORM_ADMIN",
      brandId: null,
      allowedBrands,
    };
  }

  if (allowedBrands.length) {
    const headerBrand = uid(req.headers["x-catalog-brand-id"]);
    let brandId = jwtBrandId;
    if (brandId && !allowedBrands.includes(brandId)) brandId = null;
    if (!brandId && headerBrand && allowedBrands.includes(headerBrand)) {
      brandId = headerBrand;
    }
    if (!brandId) brandId = allowedBrands[0];
    return {
      userId,
      role: "BRAND_ADMIN",
      brandId,
      allowedBrands,
    };
  }

  return {
    userId,
    role: "PLATFORM_ADMIN",
    brandId: null,
    allowedBrands: [],
  };
}

export function isPlatformAdmin(auth) {
  return auth?.role === "PLATFORM_ADMIN";
}

export function assertBrandScope(auth, brandId) {
  if (isPlatformAdmin(auth)) return;
  if (uid(brandId) !== uid(auth.brandId)) {
    throw err(403, "Brand access denied");
  }
}

export function catalogAccessPayload(auth) {
  return {
    role: auth.role,
    brandId: auth.brandId,
    allowedBrands: auth.allowedBrands ?? [],
  };
}