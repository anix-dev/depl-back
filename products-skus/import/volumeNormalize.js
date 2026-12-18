/** Deterministic bottle volume → canonical milliliters for equality checks. */

const UNIT_TO_ML = {
  ML: 1,
  CL: 10,
  L: 1000,
  OZ: 29.5735,
};

export function parsePositiveFinite(value) {
  if (value === "" || value == null) return null;
  const n = Number(String(value).trim().replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

export function toCanonicalMl(sizeValue, sizeUnit) {
  const amount = parsePositiveFinite(sizeValue);
  if (amount == null) return null;
  const unit = String(sizeUnit || "ML")
    .trim()
    .toUpperCase();
  const factor = UNIT_TO_ML[unit];
  if (!factor) return null;
  const ml = amount * factor;
  return Math.round(ml * 10000) / 10000;
}

export function sizesEquivalent(sizeValueA, unitA, sizeValueB, unitB) {
  const a = toCanonicalMl(sizeValueA, unitA || "ML");
  const b = toCanonicalMl(sizeValueB, unitB || "ML");
  if (a == null || b == null) return false;
  return a === b;
}

export function normalizeNameForCompare(name, { foldCase = true, collapseSpace = true } = {}) {
  let s = String(name ?? "").trim();
  if (collapseSpace) s = s.replace(/\s+/g, " ");
  if (foldCase) s = s.toLowerCase();
  return s;
}