/**
 * Bulk product catalog import: parse Excel/CSV → validate & classify → review → commit.
 */
import { createHash, randomUUID } from "node:crypto";
import { parse as parseCSV } from "csv-parse/sync";
import * as XLSX from "xlsx";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import {
  persistImportSheetRow,
  loadColumnFlags,
  resolveBrandForImport,
  sanitizeImportRaw,
  tx,
  catalogBucket,
  s3Client,
} from "./referenceCatalogApi.js";
import {
  IMPORT_BRAND_KEY,
  assertCatalogImportFileHeaders,
  loadCatalogImportSchema,
  partitionImportRow,
  validateImportRow,
  buildProductCompareSnapshot,
  compareSnapshots,
  snapshotsEqual,
  fileContentFingerprint,
  classifyImportFileDuplicate,
  rememberImportFileBrandSku,
  importOptionalText,
} from "./catalogImportSchema.js";
import {
  assertBrandScope,
  isPlatformAdmin,
} from "../lib/productCatalogAuth.js";
import {
  compareWithCanonicalRules,
  loadProductsForBrandSku,
} from "./import/classificationEngine.js";

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const normalize = (s) => String(s ?? "").trim();
const MAX_ROWS = 5000;
export const DISPOSITION = {
  NEW: "NEW",
  UPDATE: "UPDATE",
  UNCHANGED: "UNCHANGED",
  DUPLICATE_FILE: "DUPLICATE_FILE",
  ERROR: "ERROR",
};

export function parseImportBuffer(buffer, originalname, { schema } = {}) {
  const lower = String(originalname || "").toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
    const wb = XLSX.read(buffer, { type: "buffer", cellDates: false });
    const sheetName = wb.SheetNames[0];
    if (!sheetName) throw err(422, "Excel file has no worksheets");
    const sheet = wb.Sheets[sheetName];
    const matrix = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      defval: "",
      raw: false,
    });
    if (!matrix.length) throw err(422, "Excel worksheet is empty");
    const headers = matrix[0]
      .map((h) => normalize(h).toLowerCase())
      .filter(Boolean);
    assertRequiredImportHeaders(headers, schema);
    const rows = [];
    for (let i = 1; i < matrix.length; i++) {
      const line = matrix[i];
      if (!line || line.every((c) => normalize(c) === "")) continue;
      const obj = {};
      for (let c = 0; c < headers.length; c++) {
        obj[headers[c]] = line[c] ?? "";
      }
      rows.push(obj);
    }
    return { rows, headers: new Set(headers) };
  }
  if (lower.endsWith(".csv")) {
    try {
      const parsed = parseCSV(buffer, {
        columns: (header) => header.map((h) => normalize(h).toLowerCase()),
        skip_empty_lines: true,
        bom: true,
        relax_column_count: false,
      });
      const headers = parsed.length
        ? new Set(Object.keys(parsed[0]))
        : new Set();
      assertRequiredImportHeaders([...headers], schema);
      return { rows: parsed, headers };
    } catch (e) {
      throw err(422, `Invalid CSV: ${e.message}`);
    }
  }
  throw err(422, "Upload .xlsx or .csv");
}

function assertRequiredImportHeaders(headerList, schema) {
  try {
    assertCatalogImportFileHeaders(headerList, schema);
  } catch (e) {
    throw err(e.status || 422, e.message);
  }
}

function rowKey(brandCode, skuCode) {
  return `${normalize(brandCode).toLowerCase()}|${normalize(skuCode).toLowerCase()}`;
}

function snapshotFromImportRow(row, schema, fileHeaders) {
  const { product, extra } = partitionImportRow(row, schema);
  const snap = buildProductCompareSnapshot(product, schema);
  snap._extra = {};
  for (const [k, v] of Object.entries(extra)) {
    if (!fileHeaders.has(k)) continue;
    snap._extra[k] = importOptionalText(v);
  }
  return snap;
}

function snapshotFromDbRow(dbRow, schema, fileHeaders) {
  const product = {};
  for (const col of schema.productColumns) {
    product[col.name] = dbRow[col.name];
  }
  const snap = buildProductCompareSnapshot(product, schema);
  snap._extra = {};
  const label = dbRow.__line_label;
  if (label) {
    for (const k of fileHeaders) {
      if (k === "product_line" || k === schema.productLineResolver?.labelColumn) {
        snap._extra[k] = normalize(label);
      }
    }
  }
  return snap;
}

