/**
 * Catalog import pipeline: ingest → parse → map → normalize → classify → AI → preview.
 */
import { randomUUID } from "node:crypto";
import { PutObjectCommand } from "@aws-sdk/client-s3";
import {
  catalogBucket,
  s3Client,
  loadColumnFlags,
  resolveBrandForImport,
  sanitizeImportRaw,
} from "../referenceCatalogApi.js";
import { loadCatalogImportSchema, partitionImportRow, validateImportRow, classifyImportFileDuplicate, rememberImportFileBrandSku, importOptionalText } from "../catalogImportSchema.js";
import { assertBrandScope, isPlatformAdmin } from "../../lib/productCatalogAuth.js";
import {
  parseWorkbookToMatrix,
  profileSignature,
  validateUploadFile,
} from "./safeParse.js";
import {
  inferHeaderMapping,
  applyHeaderMapping,
  mappingRequiresReview,
  mandatoryMappingSatisfied,
} from "./fieldRegistry.js";
import {
  compareWithCanonicalRules,
  loadProductsForBrandSku,
  hasApprovedDepletionMovements,
  rowKey,
  DISPOSITION,
  classificationToApi,
} from "./classificationEngine.js";
import { runAiTask } from "../ai/importAiRunner.js";
import { hasStagingTables, persistImportRows } from "./stagingStore.js";
import { buildProductCompareSnapshot } from "../catalogImportSchema.js";

const err = (code, message) => Object.assign(new Error(message), { status: code });
const normalize = (s) => String(s ?? "").trim();

async function one(pool, sql, params = []) {
  const r = await pool.query(sql, params);
  return r.rows[0];
}

function summaryFromRows(rows) {
  return {
    total: rows.length,
    new: rows.filter((r) => r.disposition === DISPOSITION.NEW).length,
    update: rows.filter((r) => r.disposition === DISPOSITION.UPDATE).length,
    unchanged: rows.filter((r) => r.disposition === DISPOSITION.UNCHANGED).length,
    duplicateInFile: rows.filter((r) => r.disposition === DISPOSITION.DUPLICATE_FILE).length,
    errors: rows.filter((r) => r.disposition === DISPOSITION.ERROR).length,
    readyToApply: rows.filter((r) => r.selected).length,
  };
}

async function classifyRow(pool, row, rowNumber, auth, flags, seenInFile, schema, fileHeaders, ctx) {
  let { brandCode, product } = partitionImportRow(row, schema);
  const skuCode = normalize(product.sku_code);
  const key = rowKey(brandCode, skuCode);
  const messages = [];
  let disposition = DISPOSITION.NEW;
  let brandId = null;
  let existingProductId = null;
  let changes = [];
  let reviewState = "NOT_REQUIRED";
  let verificationState = "NOT_REQUIRED";
  let reasonCode = null;

  const shapeErrors = validateImportRow(row, schema, fileHeaders);
  messages.push(...shapeErrors);

  if (!shapeErrors.length) {
    const dup = classifyImportFileDuplicate(key, row, schema, seenInFile, rowNumber);
    if (dup) {
      disposition = dup.disposition;
      reasonCode = disposition === DISPOSITION.DUPLICATE_FILE ? "DUPLICATE_IN_FILE" : "CONFLICTING_FILE_ROWS";
      messages.push(dup.message);
    } else {
      const brandContextId = ctx.selectedBrandId;
      if (!brandCode && brandContextId && ctx.brandCodeFromContext) {
        brandCode = ctx.brandCodeFromContext;
        row = { ...row, brand_code: brandCode };
      }
      const resolved = await resolveBrandForImport(pool, brandCode, auth, flags, {
        autoCreate: false,
        brandNameHint: importOptionalText(product.name),
      });
      if (!resolved.id) {
        disposition = DISPOSITION.ERROR;
        reasonCode = "UNKNOWN_BRAND";
        messages.push(`Unknown brand_code`);
      } else {
        brandId = resolved.id;
        try {
          assertBrandScope(auth, brandId);
        } catch {
          disposition = DISPOSITION.ERROR;
          reasonCode = "BRAND_OUT_OF_SCOPE";
          messages.push("Brand not in your scope");
        }
        if (disposition !== DISPOSITION.ERROR) {
          rememberImportFileBrandSku(seenInFile, key, row, schema, rowNumber);
        }
      }
    }
  } else {
    disposition = DISPOSITION.ERROR;
    reasonCode = "VALIDATION_ERROR";
  }

  if (
    disposition !== DISPOSITION.DUPLICATE_FILE &&
    disposition !== DISPOSITION.ERROR &&
    brandId
  ) {
    const matches = await loadProductsForBrandSku(pool, brandId, skuCode);
    if (matches.length > 1) {
      disposition = DISPOSITION.ERROR;
      reasonCode = "DUPLICATE_DB_KEY";
      messages.push("Multiple catalog products match this brand + SKU; master cleanup required");
    } else if (matches.length === 1) {
      const existing = matches[0];
      existingProductId = Number(existing.id);
      const dbSnap = buildProductCompareSnapshot(
        Object.fromEntries(schema.productColumns.map((c) => [c.name, existing[c.name]])),
        schema,
      );
      const fileSnap = buildProductCompareSnapshot(product, schema);
      changes = compareWithCanonicalRules(schema, dbSnap, fileSnap, fileHeaders);
      if (!changes.length) {
        disposition = DISPOSITION.UNCHANGED;
      } else {
        disposition = DISPOSITION.UPDATE;
        const sensitive = changes.some((c) => c.sensitive);
        if (sensitive && (await hasApprovedDepletionMovements(pool, existingProductId))) {
          reviewState = "PENDING";
          verificationState = "PENDING";
          messages.push("Sensitive pack/size change requires review (depletion history exists)");
        }
      }
    }
  }

  const sanitized = sanitizeImportRaw({ ...row });
  return {
    rowNumber,
    sourceRowId: `row-${rowNumber}`,
    disposition,
    dispositionApi: classificationToApi(disposition),
    selected: disposition === DISPOSITION.NEW || disposition === DISPOSITION.UPDATE,
    brand_code: brandCode,
    sku_code: skuCode,
    name: normalize(product.name),
    brandId,
    existingProductId,
    changes,
    messages,
    raw: sanitized,
    groupKey: key,
    reasonCode,
    reviewState,
    verificationState,
  };
}

