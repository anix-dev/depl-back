/**
 * Match staging rows to catalog:
 *   Brand  → brands.id
 *   Product/SKU → products.id (sellable SKU; UI often calls this "product")
 *   Alias  → distributor_product_mappings (distributor + optional state)
 *
 * Supports both Helmsman (supplier_id / scribebase_id / source_sku_code) and
 * depletions (brand_id / sku_code / distributor_sku) catalog shapes.
 *
 * Retailers table is not present yet — retailer text is flagged unmatched only.
 */

import { detectedReportTypeForDb } from "./reportTypes.js";
import { resolveSupplierId } from "../products-skus/brandMeta.js";

const catalogSchemaCache = new WeakMap();

function norm(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const STOP_TOKENS = new Set([
  "ml",
  "cl",
  "l",
  "liter",
  "litre",
  "case",
  "cases",
  "pack",
  "packs",
  "bottle",
  "bottles",
  "abv",
  "nss",
  "of",
  "the",
  "and",
  "with",
  "for",
  "wet",
  "stained",
  "label",
  "labels",
  "damaged",
]);

/** Strip case-pack / ABV noise so "Prata 6/750ml" aligns with "Prata 750ml". */
function normProduct(value) {
  let text = String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  text = text.replace(/\b\d+\s*[\/x×]\s*(?=\d)/gi, "");
  text = text.replace(/\b\d+(?:\.\d+)?\s*%/g, " ");
  text = text.replace(
    /\b(abv|nss|wet\s*case|stained\s*labels?|damaged\s*labels?)\b/gi,
    " ",
  );
  text = text.replace(/[^a-z0-9]+/g, " ").trim();
  return text.replace(/\s+/g, " ");
}

function extractMl(sizeText) {
  const m = String(sizeText || "").match(/(\d+(?:\.\d+)?)\s*ml/i);
  return m ? Number(m[1]) : null;
}

function productTokens(text) {
  return normProduct(text)
    .split(" ")
    .filter((t) => t && !STOP_TOKENS.has(t) && !/^\d+$/.test(t));
}

function jaccard(aSet, bList) {
  const b = new Set(bList);
  if (!aSet.size || !b.size) return 0;
  let inter = 0;
  for (const t of b) if (aSet.has(t)) inter += 1;
  return inter / new Set([...aSet, ...b]).size;
}

function scoreProductName(productKey, pname, sizeMl, productSize, brandId, productBrandId) {
  if (!productKey || !pname) return -1;
  let score = 0;
  if (productKey === pname) score += 100;
  else if (productKey.includes(pname)) score += 78;
  else if (pname.includes(productKey)) score += 55;
  else {
    const a = new Set(productTokens(productKey));
    const b = productTokens(pname);
    if (!b.length) return -1;
    const hit = b.filter((t) => a.has(t)).length;
    const coverage = hit / b.length;
    const jac = jaccard(a, b);
    if (coverage < 0.45 && jac < 0.35) return -1;
    score += Math.round(Math.max(coverage * 55, jac * 60));
  }
  if (sizeMl != null && productSize != null && Number(productSize) === Number(sizeMl)) {
    score += 28;
  } else if (sizeMl != null && productSize != null) {
    score -= 12;
  }
  if (brandId != null && productBrandId != null) {
    if (Number(brandId) === Number(productBrandId)) score += 25;
    else score -= 40;
  }
  score -= Math.min(18, Math.max(0, pname.split(" ").length - 5));
  return score;
}

async function tableColumns(pool, tableName) {
  const { rows } = await pool.query(
    `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = $1
    `,
    [tableName],
  );
  return new Set(rows.map((r) => r.column_name));
}

function pickCol(cols, ...candidates) {
  for (const name of candidates) {
    if (cols.has(name)) return name;
  }
  return null;
}

/** Detect catalog column names once per pool (Helmsman vs depletions). */
async function getCatalogSchema(pool) {
  const cached = catalogSchemaCache.get(pool);
  if (cached) return cached;

  const [products, aliases] = await Promise.all([
    tableColumns(pool, "products"),
    tableColumns(pool, "distributor_product_mappings"),
  ]);

  const schema = {
    products: {
      skuCode: pickCol(products, "sku_code", "scribebase_id"),
      alphaId: pickCol(products, "alpha_id"),
      size: pickCol(products, "size_value", "size"),
      sizeUnit: pickCol(products, "size_unit", "size_units"),
      brandId: pickCol(products, "brand_id"),
      softDelete: products.has("deleted_at"),
      hasProductLineId: products.has("product_line_id"),
    },
    productLines: {
      brandId: null,
      alphaId: null,
      softDelete: false,
    },
    aliases: {
      skuCode: pickCol(aliases, "distributor_sku", "source_sku_code"),
      label: pickCol(aliases, "distributor_product_name", "source_label"),
      softDelete: aliases.has("deleted_at"),
    },
  };

  catalogSchemaCache.set(pool, schema);
  return schema;
}

export async function loadCatalog(pool, { distributorId, stateId } = {}) {
  const schema = await getCatalogSchema(pool);
  const brandsRes = await pool.query(
    `
    SELECT id, brand_name, brand_code
    FROM brands
    WHERE deleted_at IS NULL
    `,
  );

  const skuExpr = schema.products.skuCode
    ? `p.${schema.products.skuCode}`
    : "NULL::text";
  const alphaExpr = schema.products.alphaId
    ? `p.${schema.products.alphaId}`
    : "NULL::text";
  const sizeExpr = schema.products.size
    ? `p.${schema.products.size}`
    : "NULL";
  const brandExpr = schema.products.brandId
    ? `p.${schema.products.brandId}`
    : "NULL::bigint";

  const productsRes = await pool.query(
    `
    SELECT
      p.id,
      p.name,
      ${skuExpr} AS scribebase_id,
      ${alphaExpr} AS alpha_id,
      ${sizeExpr} AS size,
      p.units_per_case,
      NULL::bigint AS product_line_id,
      NULL::text AS product_line_name,
      NULL::text AS product_line_code,
      ${brandExpr} AS brand_id,
      b.brand_name
    FROM products p
    LEFT JOIN brands b
      ON b.id = ${brandExpr} AND b.deleted_at IS NULL
    WHERE ${schema.products.softDelete ? "p.deleted_at IS NULL" : "TRUE"}
    `,
  );

  let aliases = [];
  if (distributorId && schema.aliases.skuCode) {
    const aliasSku = `dpm.${schema.aliases.skuCode}`;
    const aliasLabel = schema.aliases.label
      ? `dpm.${schema.aliases.label}`
      : "NULL::text";
    const aliasSoft = schema.aliases.softDelete
      ? "dpm.deleted_at IS NULL"
      : "TRUE";
    const aliasRes = await pool.query(
      `
      SELECT
        dpm.product_id,
        dpm.distributor_id,
        dpm.state_id,
        ${aliasSku} AS source_sku_code,
        ${aliasLabel} AS source_label,
        NULL::bigint AS product_line_id,
        ${brandExpr} AS brand_id
      FROM distributor_product_mappings dpm
      INNER JOIN products p
        ON p.id = dpm.product_id
        ${schema.products.softDelete ? "AND p.deleted_at IS NULL" : ""}
      WHERE ${aliasSoft}
        AND dpm.distributor_id = $1::bigint
        AND ($2::bigint IS NULL OR dpm.state_id IS NULL OR dpm.state_id = $2::bigint)
      `,
      [distributorId, stateId || null],
    );
    aliases = aliasRes.rows;
  }

  return {
    brands: brandsRes.rows,
    products: productsRes.rows,
    aliases,
  };
}

function matchBrand(brandText, brands) {
  const key = norm(brandText);
  if (!key) return null;
  for (const b of brands) {
    if (norm(b.brand_name) === key || norm(b.brand_code) === key) {
      return Number(b.id);
    }
  }
  for (const b of brands) {
    const name = norm(b.brand_name);
    if (name && (name.includes(key) || key.includes(name))) {
      return Number(b.id);
    }
  }
  return null;
}

function matchProduct(row, catalog) {
  const skuKey = norm(row.sku_text);
  const productKey = normProduct(row.product_text);
  const sizeMl =
    extractMl(row.size_text) ?? extractMl(row.product_text) ?? extractMl(row.sku_text);
  const rowBrandId = row.brand_id != null ? Number(row.brand_id) : null;
  const distId = row.distributor_id != null ? Number(row.distributor_id) : null;

  for (const a of catalog.aliases) {
    const code = norm(a.source_sku_code);
    const label = normProduct(a.source_label);
    if (skuKey && code && skuKey === code) {
      return {
        skuId: Number(a.product_id),
        brandId: a.brand_id != null ? Number(a.brand_id) : null,
        via: "distributor_alias_sku",
      };
    }
    if (
      productKey &&
      label &&
      (productKey === label || productKey.includes(label) || label.includes(productKey))
    ) {
      return {
        skuId: Number(a.product_id),
        brandId: a.brand_id != null ? Number(a.brand_id) : null,
        via: "distributor_alias_label",
      };
    }
  }

  for (const p of catalog.products) {
    const codes = [p.scribebase_id, p.name, p.alpha_id, p.product_line_code]
      .map(norm)
      .filter(Boolean);
    if (skuKey && codes.includes(skuKey)) {
      return {
        skuId: Number(p.id),
        brandId: p.brand_id != null ? Number(p.brand_id) : null,
        via: "product_code",
      };
    }
  }

  if (productKey) {
    let pool = catalog.products;
    if (rowBrandId != null) {
      const scoped = catalog.products.filter(
        (p) => p.brand_id != null && Number(p.brand_id) === rowBrandId,
      );
      if (scoped.length) pool = scoped;
    }
    const scored = [];
    const minScore = rowBrandId != null ? 48 : 55;
    for (const p of pool) {
      const pname = normProduct(p.name);
      const line = normProduct(p.product_line_name);
      let score = scoreProductName(
        productKey,
        pname,
        sizeMl,
        p.size,
        rowBrandId,
        p.brand_id,
      );
      if (score < 0 && line) {
        score = scoreProductName(
          productKey,
          line,
          sizeMl,
          p.size,
          rowBrandId,
          p.brand_id,
        );
        if (score >= 0) score -= 5;
      }
      if (score >= minScore) scored.push({ p, score });
    }
    scored.sort((a, b) => b.score - a.score || Number(a.p.id) - Number(b.p.id));
    if (scored.length >= 1) {
      const best = scored[0];
      const second = scored[1];
      if (
        !second ||
        best.score >= second.score + 6 ||
        (sizeMl != null &&
          Number(best.p.size) === sizeMl &&
          Number(second.p.size) !== sizeMl)
      ) {
        return {
          skuId: Number(best.p.id),
          brandId: best.p.brand_id != null ? Number(best.p.brand_id) : null,
          via: second ? "product_name_scored" : "product_name",
        };
      }
    }
  }

  void distId;
  return null;
}

export function classifyMatch(row, catalog) {
  const brandText = String(row.brand_text || "").trim();
  const productText = String(row.product_text || "").trim();
  const skuText = String(row.sku_text || "").trim();
  const retailerText = String(row.retailer_text || row.retailer_code || "").trim();

  let brandId = matchBrand(brandText, catalog.brands);
  if (brandId == null && row.brand_id != null) {
    brandId = Number(row.brand_id);
  }
  const productHit = matchProduct(
    { ...row, brand_id: brandId ?? row.brand_id },
    catalog,
  );
  let skuId = productHit?.skuId ?? null;
  if (!brandId && productHit?.brandId) brandId = productHit.brandId;

  const hasProductSignal = Boolean(productText || skuText);
  const hasBrandSignal = Boolean(brandText);
  const hasRetailerSignal = Boolean(retailerText);

  let matchStatus = "UNMATCHED";
  if (skuId) {
    matchStatus = "MATCHED";
  } else if (hasProductSignal) {
    matchStatus = "SKU_UNMATCHED";
  } else if (hasBrandSignal && brandId) {
    matchStatus = "BRAND_MATCHED";
  } else if (hasBrandSignal) {
    matchStatus = "BRAND_UNMATCHED";
  } else if (hasRetailerSignal) {
    matchStatus = "RETAILER_UNMATCHED";
  } else {
    matchStatus = "MISSING_PRODUCT";
  }

  // Retailer master not available — keep retailer_id null; if MATCHED product but retailer
  // present, still note retailer as unmatched for reconciliation UI via separate flag.
  const retailerUnmatched = hasRetailerSignal;

  return {
    brand_id: brandId,
    sku_id: skuId,
    retailer_id: null,
    match_status: matchStatus,
    retailer_unmatched: retailerUnmatched,
    match_via: productHit?.via || (brandId ? "brand" : null),
  };
}

async function upsertParserBrands(pool, importId, rows) {
  const brandIds = [
    ...new Set(
      rows
        .map((r) => (r.brand_id != null ? Number(r.brand_id) : null))
        .filter((id) => Number.isFinite(id) && id > 0),
    ),
  ];
  let linked = 0;
  for (const brandId of brandIds) {
    await pool.query(
      `
      INSERT INTO file_import_brands (
        file_import_id, brand_id, mapping_source, created_at, updated_at
      )
      VALUES ($1::bigint, $2::bigint, 'PARSER', now(), now())
      ON CONFLICT (file_import_id, brand_id) WHERE deleted_at IS NULL
      DO UPDATE SET
        mapping_source = 'PARSER',
        updated_at = now(),
        deleted_at = NULL
      `,
      [importId, brandId],
    );
    linked += 1;
  }
  return linked;
}

async function syncImportStatusFromRun(pool, importId, run) {
  if (!run) return null;
  const outcome = String(run.outcome || "").toUpperCase();
  const runStatus = String(run.status || "").toUpperCase();
  let importStatus = null;
  if (
    outcome === "READY_FOR_REVIEW" ||
    outcome === "REVIEW_REQUIRED" ||
    outcome === "BLOCKED"
  ) {
    importStatus = outcome;
  } else if (runStatus === "FAILED") {
    importStatus = "FAILED";
  } else if (runStatus === "COMPLETED") {
    importStatus = "COMPLETED";
  } else if (runStatus === "RUNNING") {
    importStatus = "PROCESSING";
  }
  if (!importStatus) return null;

  const detected =
    run.report_type || run?.result_summary?.report?.type || null;
  if (detected) {
    const dbType = detectedReportTypeForDb(detected);
    await pool.query(
      `
      UPDATE file_imports
      SET status = $1, report_type = $2, updated_at = now()
      WHERE id = $3::bigint
      `,
      [importStatus, dbType, importId],
    );
  } else {
    await pool.query(
      `
      UPDATE file_imports
      SET status = $1, updated_at = now()
      WHERE id = $2::bigint
      `,
      [importStatus, importId],
    );
  }
  return importStatus;
}

function stagingResolution(extra) {
  if (!extra || typeof extra !== "object" || Array.isArray(extra)) return null;
  const value = String(extra.resolution || "").toLowerCase();
  return value === "manual" || value === "excluded" ? value : null;
}

function catalogProductsForUi(catalog) {
  return (catalog?.products || []).map((p) => ({
    id: Number(p.id),
    name: String(p.name || p.scribebase_id || p.alpha_id || "").trim() || `Product #${p.id}`,
    brand_name: String(p.brand_name || "").trim() || null,
    brand_id: p.brand_id != null ? Number(p.brand_id) : null,
    size: p.size != null ? String(p.size) : null,
  }));
}

async function upsertDistributorAlias(pool, {
  productId,
  distributorId,
  stateId,
  sourceSkuCode,
  sourceLabel,
}) {
  if (!productId || !distributorId || !sourceSkuCode) return null;

  const schema = await getCatalogSchema(pool);
  const skuCol = schema.aliases.skuCode;
  const labelCol = schema.aliases.label;
  if (!skuCol) return null;

  const soft = schema.aliases.softDelete ? "deleted_at IS NULL" : "TRUE";
  const stateVal =
    stateId != null && Number.isFinite(Number(stateId)) ? Number(stateId) : null;
  const stateMatch =
    stateVal == null
      ? "state_id IS NULL"
      : "state_id = $2::bigint";
  const existing = await pool.query(
    `
    SELECT id
    FROM distributor_product_mappings
    WHERE ${soft}
      AND distributor_id = $1::bigint
      AND ${stateMatch}
      AND LOWER(BTRIM(${skuCol})) = LOWER(BTRIM($${stateVal == null ? 2 : 3}))
    LIMIT 1
    `,
    stateVal == null
      ? [distributorId, sourceSkuCode]
      : [distributorId, stateVal, sourceSkuCode],
  );

  if (existing.rows[0]) {
    const setLabel = labelCol ? `${labelCol} = $3,` : "";
    await pool.query(
      `
      UPDATE distributor_product_mappings
      SET product_id = $2::bigint,
          ${setLabel}
          updated_at = now()
          ${schema.aliases.softDelete ? ", deleted_at = NULL" : ""}
      WHERE id = $1::bigint
      `,
      labelCol
        ? [existing.rows[0].id, productId, sourceLabel || null]
        : [existing.rows[0].id, productId],
    );
    return Number(existing.rows[0].id);
  }

  const byProduct = await pool.query(
    `
    SELECT id
    FROM distributor_product_mappings
    WHERE ${soft}
      AND product_id = $1::bigint
      AND distributor_id = $2::bigint
      AND ${stateVal == null ? "state_id IS NULL" : "state_id = $3::bigint"}
    LIMIT 1
    `,
    stateVal == null
      ? [productId, distributorId]
      : [productId, distributorId, stateVal],
  );
  if (byProduct.rows[0]) {
    const setLabel = labelCol ? `, ${labelCol} = $3` : "";
    await pool.query(
      `
      UPDATE distributor_product_mappings
      SET ${skuCol} = $2
          ${setLabel},
          updated_at = now()
      WHERE id = $1::bigint
      `,
      labelCol
        ? [byProduct.rows[0].id, sourceSkuCode, sourceLabel || null]
        : [byProduct.rows[0].id, sourceSkuCode],
    );
    return Number(byProduct.rows[0].id);
  }

  const insertCols = ["product_id", "distributor_id", "state_id", skuCol];
  const insertVals = ["$1::bigint", "$2::bigint", "$3::bigint", "$4"];
  const insertParams = [productId, distributorId, stateVal, sourceSkuCode];
  if (labelCol) {
    insertCols.push(labelCol);
    insertVals.push(`$${insertParams.length + 1}`);
    insertParams.push(sourceLabel || null);
  }
  insertCols.push("created_at", "updated_at");
  insertVals.push("now()", "now()");

  const inserted = await pool.query(
    `
    INSERT INTO distributor_product_mappings (
      ${insertCols.join(", ")}
    )
    VALUES (${insertVals.join(", ")})
    RETURNING id
    `,
    insertParams,
  );
  return Number(inserted.rows[0].id);
}

async function createCatalogProductFromStaging(pool, stagingRow, brandId) {
  const schema = await getCatalogSchema(pool);
  const productName =
    String(stagingRow.product_text || "").trim() ||
    [stagingRow.brand_text, stagingRow.size_text].filter(Boolean).join(" ").trim() ||
    `Import product ${stagingRow.id}`;
  const scopeId = await resolveSupplierId(pool, brandId);
  const sizeMl = extractMl(stagingRow.size_text);
  const skuCode =
    String(stagingRow.sku_text || "").trim() ||
    `IMP-${stagingRow.file_import_id}-${stagingRow.id}`;

  const skuCol = schema.products.skuCode || "sku_code";
  const soft = schema.products.softDelete ? "deleted_at IS NULL" : "TRUE";
  const dup = await pool.query(
    `
    SELECT id FROM products
    WHERE ${soft}
      AND LOWER(BTRIM(${skuCol})) = LOWER(BTRIM($1))
    LIMIT 1
    `,
    [skuCode],
  );
  if (dup.rows[0]) return Number(dup.rows[0].id);

  const insertCols = ["name", "created_at", "updated_at"];
  const insertVals = ["$1", "now()", "now()"];
  const insertParams = [productName];

  if (schema.products.brandId) {
    insertCols.push(schema.products.brandId);
    insertVals.push(`$${insertParams.length + 1}::bigint`);
    insertParams.push(scopeId);
  }
  insertCols.push(skuCol);
  insertVals.push(`$${insertParams.length + 1}`);
  insertParams.push(skuCode);

  if (schema.products.size) {
    insertCols.push(schema.products.size);
    insertVals.push(`$${insertParams.length + 1}`);
    insertParams.push(sizeMl != null ? String(sizeMl) : null);
  }
  if (schema.products.sizeUnit) {
    insertCols.push(schema.products.sizeUnit);
    insertVals.push(`$${insertParams.length + 1}`);
    insertParams.push(sizeMl != null ? "ml" : null);
  }

  insertCols.push("units_per_case");
  insertVals.push(`$${insertParams.length + 1}`);
  insertParams.push(
    stagingRow.bottles_per_case != null
      ? Number(stagingRow.bottles_per_case)
      : null,
  );

  const inserted = await pool.query(
    `
    INSERT INTO products (
      ${insertCols.join(", ")}
    )
    VALUES (${insertVals.join(", ")})
    RETURNING id
    `,
    insertParams,
  );
  return Number(inserted.rows[0].id);
}

/**
 * Persist reconciliation resolution for one staging row.
 * action: map | create | exclude
 */
export async function resolveStagingIssue(
  pool,
  importId,
  { stagingRowId, action, productId } = {},
) {
  const rowId = Number(stagingRowId);
  const act = String(action || "").toLowerCase();
  if (!Number.isFinite(rowId) || rowId <= 0) {
    const err = new Error("staging_row_id is required");
    err.statusCode = 400;
    throw err;
  }
  if (!["map", "create", "exclude"].includes(act)) {
    const err = new Error("action must be map, create, or exclude");
    err.statusCode = 400;
    throw err;
  }

  const stagingRes = await pool.query(
    `
    SELECT *
    FROM file_import_staging_rows
    WHERE id = $1::bigint AND file_import_id = $2::bigint
    LIMIT 1
    `,
    [rowId, importId],
  );
  const staging = stagingRes.rows[0];
  if (!staging) {
    const err = new Error("Staging row not found for this import");
    err.statusCode = 404;
    throw err;
  }

  const extra =
    staging.extra && typeof staging.extra === "object" && !Array.isArray(staging.extra)
      ? { ...staging.extra }
      : {};

  let nextSkuId = staging.sku_id != null ? Number(staging.sku_id) : null;
  let nextBrandId = staging.brand_id != null ? Number(staging.brand_id) : null;
  let nextStatus = String(staging.match_status || "UNMATCHED").toUpperCase();

  if (act === "exclude") {
    nextStatus = "EXCLUDED";
    extra.resolution = "excluded";
    extra.resolved_at = new Date().toISOString();
  } else if (act === "map") {
    const pid = Number(productId);
    if (!Number.isFinite(pid) || pid <= 0) {
      const err = new Error("product_id is required to map");
      err.statusCode = 400;
      throw err;
    }
    const schema = await getCatalogSchema(pool);
    const brandExpr = schema.products.brandId
      ? `p.${schema.products.brandId}`
      : "NULL::bigint";
    const productRes = await pool.query(
      `
      SELECT
        p.id,
        ${brandExpr} AS brand_id
      FROM products p
      WHERE p.id = $1::bigint
        ${schema.products.softDelete ? "AND p.deleted_at IS NULL" : ""}
      LIMIT 1
      `,
      [pid],
    );
    if (!productRes.rows[0]) {
      const err = new Error("Catalog product not found");
      err.statusCode = 404;
      throw err;
    }
    nextSkuId = Number(productRes.rows[0].id);
    nextBrandId =
      productRes.rows[0].brand_id != null
        ? Number(productRes.rows[0].brand_id)
        : nextBrandId;
    nextStatus = "MATCHED";
    extra.resolution = "manual";
    extra.resolved_at = new Date().toISOString();
    extra.mapped_product_id = nextSkuId;
  } else {
    // create
    if (!nextBrandId) {
      const brandsRes = await pool.query(
        `
        SELECT id, brand_name, brand_code
        FROM brands
        WHERE deleted_at IS NULL
        `,
      );
      nextBrandId = matchBrand(staging.brand_text, brandsRes.rows);
    }
    if (!nextBrandId) {
      const err = new Error(
        "Brand must exist in catalog before creating a product. Map or create the brand first.",
      );
      err.statusCode = 400;
      throw err;
    }
    nextSkuId = await createCatalogProductFromStaging(pool, staging, nextBrandId);
    nextStatus = "MATCHED";
    extra.resolution = "manual";
    extra.resolved_at = new Date().toISOString();
    extra.created_product_id = nextSkuId;
  }

  if (act !== "exclude" && nextSkuId && staging.distributor_id) {
    const sourceSkuCode =
      String(staging.sku_text || "").trim() ||
      String(staging.product_text || "").trim() ||
      `staging-${staging.id}`;
    const sourceLabel = String(staging.product_text || "").trim() || null;
    await upsertDistributorAlias(pool, {
      productId: nextSkuId,
      distributorId: Number(staging.distributor_id),
      stateId:
        staging.state_id != null && Number.isFinite(Number(staging.state_id))
          ? Number(staging.state_id)
          : null,
      sourceSkuCode: sourceSkuCode.slice(0, 255),
      sourceLabel,
    });
  }

  await pool.query(
    `
    UPDATE file_import_staging_rows
    SET brand_id = $2::bigint,
        sku_id = $3::bigint,
        match_status = $4,
        extra = $5::jsonb
    WHERE id = $1::bigint
    `,
    [
      rowId,
      nextBrandId,
      act === "exclude" ? staging.sku_id : nextSkuId,
      nextStatus,
      JSON.stringify(extra),
    ],
  );

  if (nextBrandId) {
    await upsertParserBrands(pool, importId, [{ brand_id: nextBrandId }]);
  }

  return {
    staging_row_id: rowId,
    action: act,
    match_status: nextStatus,
    sku_id: act === "exclude" ? (staging.sku_id != null ? Number(staging.sku_id) : null) : nextSkuId,
    brand_id: nextBrandId,
  };
}

/**
 * Read parser staging + enrich display names for Reconciliation UI.
 * Does NOT re-classify — matching belongs in the Python parser.
 */
export async function loadImportReconciliation(pool, importId) {
  const runRes = await pool.query(
    `
    SELECT id, status, outcome, report_type, result_summary
    FROM file_import_runs
    WHERE file_import_id = $1::bigint
    ORDER BY id DESC LIMIT 1
    `,
    [importId],
  );
  const run = runRes.rows[0] || null;
  const runId = run?.id;
  if (!runId) {
    return { runId: null, updated: 0, rows: [], brands_linked: 0, catalog: null };
  }

  const stagingRes = await pool.query(
    `
    SELECT *
    FROM file_import_staging_rows
    WHERE file_import_id = $1::bigint AND import_run_id = $2::bigint
    ORDER BY id ASC
    `,
    [importId, runId],
  );

  const distributorId = stagingRes.rows[0]?.distributor_id ?? null;
  const stateId = stagingRes.rows[0]?.state_id ?? null;
  const catalog = await loadCatalog(pool, { distributorId, stateId });

  const brandNameById = new Map(
    (catalog.brands || []).map((b) => [
      Number(b.id),
      String(b.brand_name || "").trim(),
    ]),
  );
  const productById = new Map(
    (catalog.products || []).map((p) => [Number(p.id), p]),
  );

  const rows = stagingRes.rows.map((row) => {
    const brandId = row.brand_id != null ? Number(row.brand_id) : null;
    const skuId = row.sku_id != null ? Number(row.sku_id) : null;
    const product = skuId != null ? productById.get(skuId) : null;
    const locked = stagingResolution(row.extra);
    return {
      ...row,
      retailer_unmatched: Boolean(
        String(row.retailer_text || row.retailer_code || "").trim() &&
          row.retailer_id == null,
      ),
      match_via: locked || row.match_via || null,
      matched_brand:
        (brandId != null && brandNameById.get(brandId)) ||
        (product?.brand_name ? String(product.brand_name).trim() : null) ||
        null,
      matched_product: product?.name ? String(product.name).trim() : null,
      matched_sku_code: product?.scribebase_id
        ? String(product.scribebase_id).trim()
        : null,
    };
  });

  return {
    runId: Number(runId),
    updated: 0,
    rows,
    catalog,
    catalog_products: catalogProductsForUi(catalog),
    brands_linked: 0,
    import_status: null,
    parser_rematch: null,
  };
}

/**
 * Ask the Python parser to rematch, then reload staging for the UI.
 * Node does not run classifyMatch here.
 */
export async function rematchImportStaging(pool, importId) {
  const { invokeParserRematch } = await import("./parserLambda.js");
  const { rematchEntitiesLocally } = await import("./parserRematchLocal.js");

  let parserRematch = null;
  const preferLocal =
    String(process.env.PARSER_REMATCH_LOCAL || "").toLowerCase() === "true" ||
    String(process.env.PARSER_REMATCH_LOCAL || "") === "1";

  if (preferLocal) {
    parserRematch = await rematchEntitiesLocally(importId);
  } else {
    parserRematch = await invokeParserRematch({ importId });
    if (!parserRematch?.ok) {
      // Dev fallback when Lambda package is stale / unreachable
      const local = await rematchEntitiesLocally(importId);
      if (local?.ok) {
        parserRematch = {
          ...local,
          fallback: "local",
          lambda_error: parserRematch?.error,
        };
      }
    }
  }

  const loaded = await loadImportReconciliation(pool, importId);
  return {
    ...loaded,
    parser_rematch: parserRematch,
  };
}

function stagingRowDisplay(row) {
  const product =
    String(row.product_text || "").trim() ||
    [row.brand_text, row.size_text].filter(Boolean).join(" ") ||
    "—";
  const sourceSku = String(row.sku_text || "").trim() || "—";
  const retailer =
    String(row.retailer_text || row.retailer_code || "").trim() || "—";
  const cases = Number(row.quantity) || 0;
  const brand = String(row.brand_text || "").trim() || "—";
  return { product, sourceSku, retailer, cases, brand };
}

export function buildReconciliationPayload(stagingRows, runMeta = {}) {
  const rows = [];
  let matched = 0;

  for (const row of stagingRows) {
    const status = String(row.match_status || "UNMATCHED").toUpperCase();
    if (status === "EXCLUDED") continue;

    const { product, sourceSku, retailer, cases, brand } = stagingRowDisplay(row);
    const base = {
      id: Number(row.id),
      staging_row_id: Number(row.id),
      sourceSku,
      product,
      brand,
      retailer,
      cases,
      brand_id: row.brand_id != null ? Number(row.brand_id) : null,
      sku_id: row.sku_id != null ? Number(row.sku_id) : null,
      matched_brand:
        String(row.matched_brand || row.matched_brand_name || "").trim() || null,
      matched_product:
        String(row.matched_product || row.matched_product_name || "").trim() ||
        null,
      matched_sku_code:
        String(row.matched_sku_code || "").trim() || null,
      match_status: status,
    };

    if (status === "MATCHED" || status === "AI_SUGGESTED_MATCH") {
      matched += 1;
      const retailerIssue =
        row.retailer_unmatched || (retailer !== "—" && row.retailer_id == null);
      if (retailerIssue) {
        rows.push({
          ...base,
          issueType: "Retailer Unmatched",
          issueVariant: "retailer",
          actionStatus: "Needs Mapping",
          actionVariant: "mapping",
        });
      } else {
        rows.push({
          ...base,
          issueType: "Matched",
          issueVariant: "matched",
          actionStatus: "Matched",
          actionVariant: "success",
        });
      }
      continue;
    }

    let issueType = "Unmatched";
    let issueVariant = "other";
    let actionStatus = "Needs Mapping";
    let actionVariant = "mapping";

    if (status === "SKU_UNMATCHED") {
      issueType = "Product Unmatched";
      issueVariant = "sku";
    } else if (status === "BRAND_UNMATCHED") {
      issueType = "Brand Unmatched";
      issueVariant = "brand";
      actionStatus = "New Brand Needed";
    } else if (status === "RETAILER_UNMATCHED") {
      issueType = "Retailer Unmatched";
      issueVariant = "retailer";
    } else if (status === "MISSING_PRODUCT" || status === "BRAND_MATCHED") {
      issueType =
        status === "BRAND_MATCHED" ? "Product Unmatched" : "Missing / Invalid";
      issueVariant = status === "BRAND_MATCHED" ? "sku" : "missing";
      actionStatus =
        status === "BRAND_MATCHED" ? "New Product Needed" : "Needs Review";
      actionVariant = status === "BRAND_MATCHED" ? "mapping" : "info";
    } else {
      issueType = "Product Unmatched";
      issueVariant = "sku";
      actionStatus = "New Product Needed";
    }

    rows.push({
      ...base,
      issueType,
      issueVariant,
      actionStatus,
      actionVariant,
    });
  }

  const issues = rows.filter((r) => r.issueVariant !== "matched");
  const matchedRows = rows.filter((r) => r.issueVariant === "matched");

  const counts = {
    total: issues.length,
    matched: matchedRows.length,
    records: rows.length,
    skus: issues.filter((i) => i.issueVariant === "sku").length,
    brands: issues.filter((i) => i.issueVariant === "brand").length,
    retailers: issues.filter((i) => i.issueVariant === "retailer").length,
    missing: issues.filter((i) => i.issueVariant === "missing").length,
    other: issues.filter((i) => i.issueVariant === "other").length,
  };

  const totalRows = stagingRows.length;
  const matchedPct = totalRows
    ? ((matched / totalRows) * 100).toFixed(1)
    : "0.0";
  const issuesPct = totalRows
    ? ((issues.length / totalRows) * 100).toFixed(1)
    : "0.0";

  return {
    /** All staging rows (matched + unmatched) for the reconciliation table */
    issues: rows,
    counts,
    metrics: {
      total_records: totalRows,
      matched,
      matched_label: `${matched} (${matchedPct}%)`,
      issues: issues.length,
      issues_label: `${issues.length} (${issuesPct}%)`,
      outcome: runMeta.outcome || null,
    },
    stats: [
      {
        id: "total",
        label: "Total Issues",
        value: String(counts.total),
        icon: "warning",
        tone: "warning",
      },
      {
        id: "skus",
        label: "Unmatched Products",
        value: String(counts.skus),
        icon: "package",
        tone: "pending",
      },
      {
        id: "brands",
        label: "Unmatched Brands",
        value: String(counts.brands),
        icon: "layers",
        tone: "info",
      },
      {
        id: "retailers",
        label: "Unmatched Retailers",
        value: String(counts.retailers),
        icon: "store",
        tone: "review",
      },
      {
        id: "missing",
        label: "Missing / Invalid",
        value: String(counts.missing),
        icon: "database",
        tone: "muted",
      },
    ],
    tabs: [
      { id: "all", label: "All Records", count: counts.records },
      { id: "issues", label: "Open Issues", count: counts.total },
      { id: "matched", label: "Matched Products", count: counts.matched },
      { id: "skus", label: "Unmatched Products", count: counts.skus },
      { id: "brands", label: "Unmatched Brands", count: counts.brands },
      { id: "retailers", label: "Unmatched Retailers", count: counts.retailers },
      { id: "missing", label: "Missing / Invalid Data", count: counts.missing },
    ],
  };
}
