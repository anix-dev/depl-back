/** Depletions: users with an active role (supplier filter reserved for future). */
export const SCOPED_USER_IDS = `
  SELECT DISTINCT ur.user_id AS user_id
  FROM public.user_role ur
  INNER JOIN public.users u
    ON ur.user_id = u.id
   AND u.deleted_at IS NULL
  INNER JOIN public.roles r
    ON ur.role_id = r.id
  WHERE ur.deleted_at IS NULL
    AND (
      $1::text = 'All'
      OR TRUE
    )
    AND (
      $2::text = 'All'
      OR r.name = $2::text
      OR REPLACE(LOWER(BTRIM(r.name)), '_', '-')
        = REPLACE(LOWER(BTRIM($2::text)), '_', '-')
    )
`;

export function parsePeriodDays(raw) {
  const n = Number.parseInt(String(raw ?? "30"), 10);
  if (!Number.isFinite(n) || n < 1) return 30;
  return Math.min(n, 365);
}

export function parseFilterValue(raw, fallback = "All") {
  const v = String(raw ?? fallback).trim();
  return v.length ? v : fallback;
}

export function parseActivityCenterFilters(query = {}) {
  return {
    supplierFilter: parseFilterValue(
      query.supplier_id ?? query.supplier_name ?? query.supplier,
      "All",
    ),
    roleFilter: parseFilterValue(query.role_name ?? query.role, "All"),
    periodDays: parsePeriodDays(query.period_days ?? query.period),
  };
}

const LOGIN_ONLY = `al.event_type = 'login'`;

const LOGS_IN_PERIOD = `
  al.created_at >= NOW() - ($3::text || ' days')::interval
  AND al.created_at <= NOW()
`;

export async function queryActivitySummary(
  pool,
  supplierFilter,
  roleFilter,
  periodDays,
) {
  const query = `
    WITH scoped_users AS (
      ${SCOPED_USER_IDS}
    ),
    eligible_count AS (
      SELECT COUNT(*)::int AS user_count FROM scoped_users
    ),
    logins_by_user AS (
      SELECT
        al.user_id,
        COUNT(*)::int AS sessions
      FROM public.app_activity_logs al
      INNER JOIN scoped_users su ON su.user_id = al.user_id
      WHERE ${LOGIN_ONLY}
        AND ${LOGS_IN_PERIOD}
      GROUP BY al.user_id
    ),
    page_views_by_user AS (
      SELECT
        al.user_id,
        COUNT(*) FILTER (
          WHERE al.event_type IN ('page_view', 'view')
            OR al.action IN ('view', 'navigate')
        )::int AS page_views
      FROM public.app_activity_logs al
      INNER JOIN scoped_users su ON su.user_id = al.user_id
      WHERE ${LOGS_IN_PERIOD}
      GROUP BY al.user_id
    ),
    merged_metrics AS (
      SELECT
        COALESCE(l.user_id, p.user_id) AS user_id,
        COALESCE(l.sessions, 0)::int AS sessions,
        COALESCE(p.page_views, 0)::int AS page_views
      FROM logins_by_user l
      FULL OUTER JOIN page_views_by_user p ON p.user_id = l.user_id
    ),
    heavy_threshold AS (
      SELECT COALESCE(
        PERCENTILE_CONT(0.80) WITHIN GROUP (ORDER BY page_views),
        0
      ) AS threshold
      FROM merged_metrics
      WHERE page_views > 0
    )
    SELECT
      ec.user_count AS eligible_users,
      COALESCE((SELECT COUNT(*)::int FROM logins_by_user), 0) AS active_users,
      COALESCE((SELECT COUNT(*)::int FROM logins_by_user), 0) AS users_with_activity,
      COALESCE((SELECT SUM(sessions)::int FROM logins_by_user), 0) AS total_sessions,
      COALESCE((SELECT SUM(page_views)::int FROM merged_metrics), 0) AS page_views,
      (
        SELECT COUNT(*)::int
        FROM merged_metrics mm
        CROSS JOIN heavy_threshold ht
        WHERE mm.page_views >= ht.threshold
          AND mm.page_views > 0
          AND ht.threshold > 0
      ) AS high_engagement_users,
      CASE
        WHEN ec.user_count > 0
        THEN ROUND(
          100.0 * COALESCE((SELECT COUNT(*) FROM logins_by_user), 0) / ec.user_count
        )::int
        ELSE 0
      END AS adoption_rate
    FROM eligible_count ec;
  `;
  const { rows } = await pool.query(query, [
    supplierFilter,
    roleFilter,
    periodDays,
  ]);
  return rows[0] || {};
}

