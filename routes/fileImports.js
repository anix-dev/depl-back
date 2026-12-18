import express from "express";
import { randomUUID } from "crypto";
import multer from "multer";
import { getPool } from "../db.js";
import {
  buildDepletionObjectKey,
  buildPublicObjectUrl,
  contentTypeForFileName,
  createDepletionFileViewUrl,
  fileExtensionFromName,
  getDepletionFileFromS3,
  putDepletionFileToS3,
  S3_REGION,
  USE_PUBLIC_ACL,
  validateDepletionUploadFile,
  sanitizeFileName,
} from "../lib/depletionUploadS3.js";
import { parseUploadPreview } from "../lib/fileImportPreview.js";
import {
  buildReviewSummaryFromRecords,
  mapRunLayoutTemplate,
  mapStagingRowToReviewRecord,
} from "../lib/fileImportReview.js";
import {
  buildReconciliationPayload,
  loadImportReconciliation,
  rematchImportStaging,
  resolveStagingIssue,
} from "../lib/fileImportMatching.js";
import {
  invokeParserLambda,
  isParserLambdaConfigured,
} from "../lib/parserLambda.js";
import jwt from "jsonwebtoken";
import { authMiddleware } from "../middleware/authMiddleware.js";
import {
  normalizeReportTypeForDb,
  reportTypeCategoryLabel,
} from "../lib/reportTypes.js";

export const router = express.Router();
const pool = getPool();

const MAX_UPLOAD_BYTES = Math.min(
  50 * 1024 * 1024,
  Math.max(
    1024 * 1024,
    parseInt(process.env.DEPLETION_UPLOAD_MAX_BYTES || String(25 * 1024 * 1024), 10) ||
      25 * 1024 * 1024,
  ),
);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES },
});

function parsePositiveInt(value) {
  if (value == null || value === "") return null;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseBrandIds(raw) {
  if (raw == null || raw === "") return [];
  if (Array.isArray(raw)) {
    return raw.map((v) => parsePositiveInt(v)).filter(Boolean);
  }
  const text = String(raw).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) {
      return parsed.map((v) => parsePositiveInt(v)).filter(Boolean);
    }
  } catch {
  }
  return text
    .split(/[,;\s]+/)
    .map((part) => parsePositiveInt(part))
    .filter(Boolean);
}

function authUserId(req) {
  const decoded = req.user || {};
  return parsePositiveInt(decoded.userId) || parsePositiveInt(decoded.id);
}

/** Multer sometimes omits text fields — also accept query string from the client. */
function pickMultipartField(req, snake, camel) {
  const fromBody = req.body?.[snake] ?? req.body?.[camel];
  if (fromBody != null && String(fromBody).trim() !== "") {
    return String(fromBody).trim();
  }
  const fromQuery = req.query?.[snake] ?? req.query?.[camel];
  if (fromQuery != null && String(fromQuery).trim() !== "") {
    return String(fromQuery).trim();
  }
  return "";
}

async function resolveDistributorStateMapping(pool, distributorId, stateCode) {
  const stateWanted = String(stateCode || "")
    .trim()
    .toUpperCase();
  const res = await pool.query(
    `
    SELECT
      d.id,
      d.distributor_code,
      UPPER(TRIM(s.state_code)) AS state_code
    FROM distributors d
    INNER JOIN state_distributors sd
      ON sd.distributor_id = d.id
     AND sd.deleted_at IS NULL
    INNER JOIN states s
      ON s.id = sd.state_id
     AND s.deleted_at IS NULL
    WHERE d.id = $1::int
      AND d.deleted_at IS NULL
      AND UPPER(TRIM(s.state_code)) = $2
    LIMIT 1
    `,
    [distributorId, stateWanted],
  );
  return res.rows[0] || null;
}

const FILE_IMPORTS_SKIP_AUTH =
  String(process.env.FILE_IMPORTS_SKIP_AUTH || "").trim().toLowerCase() === "true";
const FILE_IMPORTS_TEST_MODE =
  String(process.env.FILE_IMPORTS_TEST_MODE || "").trim().toLowerCase() === "true";
const FILE_IMPORTS_TEST_USER_ID =
  parsePositiveInt(process.env.FILE_IMPORTS_TEST_USER_ID) || 1;
/**
 * When false, list/detail hide real parser progress (legacy stub).
 * Defaults to true when PARSER_LAMBDA_NAME / PARSER_LAMBDA_FUNCTION_NAME is set.
 */
const FILE_IMPORT_PROCESSING_ENABLED = (() => {
  const raw = String(process.env.FILE_IMPORT_PROCESSING_ENABLED || "")
    .trim()
    .toLowerCase();
  if (raw === "true") return true;
  if (raw === "false") return false;
  return isParserLambdaConfigured();
})();

