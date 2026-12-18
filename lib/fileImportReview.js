/**
 * Map parser staging rows → Review Import UI records + summary.
 */

function num(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function text(value) {
  const s = String(value ?? "").trim();
  return s || null;
}

export function mapStagingMatch(row) {
  const status = String(row.match_status || "")
    .trim()
    .toUpperCase();
  const hasSku = row.sku_id != null;
  const hasRetailer = row.retailer_id != null;

  if (status === "MATCHED" || (hasSku && hasRetailer)) {
    return { matchStatus: "Matched", matchVariant: "success" };
  }
  if (status === "BRAND_MATCHED") {
    return { matchStatus: "Product Unmatched", matchVariant: "sku" };
  }
  if (status === "BRAND_UNMATCHED" || status.includes("BRAND")) {
    return { matchStatus: "Brand Unmatched", matchVariant: "brand" };
  }
  if (status.includes("RETAILER") || (!hasRetailer && hasSku)) {
    return { matchStatus: "Retailer Unmatched", matchVariant: "retailer" };
  }
  if (status.includes("SKU") || status === "MISSING_PRODUCT" || !hasSku) {
    return { matchStatus: "SKU Unmatched", matchVariant: "sku" };
  }
  return { matchStatus: "Unmatched", matchVariant: "warning" };
}

export function mapStagingRowToReviewRecord(row, index) {
  const match = mapStagingMatch(row);
  const unit = String(row.unit || row.original_unit || "").toUpperCase();
  const qty = num(row.quantity) ?? num(row.original_quantity) ?? 0;
  const bottles =
    num(row.normalized_bottles) ??
    (unit.includes("BOTTLE") ? qty : null);
  const cases =
    unit.includes("CASE") || unit === "CASES"
      ? qty
      : num(row.normalized_9l_cases);

  const product =
    text(row.product_text) ||
    [text(row.brand_text), text(row.size_text)].filter(Boolean).join(" ") ||
    "—";

  return {
    id: Number(row.id) || index + 1,
    staging_row_id: row.id != null ? Number(row.id) : null,
    source_row_number: row.source_row_number != null ? Number(row.source_row_number) : null,
    retailer: text(row.retailer_text) || text(row.retailer_code) || "—",
    sku: text(row.sku_text) || "—",
    product,
    brand: text(row.brand_text),
    sub_brand: text(row.sub_brand_text),
    /** Catalog (DB) match — distinct from file text above */
    matched_brand: text(row.matched_brand_name || row.db_brand_name),
    matched_product: text(row.matched_product_name || row.db_product_name),
    matched_sku_code: text(row.matched_sku_code || row.db_sku_code),
    premise: text(row.premise_type),
    invoice: text(row.invoice_number),
    transaction_date: text(row.transaction_date_text),
    include_in_depletion_total: text(row.include_in_depletion_total),
    is_sample: Boolean(row.is_sample),
    report_type: text(row.report_type),
    cases: cases != null ? Number(cases) : 0,
    bottles: bottles != null ? Number(bottles) : 0,
    unit: text(row.unit) || text(row.original_unit),
    match_status_raw: row.match_status || null,
    matchStatus: match.matchStatus,
    matchVariant: match.matchVariant,
    sku_id: row.sku_id != null ? Number(row.sku_id) : null,
    retailer_id: row.retailer_id != null ? Number(row.retailer_id) : null,
    brand_id: row.brand_id != null ? Number(row.brand_id) : null,
  };
}

/** Layout / template used to parse this file (from file_import_runs). */
export function mapRunLayoutTemplate(run) {
  if (!run) return null;
  const code = text(run.layout_code);
  const hasLayout =
    run.layout_id != null ||
    code ||
    run.rule_snapshot != null ||
    run.layout_evidence != null;
  if (!hasLayout) return null;

  let ruleSnapshot = run.rule_snapshot;
  if (typeof ruleSnapshot === "string") {
    try {
      ruleSnapshot = JSON.parse(ruleSnapshot);
    } catch {
      /* keep string */
    }
  }
  let layoutEvidence = run.layout_evidence;
  if (typeof layoutEvidence === "string") {
    try {
      layoutEvidence = JSON.parse(layoutEvidence);
    } catch {
      /* keep string */
    }
  }

  return {
    layout_id: run.layout_id != null ? Number(run.layout_id) : null,
    layout_code: code,
    layout_version:
      run.layout_version != null ? Number(run.layout_version) : null,
    layout_status: text(run.layout_status),
    layout_confidence:
      run.layout_confidence != null ? Number(run.layout_confidence) : null,
    model_used: text(run.model_used),
    template_reused: Boolean(run.template_reused),
    report_type: text(run.report_type),
    layout_evidence: layoutEvidence ?? null,
    rule_snapshot: ruleSnapshot ?? null,
  };
}

export function buildReviewSummaryFromRecords(records, run) {
  const total = records.length;
  const matched = records.filter((r) => r.matchStatus === "Matched").length;
  const issues = total - matched;
  const skuUnmatched = records.filter((r) => r.matchVariant === "sku").length;
  const retailerUnmatched = records.filter(
    (r) => r.matchVariant === "retailer",
  ).length;
  const otherIssues = issues - skuUnmatched - retailerUnmatched;
  const uniqueSkus = new Set(
    records
      .map((r) => (r.sku && r.sku !== "—" ? r.sku : r.product))
      .filter(Boolean),
  ).size;
  const uniqueRetailers = new Set(
    records.map((r) => r.retailer).filter((r) => r && r !== "—"),
  ).size;

  const pct = (n) => (total ? `${((n / total) * 100).toFixed(1)}%` : "0%");

  return {
    stats: {
      total,
      matched,
      issues,
      matched_label: total ? `${matched} (${pct(matched)})` : "0",
      issues_label: total ? `${issues} (${pct(issues)})` : "0",
      unique_skus: uniqueSkus,
      retailers: uniqueRetailers,
      source_rows: run?.source_rows != null ? Number(run.source_rows) : null,
      data_rows: run?.data_rows != null ? Number(run.data_rows) : null,
      staging_rows: run?.staging_rows != null ? Number(run.staging_rows) : null,
      excluded_rows:
        run?.excluded_rows != null ? Number(run.excluded_rows) : null,
      outcome: run?.outcome || null,
    },
    tabs: {
      processed: total,
      issues,
      skus: skuUnmatched,
    },
    summary: {
      processed: {
        label: "Records Processed",
        status: total ? "Completed" : "No data rows",
        tone: total ? "success" : "warning",
      },
      matched: {
        label: "Successfully Matched",
        status: matched === total && total > 0 ? "Completed" : `${matched} of ${total}`,
        tone: matched === total && total > 0 ? "success" : "warning",
      },
      issues: {
        label: "With Issues",
        status: issues ? "Needs Attention" : "None",
        tone: issues ? "warning" : "success",
      },
    },
    issue_breakdown: [
      { id: "sku", label: "SKU Unmatched", count: skuUnmatched },
      { id: "retailer", label: "Retailer Unmatched", count: retailerUnmatched },
      {
        id: "missing",
        label: "Missing / Invalid",
        count: Math.max(0, otherIssues),
      },
    ],
  };
}
