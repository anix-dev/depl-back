import express from "express";
import multer from "multer";
import {
  BRAND_LOGO_MAX_BYTES,
  getBrandLogoS3Bucket,
  putBrandLogoToS3,
  validateBrandLogoFile,
} from "../lib/brandLogoS3.js";
import {
  authUserId,
  createInviteTokenPair,
  invitationExpiresAt,
  loadInvitationPermissions,
  loadOnboardingEvents,
  loadOnboardingSteps,
  loadWorkspace,
  loadWorkspaceSettings,
  mapInvitationRow,
  mapOnboardingEventRow,
  mapOnboardingStepRow,
  mapSettingsRow,
  mapWorkspaceMemberRow,
  mapWorkspaceRow,
  markOnboardingStep,
  ONBOARDING_STEP_KEYS,
  parseSettingsBody,
  saveWorkspaceLogo,
  syncWorkspaceMemberFromInvitation,
  syncWorkspaceMembersFromInvitations,
  upsertWorkspaceSettings,
  writeOnboardingEvent,
  normalizePermissionModules,
  normalizeEmail,
  permissionLevelForAccess,
  pickField,
  readBodyObject,
  replaceInvitationPermissions,
  resolveOrCreateBrandWithId,
  resolveInvitationAccessLevel,
  resolveInvitationStatus,
  resolveWorkspaceRegion,
  resolveWorkspaceStatus,
  brandOnboardingPool as pool,
} from "../lib/brandOnboarding.js";

export const router = express.Router();

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: BRAND_LOGO_MAX_BYTES },
});

function requireUserId(req, res) {
  const userId = authUserId(req);
  if (!userId) {
    res.status(401).json({
      success: false,
      error: "Authenticated user is required",
    });
    return null;
  }
  return userId;
}

function parseWorkspaceBody(body) {
  return {
    brandId: pickField(body, ["brandId", "brand_id"]),
    brandName: pickField(body, ["brandName", "brand_name"]),
    brandCode: pickField(body, ["brandCode", "brand_code"]),
    legalEntity: pickField(body, ["legalEntity", "legal_entity", "legal_entity_name"]),
    contactName: pickField(body, [
      "contactName",
      "contact_name",
      "primary_contact_name",
    ]),
    contactEmail: pickField(body, [
      "contactEmail",
      "contact_email",
      "primary_contact_email",
    ]),
    contactRole: pickField(body, [
      "contactRole",
      "contact_role",
      "primary_contact_title",
    ]),
    workspaceRegion: pickField(body, ["workspaceRegion", "workspace_region"]),
    reportingCurrency: pickField(body, [
      "reportingCurrency",
      "reporting_currency",
      "currency",
    ]),
    registrationMethod: pickField(body, [
      "registrationMethod",
      "registration_method",
    ]),
    notes: pickField(body, ["notes"]),
    status: pickField(body, ["status"]),
  };
}

function parseInvitationBody(body) {
  return {
    adminName: pickField(body, [
      "adminName",
      "admin_name",
      "invitee_name",
      "inviteeName",
    ]),
    adminEmail: pickField(body, [
      "adminEmail",
      "admin_email",
      "invitee_email",
      "inviteeEmail",
    ]),
    adminRole: pickField(body, [
      "adminRole",
      "admin_role",
      "invitee_title",
      "inviteeTitle",
    ]),
    accessLevel: pickField(body, ["accessLevel", "access_level"]) || "brand-admin",
    permissions: body?.permissions ?? body?.permissionModules ?? body?.modules,
    status: pickField(body, ["status"]),
    expiresInDays: pickField(body, ["expiresInDays", "expires_in_days"]),
  };
}

function validateWorkspacePayload(payload) {
  const missing = [];
  if (!payload.brandId && (!payload.brandName || !payload.brandCode)) {
    missing.push("brandName and brandCode");
  }
  if (!payload.contactEmail) missing.push("contactEmail");
  if (!payload.contactName) missing.push("contactName");
  return missing;
}

function validateInvitationPayload(payload) {
  const missing = [];
  if (!payload.adminName) missing.push("adminName");
  if (!payload.adminEmail) missing.push("adminEmail");
  return missing;
}

