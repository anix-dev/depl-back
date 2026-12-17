/**
 * Bulk product catalog import: parse Excel/CSV → validate & classify → review → commit.
 */
import { createHash, randomUUID } from "node:crypto";
import { parse as parseCSV } from "csv-parse/sync";
import * as XLSX from "xlsx";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import {
  TEMPLATE_HEADERS,
  persistImportSheetRow,
  loadColumnFlags,
  resolveBrandForImport,
  sanitizeImportRaw,
  tx,
  catalogBucket,
  s3Client,
} from "./referenceCatalogApi.js";
import {
  assertBrandScope,
  isPlatformAdmin,
} from "../lib/productCatalogAuth.js";

const err = (code, message) =>
  Object.assign(new Error(message), { status: code });
const normalize = (s) => String(s ?? "").trim();
const MAX_ROWS = 5000;
const DISPOSITION = {
  NEW: "NEW",
  UPDATE: "UPDATE",
  UNCHANGED: "UNCHANGED",
  DUPLICATE_FILE: "DUPLICATE_FILE",
  ERROR: "ERROR",
};

export function parseImportBuffer(buffer, originalname) {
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
    const headers = matrix[0].map((h) => normalize(h).toLowerCase());
    const missing = TEMPLATE_HEADERS.filter((h) => !headers.includes(h));
    if (missing.length) {
      throw err(
        422,
        `Missing required columns: ${missing.join(", ")}. Download the latest template.`,
      );
    }
    const rows = [];
    for (let i = 1; i < matrix.length; i++) {
      const line = matrix[i];
      if (!line || line.every((c) => normalize(c) === "")) continue;
      const obj = {};
      for (const h of TEMPLATE_HEADERS) {
        const idx = headers.indexOf(h);
        obj[h] = idx >= 0 ? line[idx] : "";
      }
      rows.push(obj);
    }
    return rows;
  }
  if (lower.endsWith(".csv")) {
    try {
      return parseCSV(buffer, {
        columns: (header) =>
          header.map((h) => normalize(h).toLowerCase()),
        skip_empty_lines: true,
        bom: true,
        relax_column_count: false,
      });
    } catch (e) {
      throw err(422, `Invalid CSV: ${e.message}`);
    }
  }
  throw err(422, "Upload .xlsx or .csv (same columns as template)");
}

function rowKey(brandCode, skuCode) {
  return `${normalize(brandCode).toLowerCase()}|${normalize(skuCode).toLowerCase()}`;
}

function validateRowShape(row) {
  const messages = [];
  const brandCode = normalize(row.brand_code);
  const skuCode = normalize(row.sku_code);
  const name = normalize(row.name);
  if (!brandCode) messages.push("brand_code is required");
  if (!skuCode) messages.push("sku_code is required");
  if (!name) messages.push("name is required");

  const size = row.size_value === "" || row.size_value == null ? null : Number(row.size_value);
  const unit = normalize(row.size_unit || "").toUpperCase() || null;
  const pack =
    row.units_per_case === "" || row.units_per_case == null
      ? null
      : Number(row.units_per_case);
  if (!size || size <= 0) messages.push("size_value must be a positive number");
  if (!pack || pack <= 0 || !Number.isInteger(pack)) {
    messages.push("units_per_case must be a positive integer");
  }
  if (!unit || !["ML", "L", "OZ", "CL"].includes(unit)) {
    messages.push("size_unit must be ML, L, OZ, or CL");
  }
  const status = normalize(row.status || "ACTIVE").toUpperCase() || "ACTIVE";
  if (!["ACTIVE", "INACTIVE"].includes(status)) {
    messages.push("status must be ACTIVE or INACTIVE");
  }
  return messages;
}

function snapshotFromDb(p) {
  if (!p) return null;
  return {
    name: normalize(p.name),
    description: normalize(p.description),
    size_value: p.size_value != null ? String(p.size_value) : "",
    size_unit: normalize(p.size_unit).toUpperCase(),
    units_per_case: p.units_per_case != null ? String(p.units_per_case) : "",
    upc_code: normalize(p.upc_code),
    scc_code: normalize(p.scc_code),
    inventory_label: normalize(p.inventory_label),
    status: normalize(p.status || "ACTIVE").toUpperCase(),
    product_line: normalize(p.product_line_name),
  };
}

function snapshotFromRow(row) {
  return {
    name: normalize(row.name),
    description: normalize(row.description),
    size_value: normalize(row.size_value),
    size_unit: normalize(row.size_unit || "").toUpperCase(),
    units_per_case: normalize(row.units_per_case),
    upc_code: normalize(row.upc_code),
    scc_code: normalize(row.scc_code),
    inventory_label: normalize(row.inventory_label || "Trackable Inventory"),
    status: normalize(row.status || "ACTIVE").toUpperCase(),
    product_line: normalize(row.product_line),
  };
}