function diffRowSnapshots(schema, dbSnap, fileSnap, fileHeaders) {
  const changes = compareSnapshots(schema, dbSnap, fileSnap, fileHeaders);
  const fromExtra = dbSnap._extra || {};
  const toExtra = fileSnap._extra || {};
  for (const k of fileHeaders) {
    if (schema.productColumnNames.has(k) || k === schema.brandKey) continue;
    if (schema.mappingColumnNames.has(k)) continue;
    const from = fromExtra[k] ?? "";
    const to = toExtra[k] ?? "";
    if (from !== to) {
      changes.push({
        field: k,
        label: k.replace(/_/g, " "),
        from: from || "—",
        to: to || "—",
      });
    }
  }
  return changes;
}

async function loadExistingProductForBrandSku(pool, brandId, skuCode, schema) {
  const pl = schema.productLineResolver;
  let lineSql = "NULL::text AS __line_label";
  let joinSql = "";
  if (pl?.refTable && pl.labelColumn) {
    lineSql = `pl_ref.${pl.labelColumn} AS __line_label`;
    joinSql = `LEFT JOIN public.${pl.refTable} pl_ref ON pl_ref.id = p.product_line_id AND pl_ref.deleted_at IS NULL`;
  }
  const { rows } = await pool.query(
    `
    SELECT p.*
    , ${lineSql}
    FROM public.products p
    ${joinSql}
    WHERE p.deleted_at IS NULL
      AND p.brand_id = $1
      AND lower(p.sku_code) = lower($2)
    LIMIT 1
    `,
    [brandId, skuCode],
  );
  return rows[0] || null;
}

async function classifySingleImportRow(
  pool,
  row,
  rowNumber,
  auth,
  flags,
  seenInFile,
  schema,
  fileHeaders,
  { autoCreateBrand = false } = {},
) {
  const { brandCode, product } = partitionImportRow(row, schema);
  const skuCode = normalize(product.sku_code);
  const key = rowKey(brandCode, skuCode);
  const infoMessages = [];
  let disposition = DISPOSITION.NEW;
  let existingProductId = null;
  let brandId = null;
  let changes = [];

  const shapeErrors = validateImportRow(row, schema, fileHeaders);
  const messages = [...shapeErrors];

  if (messages.length === 0) {
    const dup = classifyImportFileDuplicate(key, row, schema, seenInFile, rowNumber);
    if (dup) {
      disposition = dup.disposition;
      messages.push(dup.message);
    } else {
      const hint =
        importOptionalText(row.product_line) ||
        importOptionalText(product.name);
      const resolved = await resolveBrandForImport(pool, brandCode, auth, flags, {
        autoCreate: autoCreateBrand,
        brandNameHint: hint,
      });
      if (!resolved.id) {
        disposition = DISPOSITION.ERROR;
        messages.push(
          `Unknown ${schema.brandKey} (no matching brands.${schema.brandKey}/brand_name)`,
        );
      } else {
        brandId = resolved.id;
        if (resolved.created) {
          infoMessages.push(`Brand auto-created for code ${brandCode}`);
        }
        try {
          assertBrandScope(auth, brandId);
        } catch {
          disposition = DISPOSITION.ERROR;
          messages.push("Brand not in your scope");
        }
        if (disposition !== DISPOSITION.ERROR) {
          rememberImportFileBrandSku(seenInFile, key, row, schema, rowNumber);
        }
      }
    }
  } else {
    disposition = DISPOSITION.ERROR;
  }

  if (
    disposition !== DISPOSITION.DUPLICATE_FILE &&
    disposition !== DISPOSITION.ERROR &&
    brandId
  ) {
    const matches = await loadProductsForBrandSku(pool, brandId, skuCode);
    if (matches.length > 1) {
      disposition = DISPOSITION.ERROR;
      messages.push("Multiple catalog products match this brand + SKU");
    } else if (matches.length === 1) {
      const existing = matches[0];
      existingProductId = Number(existing.id);
      const dbSnap = snapshotFromDbRow(existing, schema, fileHeaders);
      const fileSnap = snapshotFromImportRow(row, schema, fileHeaders);
      changes = compareWithCanonicalRules(schema, dbSnap, fileSnap, fileHeaders);
      if (!changes.length) {
        disposition = DISPOSITION.UNCHANGED;
      } else {
        disposition = DISPOSITION.UPDATE;
        const extra = diffRowSnapshots(schema, dbSnap, fileSnap, fileHeaders);
        for (const e of extra) {
          if (!changes.some((c) => c.field === e.field)) changes.push(e);
        }
      }
    }
  }

  const sanitizedRaw = sanitizeImportRaw({ ...row });

  return {
    rowNumber,
    disposition,
    selected:
      disposition === DISPOSITION.NEW || disposition === DISPOSITION.UPDATE,
    brand_code: brandCode,
    sku_code: skuCode,
    name: normalize(product.name),
    brandId,
    existingProductId,
    changes,
    messages: [...messages, ...infoMessages],
    raw: sanitizedRaw,
  };
}

