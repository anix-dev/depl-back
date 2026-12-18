export async function hasStagingTables(pool) {
  const r = await pool.query(
    `SELECT to_regclass('public.product_catalog_import_rows') AS t`,
  );
  return Boolean(r.rows[0]?.t);
}

export async function persistImportRows(pool, importId, rows) {
  if (!rows.length) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const row of rows) {
      await client.query(
        `INSERT INTO public.product_catalog_import_rows(
           import_id, source_row_id, sheet_name, physical_row_number, raw_cells, mapped_row,
           normalized_row, group_key, matched_product_id, row_classification, classification_reason_code,
           classification_messages, field_changes, review_state, verification_state, selected_for_publish
         ) VALUES (
           $1,$2,$3,$4,$5::jsonb,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16
         )
         ON CONFLICT (import_id, source_row_id) DO UPDATE SET
           mapped_row=EXCLUDED.mapped_row,
           normalized_row=EXCLUDED.normalized_row,
           row_classification=EXCLUDED.row_classification,
           classification_reason_code=EXCLUDED.classification_reason_code,
           classification_messages=EXCLUDED.classification_messages,
           field_changes=EXCLUDED.field_changes,
           review_state=EXCLUDED.review_state,
           verification_state=EXCLUDED.verification_state,
           updated_at=NOW(),
           row_revision=product_catalog_import_rows.row_revision+1`,
        [
          importId,
          row.sourceRowId,
          row.sheetName || null,
          row.rowNumber,
          JSON.stringify(row.raw || {}),
          JSON.stringify(row.mapped || row.raw || {}),
          JSON.stringify(row.normalized || row.raw || {}),
          row.groupKey || null,
          row.existingProductId || null,
          row.disposition,
          row.reasonCode || null,
          JSON.stringify(row.messages || []),
          JSON.stringify(row.changes || []),
          row.reviewState || "NOT_REQUIRED",
          row.verificationState || "NOT_REQUIRED",
          Boolean(row.selected),
        ],
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export async function loadImportRowsPage(pool, importId, { limit = 100, offset = 0, classification } = {}) {
  const params = [importId, limit, offset];
  let filter = "";
  if (classification) {
    filter = ` AND row_classification=$4`;
    params.push(classification === "DUPLICATE_IN_FILE" ? "DUPLICATE_FILE" : classification);
  }
  const { rows } = await pool.query(
    `SELECT * FROM public.product_catalog_import_rows
     WHERE import_id=$1 ${filter}
     ORDER BY physical_row_number
     LIMIT $2 OFFSET $3`,
    params,
  );
  return rows;
}