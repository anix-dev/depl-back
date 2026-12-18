import { createHash } from "node:crypto";
import {
  revalidateImportRowAtCommit,
  DISPOSITION,
} from "../productCatalogBulkImport.js";
import { persistImportSheetRow, loadColumnFlags, sanitizeImportRaw } from "../referenceCatalogApi.js";
import { loadCatalogImportSchema } from "../catalogImportSchema.js";

const err = (code, message) => Object.assign(new Error(message), { status: code });

async function tx(pool, fn) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}

function buildRequestDigest(body, previewRevision, rowIds) {
  return createHash("sha256")
    .update(JSON.stringify({ body, previewRevision, rowIds }))
    .digest("hex");
}

export async function publishImportSelection(pool, importId, body, auth) {
  const idempotencyKey = String(body?.idempotencyKey || body?.idempotency_key || "").trim();
  if (!idempotencyKey) throw err(422, "idempotencyKey is required");

  const previewRevision = Number(body?.previewRevision ?? body?.preview_revision);
  const rec = (
    await pool.query(
      `SELECT * FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`,
      [importId],
    )
  ).rows[0];
  if (!rec) throw err(404, "Import not found");

  const allowedStatuses = new Set(["PENDING_REVIEW", "READY_FOR_REVIEW"]);
  if (!allowedStatuses.has(rec.status)) {
    if (rec.status === "COMPLETED" || rec.status === "PARTIAL_SUCCESS") {
      throw err(409, "Import already published");
    }
    throw err(409, `Import not ready (status ${rec.status})`);
  }

  if (previewRevision && Number(rec.preview_revision) !== previewRevision) {
    throw err(409, "Preview revision stale; refresh and approve again");
  }

  const digest = buildRequestDigest(body, rec.preview_revision, body?.rowNumbers || body?.rowIds);
  const auditTable = await pool.query(`SELECT to_regclass('public.product_catalog_publish_audit') t`);
  if (auditTable.rows[0]?.t) {
    const prior = (
      await pool.query(
        `SELECT outcome, detail FROM public.product_catalog_publish_audit
         WHERE import_id=$1 AND idempotency_key=$2`,
        [importId, idempotencyKey],
      )
    ).rows[0];
    if (prior) {
      if (prior.detail?.request_digest && prior.detail.request_digest !== digest) {
        throw err(409, "Idempotency key reused with different payload");
      }
      return prior.detail?.result || { importId, replay: true, outcome: prior.outcome };
    }
  }

  const preview = rec.preview_payload?.rows || [];
  const rowNumbers = Array.isArray(body?.rowNumbers)
    ? body.rowNumbers.map(Number).filter(Number.isFinite)
    : null;
  const selected = preview.filter((r) => {
    if (rowNumbers && !rowNumbers.includes(r.rowNumber)) return false;
    if (r.disposition === DISPOSITION.ERROR || r.disposition === DISPOSITION.DUPLICATE_FILE) {
      return false;
    }
  if (r.disposition === DISPOSITION.UNCHANGED) return false;
    return r.selected !== false;
  });

  if (!selected.length) throw err(422, "No eligible rows selected");

  const flags = await loadColumnFlags(pool);
  const schema = await loadCatalogImportSchema(pool);
  const fileHeaders = new Set(rec.preview_payload?.headers || []);

  const result = await tx(pool, async (c) => {
    await c.query(
      `UPDATE public.product_catalog_imports SET status='PUBLISHING', updated_by=$2, updated_at=NOW() WHERE id=$1`,
      [importId, auth.userId],
    );

    let imported = 0;
    let skipped = 0;
    const failures = [];

    for (const item of selected) {
      const rev = await revalidateImportRowAtCommit(
        pool,
        item,
        auth,
        flags,
        schema,
        fileHeaders,
      );
      if (!rev.ok) {
        failures.push({ row: item.rowNumber, reason: rev.reason });
        throw err(422, `Row ${item.rowNumber}: ${rev.reason}`);
      }
      if (rev.skip) {
        skipped++;
        continue;
      }
      await persistImportSheetRow(c, sanitizeImportRaw(item.raw), auth, flags, {
        existingProductId: rev.existingProductId || item.existingProductId || null,
        importId,
        schema,
        fileHeaders,
      });
      imported++;
    }

    await c.query(
      `UPDATE public.product_catalog_imports SET
         imported_rows=$2, failed_rows=0, status='COMPLETED',
         preview_summary=$3::jsonb, updated_by=$4, updated_at=NOW(), stage='COMPLETED'
       WHERE id=$1`,
      [
        importId,
        imported,
        JSON.stringify({
          ...(rec.preview_summary || {}),
          committed: imported,
          skipped,
          failures,
        }),
        auth.userId,
      ],
    );

    if (auditTable.rows[0]?.t) {
      await c.query(
        `INSERT INTO public.product_catalog_publish_audit(
           import_id, idempotency_key, request_digest, preview_revision, actor_id, outcome, detail
         ) VALUES ($1,$2,$3,$4,$5,'COMPLETED',$6::jsonb)`,
        [
          importId,
          idempotencyKey,
          digest,
          rec.preview_revision || 1,
          auth.userId,
          JSON.stringify({ request_digest: digest, result: { imported, skipped, failures } }),
        ],
      );
    }

    return { importId, imported, skipped, failed: 0, failures, status: "COMPLETED" };
  });

  return result;
}