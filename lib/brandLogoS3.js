import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  buildPublicObjectUrl,
  contentTypeForFileName,
  sanitizeFileName,
} from "./depletionUploadS3.js";

const MAX_LOGO_BYTES = Math.min(
  5 * 1024 * 1024,
  Math.max(
    512 * 1024,
    Number.parseInt(process.env.BRAND_LOGO_MAX_BYTES || "5242880", 10) || 5242880,
  ),
);

export function getBrandLogoS3Bucket() {
  console.log("BRAND_LOGO_S3_BUCKET:", process.env.BRAND_LOGO_S3_BUCKET);
  return (
    process.env.BRAND_LOGO_S3_BUCKET ||
    process.env.BRANDS_S3_BUCKET ||
    ""
  ).trim();
}

export function getBrandLogoS3Region() {
  return (
    process.env.BRAND_LOGO_S3_REGION ||
    process.env.REQUEST_UPLOAD_S3_REGION ||
    "eu-north-1"
  ).trim();
}

export function getBrandLogoS3Prefix() {
  return String(process.env.BRAND_LOGO_S3_PREFIX || "brands")
    .trim()
    .replace(/^\/+|\/+$/g, "");
}

function brandLogoS3Client() {
  const credentials =
    process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY
      ? {
          accessKeyId: process.env.AWS_ACCESS_KEY_ID,
          secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
        }
      : undefined;
  return new S3Client({
    region: getBrandLogoS3Region(),
    credentials,
  });
}

export function validateBrandLogoFile(fileName, contentType = "", size = 0) {
  if (size > MAX_LOGO_BYTES) {
    return { ok: false, error: "Logo must be 5 MB or smaller" };
  }

  const name = String(fileName || "").trim().toLowerCase();
  const ct = String(contentType || "").trim().toLowerCase();
  const okExt = /\.(png|jpe?g)$/i.test(name);
  const okMime =
    !ct ||
    ct === "application/octet-stream" ||
    ct === "image/png" ||
    ct === "image/jpeg";

  if (!okExt) {
    return { ok: false, error: "Only PNG and JPG logos are allowed" };
  }
  if (!okMime) {
    return { ok: false, error: `Unsupported logo type: ${contentType}` };
  }

  return { ok: true };
}

export function buildBrandLogoObjectKey({ workspaceId, brandCode, fileName }) {
  const safe = sanitizeFileName(fileName);
  const prefix = getBrandLogoS3Prefix();
  const code = String(brandCode || "brand")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .slice(0, 40);
  const workspace = String(workspaceId || "unknown");
  return `${prefix}/${code}/${workspace}/logo/${Date.now()}-${safe}`;
}

export async function putBrandLogoToS3({ buffer, workspaceId, brandCode, fileName }) {
  const bucket = getBrandLogoS3Bucket();
  if (!bucket) {
    throw new Error("BRAND_LOGO_S3_BUCKET is not configured");
  }

  const key = buildBrandLogoObjectKey({ workspaceId, brandCode, fileName });
  const contentType = contentTypeForFileName(fileName);
  const region = getBrandLogoS3Region();
  const usePublicAcl =
    String(process.env.BRAND_LOGO_S3_PUBLIC_ACL || "").trim().toLowerCase() ===
    "true";

  const params = {
    Bucket: bucket,
    Key: key,
    Body: buffer,
    ContentType: contentType,
  };
  if (usePublicAcl) {
    params.ACL = "public-read";
  }

  await brandLogoS3Client().send(new PutObjectCommand(params));

  return {
    bucket,
    region,
    key,
    logoUrl: buildPublicObjectUrl(bucket, region, key),
  };
}

export { MAX_LOGO_BYTES as BRAND_LOGO_MAX_BYTES };