export async function processCatalogImport(pool, file, auth, options = {}) {
  validateUploadFile(file);
  const schema = await loadCatalogImportSchema(pool);
  const parsed = parseWorkbookToMatrix(file.buffer, file.originalname, {
    sheetName: options.sheetName,
  });

  let headerMapping = inferHeaderMapping(
    parsed.headers,
    [...schema.productColumnNames, schema.brandKey],
  );
  let novelAiMapping = false;

  if (mappingRequiresReview(headerMapping)) {
    const aiMap = await runAiTask("COLUMN_MAPPING", {
      headers: parsed.headers,
      sampleRows: parsed.dataRows.slice(0, 15),
      suggested: headerMapping,
    });
    if (aiMap.ok && Array.isArray(aiMap.validatedOutput?.mapping)) {
      novelAiMapping = true;
      headerMapping = parsed.headers.map((h, i) => {
        const hit = aiMap.validatedOutput.mapping.find((m) => m.source_column_index === i);
        if (!hit) return headerMapping[i];
        return {
          source_column_index: i,
          source_header: h,
          target_field: hit.target_field,
          decision: hit.decision || (hit.target_field ? "map" : "ignore"),
          reason: hit.reason || "AI suggestion",
          review_required: hit.review_required !== false,
        };
      });
    }
  }

  const needsMappingReview =
    novelAiMapping || !mandatoryMappingSatisfied(headerMapping, schema);

  const mappedObjects = applyHeaderMapping(parsed.dataRows, headerMapping);
  const fileHeaders = new Set(
    headerMapping.filter((m) => m.decision === "map").map((m) => m.target_field),
  );

  const flags = await loadColumnFlags(pool);
  const seenInFile = new Map();
  let brandCodeFromContext = "";
  if (options.selectedBrandId) {
    const b = await one(
      pool,
      `SELECT brand_code FROM public.brands WHERE id=$1 AND deleted_at IS NULL`,
      [options.selectedBrandId],
    );
    brandCodeFromContext = b?.brand_code || "";
  }

  const ctx = {
    selectedBrandId: options.selectedBrandId || null,
    brandCodeFromContext,
  };

  const classified = [];
  for (let i = 0; i < mappedObjects.length; i++) {
    classified.push(
      await classifyRow(
        pool,
        mappedObjects[i],
        i + 2,
        auth,
        flags,
        seenInFile,
        schema,
        fileHeaders,
        ctx,
      ),
    );
  }

  let aiCoverage = { primary: 0, supervisor: 0, disagreements: 0 };
  const { loadProductImportAiConfig } = await import("../ai/importAiConfig.js");
  const cfgEnabled = loadProductImportAiConfig().enabled;
  if (cfgEnabled && !needsMappingReview) {
    const batch = classified
      .filter((r) => r.disposition === DISPOSITION.NEW || r.disposition === DISPOSITION.UPDATE)
      .slice(0, 25);
    const primary = await runAiTask("ANOMALY_REVIEW", {
      rows: batch.map((r) => ({
        row_id: r.sourceRowId,
        cells: r.raw,
        classification: r.disposition,
        changes: r.changes,
      })),
    });
    const supervisor = await runAiTask("SUPERVISOR_REVIEW", {
      rows: batch.map((r) => ({
        row_id: r.sourceRowId,
        cells: r.raw,
        classification: r.disposition,
      })),
    });
    aiCoverage.primary = batch.length;
    aiCoverage.supervisor = batch.length;

    if (primary.ok && supervisor.ok) {
      const supMap = new Map(
        (supervisor.validatedOutput?.rows || []).map((x) => [x.row_id, x]),
      );
      for (const r of classified) {
        const sup = supMap.get(r.sourceRowId);
        if (!sup) continue;
        const primaryRow = (primary.validatedOutput?.rows || []).find(
          (x) => x.row_id === r.sourceRowId,
        );
        const disagree =
          primaryRow?.assessment === "review_required" &&
          sup.independent_assessment === "review_required";
        if (disagree) {
          r.verificationState = "DISAGREEMENT";
          r.reviewState = "PENDING";
          aiCoverage.disagreements++;
        } else if (primaryRow?.assessment === "review_required") {
          r.verificationState = "VERIFIED";
          r.aiFlags = primaryRow.findings || [];
        }
      }
    } else {
      for (const r of batch) {
        r.verificationState = "UNAVAILABLE";
      }
    }
  }

  const summary = summaryFromRows(classified);
  const bucket = catalogBucket();
  if (!bucket) throw err(503, "S3 bucket not configured");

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
    }),
  );

  const signature = profileSignature(parsed.sheetName, parsed.headers);
  const status = needsMappingReview ? "MAPPING_REVIEW" : "READY_FOR_REVIEW";
  const previewPayload = {
    version: 3,
    headers: [...fileHeaders],
    headerMapping,
    sheetName: parsed.sheetName,
    sheetNames: parsed.sheetNames || [parsed.sheetName],
    rows: classified,
  };

  const staging = await hasStagingTables(pool);

  const importRec = await one(
    pool,
    `INSERT INTO public.product_catalog_imports(
       original_filename,s3_bucket,s3_object_key,sha256,status,brand_id,
       preview_payload,preview_summary,created_by,updated_by
     ) VALUES ($1,$2,$3,$4,'PENDING_REVIEW',$6,$7::jsonb,$8::jsonb,$5,$5)
     RETURNING id, created_at`,
    [
      file.originalname,
      bucket,
      key,
      parsed.contentSha256,
      auth.userId,
      isPlatformAdmin(auth) ? null : auth.brandId,
      JSON.stringify(previewPayload),
      JSON.stringify(summary),
    ],
  );

  if (staging) {
    try {
      await pool.query(
        `UPDATE public.product_catalog_imports SET
           stage=$2, preview_revision=1, source_profile_signature=$3,
           selected_sheet_name=$4, header_mapping=$5::jsonb,
           mapping_review_required=$6, ai_coverage=$7::jsonb,
           selected_brand_id=$8
         WHERE id=$1`,
        [
          importRec.id,
          needsMappingReview ? "MAPPING_REVIEW" : "READY_FOR_REVIEW",
          signature,
          parsed.sheetName,
          JSON.stringify(headerMapping),
          needsMappingReview,
          JSON.stringify(aiCoverage),
          options.selectedBrandId || null,
        ],
      );
      await persistImportRows(pool, importRec.id, classified);
    } catch (e) {
      if (e?.code !== "42703") throw e;
    }
  }

  importRec.preview_revision = 1;

  return {
    importId: Number(importRec.id),
    filename: file.originalname,
    createdAt: importRec.created_at,
    headers: [...fileHeaders],
    headerMapping,
    sheetNames: parsed.sheetNames || [parsed.sheetName],
    mappingReviewRequired: needsMappingReview,
    previewRevision: importRec.preview_revision || 1,
    aiCoverage,
    stage: needsMappingReview ? "MAPPING_REVIEW" : "READY_FOR_REVIEW",
    summary,
    rows: classified.map((r) => ({
      ...r,
      disposition: r.dispositionApi || classificationToApi(r.disposition),
    })),
  };
}

