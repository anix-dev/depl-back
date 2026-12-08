export function parsePositiveInt(value) {
  if (value == null || value === "") return null;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function normalizeStatus(value, fallback = "active") {
  const token = String(value ?? fallback).trim().toLowerCase();
  if (token === "active" || token === "inactive") return token;
  if (token === "all status" || token === "all") return null;
  return fallback;
}

export function statusToUi(dbStatus) {
  return String(dbStatus || "").toLowerCase() === "inactive" ? "Inactive" : "Active";
}

export function statusFromUi(uiStatus) {
  return normalizeStatus(uiStatus, "active");
}

export function trimText(value, maxLen = null) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  if (maxLen && s.length > maxLen) return s.slice(0, maxLen);
  return s;
}

export function requireFields(obj, fields) {
  const missing = [];
  for (const [key, label] of fields) {
    if (!trimText(obj?.[key])) missing.push(label);
  }
  return missing;
}