/** Human-readable stage label for UI. */
function formatStageLabel(stage) {
  const raw = String(stage || "").trim();
  if (!raw) return null;
  return raw
    .replace(/_/g, " ")
    .toLowerCase()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

async function loadUserRow(userId) {
  const res = await pool.query(
    `
    SELECT id, email, display_name
    FROM users
    WHERE id = $1::int AND deleted_at IS NULL
    LIMIT 1
    `,
    [userId],
  );
  return res.rows[0] || null;
}

async function loadUserByEmail(email) {
  const normalized = String(email || "").trim().toLowerCase();
  if (!normalized) return null;
  const res = await pool.query(
    `
    SELECT id, email, display_name
    FROM users
    WHERE LOWER(email) = $1 AND deleted_at IS NULL
    LIMIT 1
    `,
    [normalized],
  );
  return res.rows[0] || null;
}

function attachUserFromBearer(req, res, next) {
  const token = req.headers.authorization?.split(" ")[1];
  if (!token || !process.env.JWT_SECRET) {
    return next();
  }
  return jwt.verify(token, process.env.JWT_SECRET, (err, decoded) => {
    if (!err && decoded && decoded.typ !== "refresh") {
      const userId = parsePositiveInt(decoded.userId) || parsePositiveInt(decoded.id);
      req.user = { ...decoded, userId, id: userId };
    }
    next();
  });
}

async function resolveFallbackUploadUser() {
  const configuredId = FILE_IMPORTS_TEST_USER_ID;
  const byId = await loadUserRow(configuredId);
  if (byId) return byId;

  const fallbackEmail = String(process.env.FILE_IMPORTS_FALLBACK_USER_EMAIL || "").trim();
  if (fallbackEmail) {
    const byEmail = await loadUserByEmail(fallbackEmail);
    if (byEmail) return byEmail;
  }

  const res = await pool.query(
    `
    SELECT id, email, display_name
    FROM users
    WHERE deleted_at IS NULL
    ORDER BY id ASC
    LIMIT 1
    `,
  );
  return res.rows[0] || null;
}

async function resolveFileImportUser(req, { allowFallback }) {
  const tokenUserId = authUserId(req);
  if (tokenUserId) {
    const user = await loadUserRow(tokenUserId);
    if (user) {
      return { userId: user.id, user };
    }
    return {
      error:
        "Signed-in user was not found in the database. Sign in again or contact an administrator.",
      status: 401,
    };
  }

  if (!allowFallback) {
    return {
      error: "Authentication required. Sign in and try again.",
      status: 401,
    };
  }

  const user = await resolveFallbackUploadUser();
  if (user) {
    return { userId: user.id, user };
  }

  return {
    error:
      "No valid user for file import. Log in with a real account, or set FILE_IMPORTS_TEST_USER_ID / FILE_IMPORTS_FALLBACK_USER_EMAIL to an existing users.id or email.",
    status: 503,
  };
}

function fileImportAuth(req, res, next) {
  if (FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE) {
    return attachUserFromBearer(req, res, next);
  }
  return authMiddleware(req, res, next);
}

/**
 * Map DB import/queue/run fields → frontend display labels:
 * Queued / Processing / Ready for review / Needs review / Blocked / Failed
 */
function displayStatusFromImport({
  importStatus,
  queueStatus,
  runStatus,
  outcome,
  progressPercent,
  currentStage,
} = {}) {
  const s = String(importStatus || "").trim().toUpperCase();
  const q = String(queueStatus || "").trim().toUpperCase();
  const r = String(runStatus || "").trim().toUpperCase();
  const o = String(outcome || "").trim().toUpperCase();
  const pctRaw = Number(progressPercent);
  const pct = Number.isFinite(pctRaw)
    ? Math.max(0, Math.min(100, Math.round(pctRaw)))
    : null;
  const stage = formatStageLabel(currentStage);

  if (!FILE_IMPORT_PROCESSING_ENABLED) {
    return {
      display_status: "Queued",
      status_variant: "default",
      progress: 0,
      current_stage: stage,
    };
  }

  if (s === "FAILED" || q === "FAILED" || r === "FAILED") {
    return {
      display_status: "Failed",
      status_variant: "danger",
      progress: pct ?? 0,
      current_stage: stage,
    };
  }

  // Post-reconciliation workflow wins over parser outcome labels.
  if (
    s === "PENDING_APPROVAL" ||
    s === "AWAITING_APPROVAL" ||
    s === "VALIDATED"
  ) {
    return {
      display_status: "Pending approval",
      status_variant: "pending",
      progress: pct ?? 100,
      current_stage: stage || "Approval",
    };
  }

  if (s === "APPROVED" || s === "READY_TO_PUBLISH") {
    return {
      display_status: "Approved",
      status_variant: "success",
      progress: pct ?? 100,
      current_stage: stage || "Publish",
    };
  }

  if (s === "PUBLISHED") {
    return {
      display_status: "Published",
      status_variant: "success",
      progress: 100,
      current_stage: stage || "Published",
    };
  }

  if (o === "BLOCKED" || s === "BLOCKED") {
    return {
      display_status: "Blocked",
      status_variant: "danger",
      progress: pct ?? 100,
      current_stage: stage,
    };
  }
  if (o === "REVIEW_REQUIRED" || s === "REVIEW_REQUIRED") {
    return {
      display_status: "Needs review",
      status_variant: "warning",
      progress: pct ?? 100,
      current_stage: stage,
    };
  }
  if (o === "READY_FOR_REVIEW" || s === "READY_FOR_REVIEW") {
    return {
      display_status: "Ready for review",
      status_variant: "success",
      progress: pct ?? 100,
      current_stage: stage,
    };
  }

  if (
    s === "COMPLETED" ||
    s === "COMPLETE" ||
    q === "COMPLETED" ||
    q === "DONE" ||
    r === "COMPLETED"
  ) {
    return {
      display_status: "Ready for review",
      status_variant: "success",
      progress: pct ?? 100,
      current_stage: stage,
    };
  }

  if (
    s === "PROCESSING" ||
    s === "IN_PROGRESS" ||
    q === "PROCESSING" ||
    q === "IN_PROGRESS" ||
    q === "RUNNING" ||
    r === "RUNNING"
  ) {
    return {
      display_status: "Processing",
      status_variant: "info",
      progress: pct ?? 50,
      current_stage: stage,
    };
  }

  return {
    display_status: "Queued",
    status_variant: "default",
    progress: pct ?? 0,
    current_stage: stage || "Queued",
  };
}

function isTerminalDisplayStatus(displayStatus) {
  const s = String(displayStatus || "").trim().toLowerCase();
  return (
    s === "ready for review" ||
    s === "needs review" ||
    s === "blocked" ||
    s === "failed" ||
    s === "completed" ||
    s === "pending approval" ||
    s === "approved" ||
    s === "published"
  );
}

const IMPORT_STAGE_STATUSES = {
  validate: "PENDING_APPROVAL",
  approve: "APPROVED",
  publish: "PUBLISHED",
};

function parseImportIdParam(raw) {
  const text = String(raw || "").trim();
  const match = text.match(/^IMP-(\d+)$/i);
  if (match) return parsePositiveInt(match[1]);
  return parsePositiveInt(text);
}

function formatFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

async function loadFileImportById(pool, importId) {
  const result = await pool.query(
    `
    SELECT
      fi.id,
      fi.file_name,
      fi.state_code,
      fi.report_type,
      fi.status AS import_status,
      fi.created_at,
      fi.distributor_id,
      d.distributor_name,
      d.distributor_code,
      det.file_extension,
      det.mime_type,
      det.file_size_bytes,
      det.s3_bucket,
      det.s3_object_key,
      q.queue_id,
      q.queue_status,
      q.attempt_count,
      q.last_error AS queue_last_error,
      r.run_id,
      r.run_status,
      r.current_stage,
      r.stage_status,
      r.progress_percent,
      r.outcome,
      r.stage_timestamps
    FROM file_imports fi
    LEFT JOIN distributors d
      ON d.id = fi.distributor_id
     AND d.deleted_at IS NULL
    LEFT JOIN file_import_details det
      ON det.file_import_id = fi.id
    LEFT JOIN LATERAL (
      SELECT
        fq.id AS queue_id,
        fq.status AS queue_status,
        fq.attempt_count,
        fq.last_error
      FROM file_import_queue fq
      WHERE fq.file_import_id = fi.id
      ORDER BY fq.id DESC
      LIMIT 1
    ) q ON TRUE
    LEFT JOIN LATERAL (
      SELECT
        fr.id AS run_id,
        fr.status AS run_status,
        fr.current_stage,
        fr.stage_status,
        fr.progress_percent,
        fr.outcome,
        fr.stage_timestamps
      FROM file_import_runs fr
      WHERE fr.file_import_id = fi.id
      ORDER BY fr.id DESC
      LIMIT 1
    ) r ON TRUE
    WHERE fi.id = $1::bigint
    LIMIT 1
    `,
    [importId],
  );
  return result.rows[0] || null;
}

async function loadProcessingStatus(pool, importId) {
  const result = await pool.query(
    `
    SELECT
      fi.id AS file_import_id,
      fi.file_name,
      fi.status AS import_status,
      fi.created_at,
      q.id AS queue_id,
      q.status AS queue_status,
      q.priority,
      q.attempt_count,
      q.max_attempts,
      q.next_attempt_at,
      q.last_error,
      q.started_at AS queue_started_at,
      q.completed_at AS queue_completed_at,
      r.id AS run_id,
      r.attempt_no,
      r.parser_version,
      r.worker_id,
      r.status AS run_status,
      r.current_stage,
      r.stage_status,
      r.progress_percent,
      r.stage_timestamps,
      r.outcome,
      r.source_rows,
      r.data_rows,
      r.excluded_rows,
      r.staging_rows,
      r.warning_count,
      r.blocking_error_count,
      r.warnings,
      r.error_code,
      r.error_message,
      r.result_summary,
      r.started_at AS run_started_at,
      r.completed_at AS run_completed_at
    FROM file_imports fi
    LEFT JOIN LATERAL (
      SELECT *
      FROM file_import_queue fq
      WHERE fq.file_import_id = fi.id
      ORDER BY fq.id DESC
      LIMIT 1
    ) q ON TRUE
    LEFT JOIN LATERAL (
      SELECT *
      FROM file_import_runs fr
      WHERE fr.file_import_id = fi.id
      ORDER BY fr.id DESC
      LIMIT 1
    ) r ON TRUE
    WHERE fi.id = $1::bigint
    LIMIT 1
    `,
    [importId],
  );
  return result.rows[0] || null;
}

async function resolveFileViewUrl(row) {
  const bucket = row?.s3_bucket;
  const key = row?.s3_object_key;
  const fileName = row?.file_name;
  if (!bucket || !key) return null;

  if (USE_PUBLIC_ACL) {
    return buildPublicObjectUrl(bucket, S3_REGION, key);
  }

  try {
    return await createDepletionFileViewUrl({
      bucket,
      key,
      fileName,
    });
  } catch (err) {
    console.error("file-imports presign:", err);
    return buildPublicObjectUrl(bucket, S3_REGION, key);
  }
}

function reportTypeCategory(reportType) {
  return reportTypeCategoryLabel(reportType);
}

router.get("/", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const limit = Math.min(
    500,
    Math.max(1, parsePositiveInt(req.query?.limit) || 200),
  );

  try {
    const result = await pool.query(
      `
      SELECT
        fi.id,
        fi.file_name,
        fi.state_code,
        fi.report_type,
        fi.status AS import_status,
        fi.created_at,
        d.distributor_name,
        d.distributor_code,
        q.queue_id,
        q.queue_status,
        r.run_status,
        r.current_stage,
        r.progress_percent,
        r.outcome,
        r.warning_count,
        r.blocking_error_count
      FROM file_imports fi
      LEFT JOIN distributors d
        ON d.id = fi.distributor_id
       AND d.deleted_at IS NULL
      LEFT JOIN LATERAL (
        SELECT fq.id AS queue_id, fq.status AS queue_status
        FROM file_import_queue fq
        WHERE fq.file_import_id = fi.id
        ORDER BY fq.id DESC
        LIMIT 1
      ) q ON TRUE
      LEFT JOIN LATERAL (
        SELECT
          fr.status AS run_status,
          fr.current_stage,
          fr.progress_percent,
          fr.outcome,
          fr.warning_count,
          fr.blocking_error_count
        FROM file_import_runs fr
        WHERE fr.file_import_id = fi.id
        ORDER BY fr.id DESC
        LIMIT 1
      ) r ON TRUE
      ORDER BY fi.created_at DESC, fi.id DESC
      LIMIT $1::int
      `,
      [limit],
    );

    const counts = {
      total: 0,
      queued: 0,
      processing: 0,
      completed: 0,
      failed: 0,
    };

    const imports = result.rows.map((row) => {
      const meta = displayStatusFromImport({
        importStatus: row.import_status,
        queueStatus: row.queue_status,
        runStatus: row.run_status,
        outcome: row.outcome,
        progressPercent: row.progress_percent,
        currentStage: row.current_stage,
      });
      counts.total += 1;
      const label = String(meta.display_status || "").toLowerCase();
      if (label === "queued") counts.queued += 1;
      else if (label === "processing") counts.processing += 1;
      else if (label === "failed" || label === "blocked") counts.failed += 1;
      else if (
        label === "ready for review" ||
        label === "needs review" ||
        label === "completed"
      ) {
        counts.completed += 1;
      }

      const distName = String(row.distributor_name || "").trim();
      const distCode = String(row.distributor_code || "").trim();

      return {
        id: Number(row.id),
        import_code: `IMP-${row.id}`,
        file_name: row.file_name,
        state_code: row.state_code,
        report_type: row.report_type,
        report_type_category: reportTypeCategory(row.report_type),
        import_status: row.import_status,
        queue_id: row.queue_id != null ? Number(row.queue_id) : null,
        queue_status: row.queue_status,
        run_status: row.run_status || null,
        outcome: row.outcome || null,
        current_stage: meta.current_stage,
        display_status: meta.display_status,
        status_variant: meta.status_variant,
        progress: meta.progress,
        is_terminal: isTerminalDisplayStatus(meta.display_status),
        warning_count:
          row.warning_count != null ? Number(row.warning_count) : null,
        blocking_error_count:
          row.blocking_error_count != null
            ? Number(row.blocking_error_count)
            : null,
        distributor_name: distName || distCode || null,
        distributor_code: distCode || null,
        created_at: row.created_at,
      };
    });

    return res.status(200).json({
      success: true,
      data: {
        imports,
        stats: counts,
        processing_pipeline_enabled: FILE_IMPORT_PROCESSING_ENABLED,
        parser_lambda_configured: isParserLambdaConfigured(),
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load file imports",
    });
  }
});

router.get("/:importId/processing-status", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  try {
    const row = await loadProcessingStatus(pool, importId);
    if (!row) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }

    const meta = displayStatusFromImport({
      importStatus: row.import_status,
      queueStatus: row.queue_status,
      runStatus: row.run_status,
      outcome: row.outcome,
      progressPercent: row.progress_percent,
      currentStage: row.current_stage,
    });

    return res.status(200).json({
      success: true,
      data: {
        file_import_id: Number(row.file_import_id),
        import_code: `IMP-${row.file_import_id}`,
        file_name: row.file_name,
        import_status: row.import_status,
        queue_id: row.queue_id != null ? Number(row.queue_id) : null,
        queue_status: row.queue_status || null,
        attempt_count:
          row.attempt_count != null ? Number(row.attempt_count) : null,
        max_attempts:
          row.max_attempts != null ? Number(row.max_attempts) : null,
        last_error: row.last_error || null,
        next_attempt_at: row.next_attempt_at || null,
        queue_started_at: row.queue_started_at || null,
        queue_completed_at: row.queue_completed_at || null,
        run_id: row.run_id != null ? Number(row.run_id) : null,
        attempt_no: row.attempt_no != null ? Number(row.attempt_no) : null,
        parser_version: row.parser_version || null,
        worker_id: row.worker_id || null,
        run_status: row.run_status || null,
        current_stage: row.current_stage || null,
        stage_label: meta.current_stage,
        stage_status: row.stage_status || null,
        progress_percent:
          row.progress_percent != null ? Number(row.progress_percent) : null,
        stage_timestamps: row.stage_timestamps || {},
        outcome: row.outcome || null,
        source_rows: row.source_rows != null ? Number(row.source_rows) : null,
        data_rows: row.data_rows != null ? Number(row.data_rows) : null,
        excluded_rows:
          row.excluded_rows != null ? Number(row.excluded_rows) : null,
        staging_rows:
          row.staging_rows != null ? Number(row.staging_rows) : null,
        warning_count:
          row.warning_count != null ? Number(row.warning_count) : null,
        blocking_error_count:
          row.blocking_error_count != null
            ? Number(row.blocking_error_count)
            : null,
        warnings: row.warnings ?? null,
        error_code: row.error_code || null,
        error_message: row.error_message || null,
        result_summary: row.result_summary ?? null,
        run_started_at: row.run_started_at || null,
        run_completed_at: row.run_completed_at || null,
        display_status: meta.display_status,
        status_variant: meta.status_variant,
        progress: meta.progress,
        is_terminal: isTerminalDisplayStatus(meta.display_status),
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports/:id/processing-status:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load processing status",
    });
  }
});