const SESSION_TREND_WINDOWS = [
  { key: "today", label: "Today", days: 0 },
  { key: "7d", label: "Last 7 days", days: 7 },
  { key: "30d", label: "Last 30 days", days: 30 },
  { key: "90d", label: "Last 90 days", days: 90 },
];

export async function querySessionTrend(pool, supplierFilter, roleFilter) {
  const query = `
    WITH scoped_users AS (
      ${SCOPED_USER_IDS}
    ),
    windows AS (
      SELECT
        1 AS ord,
        'Today'::text AS label,
        date_trunc('day', NOW()) AS window_start,
        NOW() AS window_end
      UNION ALL
      SELECT 2, 'Last 7 days', NOW() - INTERVAL '7 days', NOW()
      UNION ALL
      SELECT 3, 'Last 30 days', NOW() - INTERVAL '30 days', NOW()
      UNION ALL
      SELECT 4, 'Last 90 days', NOW() - INTERVAL '90 days', NOW()
    )
    SELECT
      w.ord,
      w.label,
      COUNT(al.id)::int AS sessions,
      COUNT(DISTINCT al.user_id)::int AS users
    FROM windows w
    LEFT JOIN public.app_activity_logs al
      ON ${LOGIN_ONLY}
     AND al.created_at >= w.window_start
     AND al.created_at <= w.window_end
     AND EXISTS (
       SELECT 1 FROM scoped_users su WHERE su.user_id = al.user_id
     )
    GROUP BY w.ord, w.label
    ORDER BY w.ord;
  `;
  const { rows } = await pool.query(query, [supplierFilter, roleFilter]);
  const byOrd = new Map(
    rows.map((r) => [
      Number(r.ord),
      { sessions: r.sessions ?? 0, users: r.users ?? 0 },
    ]),
  );
  return SESSION_TREND_WINDOWS.map((win, idx) => {
    const bucket = byOrd.get(idx + 1) ?? { sessions: 0, users: 0 };
    return {
      key: win.key,
      label: win.label,
      sessions: bucket.sessions,
      users: bucket.users,
    };
  });
}

export async function queryActiveByRole(
  pool,
  supplierFilter,
  roleFilter,
  periodDays,
) {
  const query = `
    WITH scoped_users AS (
      ${SCOPED_USER_IDS}
    ),
    role_from_user_role AS (
      SELECT DISTINCT ON (ur.user_id)
        ur.user_id,
        r.name AS role
      FROM public.user_role ur
      INNER JOIN public.roles r
        ON r.id = ur.role_id
      INNER JOIN scoped_users su ON su.user_id = ur.user_id
      WHERE ur.deleted_at IS NULL
      ORDER BY ur.user_id, r.name ASC
    ),
    users_with_login AS (
      SELECT DISTINCT al.user_id
      FROM public.app_activity_logs al
      INNER JOIN scoped_users su ON su.user_id = al.user_id
      WHERE ${LOGIN_ONLY}
        AND ${LOGS_IN_PERIOD}
    )
    SELECT
      rfr.role,
      COUNT(*)::int AS count
    FROM role_from_user_role rfr
    INNER JOIN users_with_login uwl ON uwl.user_id = rfr.user_id
    GROUP BY rfr.role
    ORDER BY count DESC, rfr.role ASC;
  `;
  const { rows } = await pool.query(query, [
    supplierFilter,
    roleFilter,
    periodDays,
  ]);
  return rows.map((r) => ({ role: r.role, count: r.count ?? 0 }));
}

