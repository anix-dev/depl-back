import express from "express";
import { getPool } from "../db.js";

export const router = express.Router();
const pool = getPool();

router.post("/activity-logs", async (req, res) => {
  try {
    const {
      event_type,
      entity_type = null,
      entity_id = null,
      route = null,
      action = null,
      success = true,
      session_id = null,
      metadata = {},
      user_id = null,
      user_email = null,
      client_ip: bodyClientIp = null,
    } = req.body || {};
    if (!event_type) {
      return res.status(400).json({ error: "event_type is required" });
    }
    const forwardedFor = req.headers["x-forwarded-for"];
    const serverIp =
      (typeof forwardedFor === "string"
        ? forwardedFor.split(",")[0].trim()
        : forwardedFor) ||
      req.headers["x-real-ip"] ||
      req.headers["cf-connecting-ip"] ||
      req.socket?.remoteAddress ||
      null;
    const ip = bodyClientIp || serverIp || null;
    const ua = req.headers["user-agent"] || null;
    const finalUserId = req.user?.userId ?? req.user?.id ?? user_id;
    const finalUserEmail = req.user?.email ?? user_email;
    await pool.query(
      `
      INSERT INTO app_activity_logs
        (user_id, user_email, event_type, entity_type, entity_id, route, action, success, ip, user_agent, session_id, metadata)
      VALUES
        ($1,      $2,        $3,         $4,         $5,        $6,   $7,     $8,      $9, $10,        $11,       $12::jsonb)
      `,
      [
        finalUserId,
        finalUserEmail,
        String(event_type).slice(0, 100),
        entity_type != null ? String(entity_type).slice(0, 100) : null,
        entity_id != null ? String(entity_id).slice(0, 100) : null,
        route,
        action != null ? String(action).slice(0, 100) : null,
        !!success,
        ip,
        ua,
        session_id,
        JSON.stringify(metadata ?? {}),
      ],
    );
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error("activity log insert failed:", err);
    return res.status(201).json({ ok: true });
  }
});

export default router;