/**
 * Reconciliation issues from parser staging (read-only).
 * Matching is owned by the Python parser — this endpoint only loads results.
 */
router.get("/:importId/reconciliation", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  try {
    const importRow = await loadFileImportById(pool, importId);
    if (!importRow) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }

    const loaded = await loadImportReconciliation(pool, importId);
    if (!loaded.runId) {
      return res.status(200).json({
        success: true,
        data: {
          import_id: importId,
          run_id: null,
          message: "Parser has not produced staging rows yet.",
          ...buildReconciliationPayload([], {}),
        },
      });
    }

    const runRes = await pool.query(
      `
      SELECT outcome, source_rows, data_rows, staging_rows, status
      FROM file_import_runs WHERE id = $1::bigint
      `,
      [loaded.runId],
    );
    const payload = buildReconciliationPayload(loaded.rows, runRes.rows[0] || {});
    const meta = displayStatusFromImport({
      importStatus: importRow.import_status,
      queueStatus: importRow.queue_status,
      runStatus: importRow.run_status,
      outcome: importRow.outcome || runRes.rows[0]?.outcome,
      progressPercent: importRow.progress_percent,
      currentStage: importRow.current_stage,
    });

    return res.status(200).json({
      success: true,
      data: {
        import_id: importId,
        run_id: loaded.runId,
        file_name: importRow.file_name,
        display_status: meta.display_status,
        status_variant:
          payload.counts.total > 0 ? "warning" : meta.status_variant,
        distributor_name: importRow.distributor_name,
        distributor_code: importRow.distributor_code,
        state_code: importRow.state_code,
        catalog_products: loaded.catalog_products || [],
        glossary: {
          brand: "brands table",
          product_sku: "products table (sellable SKU / product)",
          distributor_alias: "distributor_product_mappings by distributor + state",
          matching_owner: "depl_Parser MATCHING_ENTITIES (not Node)",
        },
        ...payload,
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports/:id/reconciliation:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load reconciliation",
    });
  }
});