export async function queryEngagementRows(
  pool,
  supplierFilter,
  roleFilter,
  periodDays,
) {
  const query = `
    WITH scoped_users AS (
      ${SCOPED_USER_IDS}
    ),
    users_with_role AS (
      SELECT DISTINCT ON (u.id)
        u.id AS user_id,
        u.display_name,
        u.email,
        r.name AS role,
        COALESCE(d.distributor_name, 'Depletions') AS company
      FROM public.users u
      INNER JOIN scoped_users su ON su.user_id = u.id
      INNER JOIN public.user_role ur
        ON ur.user_id = u.id
       AND ur.deleted_at IS NULL
      INNER JOIN public.roles r
        ON r.id = ur.role_id
      LEFT JOIN public.distributors d
        ON d.id = ur.distributor_id
       AND d.deleted_at IS NULL
      WHERE u.deleted_at IS NULL
      ORDER BY u.id, r.name ASC NULLS LAST
    ),
    logins_in_period AS (
      SELECT DISTINCT al.user_id
      FROM public.app_activity_logs al
      INNER JOIN scoped_users su ON su.user_id = al.user_id
      WHERE ${LOGIN_ONLY}
        AND ${LOGS_IN_PERIOD}
    ),
    log_metrics AS (
      SELECT
        al.user_id,
        COUNT(*) FILTER (WHERE ${LOGIN_ONLY})::int AS sessions,
        COUNT(*) FILTER (
          WHERE al.event_type IN ('page_view', 'view')
            OR al.action IN ('view', 'navigate')
        )::int AS page_views,
        COUNT(DISTINCT (al.created_at AT TIME ZONE 'UTC')::date)
          FILTER (WHERE ${LOGIN_ONLY})::int AS active_days,
        MAX(al.created_at) FILTER (WHERE ${LOGIN_ONLY}) AS last_login_at
      FROM public.app_activity_logs al
      INNER JOIN scoped_users su ON su.user_id = al.user_id
      WHERE ${LOGS_IN_PERIOD}
      GROUP BY al.user_id
    ),
    heavy_threshold AS (
      SELECT COALESCE(
        PERCENTILE_CONT(0.80) WITHIN GROUP (ORDER BY page_views),
        0
      ) AS threshold
      FROM log_metrics
      WHERE page_views > 0
    )
    SELECT
      uwr.user_id::text AS id,
      COALESCE(NULLIF(BTRIM(uwr.display_name), ''), uwr.email, 'User') AS name,
      uwr.email,
      COALESCE(uwr.role, '-') AS role,
      COALESCE(uwr.company, '-') AS company,
      COALESCE(lm.sessions, 0)::int AS sessions,
      COALESCE(lm.page_views, 0)::int AS page_views,
      COALESCE(lm.active_days, 0)::int AS active_days,
      lm.last_login_at,
      CASE
        WHEN COALESCE(lm.sessions, 0) = 0 AND COALESCE(lm.page_views, 0) = 0 THEN 'inactive'
        WHEN COALESCE(lm.page_views, 0) >= ht.threshold
          AND ht.threshold > 0 THEN 'heavy'
        ELSE 'frequent'
      END AS engagement
    FROM users_with_role uwr
    INNER JOIN logins_in_period lip ON lip.user_id = uwr.user_id
    INNER JOIN log_metrics lm ON lm.user_id = uwr.user_id
    CROSS JOIN heavy_threshold ht
    ORDER BY COALESCE(lm.sessions, 0) DESC, name ASC;
  `;
  const { rows } = await pool.query(query, [
    supplierFilter,
    roleFilter,
    periodDays,
  ]);
  return rows.map((row) => ({
    id: row.id,
    name: row.name?.trim() || row.email || "User",
    email: row.email,
    role: row.role,
    company: row.company,
    sessions: row.sessions,
    pageViews: row.page_views,
    activeDays: row.active_days,
    lastAccess: formatLastAccess(row.last_login_at),
    lastAccessDaysAgo: daysSince(row.last_login_at),
    lastAccessAt: row.last_login_at,
    engagement: row.engagement,
  }));
}

function daysSince(value) {
  if (!value) return 9999;
  const t = new Date(value).getTime();
  if (Number.isNaN(t)) return 9999;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

function formatLastAccess(value) {
  if (!value) return "-";
  const days = daysSince(value);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 14) return `${days} days ago`;
  return new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
}

export async function fetchActivityCenterDashboard(pool, filters) {
  const { supplierFilter, roleFilter, periodDays } = filters;
  const params = [supplierFilter, roleFilter, periodDays];

  const [summary, sessionTrend, activeByRole, engagementRows] =
    await Promise.all([
      queryActivitySummary(pool, ...params),
      querySessionTrend(pool, supplierFilter, roleFilter),
      queryActiveByRole(pool, ...params),
      // User Engagement table applies its own role filter in the UI.
      queryEngagementRows(pool, supplierFilter, "All", periodDays),
    ]);

  return {
    filters: {
      supplier_id: supplierFilter,
      role_name: roleFilter,
      period_days: periodDays,
    },
    summary: {
      eligible_users: summary.eligible_users ?? 0,
      active_users: summary.active_users ?? 0,
      users_with_activity: summary.users_with_activity ?? 0,
      total_sessions: summary.total_sessions ?? 0,
      page_views: summary.page_views ?? 0,
      high_engagement_users: summary.high_engagement_users ?? 0,
      adoption_rate: summary.adoption_rate ?? 0,
      eligibleUsers: summary.eligible_users ?? 0,
      activeUsers: summary.active_users ?? 0,
      usersWithActivity: summary.users_with_activity ?? 0,
      totalSessions: summary.total_sessions ?? 0,
      pageViews: summary.page_views ?? 0,
      heavyUsers: summary.high_engagement_users ?? 0,
      adoptionRate: summary.adoption_rate ?? 0,
    },
    sessionTrend,
    activeByRole,
    engagementRows,
  };
}
