/**
 * Match staging rows to catalog:
 *   Brand  → brands.id  (product_lines.supplier_id also points here)
 *   Product/SKU → products.id (sellable SKU; UI often calls this "product")
 *   Alias  → distributor_product_mappings (distributor + optional state)
 *
 * Retailers table is not present yet — retailer text is flagged unmatched only.
 */

import { detectedReportTypeForDb } from "./reportTypes.js";
import { resolveSupplierId } from "../products-skus/brandMeta.js";

function norm(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function extractMl(sizeText) {
  const m = String(sizeText || "").match(/(\d+(?:\.\d+)?)\s*ml/i);
  return m ? Number(m[1]) : null;
}

export async function loadCatalog(pool, { distributorId, stateId } = {}) {
  const brandsRes = await pool.query(
    `
    SELECT id, brand_name, brand_code
    FROM brands
    WHERE deleted_at IS NULL
    `,
  );
  const productsRes = await pool.query(
    `
    SELECT
      p.id,
      p.name,
      p.scribebase_id,
      p.alpha_id,
      p.size,
      p.units_per_case,
      p.product_line_id,
      pl.name AS product_line_name,
      pl.alpha_id AS product_line_code,
      pl.supplier_id AS brand_id,
      b.brand_name
    FROM products p
    LEFT JOIN product_lines pl ON pl.id = p.product_line_id
    LEFT JOIN brands b ON b.id = pl.supplier_id AND b.deleted_at IS NULL
    WHERE p.deleted_at IS NULL
    `,
  );

  let aliases = [];
  if (distributorId) {
    const aliasRes = await pool.query(
      `
      SELECT
        dpm.product_id,
        dpm.distributor_id,
        dpm.state_id,
        dpm.source_sku_code,
        dpm.source_label,
        p.product_line_id,
        pl.supplier_id AS brand_id
      FROM distributor_product_mappings dpm
      INNER JOIN products p ON p.id = dpm.product_id AND p.deleted_at IS NULL
      LEFT JOIN product_lines pl ON pl.id = p.product_line_id
      WHERE dpm.deleted_at IS NULL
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
  const productKey = norm(row.product_text);
  const sizeMl = extractMl(row.size_text);
  const distId = row.distributor_id != null ? Number(row.distributor_id) : null;

  for (const a of catalog.aliases) {
    const code = norm(a.source_sku_code);
    const label = norm(a.source_label);
    if (skuKey && code && skuKey === code) {
      return {
        skuId: Number(a.product_id),
        brandId: a.brand_id != null ? Number(a.brand_id) : null,
        via: "distributor_alias_sku",
      };
    }
    if (productKey && label && (productKey === label || productKey.includes(label))) {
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
    const candidates = catalog.products.filter((p) => {
      const line = norm(p.product_line_name);
      const pname = norm(p.name);
      const brand = norm(p.brand_name);
      return (
        (line && (productKey.includes(line) || line.includes(productKey))) ||
        (pname && productKey.includes(pname)) ||
        (brand && productKey.includes(brand) && line && productKey.includes(line.split(" ")[0]))
      );
    });
    if (candidates.length === 1) {
      const p = candidates[0];
      return {
        skuId: Number(p.id),
        brandId: p.brand_id != null ? Number(p.brand_id) : null,
        via: "product_name",
      };
    }
    if (candidates.length > 1 && sizeMl != null) {
      const bySize = candidates.filter(
        (p) => Number(p.size) === sizeMl || String(p.size) === String(sizeMl),
      );
      if (bySize.length === 1) {
        const p = bySize[0];
        return {
          skuId: Number(p.id),
          brandId: p.brand_id != null ? Number(p.brand_id) : null,
          via: "product_name_size",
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
  const productHit = matchProduct(row, catalog);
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
  if (!productId || !distributorId || !stateId || !sourceSkuCode) return null;

  const existing = await pool.query(
    `
    SELECT id
    FROM distributor_product_mappings
    WHERE deleted_at IS NULL
      AND distributor_id = $1::bigint
      AND state_id = $2::bigint
      AND LOWER(BTRIM(source_sku_code)) = LOWER(BTRIM($3))
    LIMIT 1
    `,
    [distributorId, stateId, sourceSkuCode],
  );

  if (existing.rows[0]) {
    await pool.query(
      `
      UPDATE distributor_product_mappings
      SET product_id = $2::bigint,
          source_label = $3,
          updated_at = now(),
          deleted_at = NULL
      WHERE id = $1::bigint
      `,
      [existing.rows[0].id, productId, sourceLabel || null],
    );
    return Number(existing.rows[0].id);
  }

  const byProduct = await pool.query(
    `
    SELECT id
    FROM distributor_product_mappings
    WHERE deleted_at IS NULL
      AND product_id = $1::bigint
      AND distributor_id = $2::bigint
      AND state_id = $3::bigint
    LIMIT 1
    `,
    [productId, distributorId, stateId],
  );
  if (byProduct.rows[0]) {
    await pool.query(
      `
      UPDATE distributor_product_mappings
      SET source_sku_code = $2,
          source_label = $3,
          updated_at = now()
      WHERE id = $1::bigint
      `,
      [byProduct.rows[0].id, sourceSkuCode, sourceLabel || null],
    );
    return Number(byProduct.rows[0].id);
  }

  const inserted = await pool.query(
    `
    INSERT INTO distributor_product_mappings (
      product_id, distributor_id, state_id, source_sku_code, source_label,
      created_at, updated_at
    )
    VALUES ($1::bigint, $2::bigint, $3::bigint, $4, $5, now(), now())
    RETURNING id
    `,
    [productId, distributorId, stateId, sourceSkuCode, sourceLabel || null],
  );
  return Number(inserted.rows[0].id);
}

async function ensureProductLineForBrand(pool, brandId, productName) {
  const supplierId = await resolveSupplierId(pool, brandId);
  const existing = await pool.query(
    `
    SELECT id
    FROM product_lines
    WHERE supplier_id = $1::bigint
      AND LOWER(BTRIM(name)) = LOWER(BTRIM($2))
    ORDER BY id ASC
    LIMIT 1
    `,
    [supplierId, productName],
  );
  if (existing.rows[0]) return Number(existing.rows[0].id);

  const codeBase = norm(productName).replace(/\s+/g, "-").slice(0, 40) || "product";
  const alphaId = `${codeBase}-${supplierId}`.slice(0, 64);
  const inserted = await pool.query(
    `
    INSERT INTO product_lines (
      supplier_id, name, alpha_id, status, created_at, updated_at
    )
    VALUES ($1::bigint, $2, $3, 'Active', now(), now())
    RETURNING id
    `,
    [supplierId, productName, alphaId],
  );
  return Number(inserted.rows[0].id);
}

async function createCatalogProductFromStaging(pool, stagingRow, brandId) {
  const productName =
    String(stagingRow.product_text || "").trim() ||
    [stagingRow.brand_text, stagingRow.size_text].filter(Boolean).join(" ").trim() ||
    `Import product ${stagingRow.id}`;
  const productLineId = await ensureProductLineForBrand(pool, brandId, productName);
  const sizeMl = extractMl(stagingRow.size_text);
  const skuCode =
    String(stagingRow.sku_text || "").trim() ||
    `IMP-${stagingRow.file_import_id}-${stagingRow.id}`;

  const dup = await pool.query(
    `
    SELECT id FROM products
    WHERE deleted_at IS NULL
      AND LOWER(BTRIM(scribebase_id)) = LOWER(BTRIM($1))
    LIMIT 1
    `,
    [skuCode],
  );
  if (dup.rows[0]) return Number(dup.rows[0].id);

  const inserted = await pool.query(
    `
    INSERT INTO products (
      product_line_id, name, scribebase_id, size, size_units,
      units_per_case, created_at, updated_at
    )
    VALUES (
      $1::bigint, $2, $3, $4, 'ml',
      $5, now(), now()
    )
    RETURNING id
    `,
    [
      productLineId,
      productName,
      skuCode,
      sizeMl != null ? String(sizeMl) : null,
      stagingRow.bottles_per_case != null ? Number(stagingRow.bottles_per_case) : null,
    ],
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
    const productRes = await pool.query(
      `
      SELECT
        p.id,
        pl.supplier_id AS brand_id
      FROM products p
      LEFT JOIN product_lines pl ON pl.id = p.product_line_id
      WHERE p.id = $1::bigint AND p.deleted_at IS NULL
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

  if (act !== "exclude" && nextSkuId && staging.distributor_id && staging.state_id) {
    const sourceSkuCode =
      String(staging.sku_text || "").trim() ||
      String(staging.product_text || "").trim() ||
      `staging-${staging.id}`;
    const sourceLabel = String(staging.product_text || "").trim() || null;
    await upsertDistributorAlias(pool, {
      productId: nextSkuId,
      distributorId: Number(staging.distributor_id),
      stateId: Number(staging.state_id),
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

export async function rematchImportStaging(pool, importId, { persist = true } = {}) {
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

  const rows = [];
  for (const row of stagingRes.rows) {
    const locked = stagingResolution(row.extra);
    if (locked) {
      rows.push({
        ...row,
        retailer_unmatched: Boolean(
          String(row.retailer_text || row.retailer_code || "").trim(),
        ),
        match_via: locked,
      });
      continue;
    }

    const matched = classifyMatch(row, catalog);
    const next = {
      ...row,
      brand_id: matched.brand_id,
      sku_id: matched.sku_id,
      retailer_id: matched.retailer_id,
      match_status: matched.match_status,
      retailer_unmatched: matched.retailer_unmatched,
      match_via: matched.match_via,
    };
    rows.push(next);

    if (persist) {
      await pool.query(
        `
        UPDATE file_import_staging_rows
        SET brand_id = $2::bigint,
            sku_id = $3::bigint,
            retailer_id = $4::bigint,
            match_status = $5
        WHERE id = $1::bigint
        `,
        [
          row.id,
          matched.brand_id,
          matched.sku_id,
          matched.retailer_id,
          matched.match_status,
        ],
      );
    }
  }

  let brandsLinked = 0;
  let importStatus = null;
  if (persist) {
    brandsLinked = await upsertParserBrands(pool, importId, rows);
    importStatus = await syncImportStatusFromRun(pool, importId, run);
  }

  return {
    runId: Number(runId),
    updated: rows.length,
    rows,
    catalog,
    catalog_products: catalogProductsForUi(catalog),
    brands_linked: brandsLinked,
    import_status: importStatus,
  };
}

export function buildReconciliationPayload(stagingRows, runMeta = {}) {
  const issues = [];
  let matched = 0;

  for (const row of stagingRows) {
    const status = String(row.match_status || "UNMATCHED").toUpperCase();
    if (status === "EXCLUDED") continue;

    const product =
      String(row.product_text || "").trim() ||
      [row.brand_text, row.size_text].filter(Boolean).join(" ") ||
      "—";
    const sourceSku = String(row.sku_text || "").trim() || "—";
    const retailer =
      String(row.retailer_text || row.retailer_code || "").trim() || "—";
    const cases = Number(row.quantity) || 0;
    const brand = String(row.brand_text || "").trim() || "—";

    if (status === "MATCHED") {
      matched += 1;
      if (row.retailer_unmatched || (retailer !== "—" && row.retailer_id == null)) {
        issues.push({
          id: Number(row.id),
          staging_row_id: Number(row.id),
          issueType: "Retailer Unmatched",
          issueVariant: "retailer",
          sourceSku,
          product,
          brand,
          retailer,
          cases,
          actionStatus: "Needs Mapping",
          actionVariant: "mapping",
          brand_id: row.brand_id != null ? Number(row.brand_id) : null,
          sku_id: row.sku_id != null ? Number(row.sku_id) : null,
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
    } else if (status === "RETAILER_UNMATCHED") {
      issueType = "Retailer Unmatched";
      issueVariant = "retailer";
    } else if (status === "MISSING_PRODUCT" || status === "BRAND_MATCHED") {
      issueType =
        status === "BRAND_MATCHED" ? "Product Unmatched" : "Missing / Invalid";
      issueVariant = status === "BRAND_MATCHED" ? "sku" : "missing";
      actionStatus = status === "BRAND_MATCHED" ? "Needs Mapping" : "Needs Review";
      actionVariant = status === "BRAND_MATCHED" ? "mapping" : "info";
    } else {
      issueType = "Product Unmatched";
      issueVariant = "sku";
    }

    issues.push({
      id: Number(row.id),
      staging_row_id: Number(row.id),
      issueType,
      issueVariant,
      sourceSku,
      product,
      brand,
      retailer,
      cases,
      actionStatus,
      actionVariant,
      brand_id: row.brand_id != null ? Number(row.brand_id) : null,
      sku_id: row.sku_id != null ? Number(row.sku_id) : null,
      match_status: status,
    });
  }

  const counts = {
    total: issues.length,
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
    issues,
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
      { id: "all", label: "All Issues", count: counts.total },
      { id: "skus", label: "Unmatched Products", count: counts.skus },
      { id: "brands", label: "Unmatched Brands", count: counts.brands },
      { id: "retailers", label: "Unmatched Retailers", count: counts.retailers },
      { id: "missing", label: "Missing / Invalid Data", count: counts.missing },
    ],
  };
}
