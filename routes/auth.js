import express from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import multer from "multer";
import { getPool } from "../db.js";
import { assertLoginRoleAccess } from "../lib/userAccess.js";
import { writeAppActivityLog } from "../lib/appActivityLog.js";

export const router = express.Router();
const pool = getPool();

const parseMultipart = multer().none();
function parseAuthForm(req, res, next) {
  const type = String(req.headers["content-type"] || "").toLowerCase();
  if (type.includes("multipart/form-data")) {
    return parseMultipart(req, res, next);
  }
  return next();
}

const ACCESS_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || "2d";
const REFRESH_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || "10d";

const generateAccessToken = (userId) =>
  jwt.sign(
    { userId, typ: "access" },
    process.env.JWT_SECRET,
    { expiresIn: ACCESS_EXPIRES_IN }
  );
const generateRefreshToken = (userId) => {
  const secret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;
  return jwt.sign(
    { userId, typ: "refresh" },
    secret,
    { expiresIn: REFRESH_EXPIRES_IN }
  );
};
const issueTokenPair = (userId) => {
  const accessToken = generateAccessToken(userId);
  const refreshToken = generateRefreshToken(userId);
  return {
    token: accessToken,
    accessToken,
    refreshToken,
  };
};

const ALLOW_OPEN_SIGNUP =
  String(process.env.AUTH_ALLOW_SIGNUP ?? "true").toLowerCase() !== "false";

