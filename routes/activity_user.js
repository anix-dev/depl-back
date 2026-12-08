import express from "express";
import { getPool } from "../db.js";
import {
  fetchActivityCenterDashboard,
  parseActivityCenterFilters,
  parsePeriodDays,
  queryActivitySummary,
} from "../lib/activityCenterDashboard.js";
import { fetchUserActivityInsights } from "../lib/userActivityInsights.js";

export const router = express.Router();
const pool = getPool();

router.get("/summary", async (req, res) => {
  try {
    const filters = parseActivityCenterFilters(req.query);
    const row = await queryActivitySummary(
      pool,
      filters.supplierFilter,
      filters.roleFilter,
      filters.periodDays,
    );

    const eligible = row.eligible_users ?? 0;
    const active = row.active_users ?? 0;
    const withActivity = row.users_with_activity ?? 0;

    res.json({
      success: true,
      message: "Activity summary fetched successfully",
      filters: {
        supplier_id: filters.supplierFilter,
        role_name: filters.roleFilter,
        period_days: filters.periodDays,
      },
      data: {
        eligible_users: eligible,
        active_users: active,
        users_with_activity: withActivity,
        total_sessions: row.total_sessions ?? 0,
        page_views: row.page_views ?? 0,
        high_engagement_users: row.high_engagement_users ?? 0,
        adoption_rate: row.adoption_rate ?? 0,
        eligibleUsers: eligible,
        activeUsers: active,
        usersWithActivity: withActivity,
        totalSessions: row.total_sessions ?? 0,
        pageViews: row.page_views ?? 0,
        heavyUsers: row.high_engagement_users ?? 0,
        adoptionRate: row.adoption_rate ?? 0,
      },
    });
  } catch (error) {
    console.error("activity-user/summary:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch activity summary",
      error: error.message,
    });
  }
});

router.get("/dashboard", async (req, res) => {
  try {
    const filters = parseActivityCenterFilters(req.query);
    const data = await fetchActivityCenterDashboard(pool, filters);
    res.json({
      success: true,
      message: "Activity dashboard fetched successfully",
      ...data,
    });
  } catch (error) {
    console.error("activity-user/dashboard:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch activity dashboard",
      error: error.message,
    });
  }
});

router.get("/roles", async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT r.name
      FROM public.roles r
      ORDER BY r.name ASC
    `);
    res.json({
      success: true,
      message: "Roles fetched successfully",
      data: rows,
    });
  } catch (error) {
    console.error("activity-user/roles:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch roles",
      error: error.message,
    });
  }
});

router.get("/users/:userId/insights", async (req, res) => {
  try {
    const userId = Number.parseInt(String(req.params.userId), 10);
    if (!Number.isFinite(userId)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid user id" });
    }
    const periodDays = parsePeriodDays(
      req.query.period_days ?? req.query.period,
    );
    const data = await fetchUserActivityInsights(pool, userId, periodDays);
    if (!data) {
      return res
        .status(404)
        .json({ success: false, message: "User not found" });
    }
    res.json({
      success: true,
      message: "User activity insights fetched",
      ...data,
    });
  } catch (error) {
    console.error("activity-user/users/:userId/insights:", error);
    res.status(500).json({
      success: false,
      message: "Failed to fetch user activity insights",
      error: error.message,
    });
  }
});

export default router;
