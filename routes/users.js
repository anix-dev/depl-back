import express from "express";
import { getPool } from "../db.js";
import { getHelmsmanAppId } from "../lib/userAccess.js";
export const router = express.Router();
const pool = getPool();
router.get("/", async (req, res) => {
  try {
    const email = req.query.email?.trim();
    if (!email) {
      return res.status(400).send("Email is required");
    }
    const response = await pool.query(
      `SELECT * FROM users WHERE TRIM(email) = $1 AND deleted_at IS NULL`,
      [email],
    );
    if (!response.rows.length) {
      return res.status(404).send("User not found");
    }
    const user = response.rows[0];
    const helmsmanAppId = await getHelmsmanAppId();
    const responseAccounts = await pool.query(
      `
      SELECT 
          ur.id,
          ur.user_id,
          ur.role_id,
          COALESCE(ur.supplier_id, dr.supplier_id) AS agent_of_id,
          r.name AS agent_of_type,
          s.name,
          s.supplier_status,
          s.monday_id,
          s.production_board_id,
          s.ImagePath,
          COALESCE(ur.distributor_id, u.distributor_id) AS distributor_id,
          dist.name AS distributor_name,
          COALESCE(ur.app_id, r.app_id, $2) AS app_id
      FROM user_role ur
      INNER JOIN users u ON u.id = ur.user_id
      LEFT JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
      LEFT JOIN distributors dist
        ON dist.id = COALESCE(ur.distributor_id, u.distributor_id)
        AND dist.deleted_at IS NULL
      LEFT JOIN LATERAL (
        SELECT dr0.supplier_id
        FROM distribution_relationships dr0
        INNER JOIN suppliers s0 ON s0.id = dr0.supplier_id AND s0.deleted_at IS NULL
        WHERE dr0.distributor_id = COALESCE(ur.distributor_id, u.distributor_id)
          AND dr0.deleted_at IS NULL
        ORDER BY dr0.id ASC
        LIMIT 1
      ) dr ON COALESCE(ur.distributor_id, u.distributor_id) IS NOT NULL
      LEFT JOIN suppliers s
        ON s.id = COALESCE(ur.supplier_id, dr.supplier_id)
        AND s.deleted_at IS NULL
      WHERE ur.user_id = $1
        AND ur.deleted_at IS NULL
        AND COALESCE(ur.app_id, r.app_id, $2) = $2
      ORDER BY s.name NULLS LAST;
      `,
      [user.id, helmsmanAppId],
    );
    if (!responseAccounts.rows.length) {
      return res.status(200).send({
        user,
        accounts: [],
      });
    }
    res.status(200).send({
      user,
    });
  } catch (error) {
    console.error("API error:", error);
    res.status(500).send("Error");
  }
});
