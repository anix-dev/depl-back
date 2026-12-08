/** Eastern US wall clock; Activity Center always labels EDT (not seasonal EST). */
export const ACTIVITY_EASTERN_TZ = "America/New_York";
export const ACTIVITY_EASTERN_SUFFIX = "EDT";

/**
 * Parse activity log timestamps from PostgreSQL / JSON.
 * `timestamp without time zone` values are stored as UTC wall clock — append Z so
 * Node does not treat them as the server's local timezone (e.g. IST).
 */
export function parseActivityTimestamp(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  const s = String(value).trim();
  if (!s) return null;
  if (/[zZ]$/.test(s) || /[+-]\d{2}:?\d{2}$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const isoLike = s.includes("T") ? s : s.replace(" ", "T");
  const d = new Date(`${isoLike}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatActivityDateTime(value) {
  const d = parseActivityTimestamp(value);
  if (!d) return "—";

  const when = d.toLocaleString("en-US", {
    timeZone: ACTIVITY_EASTERN_TZ,
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  return `${when} ${ACTIVITY_EASTERN_SUFFIX}`;
}
