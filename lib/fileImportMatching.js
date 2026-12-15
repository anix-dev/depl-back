/**
 * Match staging rows to catalog:
 *   Brand  → brands.id  (product_lines.supplier_id also points here)
 *   Product/SKU → products.id (sellable SKU; UI often calls this "product")
 *   Alias  → distributor_product_mappings (distributor + optional state)
 *
 * Retailers table is not present yet — retailer text is flagged unmatched only.
 */

import { detectedReportTypeForDb } from "./reportTypes.js";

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
    return { runId: null, updated: 0, rows: [], brands_linked: 0 };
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
    brands_linked: brandsLinked,
    import_status: importStatus,
  };
}

export function buildReconciliationPayload(stagingRows, runMeta = {}) {
  const issues = [];
  let matched = 0;

  for (const row of stagingRows) {
    const status = String(row.match_status || "UNMATCHED").toUpperCase();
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