async function fetchBrandMeta(client, brandId) {
  const { rows: columnRows } = await client.query(
    `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'brands'
    `,
  );
  const names = new Set(columnRows.map((row) => row.column_name));
  if (!names.size) return {};

  const nameCol = names.has("brand_name")
    ? "brand_name"
    : names.has("name")
      ? "name"
      : null;
  const codeCol = names.has("brand_code")
    ? "brand_code"
    : names.has("code")
      ? "code"
      : null;
  if (!nameCol && !codeCol) return {};

  const activeClause = names.has("deleted_at") ? "AND deleted_at IS NULL" : "";

  const selectCols = [
    nameCol ? `${nameCol} AS brand_name` : "NULL::text AS brand_name",
    codeCol ? `${codeCol} AS brand_code` : "NULL::text AS brand_code",
  ];

  const { rows } = await client.query(
    `
    SELECT id, ${selectCols.join(", ")}
    FROM brands
    WHERE id = $1::bigint ${activeClause}
    LIMIT 1
    `,
    [brandId],
  );
  return rows[0] || {};
}

router.post("/workspaces", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const body = readBodyObject(req);
  const payload = parseWorkspaceBody(body);
  const missing = validateWorkspacePayload(payload);
  if (missing.length) {
    return res.status(400).json({
      success: false,
      error: `Missing required fields: ${missing.join(", ")}`,
    });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const brand = await resolveOrCreateBrandWithId(client, {
      brandId: payload.brandId,
      brandName: payload.brandName,
      brandCode: payload.brandCode,
      userId,
    });

    const workspaceStatus = await resolveWorkspaceStatus(
      client,
      payload.status,
      "create",
    );

    const insert = await client.query(
      `
      INSERT INTO brand_workspaces (
        brand_id,
        legal_entity_name,
        primary_contact_name,
        primary_contact_email,
        primary_contact_title,
        workspace_region,
        reporting_currency,
        registration_method,
        notes,
        status,
        created_by,
        updated_by
      )
      VALUES (
        $1::bigint,
        $2,
        $3,
        $4,
        $5,
        $6,
        $7,
        COALESCE($8, 'onboarding'),
        $9,
        $10,
        $11::bigint,
        $11::bigint
      )
      RETURNING *
      `,
      [
        brand.id,
        payload.legalEntity || null,
        payload.contactName,
        normalizeEmail(payload.contactEmail),
        payload.contactRole || null,
        resolveWorkspaceRegion(payload.workspaceRegion),
        (payload.reportingCurrency || "USD").slice(0, 3).toUpperCase(),
        payload.registrationMethod || null,
        payload.notes || null,
        workspaceStatus,
        userId,
      ],
    );

    const row = insert.rows[0];
    await markOnboardingStep(client, {
      workspaceId: row.id,
      stepKey: ONBOARDING_STEP_KEYS.workspace,
      userId,
      completed: true,
    });
    await writeOnboardingEvent(client, {
      workspaceId: row.id,
      stepKey: ONBOARDING_STEP_KEYS.workspace,
      eventType: "workspace_created",
      details: { brandId: brand.id, status: workspaceStatus },
      userId,
    });

    await client.query("COMMIT");

    const brandMeta = await fetchBrandMeta(pool, row.brand_id);

    return res.status(201).json({
      success: true,
      data: {
        workspace: mapWorkspaceRow(row, { ...brandMeta, ...brand }),
        step: 1,
        nextStep: "invite-admin",
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("POST /api/brand-onboarding/workspaces:", err);
    return res.status(err.statusCode || 500).json({
      success: false,
      error: err?.message || "Failed to create brand workspace",
    });
  } finally {
    client.release();
  }
});

router.get("/workspaces/:workspaceId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }

  try {
    const row = await loadWorkspace(workspaceId);
    if (!row) {
      return res.status(404).json({ success: false, error: "Workspace not found" });
    }

    const brandMeta = await fetchBrandMeta(pool, row.brand_id);
    const invitations = await pool.query(
      `
      SELECT *
      FROM brand_workspace_invitations
      WHERE workspace_id = $1::bigint AND deleted_at IS NULL
      ORDER BY created_at DESC
      `,
      [workspaceId],
    );

    const invitationData = [];
    for (const invite of invitations.rows) {
      const permissions = await loadInvitationPermissions(invite.id);
      invitationData.push(mapInvitationRow(invite, permissions));
    }

    const settingsRow = await loadWorkspaceSettings(workspaceId);
    const steps = await loadOnboardingSteps(workspaceId);
    const events = await loadOnboardingEvents(workspaceId, pool, 20);
    const memberRows = await pool.query(
      `
      SELECT *
      FROM brand_workspace_members
      WHERE workspace_id = $1::bigint AND deleted_at IS NULL
      ORDER BY id ASC
      `,
      [workspaceId],
    );

    return res.json({
      success: true,
      data: {
        workspace: mapWorkspaceRow(row, brandMeta),
        invitations: invitationData,
        settings: mapSettingsRow(settingsRow),
        steps: steps.map(mapOnboardingStepRow),
        events: events.map(mapOnboardingEventRow),
        members: memberRows.rows.map(mapWorkspaceMemberRow),
      },
    });
  } catch (err) {
    console.error("GET /api/brand-onboarding/workspaces/:id:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load workspace",
    });
  }
});