/** Re-run validation/classification at commit (brand scope, DB drift, unchanged skip). */
export async function revalidateImportRowAtCommit(
  pool,
  previewItem,
  auth,
  flags,
  schema,
  fileHeaders,
) {
  const row = previewItem.raw || {};
  const classified = await classifySingleImportRow(
    pool,
    row,
    previewItem.rowNumber,
    auth,
    flags,
    new Map(),
    schema,
    fileHeaders,
    { autoCreateBrand: false },
  );

  if (classified.disposition === DISPOSITION.ERROR) {
    return {
      ok: false,
      reason: classified.messages.join("; ") || "Validation failed",
    };
  }
  if (classified.disposition === DISPOSITION.DUPLICATE_FILE) {
    return { ok: false, reason: classified.messages.join("; ") || "Duplicate in file" };
  }
  if (classified.disposition === DISPOSITION.UNCHANGED) {
    return { ok: true, skip: true, disposition: classified.disposition };
  }
  if (
    previewItem.disposition === DISPOSITION.NEW &&
    classified.disposition === DISPOSITION.UNCHANGED
  ) {
    return { ok: true, skip: true, disposition: DISPOSITION.UNCHANGED };
  }
  if (
    previewItem.disposition === DISPOSITION.UPDATE &&
    classified.disposition === DISPOSITION.UNCHANGED
  ) {
    return { ok: true, skip: true, disposition: DISPOSITION.UNCHANGED };
  }
  if (classified.disposition === DISPOSITION.NEW && classified.existingProductId) {
    if (classified.changes?.length) {
      classified.disposition = DISPOSITION.UPDATE;
    } else {
      return { ok: true, skip: true, disposition: DISPOSITION.UNCHANGED };
    }
  }

  return {
    ok: true,
    skip: false,
    disposition: classified.disposition,
    existingProductId: classified.existingProductId,
    changes: classified.changes,
  };
}

export async function classifyImportRows(pool, rows, auth, flags, schema, fileHeaders) {
  const seenInFile = new Map();
  const out = [];

  for (let i = 0; i < rows.length; i++) {
    out.push(
      await classifySingleImportRow(
        pool,
        rows[i],
        i + 2,
        auth,
        flags,
        seenInFile,
        schema,
        fileHeaders,
      ),
    );
  }

  const summary = {
    total: out.length,
    new: out.filter((r) => r.disposition === DISPOSITION.NEW).length,
    update: out.filter((r) => r.disposition === DISPOSITION.UPDATE).length,
    unchanged: out.filter((r) => r.disposition === DISPOSITION.UNCHANGED).length,
    duplicateInFile: out.filter((r) => r.disposition === DISPOSITION.DUPLICATE_FILE)
      .length,
    errors: out.filter((r) => r.disposition === DISPOSITION.ERROR).length,
    readyToApply: out.filter((r) => r.selected).length,
  };

  return { rows: out, summary };
}

