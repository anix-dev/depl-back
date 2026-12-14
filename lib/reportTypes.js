/** Values allowed by file_imports.report_type CHECK constraint. */
export const DB_REPORT_TYPES = [
  "DEPLETION",
  "DISTRIBUTOR_INVENTORY",
  "Transaction-Level (Depletion)",
  "Comparative (Current vs Previous)",
  "Monthly Summary (Hierarchical Grouped Report)",
  "Monthly Summary (Depletion & Inventory Movement)",
  "Monthly Summary (Account-Level Depletions)",
  "Monthly Summary (Depletion by Account & Product)",
  "Transaction-Level (Depletion & Ending Inventory)",
  "Monthly Summary (Pivot Table Depletion by Product)",
  "Monthly Summary (Hierarchical Depletion by Product & Customer)",
  "Transaction-Level (Account Sales / Depletion)",
  "Comparative (Current vs Previous — Multi-Level Pivot)",
  "Monthly Summary (Depletion & Inventory Movement — Structured XLS)",
  "Transaction-Level (Control State Purchase Order / Shipment)",
];

const DB_SET = new Set(DB_REPORT_TYPES);
const DB_BY_LOWER = new Map(
  DB_REPORT_TYPES.map((label) => [label.toLowerCase(), label]),
);

/** Client / API snake_case aliases → DB label. */
export const API_REPORT_TYPE_TO_DB = {
  DEPLETION: "DEPLETION",
  DISTRIBUTOR_INVENTORY: "DISTRIBUTOR_INVENTORY",
  INVENTORY: "DISTRIBUTOR_INVENTORY",
  TRANSACTION_LEVEL_DEPLETION: "Transaction-Level (Depletion)",
  COMPARATIVE_CURRENT_VS_PREVIOUS: "Comparative (Current vs Previous)",
  MONTHLY_SUMMARY_HIERARCHICAL_GROUPED: "Monthly Summary (Hierarchical Grouped Report)",
  MONTHLY_SUMMARY_DEPLETION_INVENTORY_MOVEMENT:
    "Monthly Summary (Depletion & Inventory Movement)",
  MONTHLY_SUMMARY_ACCOUNT_LEVEL_DEPLETIONS: "Monthly Summary (Account-Level Depletions)",
  MONTHLY_SUMMARY_DEPLETION_BY_ACCOUNT_PRODUCT:
    "Monthly Summary (Depletion by Account & Product)",
  TRANSACTION_LEVEL_DEPLETION_ENDING_INVENTORY:
    "Transaction-Level (Depletion & Ending Inventory)",
  MONTHLY_SUMMARY_PIVOT_DEPLETION_BY_PRODUCT:
    "Monthly Summary (Pivot Table Depletion by Product)",
  MONTHLY_SUMMARY_HIERARCHICAL_DEPLETION_PRODUCT_CUSTOMER:
    "Monthly Summary (Hierarchical Depletion by Product & Customer)",
  TRANSACTION_LEVEL_ACCOUNT_SALES_DEPLETION:
    "Transaction-Level (Account Sales / Depletion)",
  COMPARATIVE_CURRENT_VS_PREVIOUS_MULTI_LEVEL_PIVOT:
    "Comparative (Current vs Previous — Multi-Level Pivot)",
  MONTHLY_SUMMARY_DEPLETION_INVENTORY_MOVEMENT_STRUCTURED_XLS:
    "Monthly Summary (Depletion & Inventory Movement — Structured XLS)",
  TRANSACTION_LEVEL_CONTROL_STATE_PO_SHIPMENT:
    "Transaction-Level (Control State Purchase Order / Shipment)",
};

/**
 * Normalize request report_type to a DB CHECK–allowed value, or null if invalid.
 */
export function normalizeReportTypeForDb(raw) {
  const trimmed = String(raw ?? "DEPLETION").trim();
  if (!trimmed) return null;

  if (DB_SET.has(trimmed)) return trimmed;

  const byLower = DB_BY_LOWER.get(trimmed.toLowerCase());
  if (byLower) return byLower;

  const apiKey = trimmed.toUpperCase().replace(/\s+/g, "_");
  if (API_REPORT_TYPE_TO_DB[apiKey]) return API_REPORT_TYPE_TO_DB[apiKey];

  return null;
}

/**
 * Coarse category aligned with parser (DEPLETION | INVENTORY).
 * Parser writes INVENTORY → file_imports as DISTRIBUTOR_INVENTORY.
 */
export function reportTypeFamily(raw) {
  const text = String(raw || "").trim();
  if (!text) return "DEPLETION";
  const upper = text.toUpperCase().replace(/-/g, "_").replace(/\s+/g, "_");
  if (
    upper === "INVENTORY" ||
    upper === "DISTRIBUTOR_INVENTORY" ||
    upper === "IMPORTER_INVENTORY"
  ) {
    return "INVENTORY";
  }
  // Pure inventory only — "Depletion & Inventory Movement" stays DEPLETION
  if (upper.includes("INVENTORY") && !upper.includes("DEPLETION")) {
    return "INVENTORY";
  }
  return "DEPLETION";
}

/** UI badge / banner label. */
export function reportTypeCategoryLabel(raw) {
  return reportTypeFamily(raw) === "INVENTORY" ? "Inventory" : "Depletion";
}

/** Map parser-detected family onto file_imports.report_type CHECK value. */
export function detectedReportTypeForDb(raw) {
  return reportTypeFamily(raw) === "INVENTORY"
    ? "DISTRIBUTOR_INVENTORY"
    : "DEPLETION";
}