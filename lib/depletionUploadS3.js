import {
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { randomUUID } from "crypto";

export const S3_BUCKET = process.env.REQUEST_UPLOAD_S3_BUCKET || "";
export const S3_REGION = process.env.REQUEST_UPLOAD_S3_REGION || "eu-north-1";
export const USE_PUBLIC_ACL = process.env.REQUEST_UPLOAD_S3_PUBLIC_ACL === "true";
export const DEPLETION_S3_PREFIX = (
  process.env.DEPLETION_UPLOAD_S3_PREFIX ||
  process.env.REQUEST_UPLOAD_S3_PREFIX ||
  process.env.REQUEST_INBOUND_UPLOAD_S3_PREFIX ||
  "imports"
).replace(/^\/+|\/+$/g, "");

let sharedS3Client = null;

function s3Credentials() {
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  if (!accessKeyId || !secretAccessKey) return undefined;
  return { accessKeyId, secretAccessKey };
}

export function s3Client() {
  if (!sharedS3Client) {
    sharedS3Client = new S3Client({
      region: S3_REGION,
      credentials: s3Credentials(),
    });
  }
  return sharedS3Client;
}

export function buildPublicObjectUrl(bucket, region, key) {
  const b = String(bucket || "").trim();
  const k = String(key || "").replace(/^\/+/, "");
  if (!b || !k) return "";
  const encodedKey = k.split("/").map(encodeURIComponent).join("/");
  return `https://${b}.s3.${region}.amazonaws.com/${encodedKey}`;
}

export function contentTypeForFileName(fileName) {
  const lower = String(fileName || "").toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".xlsx")) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (lower.endsWith(".xls")) return "application/vnd.ms-excel";
  if (lower.endsWith(".csv")) return "text/csv";
  return "application/octet-stream";
}

export function fileExtensionFromName(fileName) {
  const base = String(fileName || "").trim();
  const dot = base.lastIndexOf(".");
  if (dot < 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function sanitizeFileName(name) {
  const base = (name || "file").split(/[/\\]/).pop() || "file";
  return base.replace(/[^\w.\-()+ ]/g, "_").slice(0, 200);
}

export function validateDepletionUploadFile(fileName, contentType = "") {
  const name = String(fileName || "").trim().toLowerCase();
  const ct = String(contentType || "").trim().toLowerCase();
  const okExt = /\.(xlsx|xls|csv|pdf)$/i.test(name);
  const okMime =
    !ct ||
    ct === "application/octet-stream" ||
    ct === "application/pdf" ||
    ct === "text/csv" ||
    ct === "application/vnd.ms-excel" ||
    ct === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (!okExt) {
    return { ok: false, error: "Only XLSX, XLS, CSV, and PDF files are allowed" };
  }
  if (!okMime) {
    return { ok: false, error: `Unsupported content type: ${contentType}` };
  }
  return { ok: true };
}

export function slugifyDistributorSegment(code) {
  const slug = String(code || "unknown")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "unknown";
}

/**
 * S3 layout (bucket e.g. depletions-prod-files, prefix e.g. incoming):
 * incoming/distributor/state=AR/distributor=de-nux/year=2026/month=12/import-4872-uuid.xlsx
 */
export function buildDepletionObjectKey({
  fileImportId,
  distributorCode,
  stateCode,
  fileName,
  uploadedAt = new Date(),
  uploadUuid,
}) {
  const state = String(stateCode || "XX")
    .trim()
    .toUpperCase()
    .slice(0, 8);
  const distSlug = slugifyDistributorSegment(distributorCode);
  const d = uploadedAt instanceof Date ? uploadedAt : new Date(uploadedAt);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const ext = fileExtensionFromName(fileName) || "bin";
  const idPart =
    fileImportId != null && String(fileImportId).trim() !== ""
      ? String(fileImportId)
      : "draft";
  const uuid = String(uploadUuid || randomUUID()).trim();
  const objectName = `import-${idPart}-${uuid}.${ext}`;

  const segments = [
    DEPLETION_S3_PREFIX,
    "distributor",
    `state=${state}`,
    `distributor=${distSlug}`,
    `year=${year}`,
    `month=${month}`,
    objectName,
  ].filter(Boolean);

  return segments.join("/");
}

export async function getDepletionFileFromS3({ bucket, key }) {
  if (!bucket || !key) {
    throw new Error("S3 bucket and object key are required");
  }
  const client = s3Client();
  const result = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key }),
  );
  const body = result.Body
    ? Buffer.from(await result.Body.transformToByteArray())
    : null;
  return {
    body,
    contentType: result.ContentType || null,
  };
}

export async function createDepletionFileViewUrl({
  bucket,
  key,
  fileName,
  expiresSec = 3600,
}) {
  if (!bucket || !key) {
    throw new Error("S3 bucket and object key are required");
  }
  const safeName = sanitizeFileName(fileName || "upload.bin");
  const client = s3Client();
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: bucket,
      Key: key,
      ResponseContentDisposition: `inline; filename="${safeName}"`,
      ResponseContentType: contentTypeForFileName(safeName),
    }),
    { expiresIn: Math.min(86400, Math.max(60, expiresSec)) },
  );
}

export async function putDepletionFileToS3({ buffer, key, contentType }) {
  if (!S3_BUCKET) {
    throw new Error("REQUEST_UPLOAD_S3_BUCKET is not configured");
  }
  const input = {
    Bucket: S3_BUCKET,
    Key: key,
    Body: buffer,
    ContentType: contentType || "application/octet-stream",
  };
  if (USE_PUBLIC_ACL) {
    input.ACL = "public-read";
  }
  await s3Client().send(new PutObjectCommand(input));
  return {
    bucket: S3_BUCKET,
    region: S3_REGION,
    key,
    fileUrl: buildPublicObjectUrl(S3_BUCKET, S3_REGION, key),
  };
}