/** Ask the Python parser to rematch catalog entities, then return reconciliation. */
router.post("/:importId/rematch", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  try {
    const importRow = await loadFileImportById(pool, importId);
    if (!importRow) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }

    const rematch = await rematchImportStaging(pool, importId);
    if (!rematch.runId) {
      return res.status(200).json({
        success: true,
        data: {
          import_id: importId,
          run_id: null,
          message: "Parser has not produced staging rows yet.",
          parser_rematch: rematch.parser_rematch,
          ...buildReconciliationPayload([], {}),
        },
      });
    }

    if (rematch.parser_rematch && rematch.parser_rematch.ok === false) {
      return res.status(502).json({
        success: false,
        error:
          rematch.parser_rematch.error ||
          "Parser rematch failed. Redeploy depl-parser or set PARSER_REMATCH_LOCAL=true.",
        parser_rematch: rematch.parser_rematch,
      });
    }

    const runRes = await pool.query(
      `
      SELECT outcome, source_rows, data_rows, staging_rows, status
      FROM file_import_runs WHERE id = $1::bigint
      `,
      [rematch.runId],
    );
    const payload = buildReconciliationPayload(rematch.rows, runRes.rows[0] || {});

    return res.status(200).json({
      success: true,
      data: {
        import_id: importId,
        run_id: rematch.runId,
        catalog_products: rematch.catalog_products || [],
        parser_rematch: rematch.parser_rematch,
        ...payload,
      },
    });
  } catch (err) {
    console.error("POST /api/file-imports/:id/rematch:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to rematch via parser",
    });
  }
});