export async function approveImportMapping(pool, importId, body, auth) {
  const rec = await one(
    pool,
    `SELECT * FROM public.product_catalog_imports WHERE id=$1 AND deleted_at IS NULL`,
    [importId],
  );
  if (!rec) throw err(404, "Import not found");
  const expectedRev = Number(body?.previewRevision ?? body?.preview_revision ?? rec.preview_revision);
  if (Number(rec.preview_revision) !== expectedRev) throw err(409, "Stale preview revision");

  const mapping = body?.headerMapping || body?.mapping;
  if (!Array.isArray(mapping) || !mapping.length) throw err(422, "headerMapping required");

  const preview = rec.preview_payload || {};
  const file = {
    buffer: null,
    originalname: rec.original_filename,
  };
  void file;

  const schema = await loadCatalogImportSchema(pool);
  if (!mandatoryMappingSatisfied(mapping, schema)) {
    throw err(422, "Mapping missing mandatory fields");
  }

  await pool.query(
    `UPDATE public.product_catalog_imports SET
       header_mapping=$2::jsonb, mapping_version=mapping_version+1, mapping_review_required=false,
       preview_revision=preview_revision+1, stage='READY_FOR_REVIEW', updated_by=$3, updated_at=NOW()
     WHERE id=$1`,
    [importId, JSON.stringify(mapping), auth.userId],
  );

  return { importId, mappingApproved: true, previewRevision: expectedRev + 1 };
}