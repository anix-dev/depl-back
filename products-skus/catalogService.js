/**
 * Products & SKUs catalog — brands → products (SKU).
 * No product_lines. Each catalog row is a sellable product (sku_code, size, pack).
 */
import {
  loadSupplierNameMap,
  resolveSupplierId,
  tableExists,
} from "./brandMeta.js";
import { loadInventoryMetricsMap } from "./inventoryMetricsService.js";
import {
  parsePositiveInt,
  normalizeStatus,
  statusToUi,
  statusFromUi,
  trimText,
} from "./validators.js";

function productStatusFromRow(row) {
  const token = String(row?.status ?? "")
    .trim()
    .toLowerCase();
  if (
    token === "inactive" ||
    token === "archived" ||
    token === "disabled" ||
    row?.deleted_at
  ) {
    return "inactive";
  }
  return "active";
}

function productStatusToDb(uiStatus) {
  return statusFromUi(uiStatus) === "inactive" ? "INACTIVE" : "ACTIVE";
}

function mapAliasRow(row) {
  return {
    id: Number(row.id),
    distributorId: Number(row.distributor_id),
    distributor: row.distributor_name,
    stateId: Number(row.state_id),
    state: String(row.state_code || "").trim().toUpperCase(),
    code: row.source_sku_code,
    label: row.source_label || "",
  };
}

