/** Deterministic mock AI for tests and PRODUCT_IMPORT_AI_ENABLED=false paths. */

export async function mockColumnMapping(payload) {
  return {
    schema_version: "1",
    mapping: (payload.headers || []).map((h, i) => ({
      source_column_index: i,
      target_field: payload.suggested?.[i]?.target_field ?? null,
      decision: payload.suggested?.[i]?.decision ?? "ignore",
      reason: "mock",
      evidence: [{ source_ref: `col:${i}`, value: String(h) }],
      review_required: false,
    })),
    unresolved_columns: [],
    warnings: [],
  };
}

export async function mockRowReview(payload) {
  return {
    schema_version: "1",
    rows: (payload.rows || []).map((r) => ({
      row_id: r.row_id,
      findings: [],
      candidate_matches: [],
      assessment: "no_issue",
    })),
  };
}

export async function mockSupervisorReview(payload) {
  return {
    schema_version: "1",
    rows: (payload.rows || []).map((r) => ({
      row_id: r.row_id,
      independent_assessment: "no_issue",
      independent_findings: [],
      independent_candidate_id: null,
      review_reason: null,
      evidence: [],
    })),
  };
}