/**
 * Advance import through post-reconciliation stages:
 *   validate → PENDING_APPROVAL
 *   approve  → APPROVED
 *   publish  → PUBLISHED
 */
router.post("/:importId/advance", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  const stage = String(req.body?.stage || req.body?.action || "")
    .trim()
    .toLowerCase();
  const nextStatus = IMPORT_STAGE_STATUSES[stage];
  if (!nextStatus) {
    return res.status(400).json({
      success: false,
      error: "stage must be validate, approve, or publish",
    });
  }

  try {
    const importRow = await loadFileImportById(pool, importId);
    if (!importRow) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }

    await pool.query(
      `
      UPDATE file_imports
      SET status = $2,
          updated_at = now()
      WHERE id = $1::bigint
      `,
      [importId, nextStatus],
    );

    const refreshed = await loadFileImportById(pool, importId);
    const meta = displayStatusFromImport({
      importStatus: refreshed?.import_status || nextStatus,
      queueStatus: refreshed?.queue_status,
      runStatus: refreshed?.run_status,
      outcome: refreshed?.outcome,
      progressPercent: refreshed?.progress_percent ?? 100,
      currentStage: refreshed?.current_stage,
    });

    return res.status(200).json({
      success: true,
      data: {
        import_id: importId,
        stage,
        import_status: nextStatus,
        display_status: meta.display_status,
        status_variant: meta.status_variant,
      },
    });
  } catch (err) {
    console.error("POST /api/file-imports/:id/advance:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to advance import",
    });
  }
});

