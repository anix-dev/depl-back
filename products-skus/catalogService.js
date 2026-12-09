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

/** UI Active/Inactive — product_lines uses `status` (Helmsman Brands board) */
function lineStatusFromRow(row) {
  const token = String(row?.status ?? "")
    .trim()
    .toLowerCase();
  if (token === "inactive" || token === "archived" || token === "disabled") {
    return "inactive";
  }
  return "active";
}

function lineStatusToDb(uiStatus) {
  return statusFromUi(uiStatus) === "inactive" ? "Inactive" : "Active";
}

function skuStatusFromRow(row) {
  if (row?.deleted_at) return "inactive";
  if (row?.archived_at) return "inactive";
  return "active";
}

function archivedAtForStatus(uiStatus) {
  return statusFromUi(uiStatus) === "inactive" ? new Date() : null;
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

function mapSkuRow(row, aliasesByProductId, inventoryByProductId) {
  const id = Number(row.id);
  return {
    id,
    code: row.scribebase_id,
    size: Number(String(row.size || "").replace(/\D/g, "")) || 0,
    pack: Number(row.units_per_case) || 0,
    barcode: row.upc_code || "",
    status: statusToUi(skuStatusFromRow(row)),
    helmsmanProductId: id,
    aliases: aliasesByProductId.get(id) || [],
    inventory: inventoryByProductId?.get(id) || null,
  };
}

function mapProductRow(row, skusByLine) {
  return {
    id: Number(row.id),
    brandId: Number(row.supplier_id),
    brand: row.brand_name,
    name: row.name,
    category: row.description || "",
    code: row.alpha_id,
    status: statusToUi(lineStatusFromRow(row)),
    helmsmanProductLineId: Number(row.id),
    skus: skusByLine.get(Number(row.id)) || [],
  };
}


async function buildDistributorProductLineFilter(pool, distributorId, params) {
  const id = parsePositiveInt(distributorId);
  if (!id) return null;

  params.push(id);
  const p = `$${params.length}::bigint`;

  const hasMappings = await tableExists(pool, "distributor_product_mappings");
  const hasStocks = await tableExists(pool, "stocks");
  const hasStorage = await tableExists(pool, "storage_locations");
  const hasOrders = await tableExists(pool, "orders");
  const hasOrderLines = await tableExists(pool, "order_lines");

  const parts = [];

  if (hasMappings) {
    parts.push(`
      EXISTS (
        SELECT 1
        FROM distributor_product_mappings m
        WHERE m.product_id = p.id
          AND m.distributor_id = ${p}
          AND m.deleted_at IS NULL
      )
    `);
  }

  if (hasStocks && hasStorage) {
    parts.push(`
      EXISTS (
        SELECT 1
        FROM stocks st
        INNER JOIN storage_locations sl ON sl.id = st.storage_location_id
        WHERE st.product_id = p.id
          AND st.deleted_at IS NULL
          AND sl.owner_type = 'Distributor'
          AND sl.owner_id = ${p}
      )
    `);
  }

  if (hasOrders && hasOrderLines) {
    parts.push(`
      EXISTS (
        SELECT 1
        FROM order_lines ol
        INNER JOIN orders o ON o.id = ol.order_id
        WHERE ol.product_id = p.id
          AND ol.deleted_at IS NULL
          AND o.deleted_at IS NULL
          AND o.distributor_id = ${p}
      )
    `);
  }

  if (!parts.length) {
    parts.push("FALSE");
  }

  return `pl.id IN (
    SELECT DISTINCT p.product_line_id
    FROM products p
    WHERE p.deleted_at IS NULL
      AND p.product_line_id IS NOT NULL
      AND (${parts.join(" OR ")})
  )`;
}

export async function fetchCatalog(pool, filters = {}) {
  const distributorId = parsePositiveInt(
    filters.distributorId ?? filters.distributor_id,
  );
  const statusFilter = normalizeStatus(filters.status, null);
  const search = trimText(filters.search).toLowerCase();

  const params = [];
  const where = ["TRUE"];

  /* Distributor scope applies to inventory metrics and aliases only — catalog lists all master rows. */

  if (statusFilter === "active") {
    where.push(
      "(pl.status IS NULL OR BTRIM(pl.status) = '' OR LOWER(BTRIM(pl.status)) = 'active')",
    );
  } else if (statusFilter === "inactive") {
    where.push(
      "LOWER(BTRIM(pl.status)) IN ('inactive', 'archived', 'disabled')",
    );
  }

  const hasSuppliers = await tableExists(pool, "suppliers");
  const supplierJoin = hasSuppliers
    ? `LEFT JOIN suppliers s ON s.id = pl.supplier_id AND s.deleted_at IS NULL`
    : "";
  const supplierNameSql = hasSuppliers
    ? `, COALESCE(NULLIF(BTRIM(s.name), ''), '') AS supplier_name`
    : `, ''::text AS supplier_name`;

  const productSql = `
    SELECT
      pl.id,
      pl.supplier_id,
      pl.name,
      pl.alpha_id,
      pl.description,
      pl.status
      ${supplierNameSql}
    FROM product_lines pl
    ${supplierJoin}
    WHERE ${where.join(" AND ")}
    ORDER BY pl.name ASC NULLS LAST, pl.id ASC
  `;

  let productRows;
  try {
    const result = await pool.query(productSql, params);
    productRows = result.rows;
  } catch (err) {
    if (
      String(err?.message || "").includes("product_lines") ||
      String(err?.message || "").includes("does not exist")
    ) {
      const error = new Error(
        "Product catalog tables are not installed. Run products-skus/sql/001_depletion_product_catalog.sql",
      );
      error.statusCode = 503;
      throw error;
    }
    throw err;
  }

  const lineIds = productRows.map((r) => Number(r.id));
  if (!lineIds.length) {
    return { products: [], stats: emptyStats() };
  }

  const skuResult = await pool.query(
    `
    SELECT
      p.id,
      p.product_line_id,
      p.scribebase_id,
      p.size,
      p.size_units,
      p.units_per_case,
      p.upc_code,
      p.archived_at,
      p.deleted_at
    FROM products p
    WHERE p.deleted_at IS NULL
      AND p.packaging_material_id IS NULL
      AND p.product_line_id = ANY($1::bigint[])
    ORDER BY p.scribebase_id ASC NULLS LAST
    `,
    [lineIds],
  );

  const productIds = skuResult.rows.map((r) => Number(r.id));
  let aliasRows = [];
  if (productIds.length) {
    const aliasParams = [productIds];
    let aliasDistributorClause = "";
    if (distributorId) {
      aliasParams.push(distributorId);
      aliasDistributorClause = `AND m.distributor_id = $${aliasParams.length}::bigint`;
    }
    const aliasResult = await pool.query(
      `
      SELECT
        m.id,
        m.product_id,
        m.distributor_id,
        m.state_id,
        m.source_sku_code,
        m.source_label,
        d.distributor_name,
        st.state_code
      FROM distributor_product_mappings m
      INNER JOIN distributors d
        ON d.id = m.distributor_id AND d.deleted_at IS NULL
      INNER JOIN states st
        ON st.id = m.state_id AND st.deleted_at IS NULL
      WHERE m.deleted_at IS NULL
        AND m.product_id = ANY($1::bigint[])
        ${aliasDistributorClause}
      ORDER BY d.distributor_name ASC, st.state_code ASC
      `,
      aliasParams,
    );
    aliasRows = aliasResult.rows;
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

  const skusByLine = new Map();
  for (const row of skuResult.rows) {
    const lineId = Number(row.product_line_id);
    if (!skusByLine.has(lineId)) skusByLine.set(lineId, []);
    skusByLine
      .get(lineId)
      .push(mapSkuRow(row, aliasesByProductId, inventoryByProductId));
  }

  const missingSupplierNames = productRows
    .filter((r) => !String(r.supplier_name || "").trim())
    .map((r) => Number(r.supplier_id));
  const brandNameById = await loadSupplierNameMap(pool, missingSupplierNames);

  let products = productRows.map((row) =>
    mapProductRow(
      {
        ...row,
        brand_name:
          String(row.supplier_name || "").trim() ||
          brandNameById.get(Number(row.supplier_id)) ||
          "",
      },
      skusByLine,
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

export async function createProduct(pool, body) {
  const brandId = parsePositiveInt(body.brandId ?? body.brand_id);
  const name = trimText(body.name);
  const productCode = trimText(body.code ?? body.product_code);
  const category = trimText(body.category) || null;
  const lineStatus = lineStatusToDb(body.status ?? "Active");

  if (!brandId || !name || !productCode) {
    const err = new Error("brandId, name, and product code are required");
    err.statusCode = 400;
    throw err;
  }

  const supplierId = await resolveSupplierId(pool, brandId);

  const dup = await pool.query(
    `
    SELECT id FROM product_lines
    WHERE supplier_id = $1::bigint
      AND LOWER(BTRIM(alpha_id)) = LOWER(BTRIM($2))
    LIMIT 1
    `,
    [supplierId, productCode],
  );
  if (dup.rows.length) {
    const err = new Error("Product code already exists for this brand");
    err.statusCode = 409;
    throw err;
  }

  const insert = await pool.query(
    `
    INSERT INTO product_lines (
      supplier_id, name, alpha_id, description, status, created_at, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
    RETURNING id
    `,
    [supplierId, name, productCode, category, lineStatus],
  );

  return fetchProductById(pool, Number(insert.rows[0].id));
}

export async function updateProduct(pool, productId, body) {
  const existing = await getProductRow(pool, productId);
  const brandId =
    parsePositiveInt(body.brandId ?? body.brand_id) ||
    Number(existing.supplier_id);
  const supplierId = await resolveSupplierId(pool, brandId);
  const name = trimText(body.name) || existing.name;
  const productCode =
    trimText(body.code ?? body.product_code) || existing.alpha_id;
  const category =
    body.category !== undefined
      ? trimText(body.category) || null
      : existing.description;
  const lineStatus =
    body.status !== undefined
      ? lineStatusToDb(body.status)
      : existing.status;

  const dup = await pool.query(
    `
    SELECT id FROM product_lines
    WHERE supplier_id = $1::bigint
      AND LOWER(BTRIM(alpha_id)) = LOWER(BTRIM($2))
      AND id <> $3::bigint
    LIMIT 1
    `,
    [supplierId, productCode, productId],
  );
  if (dup.rows.length) {
    const err = new Error("Product code already exists for this brand");
    err.statusCode = 409;
    throw err;
  }

  await pool.query(
    `
    UPDATE product_lines
    SET supplier_id = $2,
        name = $3,
        alpha_id = $4,
        description = $5,
        status = $6,
        updated_at = NOW()
    WHERE id = $1::bigint
    `,
    [productId, supplierId, name, productCode, category, lineStatus],
  );

  return fetchProductById(pool, productId);
}

async function getProductRow(pool, productId) {
  const { rows } = await pool.query(
    `
    SELECT * FROM product_lines
    WHERE id = $1::bigint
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

export async function createSku(pool, productLineId, body) {
  await getProductRow(pool, productLineId);

  const skuCode = trimText(body.code ?? body.sku_code);
  const bottleSize = Number(body.size ?? body.bottle_size_ml);
  const bottlesPerCase = Number(body.pack ?? body.bottles_per_case);
  const barcode = trimText(body.barcode) || null;
  const archivedAt = archivedAtForStatus(body.status ?? "Active");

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
      AND LOWER(BTRIM(scribebase_id)) = LOWER(BTRIM($1))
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
      product_line_id,
      name,
      scribebase_id,
      size,
      size_units,
      units_per_case,
      upc_code,
      archived_at,
      created_at,
      updated_at
    )
    VALUES ($1, $2, $3, $4, 'ml', $5, $6, $7, NOW(), NOW())
    RETURNING id
    `,
    [
      productLineId,
      skuCode,
      skuCode,
      String(bottleSize),
      bottlesPerCase,
      barcode,
      archivedAt,
    ],
  );

  const catalog = await fetchCatalog(pool, {});
  for (const p of catalog.products) {
    const sku = p.skus.find((s) => s.id === Number(insert.rows[0].id));
    if (sku) return { product: p, sku };
  }
  return { productId: productLineId, skuId: Number(insert.rows[0].id) };
}

export async function updateSku(pool, skuId, body) {
  const { rows } = await pool.query(
    `
    SELECT * FROM products
    WHERE id = $1::bigint AND deleted_at IS NULL
    LIMIT 1
    `,
    [skuId],
  );
  if (!rows.length) {
    const err = new Error("SKU not found");
    err.statusCode = 404;
    throw err;
  }
  const existing = rows[0];

  const skuCode =
    trimText(body.code ?? body.sku_code) || existing.scribebase_id;
  const bottleSize = Number(
    body.size ??
      body.bottle_size_ml ??
      String(existing.size || "").replace(/\D/g, ""),
  );
  const bottlesPerCase = Number(
    body.pack ?? body.bottles_per_case ?? existing.units_per_case,
  );
  const barcode =
    body.barcode !== undefined
      ? trimText(body.barcode) || null
      : existing.upc_code;
  const archivedAt =
    body.status !== undefined
      ? archivedAtForStatus(body.status)
      : existing.archived_at;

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
      AND LOWER(BTRIM(scribebase_id)) = LOWER(BTRIM($1))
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
    SET scribebase_id = $2,
        name = $2,
        size = $3,
        size_units = 'ml',
        units_per_case = $4,
        upc_code = $5,
        archived_at = $6,
        updated_at = NOW()
    WHERE id = $1::bigint AND deleted_at IS NULL
    `,
    [skuId, skuCode, String(bottleSize), bottlesPerCase, barcode, archivedAt],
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
  const sku = await pool.query(
    `
    SELECT id FROM products
    WHERE id = $1::bigint AND deleted_at IS NULL
    LIMIT 1
    `,
    [productId],
  );
  if (!sku.rows.length) {
    const err = new Error("SKU not found");
    err.statusCode = 404;
    throw err;
  }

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

  const conflict = await pool.query(
    `
    SELECT id FROM distributor_product_mappings
    WHERE deleted_at IS NULL
      AND distributor_id = $1::bigint
      AND state_id = $2::bigint
      AND LOWER(BTRIM(source_sku_code)) = LOWER(BTRIM($3))
    LIMIT 1
    `,
    [resolved.distributorId, resolved.stateId, sourceCode],
  );
  if (conflict.rows.length) {
    const err = new Error("That distributor alias already exists");
    err.statusCode = 409;
    throw err;
  }

  const perSku = await pool.query(
    `
    SELECT id FROM distributor_product_mappings
    WHERE deleted_at IS NULL
      AND product_id = $1::bigint
      AND distributor_id = $2::bigint
      AND state_id = $3::bigint
    LIMIT 1
    `,
    [productId, resolved.distributorId, resolved.stateId],
  );
  if (perSku.rows.length) {
    const err = new Error(
      "This SKU already has a mapping for that distributor and state",
    );
    err.statusCode = 409;
    throw err;
  }

  const insert = await pool.query(
    `
    INSERT INTO distributor_product_mappings (
      product_id, distributor_id, state_id, source_sku_code, source_label, updated_at
    )
    VALUES ($1, $2, $3, $4, $5, NOW())
    RETURNING id
    `,
    [productId, resolved.distributorId, resolved.stateId, sourceCode, sourceLabel],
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
  return { id: aliasId };
}

export async function exportCatalogRows(pool, distributorId) {
  const { products } = await fetchCatalog(pool, { distributorId });
  const rows = [];
  for (const p of products) {
    if (!p.skus.length) {
      rows.push({
        brand: p.brand,
        product: p.name,
        productCode: p.code,
        category: p.category,
        sku: "",
        size: "",
        pack: "",
        status: p.status,
      });
      continue;
    }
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
  const supplierId = await resolveSupplierId(pool, brandId);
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
    code: index("product code"),
    category: index("category"),
    sku: index("sku", "sku code"),
    size: index("bottle size (ml)", "bottle size ml", "size ml"),
    pack: index("bottles per case", "case pack"),
    status: index("status"),
  };
  if ([idx.name, idx.code, idx.sku, idx.size, idx.pack].some((x) => x < 0)) {
    const err = new Error("Use the CSV template columns");
    err.statusCode = 400;
    throw err;
  }

  const client = await pool.connect();
  let imported = 0;
  try {
    await client.query("BEGIN");
    for (const r of rows) {
      const val = (k) => (idx[k] < 0 ? "" : String(r[idx[k]] ?? "").trim());
      if (
        !val("name") ||
        !val("code") ||
        !val("sku") ||
        Number(val("size")) <= 0 ||
        Number(val("pack")) <= 0
      ) {
        continue;
      }

      const existingSku = await client.query(
        `
        SELECT id FROM products
        WHERE deleted_at IS NULL
          AND LOWER(BTRIM(scribebase_id)) = LOWER(BTRIM($1))
        LIMIT 1
        `,
        [val("sku")],
      );
      if (existingSku.rows.length) continue;

      let line = await client.query(
        `
        SELECT id FROM product_lines
        WHERE supplier_id = $1::bigint
          AND LOWER(BTRIM(alpha_id)) = LOWER(BTRIM($2))
        LIMIT 1
        `,
        [supplierId, val("code")],
      );

      if (!line.rows.length) {
        const created = await client.query(
          `
          INSERT INTO product_lines (
            supplier_id, name, alpha_id, description, status, created_at, updated_at
          )
          VALUES ($1, $2, $3, $4, 'Active', NOW(), NOW())
          RETURNING id
          `,
          [supplierId, val("name"), val("code"), val("category") || "Other"],
        );
        line = created;
      }

      const inactive = val("status").toLowerCase() === "inactive";
      await client.query(
        `
        INSERT INTO products (
          product_line_id,
          name,
          scribebase_id,
          size,
          size_units,
          units_per_case,
          archived_at,
          created_at,
          updated_at
        )
        VALUES ($1, $2, $3, $4, 'ml', $5, $6, NOW(), NOW())
        `,
        [
          line.rows[0].id,
          val("sku"),
          val("sku"),
          String(Number(val("size"))),
          Number(val("pack")),
          inactive ? new Date() : null,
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

  return { imported, brandId, userId: userId ?? null };
}