export async function buildTemplateXlsx(pool) {
  const schema = await loadCatalogImportSchema(pool);
  const headers = schema.templateHeaders;
  const demo = Object.fromEntries(headers.map((h) => [h, ""]));
  demo[IMPORT_BRAND_KEY] = "DEMO";
  if (headers.includes("sku_code")) demo.sku_code = "CM-BLN-750";
  if (headers.includes("name")) demo.name = "Blanco";
  if (headers.includes("size_value")) demo.size_value = "750";
  if (headers.includes("size_unit")) demo.size_unit = "ML";
  if (headers.includes("units_per_case")) demo.units_per_case = "6";
  if (headers.includes("status")) demo.status = "ACTIVE";
  const ws = XLSX.utils.aoa_to_sheet([
    headers,
    headers.map((h) => demo[h] ?? ""),
  ]);
  ws["!cols"] = headers.map(() => ({ wch: 18 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Products");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

export async function rowsToXlsxBuffer(pool, rows) {
  const schema = await loadCatalogImportSchema(pool);
  const headers =
    rows.length > 0
      ? [
          ...new Set([
            ...schema.templateHeaders,
            ...Object.keys(rows[0]),
          ]),
        ]
      : schema.templateHeaders;
  const ws = XLSX.utils.aoa_to_sheet([
    headers,
    ...rows.map((row) => headers.map((h) => row[h] ?? "")),
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Products");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

async function one(client, sql, params = []) {
  const r = await client.query(sql, params);
  return r.rows[0];
}

export async function previewProductsImport(pool, file, auth) {
  const bucket = catalogBucket();
  if (!bucket) throw err(503, "S3_BUCKET not configured");

  const schema = await loadCatalogImportSchema(pool);
  const parsed = parseImportBuffer(file.buffer, file.originalname, { schema });
  const rows = parsed.rows;
  const fileHeaders = parsed.headers;
  if (rows.length > MAX_ROWS) {
    throw err(422, `Maximum ${MAX_ROWS} data rows per import`);
  }
  if (!rows.length) throw err(422, "No data rows found");

  const flags = await loadColumnFlags(pool);
  const { rows: classified, summary } = await classifyImportRows(
    pool,
    rows,
    auth,
    flags,
    schema,
    fileHeaders,
  );

  const { enrichPreviewWithAi } = await import("./import/previewAiMatch.js");
  const { rows: previewRows, aiSummary } = await enrichPreviewWithAi(pool, classified);

  const key = `product-catalog/year=${new Date().getUTCFullYear()}/month=${String(new Date().getUTCMonth() + 1).padStart(2, "0")}/${randomUUID()}-${normalize(file.originalname).replace(/[^\w.-]+/g, "_")}`;
  const contentType = file.originalname.toLowerCase().endsWith(".csv")
    ? "text/csv"
    : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  await s3Client().send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: file.buffer,
      ContentType: contentType,
      ServerSideEncryption: "AES256",
      Metadata: { "upload-source": "product-catalog-preview" },
    }),
  );

  const sha = createHash("sha256").update(file.buffer).digest("hex");
  const previewPayload = {
    version: 2,
    headers: [...fileHeaders],
    schemaVersion: schema.templateHeaders,
    aiSummary,
    rows: previewRows,
  };

  let importRec;
  try {
    importRec = await one(
      pool,
      `INSERT INTO public.product_catalog_imports(
         original_filename,s3_bucket,s3_object_key,sha256,status,brand_id,
         preview_payload,preview_summary,created_by,updated_by
       ) VALUES ($1,$2,$3,$4,'PENDING_REVIEW',$6,$7::jsonb,$8::jsonb,$5,$5)
       RETURNING id,created_at`,
      [
        file.originalname,
        bucket,
        key,
        sha,
        auth.userId,
        isPlatformAdmin(auth) ? null : auth.brandId,
        JSON.stringify(previewPayload),
        JSON.stringify(summary),
      ],
    );
  } catch (e) {
    if (e?.code === "42703" || e?.code === "23514") {
      throw err(
        503,
        "Import preview requires migration sql/005_product_catalog_import_preview.sql",
      );
    }
    throw e;
  }

  return {
    importId: Number(importRec.id),
    filename: file.originalname,
    createdAt: importRec.created_at,
    headers: [...fileHeaders],
    summary,
    aiSummary,
    rows: previewRows,
  };
}

export async function commitProductsImport(pool, importId, body, auth) {
  const includeNew = body?.includeNew !== false;
  const includeUpdates = body?.includeUpdates !== false;
  const includeUnchanged = body?.includeUnchanged === true;
  const rowNumbers = Array.isArray(body?.rowNumbers)
    ? body.rowNumbers.map((n) => Number(n)).filter((n) => Number.isFinite(n))
    : null;

  const rec = await one(
    pool,
    `SELECT * FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`,
    [importId],
  );
  if (!rec) throw err(404, "Import session not found");
  if (rec.status !== "PENDING_REVIEW") {
    throw err(409, "Import already submitted or cancelled");
  }
  if (!isPlatformAdmin(auth) && rec.brand_id != null && Number(rec.brand_id) !== Number(auth.brandId)) {
    throw err(403, "Import not in your brand scope");
  }

  const preview = rec.preview_payload?.rows || [];
  if (!preview.length) throw err(422, "Preview data missing; upload again");

  const flags = await loadColumnFlags(pool);
  const schema = await loadCatalogImportSchema(pool);
  const fileHeaders = new Set(
    rec.preview_payload?.headers ||
      classifiedHeadersFromRows(preview) ||
      schema.templateHeaders,
  );

  const toApply = preview.filter((r) => {
    if (rowNumbers && !rowNumbers.includes(r.rowNumber)) return false;
    if (r.disposition === DISPOSITION.ERROR || r.disposition === DISPOSITION.DUPLICATE_FILE) {
      return false;
    }
    if (r.disposition === DISPOSITION.NEW) return includeNew && (r.selected !== false);
    if (r.disposition === DISPOSITION.UPDATE) return includeUpdates && (r.selected !== false);
    if (r.disposition === DISPOSITION.UNCHANGED) {
      return includeUnchanged && (r.selected !== false);
    }
    return false;
  });

  await pool.query(
    `UPDATE public.product_catalog_imports SET status='PROCESSING',updated_by=$2,updated_at=NOW() WHERE id=$1`,
    [importId, auth.userId],
  );

  let imported = 0;
  let failed = 0;
  let skipped = preview.length - toApply.length; // adjusted below when rows skip at revalidation
  const failures = [];

  for (const item of toApply) {
    try {
      const rev = await revalidateImportRowAtCommit(
        pool,
        item,
        auth,
        flags,
        schema,
        fileHeaders,
      );
      if (!rev.ok) {
        failed++;
        if (failures.length < 100) {
          failures.push({ row: item.rowNumber, reason: rev.reason });
        }
        continue;
      }
      if (rev.skip) {
        skipped++;
        continue;
      }
      await tx(pool, async (c) => {
        await persistImportSheetRow(c, sanitizeImportRaw(item.raw), auth, flags, {
          existingProductId: rev.existingProductId || item.existingProductId || null,
          importId,
          schema,
          fileHeaders,
        });
      });
      imported++;
    } catch (e) {
      failed++;
      if (failures.length < 100) {
        failures.push({ row: item.rowNumber, reason: e.message });
      }
    }
  }

  const status = failed
    ? imported
      ? "PARTIAL_SUCCESS"
      : "FAILED"
    : "COMPLETED";

  await pool.query(
    `UPDATE public.product_catalog_imports SET
       imported_rows=$2,failed_rows=$3,status=$4,error_details=$5::jsonb,
       preview_summary=$6::jsonb,updated_by=$7,updated_at=NOW()
     WHERE id=$1`,
    [
      importId,
      imported,
      failed,
      status,
      JSON.stringify(failures),
      JSON.stringify({
        ...(rec.preview_summary || {}),
        committed: imported,
        failed,
        skipped,
      }),
      auth.userId,
    ],
  );

  return {
    importId,
    imported,
    failed,
    skipped,
    failures,
    status,
  };
}

function classifiedHeadersFromRows(previewRows) {
  const keys = new Set();
  for (const r of previewRows) {
    for (const k of Object.keys(r.raw || {})) keys.add(k);
  }
  return keys.size ? [...keys] : null;
}

export async function cancelProductsImport(pool, importId, auth) {
  const rec = await one(
    pool,
    `SELECT id, status, brand_id FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`,
    [importId],
  );
  if (!rec) throw err(404, "Import session not found");
  if (rec.status !== "PENDING_REVIEW") throw err(409, "Import cannot be cancelled");
  if (!isPlatformAdmin(auth) && rec.brand_id != null && Number(rec.brand_id) !== Number(auth.brandId)) {
    throw err(403, "Import not in your brand scope");
  }
  await pool.query(
    `UPDATE public.product_catalog_imports SET status='CANCELLED',updated_by=$2,updated_at=NOW() WHERE id=$1`,
    [importId, auth.userId],
  );
  return { importId, cancelled: true };
}