/** Apply map / create / exclude for one reconciliation staging issue. */
router.post("/:importId/resolve-issue", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  const stagingRowId =
    req.body?.staging_row_id ?? req.body?.stagingRowId ?? req.body?.issue_id;
  const action = req.body?.action ?? req.body?.resolution;
  const productId = req.body?.product_id ?? req.body?.productId;

  try {
    const importRow = await loadFileImportById(pool, importId);
    if (!importRow) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }

    const resolved = await resolveStagingIssue(pool, importId, {
      stagingRowId,
      action,
      productId,
    });

    // Reload parser staging only — do not re-classify in Node
    const loaded = await loadImportReconciliation(pool, importId);
    const runRes = loaded.runId
      ? await pool.query(
          `
          SELECT outcome, source_rows, data_rows, staging_rows, status
          FROM file_import_runs WHERE id = $1::bigint
          `,
          [loaded.runId],
        )
      : { rows: [] };
    const payload = buildReconciliationPayload(
      loaded.rows || [],
      runRes.rows[0] || {},
    );

    return res.status(200).json({
      success: true,
      data: {
        resolved,
        import_id: importId,
        catalog_products: loaded.catalog_products || [],
        ...payload,
      },
    });
  } catch (err) {
    const status = err?.statusCode || 500;
    if (status >= 500) {
      console.error("POST /api/file-imports/:id/resolve-issue:", err);
    }
    return res.status(status).json({
      success: false,
      error: err?.message || "Failed to resolve issue",
    });
  }
});

/** Parsed staging rows for Review Import (from Lambda, not raw S3 preview). */
router.get("/:importId/review-rows", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  const limit = Math.min(
    5000,
    Math.max(1, parsePositiveInt(req.query?.limit) || 2000),
  );

  try {
    const runRes = await pool.query(
      `
      SELECT
        id, status, outcome, progress_percent, current_stage,
        source_rows, data_rows, excluded_rows, staging_rows,
        warning_count, blocking_error_count, result_summary,
        layout_id, layout_code, layout_version, layout_status,
        layout_confidence, layout_evidence, rule_snapshot,
        model_used, template_reused, report_type
      FROM file_import_runs
      WHERE file_import_id = $1::bigint
      ORDER BY id DESC
      LIMIT 1
      `,
      [importId],
    );
    const run = runRes.rows[0] || null;
    if (!run) {
      return res.status(200).json({
        success: true,
        data: {
          import_id: importId,
          run_id: null,
          records: [],
          layout_template: null,
          message:
            "Parser has not produced a run yet. Wait until processing finishes.",
          ...buildReviewSummaryFromRecords([], null),
        },
      });
    }

    const stagingRes = await pool.query(
      `
      SELECT
        s.*,
        b.brand_name AS matched_brand_name,
        p.name AS matched_product_name,
        p.sku_code AS matched_sku_code
      FROM file_import_staging_rows s
      LEFT JOIN brands b
        ON b.id = s.brand_id AND b.deleted_at IS NULL
      LEFT JOIN products p
        ON p.id = s.sku_id AND p.deleted_at IS NULL
      WHERE s.file_import_id = $1::bigint
        AND s.import_run_id = $2::bigint
      ORDER BY s.source_row_number NULLS LAST, s.id ASC
      LIMIT $3::int
      `,
      [importId, run.id, limit],
    );

    const records = stagingRes.rows.map((row, index) =>
      mapStagingRowToReviewRecord(row, index),
    );
    const summary = buildReviewSummaryFromRecords(records, run);
    const layoutTemplate = mapRunLayoutTemplate(run);

    return res.status(200).json({
      success: true,
      data: {
        import_id: importId,
        run_id: Number(run.id),
        outcome: run.outcome || null,
        run_status: run.status || null,
        records,
        layout_template: layoutTemplate,
        message: records.length
          ? null
          : "Parser finished but no staging rows were written for this run.",
        ...summary,
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports/:id/review-rows:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load review rows",
    });
  }
});

router.get("/:importId/preview-rows", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  const limit = Math.min(
    2000,
    Math.max(1, parsePositiveInt(req.query?.limit) || 500),
  );

  try {
    const row = await loadFileImportById(pool, importId);
    if (!row) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }
    if (!row.s3_bucket || !row.s3_object_key) {
      return res.status(404).json({
        success: false,
        error: "Uploaded file is not available for preview yet.",
      });
    }

    const s3Object = await getDepletionFileFromS3({
      bucket: row.s3_bucket,
      key: row.s3_object_key,
    });
    const buffer = Buffer.isBuffer(s3Object.body)
      ? s3Object.body
      : Buffer.from(s3Object.body);

    const preview = await parseUploadPreview(buffer, row.file_name, { limit });

    return res.status(200).json({
      success: true,
      data: {
        import_id: importId,
        file_name: row.file_name,
        ...preview,
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports/:id/preview-rows:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load import preview",
    });
  }
});