router.patch("/workspaces/:workspaceId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }

  const body = readBodyObject(req);
  const payload = parseWorkspaceBody(body);

  try {
    const existing = await loadWorkspace(workspaceId);
    if (!existing) {
      return res.status(404).json({ success: false, error: "Workspace not found" });
    }

    let nextStatus = payload.status ?? null;
    if (nextStatus) {
      nextStatus = await resolveWorkspaceStatus(pool, nextStatus, "create");
    }

    const update = await pool.query(
      `
      UPDATE brand_workspaces
      SET
        legal_entity_name = COALESCE($2, legal_entity_name),
        primary_contact_name = COALESCE($3, primary_contact_name),
        primary_contact_email = COALESCE($4, primary_contact_email),
        primary_contact_title = COALESCE($5, primary_contact_title),
        workspace_region = COALESCE($6, workspace_region),
        reporting_currency = COALESCE($7, reporting_currency),
        registration_method = COALESCE($8, registration_method),
        notes = COALESCE($9, notes),
        status = COALESCE($10, status),
        updated_by = $11::bigint,
        updated_at = NOW()
      WHERE id = $1::bigint AND deleted_at IS NULL
      RETURNING *
      `,
      [
        workspaceId,
        payload.legalEntity ?? null,
        payload.contactName ?? null,
        payload.contactEmail ? normalizeEmail(payload.contactEmail) : null,
        payload.contactRole ?? null,
        payload.workspaceRegion !== undefined
          ? resolveWorkspaceRegion(payload.workspaceRegion)
          : null,
        payload.reportingCurrency
          ? String(payload.reportingCurrency).slice(0, 3).toUpperCase()
          : null,
        payload.registrationMethod ?? null,
        payload.notes ?? null,
        nextStatus,
        userId,
      ],
    );

    const brandMeta = await fetchBrandMeta(pool, update.rows[0].brand_id);

    return res.json({
      success: true,
      data: {
        workspace: mapWorkspaceRow(update.rows[0], brandMeta),
        step: 1,
      },
    });
  } catch (err) {
    console.error("PATCH /api/brand-onboarding/workspaces/:id:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to update workspace",
    });
  }
});

