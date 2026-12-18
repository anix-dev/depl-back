/**
 * Canonical import fields and header aliases (deterministic mapping before AI).
 */
import { IMPORT_BRAND_KEY } from "../catalogImportSchema.js";

export const FIELD_REGISTRY = [
  {
    canonical: IMPORT_BRAND_KEY,
    type: "text",
    required: true,
    aliases: ["brand", "brand code", "brand_code", "supplier", "supplier_code"],
    identity: false,
  },
  {
    canonical: "sku_code",
    type: "identifier",
    required: true,
    aliases: [
      "sku",
      "sku code",
      "item code",
      "item_code",
      "product code",
      "product_code",
      "scribebase_id",
    ],
    identity: true,
  },
  {
    canonical: "name",
    type: "text",
    required: true,
    aliases: ["product name", "product_name", "product", "description name"],
    identity: false,
  },
  {
    canonical: "size_value",
    type: "numeric",
    required: true,
    aliases: ["size", "bottle size", "volume", "size value", "size_value"],
    identity: false,
  },
  {
    canonical: "size_unit",
    type: "enum",
    required: false,
    aliases: ["unit", "size unit", "size_unit", "uom"],
    identity: false,
  },
  {
    canonical: "units_per_case",
    type: "integer",
    required: true,
    aliases: ["pack", "case pack", "bottles per case", "units per case", "units_per_case"],
    identity: false,
  },
  {
    canonical: "description",
    type: "text",
    required: false,
    aliases: ["desc", "long description"],
  },
  {
    canonical: "upc_code",
    type: "identifier",
    required: false,
    aliases: ["upc", "barcode", "ean"],
  },
  {
    canonical: "status",
    type: "enum",
    required: false,
    aliases: ["active", "product status"],
  },
];

export function normalizeHeaderLabel(label) {
  return String(label ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s\-]+/g, "_");
}

export function inferHeaderMapping(headerLabels, allowedCanonical) {
  const allowed = new Set(allowedCanonical);
  const mapping = [];
  const usedCanonical = new Set();

  for (let i = 0; i < headerLabels.length; i++) {
    const raw = headerLabels[i];
    const norm = normalizeHeaderLabel(raw);
    if (!norm) continue;

    let target = null;
    let decision = "ignore";
    let reason = "Unrecognized column";

    if (allowed.has(norm) && !usedCanonical.has(norm)) {
      target = norm;
      decision = "map";
      reason = "Exact header match";
    } else {
      for (const field of FIELD_REGISTRY) {
        if (!allowed.has(field.canonical) || usedCanonical.has(field.canonical)) {
          continue;
        }
        const aliasHit =
          field.canonical === norm ||
          field.aliases.some((a) => normalizeHeaderLabel(a) === norm);
        if (aliasHit) {
          target = field.canonical;
          decision = "map";
          reason = `Alias for ${field.canonical}`;
          break;
        }
      }
    }

    if (target) usedCanonical.add(target);

    mapping.push({
      source_column_index: i,
      source_header: raw,
      target_field: decision === "map" ? target : null,
      decision,
      reason,
      review_required: decision === "map" && target !== norm,
    });
  }

  return mapping;
}

export function applyHeaderMapping(rowsMatrix, mapping) {
  const indexToField = new Map();
  for (const m of mapping) {
    if (m.decision === "map" && m.target_field) {
      indexToField.set(m.source_column_index, m.target_field);
    }
  }
  const out = [];
  for (const line of rowsMatrix) {
    const obj = {};
    for (const [idx, field] of indexToField) {
      obj[field] = line[idx] ?? "";
    }
    out.push(obj);
  }
  return out;
}

export function mappingRequiresReview(mapping, { novelFromAi = false } = {}) {
  if (novelFromAi) return true;
  return mapping.some((m) => m.review_required && m.decision === "map");
}

export function mandatoryMappingSatisfied(mapping, schema) {
  const mapped = new Set(
    mapping.filter((m) => m.decision === "map" && m.target_field).map((m) => m.target_field),
  );
  if (!mapped.has(IMPORT_BRAND_KEY)) return false;
  if (schema?.productColumnNames?.has("sku_code") && !mapped.has("sku_code")) return false;
  for (const req of ["name", "size_value", "units_per_case"]) {
    if (schema?.productColumnNames?.has(req) && !mapped.has(req)) return false;
  }
  return true;
}