router.get("/:importId", fileImportAuth, async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }

  const importId = parseImportIdParam(req.params.importId);
  if (!importId) {
    return res.status(400).json({ success: false, error: "Invalid import id" });
  }

  try {
    const row = await loadFileImportById(pool, importId);
    if (!row) {
      return res.status(404).json({ success: false, error: "Import not found" });
    }

    const meta = displayStatusFromImport({
      importStatus: row.import_status,
      queueStatus: row.queue_status,
      runStatus: row.run_status,
      outcome: row.outcome,
      progressPercent: row.progress_percent,
      currentStage: row.current_stage,
    });
    const fileViewUrl = await resolveFileViewUrl(row);
    const distName = String(row.distributor_name || "").trim();
    const distCode = String(row.distributor_code || "").trim();

    return res.status(200).json({
      success: true,
      data: {
        id: Number(row.id),
        import_code: `IMP-${row.id}`,
        file_name: row.file_name,
        state_code: row.state_code,
        report_type: row.report_type,
        report_type_category: reportTypeCategory(row.report_type),
        import_status: row.import_status,
        queue_id: row.queue_id != null ? Number(row.queue_id) : null,
        queue_status: row.queue_status,
        attempt_count:
          row.attempt_count != null ? Number(row.attempt_count) : null,
        last_error: row.queue_last_error || null,
        run_id: row.run_id != null ? Number(row.run_id) : null,
        run_status: row.run_status || null,
        current_stage: row.current_stage || null,
        stage_label: meta.current_stage,
        stage_status: row.stage_status || null,
        progress_percent:
          row.progress_percent != null ? Number(row.progress_percent) : null,
        outcome: row.outcome || null,
        display_status: meta.display_status,
        status_variant: meta.status_variant,
        progress: meta.progress,
        is_terminal: isTerminalDisplayStatus(meta.display_status),
        distributor_id: row.distributor_id,
        distributor_name: distName || distCode || null,
        distributor_code: distCode || null,
        created_at: row.created_at,
        file_extension: row.file_extension || fileExtensionFromName(row.file_name),
        mime_type: row.mime_type || contentTypeForFileName(row.file_name),
        file_size_bytes: row.file_size_bytes != null ? Number(row.file_size_bytes) : null,
        file_size_label: formatFileSize(row.file_size_bytes),
        file_view_url: fileViewUrl,
        s3_bucket: row.s3_bucket || null,
        s3_object_key: row.s3_object_key || null,
      },
    });
  } catch (err) {
    console.error("GET /api/file-imports/:id:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load file import",
    });
  }
});