function sizeMlFromRow(row) {
  const raw = row.size_value ?? row.size ?? "";
  const n = Number(String(raw).replace(/[^\d.]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/** UI keeps product + nested skus[]; flatten = one products row → one sku. */
function mapProductRow(row, aliasesByProductId, inventoryByProductId) {
  const id = Number(row.id);
  const skuCode = String(row.sku_code || row.scribebase_id || "").trim();
  const status = statusToUi(productStatusFromRow(row));
  const sku = {
    id,
    code: skuCode,
    size: sizeMlFromRow(row),
    pack: Number(row.units_per_case) || 0,
    barcode: row.upc_code || "",
    status,
    helmsmanProductId: id,
    aliases: aliasesByProductId.get(id) || [],
    inventory: inventoryByProductId?.get(id) || null,
  };
  return {
    id,
    brandId: Number(row.brand_id),
    brand: row.brand_name || "",
    name: row.name || skuCode,
    category: row.description || "",
    code: skuCode,
    status,
    helmsmanProductLineId: id,
    skus: [sku],
  };
}

async function detectAliasColumns(pool) {
  const { rows } = await pool.query(
    `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'distributor_product_mappings'
    `,
  );
  const cols = new Set(rows.map((r) => r.column_name));
  return {
    skuCode: cols.has("distributor_sku")
      ? "distributor_sku"
      : cols.has("source_sku_code")
        ? "source_sku_code"
        : null,
    label: cols.has("distributor_product_name")
      ? "distributor_product_name"
      : cols.has("source_label")
        ? "source_label"
        : null,
    softDelete: cols.has("deleted_at"),
    isActive: cols.has("is_active"),
  };
}

export async function fetchCatalog(pool, filters = {}) {
  const distributorId = parsePositiveInt(
    filters.distributorId ?? filters.distributor_id,
  );
  const statusFilter = normalizeStatus(filters.status, null);
  const search = trimText(filters.search).toLowerCase();

  const params = [];
  const where = ["p.deleted_at IS NULL"];

  if (statusFilter === "active") {
    where.push(
      "(p.status IS NULL OR BTRIM(p.status) = '' OR UPPER(BTRIM(p.status)) IN ('ACTIVE', 'ENABLED'))",
    );
  } else if (statusFilter === "inactive") {
    where.push(
      "UPPER(BTRIM(p.status)) IN ('INACTIVE', 'ARCHIVED', 'DISABLED')",
    );
  }

  const productSql = `
    SELECT
      p.id,
      p.brand_id,
      p.name,
      p.sku_code,
      p.description,
      p.size_value,
      p.size_unit,
      p.units_per_case,
      p.upc_code,
      p.status,
      p.deleted_at,
      COALESCE(NULLIF(BTRIM(b.brand_name), ''), '') AS brand_name
    FROM products p
    LEFT JOIN brands b
      ON b.id = p.brand_id AND b.deleted_at IS NULL
    WHERE ${where.join(" AND ")}
    ORDER BY b.brand_name ASC NULLS LAST, p.name ASC NULLS LAST, p.id ASC
  `;

  let productRows;
  try {
    const result = await pool.query(productSql, params);
    productRows = result.rows;
  } catch (err) {
    if (
      String(err?.message || "").includes("products") ||
      String(err?.message || "").includes("does not exist")
    ) {
      const error = new Error(
        "Product catalog tables are not installed. Ensure brands + products exist.",
      );
      error.statusCode = 503;
      throw error;
    }
    throw err;
  }

  if (!productRows.length) {
    return { products: [], stats: emptyStats() };
  }

  const productIds = productRows.map((r) => Number(r.id));
  let aliasRows = [];
  const hasMappings = await tableExists(pool, "distributor_product_mappings");
  if (hasMappings && productIds.length) {
    const aliasCols = await detectAliasColumns(pool);
    if (aliasCols.skuCode) {
      const aliasParams = [productIds];
      let aliasDistributorClause = "";
      if (distributorId) {
        aliasParams.push(distributorId);
        aliasDistributorClause = `AND m.distributor_id = $${aliasParams.length}::bigint`;
      }
      const soft = aliasCols.softDelete ? "AND m.deleted_at IS NULL" : "";
      const active = aliasCols.isActive
        ? "AND COALESCE(m.is_active, true) = true"
        : "";
      const labelExpr = aliasCols.label
        ? `m.${aliasCols.label}`
        : "NULL::text";
      const aliasResult = await pool.query(
        `
        SELECT
          m.id,
          m.product_id,
          m.distributor_id,
          m.state_id,
          m.${aliasCols.skuCode} AS source_sku_code,
          ${labelExpr} AS source_label,
          d.distributor_name,
          st.state_code
        FROM distributor_product_mappings m
        INNER JOIN distributors d
          ON d.id = m.distributor_id AND d.deleted_at IS NULL
        LEFT JOIN states st
          ON st.id = m.state_id AND st.deleted_at IS NULL
        WHERE m.product_id = ANY($1::bigint[])
          ${soft}
          ${active}
          ${aliasDistributorClause}
        ORDER BY d.distributor_name ASC, st.state_code ASC
        `,
        aliasParams,
      );
      aliasRows = aliasResult.rows;
    }
  }

  const aliasesByProductId = new Map();
  for (const row of aliasRows) {
    const pid = Number(row.product_id);
    if (!aliasesByProductId.has(pid)) aliasesByProductId.set(pid, []);
    aliasesByProductId.get(pid).push(mapAliasRow(row));
  }

  const inventoryByProductId = await loadInventoryMetricsMap(
    pool,
    distributorId,
    productIds,
  );

  const missingBrandIds = productRows
    .filter((r) => !String(r.brand_name || "").trim())
    .map((r) => Number(r.brand_id));
  const brandNameById = await loadSupplierNameMap(pool, missingBrandIds);

  let products = productRows.map((row) =>
    mapProductRow(
      {
        ...row,
        brand_name:
          String(row.brand_name || "").trim() ||
          brandNameById.get(Number(row.brand_id)) ||
          "",
      },
      aliasesByProductId,
      inventoryByProductId,
    ),
  );

  if (search) {
    products = products.filter((p) => {
      const haystack = [
        p.name,
        p.code,
        p.category,
        p.brand,
        ...p.skus.flatMap((s) => [s.code, ...s.aliases.map((a) => a.code)]),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(search);
    });
  }

  return { products, stats: computeStats(products) };
}

function emptyStats() {
  return {
    totalProducts: 0,
    activeSkus: 0,
    distributorMappings: 0,
    skusWithoutMapping: 0,
  };
}

function computeStats(products) {
  let activeSkus = 0;
  let distributorMappings = 0;
  let skusWithoutMapping = 0;

  for (const p of products) {
    for (const s of p.skus) {
      if (s.status === "Active") activeSkus += 1;
      distributorMappings += s.aliases.length;
      if (!s.aliases.length) skusWithoutMapping += 1;
    }
  }

  return {
    totalProducts: products.length,
    activeSkus,
    distributorMappings,
    skusWithoutMapping,
  };
}

async function getProductRow(pool, productId) {
  const { rows } = await pool.query(
    `
    SELECT * FROM products
    WHERE id = $1::bigint AND deleted_at IS NULL
    LIMIT 1
    `,
    [productId],
  );
  if (!rows.length) {
    const err = new Error("Product not found");
    err.statusCode = 404;
    throw err;
  }
  return rows[0];
}

async function fetchProductById(pool, productId) {
  const catalog = await fetchCatalog(pool, {});
  const product = catalog.products.find((p) => p.id === productId);
  if (!product) {
    const err = new Error("Product not found");
    err.statusCode = 404;
    throw err;
  }
  return product;
}

export async function createProduct(pool, body) {
  const brandId = parsePositiveInt(body.brandId ?? body.brand_id);
  const name = trimText(body.name);
  const productCode = trimText(
    body.code ?? body.product_code ?? body.sku_code ?? body.skuCode,
  );
  const category = trimText(body.category) || null;
  const status = productStatusToDb(body.status ?? "Active");

  if (!brandId || !name || !productCode) {
    const err = new Error("brandId, name, and product/SKU code are required");
    err.statusCode = 400;
    throw err;
  }

  const resolvedBrandId = await resolveSupplierId(pool, brandId);

  const dup = await pool.query(
    `
    SELECT id FROM products
    WHERE deleted_at IS NULL
      AND LOWER(BTRIM(sku_code)) = LOWER(BTRIM($1))
    LIMIT 1
    `,
    [productCode],
  );
  if (dup.rows.length) {
    const err = new Error("SKU code already exists");
    err.statusCode = 409;
    throw err;
  }

  const sizeRaw = body.size ?? body.bottle_size_ml ?? body.size_value;
  const sizeMl =
    sizeRaw != null && String(sizeRaw).trim() !== ""
      ? Number(String(sizeRaw).replace(/[^\d.]/g, ""))
      : null;
  const packRaw = body.pack ?? body.bottles_per_case ?? body.units_per_case;
  const pack =
    packRaw != null && String(packRaw).trim() !== ""
      ? Number(packRaw)
      : null;
  const barcode = trimText(body.barcode) || null;

  const insert = await pool.query(
    `
    INSERT INTO products (
      brand_id,
      name,
      sku_code,
      description,
      size_value,
      size_unit,
      units_per_case,
      upc_code,
      status,
      created_at,
      updated_at
    )
    VALUES (
      $1::bigint, $2, $3, $4,
      $5, CASE WHEN $5::numeric IS NULL THEN NULL ELSE 'ML' END,
      $6, $7, $8, NOW(), NOW()
    )
    RETURNING id
    `,
    [
      resolvedBrandId,
      name,
      productCode,
      category,
      Number.isFinite(sizeMl) && sizeMl > 0 ? sizeMl : null,
      Number.isInteger(pack) && pack > 0 ? pack : null,
      barcode,
      status,
    ],
  );

  return fetchProductById(pool, Number(insert.rows[0].id));
}

export async function updateProduct(pool, productId, body) {
  const existing = await getProductRow(pool, productId);
  const brandId =
    parsePositiveInt(body.brandId ?? body.brand_id) ||
    Number(existing.brand_id);
  const resolvedBrandId = await resolveSupplierId(pool, brandId);
  const name = trimText(body.name) || existing.name;
  const productCode =
    trimText(body.code ?? body.product_code ?? body.sku_code) ||
    existing.sku_code;
  const category =
    body.category !== undefined
      ? trimText(body.category) || null
      : existing.description;
  const status =
    body.status !== undefined
      ? productStatusToDb(body.status)
      : existing.status || "ACTIVE";

  const dup = await pool.query(
    `
    SELECT id FROM products
    WHERE deleted_at IS NULL
      AND LOWER(BTRIM(sku_code)) = LOWER(BTRIM($1))
      AND id <> $2::bigint
    LIMIT 1
    `,
    [productCode, productId],
  );
  if (dup.rows.length) {
    const err = new Error("SKU code already exists");
    err.statusCode = 409;
    throw err;
  }

  await pool.query(
    `
    UPDATE products
    SET brand_id = $2::bigint,
        name = $3,
        sku_code = $4,
        description = $5,
        status = $6,
        updated_at = NOW()
    WHERE id = $1::bigint AND deleted_at IS NULL
    `,
    [productId, resolvedBrandId, name, productCode, category, status],
  );

  return fetchProductById(pool, productId);
}

/**
 * Flattened model: productId === products.id.
 * Creating a "SKU" under a product updates that same row (or creates sibling SKU under brand).
 */
export async function createSku(pool, productId, body) {
  const parent = await getProductRow(pool, productId);

  const skuCode = trimText(body.code ?? body.sku_code);
  const bottleSize = Number(body.size ?? body.bottle_size_ml);
  const bottlesPerCase = Number(body.pack ?? body.bottles_per_case);
  const barcode = trimText(body.barcode) || null;
  const status = productStatusToDb(body.status ?? "Active");

  if (!skuCode || !Number.isFinite(bottleSize) || bottleSize <= 0) {
    const err = new Error("Valid SKU code and bottle size are required");
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isInteger(bottlesPerCase) || bottlesPerCase <= 0) {
    const err = new Error("Bottles per case must be a positive integer");
    err.statusCode = 400;
    throw err;
  }

  const sameCode =
    String(parent.sku_code || "").trim().toLowerCase() ===
    skuCode.toLowerCase();

  if (sameCode || !parent.size_value) {
    await pool.query(
      `
      UPDATE products
      SET sku_code = $2,
          size_value = $3,
          size_unit = 'ML',
          units_per_case = $4,
          upc_code = COALESCE($5, upc_code),
          status = $6,
          updated_at = NOW()
      WHERE id = $1::bigint AND deleted_at IS NULL
      `,
      [productId, skuCode, bottleSize, bottlesPerCase, barcode, status],
    );
    const product = await fetchProductById(pool, productId);
    return { product, sku: product.skus[0] };
  }

  const dup = await pool.query(
    `
    SELECT id FROM products
    WHERE deleted_at IS NULL
      AND LOWER(BTRIM(sku_code)) = LOWER(BTRIM($1))
    LIMIT 1
    `,
    [skuCode],
  );
  if (dup.rows.length) {
    const err = new Error("SKU code already exists");
    err.statusCode = 409;
    throw err;
  }

  const insert = await pool.query(
    `
    INSERT INTO products (
      brand_id,
      name,
      sku_code,
      description,
      size_value,
      size_unit,
      units_per_case,
      upc_code,
      status,
      created_at,
      updated_at
    )
    VALUES ($1::bigint, $2, $3, $4, $5, 'ML', $6, $7, $8, NOW(), NOW())
    RETURNING id
    `,
    [
      parent.brand_id,
      trimText(body.name) || parent.name || skuCode,
      skuCode,
      parent.description,
      bottleSize,
      bottlesPerCase,
      barcode,
      status,
    ],
  );

  const product = await fetchProductById(pool, Number(insert.rows[0].id));
  return { product, sku: product.skus[0] };
}

export async function updateSku(pool, skuId, body) {
  const existing = await getProductRow(pool, skuId);

  const skuCode =
    trimText(body.code ?? body.sku_code) || existing.sku_code;
  const bottleSize = Number(
    body.size ?? body.bottle_size_ml ?? existing.size_value,
  );
  const bottlesPerCase = Number(
    body.pack ?? body.bottles_per_case ?? existing.units_per_case,
  );
  const barcode =
    body.barcode !== undefined
      ? trimText(body.barcode) || null
      : existing.upc_code;
  const status =
    body.status !== undefined
      ? productStatusToDb(body.status)
      : existing.status || "ACTIVE";

  if (!skuCode || !Number.isFinite(bottleSize) || bottleSize <= 0) {
    const err = new Error("Valid SKU code and bottle size are required");
    err.statusCode = 400;
    throw err;
  }
  if (!Number.isInteger(bottlesPerCase) || bottlesPerCase <= 0) {
    const err = new Error("Bottles per case must be a positive integer");
    err.statusCode = 400;
    throw err;
  }

  const dup = await pool.query(
    `
    SELECT id FROM products
    WHERE deleted_at IS NULL
      AND LOWER(BTRIM(sku_code)) = LOWER(BTRIM($1))
      AND id <> $2::bigint
    LIMIT 1
    `,
    [skuCode, skuId],
  );
  if (dup.rows.length) {
    const err = new Error("SKU code already exists");
    err.statusCode = 409;
    throw err;
  }

  await pool.query(
    `
    UPDATE products
    SET sku_code = $2,
        size_value = $3,
        size_unit = 'ML',
        units_per_case = $4,
        upc_code = $5,
        status = $6,
        updated_at = NOW()
    WHERE id = $1::bigint AND deleted_at IS NULL
    `,
    [skuId, skuCode, bottleSize, bottlesPerCase, barcode, status],
  );

  return { skuId };
}

export async function assertDistributorStateMapping(pool, distributorId, stateId) {
  const { rows } = await pool.query(
    `
    SELECT sd.id
    FROM state_distributors sd
    INNER JOIN distributors d ON d.id = sd.distributor_id AND d.deleted_at IS NULL
    INNER JOIN states s ON s.id = sd.state_id AND s.deleted_at IS NULL
    WHERE sd.deleted_at IS NULL
      AND sd.distributor_id = $1::bigint
      AND sd.state_id = $2::bigint
    LIMIT 1
    `,
    [distributorId, stateId],
  );
  if (!rows.length) {
    const err = new Error(
      "This distributor is not configured for the selected state. Add the mapping in Distributor Master first.",
    );
    err.statusCode = 400;
    throw err;
  }
}

export async function resolveDistributorState(pool, body) {
  const distributorId = parsePositiveInt(
    body.distributorId ?? body.distributor_id,
  );
  const stateId = parsePositiveInt(body.stateId ?? body.state_id);
  const distributorName = trimText(body.distributor);
  const stateCode = trimText(body.state).toUpperCase();

  if (distributorId && stateId) {
    const { rows } = await pool.query(
      `
      SELECT d.distributor_name, s.state_code, s.id AS state_id, d.id AS distributor_id
      FROM distributors d
      CROSS JOIN states s
      WHERE d.id = $1::bigint AND s.id = $2::bigint
        AND d.deleted_at IS NULL AND s.deleted_at IS NULL
      LIMIT 1
      `,
      [distributorId, stateId],
    );
    if (!rows.length) {
      const err = new Error("Invalid distributor or state");
      err.statusCode = 400;
      throw err;
    }
    return {
      distributorId: Number(rows[0].distributor_id),
      stateId: Number(rows[0].state_id),
      distributorName: rows[0].distributor_name,
      stateCode: String(rows[0].state_code || "").toUpperCase(),
    };
  }

  if (!distributorName) {
    const err = new Error("Distributor is required");
    err.statusCode = 400;
    throw err;
  }

  const dist = await pool.query(
    `
    SELECT id, distributor_name FROM distributors
    WHERE deleted_at IS NULL
      AND LOWER(TRIM(distributor_name)) = LOWER(TRIM($1))
    LIMIT 1
    `,
    [distributorName],
  );
  if (!dist.rows.length) {
    const err = new Error("Distributor not found in master data");
    err.statusCode = 400;
    throw err;
  }

  const stateQuery = stateCode
    ? await pool.query(
        `
        SELECT id, state_code FROM states
        WHERE deleted_at IS NULL
          AND UPPER(TRIM(state_code)) = $1
        LIMIT 1
        `,
        [stateCode],
      )
    : { rows: [] };

  if (!stateQuery.rows.length) {
    const err = new Error("State not found in master data");
    err.statusCode = 400;
    throw err;
  }

  return {
    distributorId: Number(dist.rows[0].id),
    stateId: Number(stateQuery.rows[0].id),
    distributorName: dist.rows[0].distributor_name,
    stateCode: String(stateQuery.rows[0].state_code || "").toUpperCase(),
  };
}

export async function createAlias(pool, productId, body) {
  await getProductRow(pool, productId);

  const sourceCode = trimText(body.code ?? body.source_sku_code);
  const sourceLabel = trimText(body.label ?? body.source_label) || null;
  if (!sourceCode) {
    const err = new Error("Distributor SKU code is required");
    err.statusCode = 400;
    throw err;
  }

  const resolved = await resolveDistributorState(pool, body);
  await assertDistributorStateMapping(
    pool,
    resolved.distributorId,
    resolved.stateId,
  );

  const aliasCols = await detectAliasColumns(pool);
  if (!aliasCols.skuCode) {
    const err = new Error("distributor_product_mappings SKU column missing");
    err.statusCode = 500;
    throw err;
  }

  const soft = aliasCols.softDelete ? "AND deleted_at IS NULL" : "";
  const conflict = await pool.query(
    `
    SELECT id FROM distributor_product_mappings
    WHERE distributor_id = $1::bigint
      AND (state_id IS NULL OR state_id = $2::bigint)
      AND LOWER(BTRIM(${aliasCols.skuCode})) = LOWER(BTRIM($3))
      ${soft}
    LIMIT 1
    `,
    [resolved.distributorId, resolved.stateId, sourceCode],
  );
  if (conflict.rows.length) {
    const err = new Error("That distributor alias already exists");
    err.statusCode = 409;
    throw err;
  }

  const insertCols = [
    "product_id",
    "distributor_id",
    "state_id",
    aliasCols.skuCode,
  ];
  const insertVals = ["$1", "$2", "$3", "$4"];
  const insertParams = [
    productId,
    resolved.distributorId,
    resolved.stateId,
    sourceCode,
  ];
  if (aliasCols.label) {
    insertCols.push(aliasCols.label);
    insertVals.push(`$${insertParams.length + 1}`);
    insertParams.push(sourceLabel);
  }
  if (aliasCols.isActive) {
    insertCols.push("is_active");
    insertVals.push("true");
  }
  insertCols.push("created_at", "updated_at");
  insertVals.push("NOW()", "NOW()");

  const insert = await pool.query(
    `
    INSERT INTO distributor_product_mappings (
      ${insertCols.join(", ")}
    )
    VALUES (${insertVals.join(", ")})
    RETURNING id
    `,
    insertParams,
  );

  return {
    id: Number(insert.rows[0].id),
    distributorId: resolved.distributorId,
    distributor: resolved.distributorName,
    stateId: resolved.stateId,
    state: resolved.stateCode,
    code: sourceCode,
    label: sourceLabel || "",
  };
}

export async function deleteAlias(pool, aliasId) {
  const aliasCols = await detectAliasColumns(pool);
  if (aliasCols.softDelete) {
    const result = await pool.query(
      `
      UPDATE distributor_product_mappings
      SET deleted_at = NOW(), updated_at = NOW()
      WHERE id = $1::bigint AND deleted_at IS NULL
      RETURNING id
      `,
      [aliasId],
    );
    if (!result.rows.length) {
      const err = new Error("Mapping not found");
      err.statusCode = 404;
      throw err;
    }
  } else {
    const result = await pool.query(
      `
      DELETE FROM distributor_product_mappings
      WHERE id = $1::bigint
      RETURNING id
      `,
      [aliasId],
    );
    if (!result.rows.length) {
      const err = new Error("Mapping not found");
      err.statusCode = 404;
      throw err;
    }
  }
  return { id: aliasId };
}

export async function exportCatalogRows(pool, distributorId) {
  const { products } = await fetchCatalog(pool, { distributorId });
  const rows = [];
  for (const p of products) {
    for (const s of p.skus) {
      rows.push({
        brand: p.brand,
        product: p.name,
        productCode: p.code,
        category: p.category,
        sku: s.code,
        size: s.size,
        pack: s.pack,
        status: s.status,
      });
    }
  }
  return rows;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let value = "";
  let quote = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      if (quote && text[i + 1] === '"') {
        value += '"';
        i += 1;
      } else quote = !quote;
    } else if (c === "," && !quote) {
      row.push(value);
      value = "";
    } else if ((c === "\n" || c === "\r") && !quote) {
      if (c === "\r" && text[i + 1] === "\n") i += 1;
      row.push(value);
      if (row.some((x) => String(x).trim())) rows.push(row);
      row = [];
      value = "";
    } else value += c;
  }
  row.push(value);
  if (row.some((x) => String(x).trim())) rows.push(row);
  return rows;
}

export async function importCatalogCsv(pool, brandId, csvText, userId) {
  const resolvedBrandId = await resolveSupplierId(pool, brandId);
  const rows = parseCsv(String(csvText || ""));
  if (!rows.length) {
    const err = new Error("CSV file is empty");
    err.statusCode = 400;
    throw err;
  }
  const head = rows.shift().map((x) => String(x).toLowerCase().trim());
  const index = (...names) => head.findIndex((x) => names.includes(x));
  const idx = {
    brand: index("brand"),
    name: index("product", "product name"),
    code: index("product code", "sku", "sku code"),
    category: index("category"),
    sku: index("sku", "sku code"),
    size: index("bottle size (ml)", "bottle size ml", "size ml", "size"),
    pack: index("bottles per case", "case pack", "pack"),
    status: index("status"),
  };
  if ([idx.name, idx.size, idx.pack].some((x) => x < 0)) {
    const err = new Error("Use the CSV template columns");
    err.statusCode = 400;
    throw err;
  }
  if (idx.sku < 0 && idx.code < 0) {
    const err = new Error("CSV needs a SKU / product code column");
    err.statusCode = 400;
    throw err;
  }

  const client = await pool.connect();
  let imported = 0;
  try {
    await client.query("BEGIN");
    for (const r of rows) {
      const val = (k) => (idx[k] < 0 ? "" : String(r[idx[k]] ?? "").trim());
      const skuCode = val("sku") || val("code");
      if (
        !val("name") ||
        !skuCode ||
        Number(val("size")) <= 0 ||
        Number(val("pack")) <= 0
      ) {
        continue;
      }

      const existingSku = await client.query(
        `
        SELECT id FROM products
        WHERE deleted_at IS NULL
          AND LOWER(BTRIM(sku_code)) = LOWER(BTRIM($1))
        LIMIT 1
        `,
        [skuCode],
      );
      if (existingSku.rows.length) continue;

      const inactive = val("status").toLowerCase() === "inactive";
      await client.query(
        `
        INSERT INTO products (
          brand_id,
          name,
          sku_code,
          description,
          size_value,
          size_unit,
          units_per_case,
          status,
          created_at,
          updated_at
        )
        VALUES ($1::bigint, $2, $3, $4, $5, 'ML', $6, $7, NOW(), NOW())
        `,
        [
          resolvedBrandId,
          val("name"),
          skuCode,
          val("category") || null,
          Number(val("size")),
          Number(val("pack")),
          inactive ? "INACTIVE" : "ACTIVE",
        ],
      );
      imported += 1;
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  return { imported, brandId: resolvedBrandId, userId: userId ?? null };
}