router.post("/workspaces/:workspaceId/invitations", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }

  const body = readBodyObject(req);
  const payload = parseInvitationBody(body);
  const missing = validateInvitationPayload(payload);
  if (missing.length) {
    return res.status(400).json({
      success: false,
      error: `Missing required fields: ${missing.join(", ")}`,
    });
  }

  const modules = normalizePermissionModules(payload.permissions, payload.accessLevel);
  if (!modules.length) {
    return res.status(400).json({
      success: false,
      error: "At least one permission module is required",
    });
  }

  const permissionLevel = permissionLevelForAccess(payload.accessLevel);
  const { token, tokenHash } = createInviteTokenPair();
  const expiresAt = invitationExpiresAt(
    Number.parseInt(String(payload.expiresInDays || "7"), 10) || 7,
  );

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const workspace = await loadWorkspace(workspaceId, client);
    if (!workspace) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "Workspace not found" });
    }

    const invitationStatus = await resolveInvitationStatus(client, payload.status);
    const workspaceStatus = await resolveWorkspaceStatus(client, null, "after_invite");
    const accessLevel = await resolveInvitationAccessLevel(client, payload.accessLevel);

    const inviteInsert = await client.query(
      `
      INSERT INTO brand_workspace_invitations (
        workspace_id,
        invitee_name,
        invitee_email,
        invitee_title,
        access_level,
        status,
        token_hash,
        expires_at,
        created_by,
        updated_by
      )
      VALUES (
        $1::bigint,
        $2,
        $3,
        $4,
        $5,
        COALESCE($6, 'pending'),
        $7,
        $8,
        $9::bigint,
        $9::bigint
      )
      RETURNING *
      `,
      [
        workspaceId,
        payload.adminName,
        normalizeEmail(payload.adminEmail),
        payload.adminRole || null,
        accessLevel,
        invitationStatus,
        tokenHash,
        expiresAt,
        userId,
      ],
    );

    const invitation = inviteInsert.rows[0];

    await replaceInvitationPermissions(
      client,
      invitation.id,
      modules,
      permissionLevel,
      userId,
    );

    await client.query(
      `
      UPDATE brand_workspaces
      SET status = $3,
          updated_by = $2::bigint,
          updated_at = NOW()
      WHERE id = $1::bigint AND deleted_at IS NULL
      `,
      [workspaceId, userId, workspaceStatus],
    );

    await markOnboardingStep(client, {
      workspaceId,
      stepKey: ONBOARDING_STEP_KEYS.invite,
      userId,
      completed: true,
    });
    await writeOnboardingEvent(client, {
      workspaceId,
      stepKey: ONBOARDING_STEP_KEYS.invite,
      eventType: "invitation_saved",
      details: { invitationId: invitation.id, emailSent: false },
      userId,
    });

    const memberSync = await syncWorkspaceMemberFromInvitation(client, {
      invitation,
      actorUserId: userId,
      markActive: false,
    });

    await client.query("COMMIT");

    const permissions = await loadInvitationPermissions(invitation.id);

    return res.status(201).json({
      success: true,
      data: {
        invitation: mapInvitationRow(invitation, permissions),
        member: memberSync.member ?? null,
        memberSync,
        step: 2,
        nextStep: "brand-setup",
        emailSent: false,
        inviteToken: token,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("POST /api/brand-onboarding/.../invitations:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to create invitation",
    });
  } finally {
    client.release();
  }
});

router.get("/workspaces/:workspaceId/invitations", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }

  try {
    const workspace = await loadWorkspace(workspaceId);
    if (!workspace) {
      return res.status(404).json({ success: false, error: "Workspace not found" });
    }

    const { rows } = await pool.query(
      `
      SELECT *
      FROM brand_workspace_invitations
      WHERE workspace_id = $1::bigint AND deleted_at IS NULL
      ORDER BY created_at DESC
      `,
      [workspaceId],
    );

    const invitations = [];
    for (const row of rows) {
      const permissions = await loadInvitationPermissions(row.id);
      invitations.push(mapInvitationRow(row, permissions));
    }

    return res.json({
      success: true,
      data: { invitations },
    });
  } catch (err) {
    console.error("GET /api/brand-onboarding/.../invitations:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load invitations",
    });
  }
});