router.post("/", fileImportAuth, upload.single("file"), async (req, res) => {
  const allowFallback = FILE_IMPORTS_SKIP_AUTH || FILE_IMPORTS_TEST_MODE;
  const actor = await resolveFileImportUser(req, { allowFallback });
  if (actor.error) {
    return res.status(actor.status || 401).json({
      success: false,
      error: actor.error,
    });
  }
  const { userId, user } = actor;

  const distributorId = parsePositiveInt(
    pickMultipartField(req, "distributor_id", "distributorId"),
  );
  const stateCode = pickMultipartField(req, "state_code", "stateCode")
    .toUpperCase();
  const reportType = normalizeReportTypeForDb(
    pickMultipartField(req, "report_type", "reportType") || "DEPLETION",
  );
  if (!reportType) {
    return res.status(400).json({
      success: false,
      error:
        "report_type is not recognized. Choose a report type from the upload screen.",
    });
  }
  const priority = parsePositiveInt(req.body?.priority) || 3;
  const brandIds = parseBrandIds(req.body?.brand_ids ?? req.body?.brandIds);

  if (!distributorId) {
    return res.status(400).json({ success: false, error: "distributor_id is required" });
  }
  if (!stateCode || stateCode.length < 2) {
    return res.status(400).json({ success: false, error: "state_code is required" });
  }
  if (!req.file?.buffer?.length) {
    return res.status(400).json({ success: false, error: "file is required" });
  }

  const originalName = sanitizeFileName(req.file.originalname || "upload.bin");
  const mimeType =
    (req.file.mimetype && String(req.file.mimetype).trim()) ||
    contentTypeForFileName(originalName);

  const typeCheck = validateDepletionUploadFile(originalName, mimeType);
  if (!typeCheck.ok) {
    return res.status(400).json({ success: false, error: typeCheck.error });
  }

  let distributorCode = null;
  let storageStateCode = stateCode;
  if (!FILE_IMPORTS_TEST_MODE) {
    const mapping = await resolveDistributorStateMapping(pool, distributorId, stateCode);
    if (!mapping) {
      return res.status(400).json({
        success: false,
        error:
          "Selected state is not mapped to this distributor. Choose a valid pair or update Distributor Master.",
      });
    }
    distributorCode = mapping.distributor_code ?? null;
    storageStateCode = mapping.state_code ?? stateCode;
  }

  if (FILE_IMPORTS_TEST_MODE) {
    return res.status(201).json({
      success: true,
      test_mode: true,
      data: {
        file_import_id: null,
        queue_id: null,
        status: "QUEUED",
        queue_status: "PENDING",
        distributor_id: distributorId,
        state_code: storageStateCode,
        file_name: originalName,
        report_type: reportType,
        s3_bucket: null,
        s3_object_key: null,
        s3_region: null,
        file_url: null,
        uploaded_by: {
          user_id: userId,
          email: user.email ?? null,
          name: String(user.display_name || "").trim() || null,
        },
        message:
          "FILE_IMPORTS_TEST_MODE: validated upload only (no S3 or database writes).",
      },
    });
  }

  const fileExt = fileExtensionFromName(originalName);
  const client = await pool.connect();
  let s3Key = "";
  let s3Result;
  try {
    await client.query("BEGIN");

    const importRes = await client.query(
      `
      INSERT INTO file_imports
        (distributor_id, state_code, file_name, report_type,
         upload_source, uploaded_by, status, created_by)
      VALUES
        ($1::int, $2, $3, $4, 'APP', $5::int, 'QUEUED', $5::int)
      RETURNING id, status, created_at
      `,
      [distributorId, storageStateCode, originalName, reportType, userId],
    );
    const fileImportId = importRes.rows[0].id;
    const uploadUuid = randomUUID();
    const uploadedAt = new Date();

    s3Key = buildDepletionObjectKey({
      fileImportId,
      distributorCode,
      stateCode: storageStateCode,
      fileName: originalName,
      uploadedAt,
      uploadUuid,
    });

    try {
      s3Result = await putDepletionFileToS3({
        buffer: req.file.buffer,
        key: s3Key,
        contentType: mimeType,
      });
    } catch (err) {
      console.error("file-imports S3 upload:", err);
      await client.query("ROLLBACK");
      return res.status(500).json({
        success: false,
        error: err?.message || "Failed to upload file to S3",
      });
    }

    await client.query(
      `
      INSERT INTO file_import_details
        (file_import_id, file_extension, mime_type, file_size_bytes,
         s3_bucket, s3_object_key, created_by)
      VALUES
        ($1::bigint, $2, $3, $4::bigint, $5, $6, $7::int)
      `,
      [
        fileImportId,
        fileExt,
        mimeType,
        req.file.size,
        s3Result.bucket,
        s3Key,
        userId,
      ],
    );

    if (brandIds.length) {
      const values = [];
      const params = [fileImportId, userId];
      let i = 3;
      for (const brandId of brandIds) {
        values.push(`($1::bigint, $${i}::bigint, 'USER', $2::int)`);
        params.push(brandId);
        i += 1;
      }
      await client.query(
        `
        INSERT INTO file_import_brands
          (file_import_id, brand_id, mapping_source, created_by)
        VALUES ${values.join(", ")}
        `,
        params,
      );
    }

    const queueRes = await client.query(
      `
      INSERT INTO file_import_queue
        (file_import_id, priority, status, created_by)
      VALUES
        ($1::bigint, $2::int, 'PENDING', $3::int)
      RETURNING id, status, priority
      `,
      [fileImportId, priority, userId],
    );

    await client.query("COMMIT");

    const queueId = queueRes.rows[0]?.id ?? null;
    const uploadedByName = String(user.display_name || "").trim();

    // Fast path: async invoke Lambda with queue_id. Do not wait for parse.
    // If invoke fails, EventBridge sweep ({"action":"sweep"}) will still pick PENDING jobs.
    let parserInvoke = {
      invoked: false,
      skipped: !queueId,
      error: queueId ? undefined : "missing queue_id",
    };
    if (queueId != null) {
      parserInvoke = await invokeParserLambda({ queueId });
      if (!parserInvoke.invoked) {
        console.error(
          "file-imports parser Lambda invoke failed (queue will rely on sweep):",
          parserInvoke.error || parserInvoke,
        );
      }
    }

    return res.status(201).json({
      success: true,
      data: {
        file_import_id: fileImportId,
        queue_id: queueId,
        status: importRes.rows[0]?.status ?? "QUEUED",
        queue_status: queueRes.rows[0]?.status ?? "PENDING",
        display_status: "Queued",
        parser_lambda: {
          invoked: Boolean(parserInvoke.invoked),
          function_name: parserInvoke.functionName || null,
          region: parserInvoke.region || null,
          error: parserInvoke.error || null,
        },
        distributor_id: distributorId,
        distributor_code: distributorCode,
        state_code: storageStateCode,
        file_name: originalName,
        report_type: reportType,
        s3_bucket: s3Result.bucket,
        s3_object_key: s3Key,
        s3_region: s3Result.region,
        file_url: s3Result.fileUrl || null,
        uploaded_by: {
          user_id: userId,
          email: user.email ?? null,
          name: uploadedByName || null,
        },
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("file-imports db:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to save file import records",
    });
  } finally {
    client.release();
  }
});

router.use((err, req, res, next) => {
  if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      success: false,
      error: `File too large (max ${MAX_UPLOAD_BYTES} bytes)`,
    });
  }
  if (err instanceof multer.MulterError) {
    return res.status(400).json({ success: false, error: err.message });
  }
  return next(err);
});

export default router;