function snapshotsEqual(a, b) {
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function classifyImportRows(pool, rows, auth, flags) {
  const seenInFile = new Map();
  const out = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNumber = i + 2;
    const messages = validateRowShape(row);
    const brandCode = normalize(row.brand_code);
    const skuCode = normalize(row.sku_code);
    const key = rowKey(brandCode, skuCode);

    let disposition = DISPOSITION.NEW;
    let existingProductId = null;
    let brandId = null;

    if (messages.length === 0) {
      if (seenInFile.has(key)) {
        disposition = DISPOSITION.DUPLICATE_FILE;
        messages.push(
          `Duplicate of row ${seenInFile.get(key)} (same brand_code + sku_code)`,
        );
      } else {
        seenInFile.set(key, rowNumber);
        const resolved = await resolveBrandForImport(
          pool,
          brandCode,
          auth,
          flags,
          { brandNameHint: normalize(row.product_line) || normalize(row.name) },
        );
        if (!resolved.id) {
          disposition = DISPOSITION.ERROR;
          messages.push(
            "Unknown brand_code (no matching brands.brand_code/brand_name in Depletions)",
          );
        } else {
          brandId = resolved.id;
          if (resolved.created) {
            messages.push(`Brand auto-created for code ${brandCode}`);
          }
          try {
            assertBrandScope(auth, brandId);
          } catch {
            disposition = DISPOSITION.ERROR;
            messages.push("Brand not in your scope");
          }
        }
      }
    } else {
      disposition = DISPOSITION.ERROR;
    }

    if (
      disposition !== DISPOSITION.DUPLICATE_FILE &&
      disposition !== DISPOSITION.ERROR &&
      messages.length === 0 &&
      brandId
    ) {
      const existing = await pool.query(
        `
        SELECT p.id, p.name, p.description, p.size_value, p.size_unit, p.units_per_case,
               p.upc_code, p.scc_code, p.inventory_label, p.status, pl.name AS product_line_name
        FROM public.products p
        JOIN public.brands b ON b.id = p.brand_id
        LEFT JOIN public.product_lines pl ON pl.id = p.product_line_id AND pl.deleted_at IS NULL
        WHERE p.deleted_at IS NULL
          AND b.id = $1
          AND lower(p.sku_code) = lower($2)
        LIMIT 1
        `,
        [brandId, skuCode],
      );
      if (existing.rows[0]) {
        existingProductId = Number(existing.rows[0].id);
        const dbSnap = snapshotFromDb(existing.rows[0]);
        const fileSnap = snapshotFromRow(row);
        disposition = snapshotsEqual(dbSnap, fileSnap)
          ? DISPOSITION.UNCHANGED
          : DISPOSITION.UPDATE;
      }
    }

    out.push({
      rowNumber,
      disposition,
      selected: disposition === DISPOSITION.NEW || disposition === DISPOSITION.UPDATE,
      brand_code: brandCode,
      sku_code: skuCode,
      name: normalize(row.name),
      product_line: normalize(row.product_line),
      size_value: normalize(row.size_value),
      size_unit: normalize(row.size_unit),
      units_per_case: normalize(row.units_per_case),
      status: normalize(row.status || "ACTIVE").toUpperCase(),
      existingProductId,
      messages,
      raw: sanitizeImportRaw(
        TEMPLATE_HEADERS.reduce((acc, h) => {
          acc[h] = row[h] ?? "";
          return acc;
        }, {}),
      ),
    });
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

export function buildTemplateXlsx() {
  const ws = XLSX.utils.aoa_to_sheet([
    TEMPLATE_HEADERS,
    [
      "DEMO",
      "CM-BLN-750",
      "Blanco",
      "750ml blanco",
      "Blanco",
      "750",
      "ML",
      "6",
      "",
      "",
      "Trackable Inventory",
      "ACTIVE",
      "",
      "",
      "",
      "",
    ],
  ]);
  ws["!cols"] = TEMPLATE_HEADERS.map(() => ({ wch: 18 }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Products");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

export function rowsToXlsxBuffer(rows) {
  const ws = XLSX.utils.aoa_to_sheet([
    TEMPLATE_HEADERS,
    ...rows.map((row) => TEMPLATE_HEADERS.map((h) => row[h] ?? "")),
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

  const rows = parseImportBuffer(file.buffer, file.originalname);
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
  );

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
    version: 1,
    headers: TEMPLATE_HEADERS,
    rows: classified,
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
    summary,
    rows: classified,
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
  let skipped = preview.length - toApply.length;
  const failures = [];

  for (const item of toApply) {
    try {
      await tx(pool, async (c) => {
        await persistImportSheetRow(c, sanitizeImportRaw(item.raw), auth, flags, {
          existingProductId: item.existingProductId || null,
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