router.patch("/workspaces/:workspaceId/invitations/:invitationId", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  const invitationId = Number.parseInt(req.params.invitationId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }
  if (!Number.isFinite(invitationId) || invitationId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid invitation id" });
  }

  const body = readBodyObject(req);
  const payload = parseInvitationBody(body);
  const modules =
    payload.permissions !== undefined
      ? normalizePermissionModules(payload.permissions, payload.accessLevel)
      : null;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existing = await client.query(
      `
      SELECT *
      FROM brand_workspace_invitations
      WHERE id = $1::bigint
        AND workspace_id = $2::bigint
        AND deleted_at IS NULL
      LIMIT 1
      FOR UPDATE
      `,
      [invitationId, workspaceId],
    );

    if (!existing.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "Invitation not found" });
    }

    const permissionLevel = permissionLevelForAccess(payload.accessLevel);
    let resolvedAccessLevel = null;
    if (payload.accessLevel) {
      resolvedAccessLevel = await resolveInvitationAccessLevel(
        client,
        payload.accessLevel,
      );
    }

    const updated = await client.query(
      `
      UPDATE brand_workspace_invitations
      SET
        invitee_name = COALESCE($3, invitee_name),
        invitee_email = COALESCE($4, invitee_email),
        invitee_title = COALESCE($5, invitee_title),
        access_level = COALESCE($6, access_level),
        status = COALESCE($7, status),
        updated_by = $8::bigint,
        updated_at = NOW()
      WHERE id = $1::bigint AND workspace_id = $2::bigint AND deleted_at IS NULL
      RETURNING *
      `,
      [
        invitationId,
        workspaceId,
        payload.adminName ?? null,
        payload.adminEmail ? normalizeEmail(payload.adminEmail) : null,
        payload.adminRole ?? null,
        resolvedAccessLevel,
        payload.status ?? null,
        userId,
      ],
    );

    if (modules) {
      await replaceInvitationPermissions(
        client,
        invitationId,
        modules,
        permissionLevel,
        userId,
      );
    }

    const memberSync = await syncWorkspaceMemberFromInvitation(client, {
      invitation: updated.rows[0],
      actorUserId: userId,
      markActive: false,
    });

    await client.query("COMMIT");

    const permissions = await loadInvitationPermissions(invitationId);

    return res.json({
      success: true,
      data: {
        invitation: mapInvitationRow(updated.rows[0], permissions),
        member: memberSync.member ?? null,
        memberSync,
        step: 2,
        emailSent: false,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("PATCH /api/brand-onboarding/.../invitations/:id:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to update invitation",
    });
  } finally {
    client.release();
  }
});

router.post(
  "/workspaces/:workspaceId/logo",
  logoUpload.single("logo"),
  async (req, res) => {
    const userId = requireUserId(req, res);
    if (!userId) return;

    if (!getBrandLogoS3Bucket()) {
      return res.status(500).json({
        success: false,
        error: "BRAND_LOGO_S3_BUCKET is not configured",
      });
    }

    const workspaceId = Number.parseInt(req.params.workspaceId, 10);
    if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
      return res.status(400).json({ success: false, error: "Invalid workspace id" });
    }

    const file = req.file;
    if (!file) {
      return res.status(400).json({ success: false, error: "logo file is required" });
    }

    const typeCheck = validateBrandLogoFile(
      file.originalname,
      file.mimetype,
      file.size,
    );
    if (!typeCheck.ok) {
      return res.status(400).json({ success: false, error: typeCheck.error });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const workspace = await loadWorkspace(workspaceId, client);
      if (!workspace) {
        await client.query("ROLLBACK");
        return res.status(404).json({ success: false, error: "Workspace not found" });
      }

      const brandMeta = await fetchBrandMeta(client, workspace.brand_id);
      const uploaded = await putBrandLogoToS3({
        buffer: file.buffer,
        workspaceId,
        brandCode: brandMeta.brand_code || brandMeta.brand_name,
        fileName: file.originalname,
      });

      const settingsRow = await saveWorkspaceLogo(client, workspaceId, uploaded, userId);

      await writeOnboardingEvent(client, {
        workspaceId,
        stepKey: ONBOARDING_STEP_KEYS.setup,
        eventType: "settings_saved",
        details: {
          action: "logo_uploaded",
          logoKey: uploaded.key,
        },
        userId,
      });

      await client.query("COMMIT");

      return res.status(201).json({
        success: true,
        data: {
          settings: mapSettingsRow(settingsRow),
          logoUrl: uploaded.logoUrl,
        },
      });
    } catch (err) {
      await client.query("ROLLBACK");
      console.error("POST /api/brand-onboarding/workspaces/:id/logo:", err);
      return res.status(500).json({
        success: false,
        error: err?.message || "Failed to upload logo",
      });
    } finally {
      client.release();
    }
  },
);

router.get("/workspaces/:workspaceId/settings", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }

  try {
    const workspace = await loadWorkspace(workspaceId);
    if (!workspace) {
      return res.status(404).json({ success: false, error: "Workspace not found" });
    }

    const settingsRow = await loadWorkspaceSettings(workspaceId);
    return res.json({
      success: true,
      data: {
        settings: mapSettingsRow(settingsRow),
        workspaceId,
      },
    });
  } catch (err) {
    console.error("GET /api/brand-onboarding/workspaces/:id/settings:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load settings",
    });
  }
});

