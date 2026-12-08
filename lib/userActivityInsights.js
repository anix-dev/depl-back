import { parsePeriodDays } from "./activityCenterDashboard.js";
import { formatActivityDateTime, parseActivityTimestamp } from "./activityDisplayTime.js";
import {
  formatActionLabel,
  moduleFromActivityLog,
  pageFromActivityLog,
} from "./routeActivityLabels.js";

const MAX_LOG_ROWS = 8000;

function formatDisplayTime(value) {
  return formatActivityDateTime(value);
}

function logTimestampFromRow(row) {
  return parseActivityTimestamp(row.created_at);
}

function estimateActiveMinutes(timestampsAsc) {
  if (!timestampsAsc.length) return 0;
  if (timestampsAsc.length === 1) return 2;
  let total = 0;
  for (let i = 1; i < timestampsAsc.length; i += 1) {
    const gapMs = timestampsAsc[i] - timestampsAsc[i - 1];
    if (gapMs <= 0) continue;
    const gapMin = gapMs / 60000;
    total += Math.min(gapMin, 15);
  }
  return Math.max(2, Math.round(total));
}

function formatDurationMinutes(totalMinutes) {
  const m = Math.max(0, Math.round(totalMinutes));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

function isPageView(row) {
  const et = String(row.event_type || "").toLowerCase();
  const ac = String(row.action || "").toLowerCase();
  return (
    et === "page_view" || et === "view" || ac === "view" || ac === "navigate"
  );
}

function isLogin(row) {
  return String(row.event_type || "").toLowerCase() === "login";
}

export async function fetchUserActivityInsights(pool, userId, periodDaysRaw) {
  const periodDays = parsePeriodDays(periodDaysRaw);

  const profileResult = await pool.query(
    `
      SELECT DISTINCT ON (u.id)
        u.id,
        u.display_name,
        u.email,
        r.name AS role,
        COALESCE(d.distributor_name, 'Depletions') AS company
      FROM public.users u
      LEFT JOIN public.user_role ur
        ON ur.user_id = u.id AND ur.deleted_at IS NULL
      LEFT JOIN public.roles r
        ON r.id = ur.role_id
      LEFT JOIN public.distributors d
        ON d.id = ur.distributor_id AND d.deleted_at IS NULL
      WHERE u.id = $1::bigint AND u.deleted_at IS NULL
      ORDER BY u.id, ur.updated_at DESC NULLS LAST
    `,
    [userId],
  );

  if (!profileResult.rows.length) {
    return null;
  }

  const profile = profileResult.rows[0];
  const logsResult = await pool.query(
    `
      SELECT
        al.id,
        al.event_type,
        al.route,
        al.action,
        al.entity_type,
        al.metadata,
        al.created_at
      FROM public.app_activity_logs al
      WHERE al.user_id = $1::int
        AND al.created_at >= NOW() - ($2::text || ' days')::interval
        AND al.created_at <= NOW()
      ORDER BY al.created_at DESC
      LIMIT ${MAX_LOG_ROWS}
    `,
    [userId, periodDays],
  );

  const logs = logsResult.rows;
  const moduleMap = new Map();

  for (const row of logs) {
    const route = row.route || "/";
    const mod = moduleFromActivityLog(row);
    const page = pageFromActivityLog(row);
    const modKey = mod.id;

    if (!moduleMap.has(modKey)) {
      moduleMap.set(modKey, {
        id: mod.id,
        name: mod.name,
        pages: new Map(),
        events: [],
      });
    }
    const modEntry = moduleMap.get(modKey);
    const pageKey = page.id;

    if (!modEntry.pages.has(pageKey)) {
      modEntry.pages.set(pageKey, {
        id: page.id,
        name: page.name,
        route: page.route,
        events: [],
      });
    }

    const event = {
      id: String(row.id),
      at: logTimestampFromRow(row),
      eventType: row.event_type,
      action: row.action,
      route: row.route,
      entityType: row.entity_type,
      label: formatActionLabel(row.event_type, row.action),
      detail: row.route || row.entity_type || "",
      isPageView: isPageView(row),
      isLogin: isLogin(row),
    };

    modEntry.pages.get(pageKey).events.push(event);
    modEntry.events.push(event);
  }

  const modules = [];
  let totalSessions = 0;
  let totalPageViews = 0;
  let trackedActions = 0;
  const allTimestamps = [];

  for (const modEntry of moduleMap.values()) {
    const pages = [];
    let modActionCount = 0;
    let modPageViews = 0;
    const modTimestamps = [];

    for (const pageEntry of modEntry.pages.values()) {
      pageEntry.events.sort(
        (a, b) =>
          (parseActivityTimestamp(b.at)?.getTime() ?? 0) -
          (parseActivityTimestamp(a.at)?.getTime() ?? 0),
      );
      const pageVisits = pageEntry.events.filter((e) => e.isPageView).length;
      const actionCount = pageEntry.events.length;
      const pageTimes = pageEntry.events
        .map((e) => parseActivityTimestamp(e.at)?.getTime())
        .filter(Number.isFinite)
        .sort((a, b) => a - b);

      modActionCount += actionCount;
      modPageViews += pageVisits;
      modTimestamps.push(...pageTimes);

      pages.push({
        id: pageEntry.id,
        name: pageEntry.name,
        route: pageEntry.route,
        actionCount,
        pageVisits,
        activeTimeMinutes: estimateActiveMinutes(pageTimes),
        activeTimeLabel: formatDurationMinutes(
          estimateActiveMinutes(pageTimes),
        ),
        lastAccessAt: pageEntry.events[0]?.at ?? null,
        lastAccessLabel: formatDisplayTime(pageEntry.events[0]?.at),
        actions: pageEntry.events.map((e) => ({
          id: e.id,
          at: e.at,
          atLabel: formatDisplayTime(e.at),
          label: e.label,
          detail: e.detail,
          eventType: e.eventType,
          action: e.action,
          route: e.route,
        })),
      });
    }

    pages.sort(
      (a, b) =>
        (parseActivityTimestamp(b.lastAccessAt)?.getTime() ?? 0) -
        (parseActivityTimestamp(a.lastAccessAt)?.getTime() ?? 0),
    );

    modTimestamps.sort((a, b) => a - b);
    const modLast = modEntry.events[0]?.at ?? null;

    modules.push({
      id: modEntry.id,
      name: modEntry.name,
      pageCount: pages.length,
      actionCount: modActionCount,
      pageViews: modPageViews,
      activeTimeMinutes: estimateActiveMinutes(modTimestamps),
      activeTimeLabel: formatDurationMinutes(
        estimateActiveMinutes(modTimestamps),
      ),
      lastAccessAt: modLast,
      lastAccessLabel: formatDisplayTime(modLast),
      pages,
    });

    allTimestamps.push(...modTimestamps);
  }

  modules.sort(
    (a, b) =>
      (parseActivityTimestamp(b.lastAccessAt)?.getTime() ?? 0) -
      (parseActivityTimestamp(a.lastAccessAt)?.getTime() ?? 0),
  );

  for (const row of logs) {
    if (isLogin(row)) totalSessions += 1;
    if (isPageView(row)) totalPageViews += 1;
    trackedActions += 1;
    allTimestamps.push(logTimestampFromRow(row).getTime());
  }

  allTimestamps.sort((a, b) => a - b);
  const uniqueTimestamps = [
    ...new Set(allTimestamps.filter(Number.isFinite)),
  ].sort((a, b) => a - b);

  const name = String(profile.display_name || "").trim();

  return {
    periodDays,
    user: {
      id: String(profile.id),
      name: name || profile.email || "User",
      email: profile.email,
      role: profile.role || "—",
      company: profile.company || "—",
      userNumber: profile.id,
    },
    summary: {
      activeTimeMinutes: estimateActiveMinutes(uniqueTimestamps),
      activeTimeLabel: formatDurationMinutes(
        estimateActiveMinutes(uniqueTimestamps),
      ),
      sessions: totalSessions,
      trackedActions,
      modulesAccessed: modules.length,
      pageViews: totalPageViews,
    },
    modules,
  };
}
