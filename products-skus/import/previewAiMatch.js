/**
 * AI overlay for bulk import preview only.
 * Deterministic classification/disposition is already computed; this adds advisory
 * match candidates and review flags for the UI. Never changes row disposition.
 */
import { runAiTask } from "../ai/importAiRunner.js";
import { loadProductImportAiConfig } from "../ai/importAiConfig.js";

function aiEnabled() {
  const cfg = loadProductImportAiConfig();
  if (cfg.enabled) return true;
  return String(process.env.CATALOG_IMPORT_AI_ENABLED || "false").toLowerCase() === "true";
}

export async function loadNameMatchCandidates(pool, brandId, name, { limit = 5 } = {}) {
  if (!brandId || !String(name || "").trim()) return [];
  const { rows } = await pool.query(
    `
    SELECT id, sku_code, name, size_value, size_unit, units_per_case
    FROM public.products
    WHERE deleted_at IS NULL AND brand_id = $1
      AND name ILIKE '%' || $2 || '%'
    ORDER BY length(name), id
    LIMIT $3
    `,
    [brandId, String(name).trim(), limit],
  );
  return rows.map((r) => ({
    candidate_id: String(r.id),
    sku_code: r.sku_code,
    name: r.name,
    size_value: r.size_value,
    size_unit: r.size_unit,
    units_per_case: r.units_per_case,
  }));
}

function rowPayload(row, candidates) {
  return {
    row_id: `row-${row.rowNumber}`,
    disposition: row.disposition,
    brand_code: row.brand_code,
    sku_code: row.sku_code,
    name: row.name,
    cells: row.raw,
    changes: row.changes,
    candidates,
  };
}

export async function enrichPreviewWithAi(pool, classifiedRows) {
  if (!aiEnabled()) {
    return {
      rows: classifiedRows.map((r) => ({ ...r, aiPreview: null })),
      aiSummary: { enabled: false, rowsReviewed: 0 },
    };
  }

  const forReview = classifiedRows.filter(
    (r) =>
      r.disposition === "NEW" ||
      r.disposition === "UPDATE" ||
      (r.changes && r.changes.length > 0),
  );

  const withCandidates = [];
  for (const row of forReview.slice(0, 50)) {
    const candidates = await loadNameMatchCandidates(pool, row.brandId, row.name);
    withCandidates.push({ row, candidates });
  }

  if (!withCandidates.length) {
    return {
      rows: classifiedRows.map((r) => ({ ...r, aiPreview: null })),
      aiSummary: { enabled: true, rowsReviewed: 0 },
    };
  }

  const primary = await runAiTask("ANOMALY_REVIEW", {
    rows: withCandidates.map(({ row, candidates }) => rowPayload(row, candidates)),
  });

  const supervisor = await runAiTask("SUPERVISOR_REVIEW", {
    rows: withCandidates.map(({ row, candidates }) => rowPayload(row, candidates)),
  });

  const primaryByRow = new Map(
    (primary.validatedOutput?.rows || []).map((x) => [x.row_id, x]),
  );
  const supByRow = new Map(
    (supervisor.validatedOutput?.rows || []).map((x) => [x.row_id, x]),
  );

  const enriched = classifiedRows.map((row) => {
    const rid = `row-${row.rowNumber}`;
    const p = primaryByRow.get(rid);
    const s = supByRow.get(rid);
    if (!p && !s) return { ...row, aiPreview: null };

    const disagree =
      p?.assessment === "review_required" && s?.independent_assessment === "review_required";

    return {
      ...row,
      aiPreview: {
        assessment: p?.assessment || "no_issue",
        findings: p?.findings || [],
        candidateMatches: p?.candidate_matches || [],
        supervisorAssessment: s?.independent_assessment || null,
        supervisorFindings: s?.independent_findings || [],
        disagreement: disagree,
        provider: {
          primary: primary.modelActual,
          supervisor: supervisor.modelActual,
        },
      },
    };
  });

  return {
    rows: enriched,
    aiSummary: {
      enabled: true,
      rowsReviewed: withCandidates.length,
      disagreements: enriched.filter((r) => r.aiPreview?.disagreement).length,
      primaryOk: primary.ok,
      supervisorOk: supervisor.ok,
    },
  };
}