router.patch("/workspaces/:workspaceId/settings", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }

  const body = readBodyObject(req);
  const payload = parseSettingsBody(body);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const workspace = await loadWorkspace(workspaceId, client);
    if (!workspace) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "Workspace not found" });
    }

    const settingsRow = await upsertWorkspaceSettings(
      client,
      workspaceId,
      payload,
      userId,
    );

    await markOnboardingStep(client, {
      workspaceId,
      stepKey: ONBOARDING_STEP_KEYS.setup,
      userId,
      completed: true,
    });
    await writeOnboardingEvent(client, {
      workspaceId,
      stepKey: ONBOARDING_STEP_KEYS.setup,
      eventType: "settings_saved",
      details: { settingsId: settingsRow.id },
      userId,
    });

    await client.query("COMMIT");

    const workspaceRow = await loadWorkspace(workspaceId);
    const brandMeta = await fetchBrandMeta(pool, workspaceRow.brand_id);

    return res.json({
      success: true,
      data: {
        settings: mapSettingsRow(settingsRow),
        workspace: mapWorkspaceRow(workspaceRow, brandMeta),
        step: 3,
        nextStep: "completion",
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("PATCH /api/brand-onboarding/workspaces/:id/settings:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to save settings",
    });
  } finally {
    client.release();
  }
});

router.get("/workspaces/:workspaceId/progress", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }

  try {
    const workspace = await loadWorkspace(workspaceId);
    if (!workspace) {
      return res.status(404).json({ success: false, error: "Workspace not found" });
    }

    const steps = await loadOnboardingSteps(workspaceId);
    const events = await loadOnboardingEvents(workspaceId, pool, 50);

    return res.json({
      success: true,
      data: {
        steps: steps.map(mapOnboardingStepRow),
        events: events.map(mapOnboardingEventRow),
      },
    });
  } catch (err) {
    console.error("GET /api/brand-onboarding/workspaces/:id/progress:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to load progress",
    });
  }
});

router.post("/workspaces/:workspaceId/finish", async (req, res) => {
  const userId = requireUserId(req, res);
  if (!userId) return;

  const workspaceId = Number.parseInt(req.params.workspaceId, 10);
  if (!Number.isFinite(workspaceId) || workspaceId <= 0) {
    return res.status(400).json({ success: false, error: "Invalid workspace id" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const workspace = await loadWorkspace(workspaceId, client);
    if (!workspace) {
      await client.query("ROLLBACK");
      return res.status(404).json({ success: false, error: "Workspace not found" });
    }

    const workspaceStatus = await resolveWorkspaceStatus(client, null, "complete");

    await markOnboardingStep(client, {
      workspaceId,
      stepKey: ONBOARDING_STEP_KEYS.completion,
      userId,
      completed: true,
    });
    await writeOnboardingEvent(client, {
      workspaceId,
      stepKey: ONBOARDING_STEP_KEYS.completion,
      eventType: "onboarding_completed",
      details: { status: workspaceStatus },
      userId,
    });

    const { rows } = await client.query(
      `
      UPDATE brand_workspaces
      SET status = $2,
          activated_at = COALESCE(activated_at, NOW()),
          completed_at = COALESCE(completed_at, NOW()),
          updated_by = $3::bigint,
          updated_at = NOW()
      WHERE id = $1::bigint AND deleted_at IS NULL
      RETURNING *
      `,
      [workspaceId, workspaceStatus, userId],
    );

    const members = await syncWorkspaceMembersFromInvitations(
      client,
      workspaceId,
      userId,
      { markActive: true },
    );

    await client.query("COMMIT");

    const brandMeta = await fetchBrandMeta(pool, rows[0].brand_id);

    return res.json({
      success: true,
      data: {
        workspace: mapWorkspaceRow(rows[0], brandMeta),
        members,
        step: 4,
        completed: true,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("POST /api/brand-onboarding/workspaces/:id/finish:", err);
    return res.status(500).json({
      success: false,
      error: err?.message || "Failed to finish onboarding",
    });
  } finally {
    client.release();
  }
});

export default router;