function readBodyObject(req) {
  let body = req.body;
  if (typeof body === "string" && body.trim()) {
    try {
      body = JSON.parse(body);
    } catch {
      return {};
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return {};
  if (body.data && typeof body.data === "object" && !Array.isArray(body.data)) {
    return { ...body, ...body.data };
  }
  return body;
}

function pickField(body, keys) {
  for (const key of keys) {
    const value = body?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && !value.trim()) continue;
    return value;
  }
  return undefined;
}

function parseOptionalId(value) {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function normalizeAuthCredentials(req) {
  const body = readBodyObject(req);
  const nested =
    body.user && typeof body.user === "object" && !Array.isArray(body.user)
      ? body.user
      : null;
  const sources = nested ? [nested, body] : [body];

  const pick = (...keys) => {
    for (const source of sources) {
      const value = pickField(source, keys);
      if (value !== undefined) return value;
    }
    return undefined;
  };

  const emailRaw = pick("email", "Email", "user_email", "userEmail");
  const passwordRaw = pick(
    "password",
    "Password",
    "new_password",
    "newPassword",
  );
  const displayNameRaw = pick(
    "display_name",
    "displayname",
    "displayName",
    "name",
    "full_name",
    "fullName",
  );
  const firstname = pick("firstname", "firstName", "first_name");
  const lastname = pick("lastname", "lastName", "last_name");
  const fromParts = [firstname, lastname].filter(Boolean).join(" ").trim();
  const accountTypeRaw = pick("account_type", "accountType");
  const uploadedByRaw = pick("uploaded_by", "uploadedBy");

  const email = emailRaw ? String(emailRaw).trim().toLowerCase() : "";

  return {
    email,
    password: passwordRaw != null ? String(passwordRaw) : "",
    displayName: String(displayNameRaw || fromParts || "").trim(),
    accountType: accountTypeRaw
      ? String(accountTypeRaw).trim().toUpperCase()
      : "HUMAN",
    uploadedBy: parseOptionalId(uploadedByRaw),
  };
}

function resolveDisplayName(displayName, email) {
  const raw = String(displayName || "").trim();
  if (raw) return raw;
  const local = String(email || "").split("@")[0]?.trim();
  return local || "User";
}

function splitDisplayName(displayName) {
  const parts = String(displayName || "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return {
    firstname: parts[0] || null,
    lastname: parts.length > 1 ? parts.slice(1).join(" ") : null,
  };
}

function toPublicUser(row) {
  if (!row) return null;
  const { password, ...rest } = row;
  const displayName = String(rest.display_name || "").trim();
  const names = splitDisplayName(displayName);
  return {
    ...rest,
    display_name: displayName || rest.email,
    firstname: names.firstname,
    lastname: names.lastname,
  };
}

router.post("/register", parseAuthForm, async (req, res) => {
  const { displayName, email, password, accountType, uploadedBy } =
    normalizeAuthCredentials(req);
  try {
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: "Valid email is required" });
    }
    if (!password || password.length < 8) {
      return res
        .status(400)
        .json({ error: "Password must be at least 8 characters" });
    }

    const resolvedName = resolveDisplayName(displayName, email);
 

    const hashedPassword = await bcrypt.hash(password, 10);
    const existing = await pool.query(
      `SELECT id, email, display_name, password
       FROM users
       WHERE LOWER(BTRIM(email::text)) = $1
         AND deleted_at IS NULL
       LIMIT 1`,
      [email],
    );

    let userRow;

    if (existing.rows.length > 0) {
      if (existing.rows[0].password) {
        return res.status(400).json({
          error: "An account with this email already exists",
        });
      }
      const update = await pool.query(
        `UPDATE users
         SET password = $1,
             display_name = COALESCE(NULLIF($2, ''), display_name),
             uploaded_by = COALESCE($3, uploaded_by),
             updated_at = NOW()
         WHERE id = $4::bigint
         RETURNING id, email, display_name, account_type, updated_at`,
        [hashedPassword, resolvedName, uploadedBy, existing.rows[0].id],
      );
      userRow = update.rows[0];
    } else if (!ALLOW_OPEN_SIGNUP) {
      return res.status(400).json({
        error: "User does not exist. Check your invitation link or contact an admin.",
      });
    } else {
      const insert = await pool.query(
        `INSERT INTO users (display_name, email, password, account_type, uploaded_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, email, display_name, account_type, updated_at`,
        [resolvedName, email, hashedPassword, accountType || "HUMAN", uploadedBy],
      );
      userRow = insert.rows[0];
    }

    const tokens = issueTokenPair(userRow.id);
    res.status(201).json({ ...tokens, user: toPublicUser(userRow) });
  } catch (error) {
    console.error("Registration error:", error);
    if (error?.code === "23505") {
      return res.status(400).json({ error: "An account with this email already exists" });
    }
    res.status(500).json({ error: "Internal server error" });
  }
});
router.post("/forgot-password", parseAuthForm, async (req, res) => {
  const email = String(req.body?.email || "")
    .trim()
    .toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: "Valid email is required" });
  }
  const genericMessage =
    "If an account with that email exists, we sent a password reset link.";
  try {
    const userRes = await pool.query(
      `SELECT id, email, password
       FROM users
       WHERE LOWER(BTRIM(email::text)) = $1
         AND deleted_at IS NULL
       LIMIT 1`,
      [email]
    );
    const user = userRes.rows?.[0];
    if (user?.id) {
      const token = createPasswordResetToken(user.id, user.email);
      try {
        await sendPasswordResetEmail(user.email, token, req);
        if (process.env.NODE_ENV === "development") {
          console.log(
            `Password reset email sent to ${user.email} (user ${user.id})`
          );
        }
      } catch (mailErr) {
        console.error("Password reset email failed:", mailErr?.message || mailErr);
        return res.status(503).json({
          error: "Could not send reset email. Please try again later.",
        });
      }
    } else if (process.env.NODE_ENV === "development") {
      console.log(`Password reset requested for unknown email: ${email}`);
    }
    return res.json({ success: true, message: genericMessage });
  } catch (error) {
    console.error("Forgot password error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});
router.get("/reset-password/validate", async (req, res) => {
  const token = String(req.query?.token || "").trim();
  const payload = verifyPasswordResetToken(token);
  if (!payload) {
    return res.status(400).json({ valid: false, error: "Invalid or expired reset link" });
  }
  return res.json({ valid: true, email: payload.email || null });
});
router.post("/reset-password", parseAuthForm, async (req, res) => {
  const token = String(req.body?.token || "").trim();
  const password = String(req.body?.password || "");
  const payload = verifyPasswordResetToken(token);
  if (!payload) {
    return res.status(400).json({ error: "Invalid or expired reset link" });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters" });
  }
  try {
    const userRes = await pool.query(
      `SELECT id, password FROM users WHERE id = $1::int LIMIT 1`,
      [payload.userId]
    );
    const user = userRes.rows?.[0];
    if (!user) {
      return res.status(400).json({ error: "Invalid or expired reset link" });
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    await pool.query(
      `UPDATE users SET password = $1, updated_at = NOW() WHERE id = $2::int`,
      [hashedPassword, payload.userId]
    );
    return res.json({ success: true, message: "Password updated successfully" });
  } catch (error) {
    console.error("Reset password error:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
});
router.post("/login", parseAuthForm, async (req, res) => {
  const { email, password } = normalizeAuthCredentials(req);
  try {
    if (!email || !password) {
      return res.status(400).json({ error: "Email and password are required" });
    }
    const user = await pool.query(
      `SELECT * FROM users
       WHERE LOWER(BTRIM(email::text)) = $1
         AND deleted_at IS NULL
       LIMIT 1`,
      [email],
    );
    if (user.rows.length === 0) {
      return res.status(400).json({ error: "User not found" });
    }
    if (!user.rows[0].password) {
      return res.status(400).json({
        error: "Password is not set for this account. Please register first.",
      });
    }
    const isValidPassword = await bcrypt.compare(
      password,
      user.rows[0].password
    );
    if (!isValidPassword) {
      return res.status(400).json({ error: "Invalid credentials" });
    }

    const userId = user.rows[0].id;
    // const roleAccess = await assertLoginRoleAccess(userId, pool);
    // if (!roleAccess.ok) {
    //   return res.status(roleAccess.status || 403).json({
    //     error: roleAccess.error,
    //     roles: roleAccess.roles,
    //     permissions: roleAccess.permissions,
    //   });
    // }

    const tokens = issueTokenPair(userId);
    const publicUser = toPublicUser(user.rows[0]);

    await writeAppActivityLog(req, {
      event_type: "login",
      action: "login",
      route: "/login",
      success: true,
      user_id: userId,
      user_email: publicUser?.email ?? user.rows[0].email ?? null,
      metadata: { source: "depletions_auth_login" },
    });

    res.json({
      ...tokens,
      user: publicUser,
      // roles: roleAccess.roles,
      // permissions: roleAccess.permissions,
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});
