import crypto from "crypto";
import { buildPublicObjectUrl } from "./depletionUploadS3.js";
import { getBrandLogoS3Region } from "./brandLogoS3.js";
import { getPool } from "../db.js";

const pool = getPool();

export const DEFAULT_PERMISSION_MODULES = [
  "products",
  "distributors",
  "depletions",
  "brand-settings",
];

export const DEFAULT_WORKSPACE_REGION = "not added";

export function resolveWorkspaceRegion(value) {
  const trimmed = String(value ?? "").trim();
  return trimmed || DEFAULT_WORKSPACE_REGION;
}

const BRAND_COLUMN_VARIANTS = [
  { name: "name", code: "code" },
  { name: "brand_name", code: "brand_code" },
];

const ACCESS_LEVEL_PERMISSION = {
  "brand-admin": "admin",
  "brand-editor": "edit",
  "brand-viewer": "view",
};

export function readBodyObject(req) {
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

export function pickField(body, keys) {
  for (const key of keys) {
    const value = body?.[key];
    if (value === undefined || value === null) continue;
    if (typeof value === "string" && !value.trim()) continue;
    return value;
  }
  return undefined;
}

export function parsePositiveInt(value) {
  if (value == null || value === "") return null;
  const n = Number.parseInt(String(value), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function authUserId(req) {
  const decoded = req.user || {};
  return parsePositiveInt(decoded.userId) || parsePositiveInt(decoded.id);
}

export function normalizeEmail(value) {
  return String(value || "")
    .trim()
    .toLowerCase();
}

export function permissionLevelForAccess(accessLevel) {
  const key = String(accessLevel || "brand-admin").trim().toLowerCase();
  return ACCESS_LEVEL_PERMISSION[key] || "view";
}

export function normalizePermissionModules(raw, accessLevel) {
  let modules = [];
  if (Array.isArray(raw)) {
    modules = raw.map((v) => String(v || "").trim()).filter(Boolean);
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        modules = parsed.map((v) => String(v || "").trim()).filter(Boolean);
      }
    } catch {
      modules = raw
        .split(/[,;\s]+/)
        .map((part) => part.trim())
        .filter(Boolean);
    }
  }
  if (!modules.length && String(accessLevel || "").toLowerCase() === "brand-admin") {
    return [...DEFAULT_PERMISSION_MODULES];
  }
  return [...new Set(modules)];
}

export function createInviteTokenPair() {
  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  return { token, tokenHash };
}

const constraintValueCache = new Map();

export async function loadCheckConstraintValues(client, constraintName) {
  if (constraintValueCache.has(constraintName)) {
    return constraintValueCache.get(constraintName);
  }

  const { rows } = await client.query(
    `
    SELECT pg_get_constraintdef(c.oid) AS def
    FROM pg_constraint c
    WHERE c.conname = $1
    LIMIT 1
    `,
    [constraintName],
  );

  const def = String(rows[0]?.def || "");
  const values = [...def.matchAll(/'([^']+)'/g)].map((match) => match[1]);
  const unique = [...new Set(values)];
  constraintValueCache.set(constraintName, unique);
  return unique;
}

function normalizeConstraintToken(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

export async function pickAllowedConstraintValue(
  client,
  constraintName,
  candidates,
  fallback = "pending",
  options = {},
) {
  const excludeTokens = new Set(
    (options.excludeTokens || []).map((value) => normalizeConstraintToken(value)),
  );
  const normalized = [
    ...new Set(candidates.map((v) => String(v || "").trim()).filter(Boolean)),
  ];
  const allowed = await loadCheckConstraintValues(client, constraintName);

  if (!allowed.length) {
    const fallbackPick =
      normalized.find(
        (value) => !excludeTokens.has(normalizeConstraintToken(value)),
      ) || fallback;
    return excludeTokens.has(normalizeConstraintToken(fallbackPick))
      ? fallback
      : fallbackPick;
  }

  const allowedByToken = new Map(
    allowed.map((value) => [normalizeConstraintToken(value), value]),
  );

  for (const candidate of normalized) {
    if (excludeTokens.has(normalizeConstraintToken(candidate))) continue;
    if (allowed.includes(candidate)) return candidate;
    const token = normalizeConstraintToken(candidate);
    if (allowedByToken.has(token)) return allowedByToken.get(token);
  }

  for (const value of allowed) {
    if (!excludeTokens.has(normalizeConstraintToken(value))) return value;
  }

  return fallback;
}

export async function pickAllowedStatus(client, constraintName, candidates) {
  return pickAllowedConstraintValue(client, constraintName, candidates, "pending");
}

const ACCESS_LEVEL_CANDIDATES = {
  "brand-admin": [
    "brand-admin",
    "brand_admin",
    "BRAND_ADMIN",
    "brand admin",
    "admin",
    "ADMIN",
  ],
  "brand-editor": [
    "brand-editor",
    "brand_editor",
    "BRAND_EDITOR",
    "brand editor",
    "editor",
    "EDITOR",
  ],
  "brand-viewer": [
    "brand-viewer",
    "brand_viewer",
    "BRAND_VIEWER",
    "brand viewer",
    "viewer",
    "VIEWER",
  ],
};

export function invitationAccessLevelCandidates(requested) {
  const key = String(requested || "brand-admin")
    .trim()
    .toLowerCase();
  const mapped = ACCESS_LEVEL_CANDIDATES[key] || [requested];
  return [
    requested,
    process.env.BRAND_INVITATION_ACCESS_LEVEL,
    ...mapped,
    ...Object.values(ACCESS_LEVEL_CANDIDATES).flat(),
  ].filter(Boolean);
}

export async function resolveInvitationAccessLevel(client, requested) {
  return pickAllowedConstraintValue(
    client,
    "brand_workspace_invitations_access_level_check",
    invitationAccessLevelCandidates(requested),
    "admin",
  );
}

export function mapAccessLevelForClient(dbValue) {
  const token = normalizeConstraintToken(dbValue);
  if (token.includes("admin")) return "brand-admin";
  if (token.includes("editor")) return "brand-editor";
  if (token.includes("viewer")) return "brand-viewer";
  return dbValue ?? "brand-admin";
}

const UI_TO_DB_MODULE_KEY = {
  products: "PRODUCTS_SKUS",
  distributors: "DISTRIBUTORS",
  depletions: "DEPLETIONS",
  "brand-settings": "BRAND_SETTINGS",
};

/** UI permission modules → DB module_key check constraint */
const MODULE_KEY_CANDIDATES = {
  products: [
    "PRODUCTS_SKUS",
    "products_skus",
    "products",
    "PRODUCTS",
  ],
  distributors: ["DISTRIBUTORS", "distributors", "DISTRIBUTOR"],
  depletions: ["DEPLETIONS", "depletions", "DEPLETION"],
  "brand-settings": [
    "BRAND_SETTINGS",
    "brand_settings",
    "brand-settings",
    "settings",
  ],
};

export function invitationModuleKeyCandidates(requested) {
  const raw = String(requested || "").trim();
  const key = raw.toLowerCase();
  const mapped = MODULE_KEY_CANDIDATES[key] || MODULE_KEY_CANDIDATES[raw] || [raw];
  return [
    raw,
    ...mapped,
    ...Object.values(MODULE_KEY_CANDIDATES).flat(),
  ].filter(Boolean);
}

export async function resolveInvitationModuleKey(client, requested) {
  const raw = String(requested || "").trim();
  const uiKey = raw.toLowerCase();
  const preferred = UI_TO_DB_MODULE_KEY[uiKey];
  const constraintName = "brand_invitation_permissions_module_key_check";

  if (preferred) {
    const allowed = await loadCheckConstraintValues(client, constraintName);
    if (allowed.includes(preferred)) return preferred;
  }

  return pickAllowedConstraintValue(
    client,
    constraintName,
    invitationModuleKeyCandidates(requested),
    "PRODUCTS_SKUS",
  );
}

export async function resolveInvitationModuleKeys(client, moduleKeys) {
  const resolved = [];
  const seen = new Set();

  for (const key of moduleKeys) {
    const dbKey = await resolveInvitationModuleKey(client, key);
    const token = normalizeConstraintToken(dbKey);
    if (seen.has(token)) continue;
    seen.add(token);
    resolved.push(dbKey);
  }

  return resolved;
}

export function mapModuleKeyForClient(dbValue) {
  const token = normalizeConstraintToken(dbValue);
  if (token === "products_skus" || token.includes("product") || token.includes("sku")) {
    return "products";
  }
  if (token === "inventory") return "inventory";
  if (token === "reports") return "reports";
  if (token.includes("distributor")) return "distributors";
  if (token.includes("deplet")) return "depletions";
  if (token.includes("setting")) return "brand-settings";
  return String(dbValue || "").trim() || "products";
}

const PERMISSION_LEVEL_CANDIDATES = {
  admin: ["admin", "ADMIN", "full", "FULL", "manage", "MANAGE", "write", "WRITE"],
  edit: ["edit", "EDIT", "editor", "EDITOR", "write", "WRITE"],
  view: ["view", "VIEW", "read", "READ", "viewer", "VIEWER"],
};

export function invitationPermissionLevelCandidates(requested) {
  const key = String(requested || "admin").trim().toLowerCase();
  const mapped = PERMISSION_LEVEL_CANDIDATES[key] || [requested];
  return [
    requested,
    process.env.BRAND_INVITATION_PERMISSION_LEVEL,
    ...mapped,
    ...Object.values(PERMISSION_LEVEL_CANDIDATES).flat(),
  ].filter(Boolean);
}

export async function resolveInvitationPermissionLevel(client, requested) {
  return pickAllowedConstraintValue(
    client,
    "brand_invitation_permissions_permission_level_check",
    invitationPermissionLevelCandidates(requested),
    "admin",
  );
}

export async function replaceInvitationPermissions(
  client,
  invitationId,
  moduleKeys,
  permissionLevel,
  userId,
) {
  const resolvedModules = await resolveInvitationModuleKeys(client, moduleKeys);
  if (!resolvedModules.length) {
    const err = new Error("At least one permission module is required");
    err.statusCode = 400;
    throw err;
  }

  const resolvedLevel = await resolveInvitationPermissionLevel(
    client,
    permissionLevel,
  );

  await client.query(
    `
    UPDATE brand_invitation_permissions
    SET deleted_at = NOW(), deleted_by = $2::bigint
    WHERE invitation_id = $1::bigint AND deleted_at IS NULL
    `,
    [invitationId, userId],
  );

  for (const moduleKey of resolvedModules) {
    await client.query(
      `
      INSERT INTO brand_invitation_permissions (
        invitation_id,
        module_key,
        permission_level,
        created_by,
        updated_by
      )
      VALUES ($1::bigint, $2, $3, $4::bigint, $4::bigint)
      `,
      [invitationId, moduleKey, resolvedLevel, userId],
    );
  }

  return { resolvedModules, resolvedLevel };
}

const WORKSPACE_STATUS_EXCLUDE_UNTIL_ACTIVATED = ["active"];

export async function resolveWorkspaceStatus(client, requested, phase = "create") {
  let phaseCandidates;
  let fallback = "DRAFT";
  let excludeTokens = WORKSPACE_STATUS_EXCLUDE_UNTIL_ACTIVATED;

  if (phase === "after_invite") {
    phaseCandidates = [
      requested,
      process.env.BRAND_WORKSPACE_STATUS_AFTER_INVITE,
      "DRAFT",
      "PENDING",
      "IN_PROGRESS",
      "ONBOARDING",
      "INVITATION_PENDING",
      "invitation_pending",
      "pending_invitation",
      "invite_pending",
      "in_progress",
      "onboarding",
      "pending",
      "draft",
    ];
  } else if (phase === "complete") {
    phaseCandidates = [
      requested,
      process.env.BRAND_WORKSPACE_STATUS_COMPLETE,
      "ACTIVE",
      "active",
      "COMPLETED",
      "completed",
    ];
    fallback = "ACTIVE";
    excludeTokens = [];
  } else {
    phaseCandidates = [
      requested,
      process.env.BRAND_WORKSPACE_STATUS_INITIAL,
      "DRAFT",
      "PENDING",
      "IN_PROGRESS",
      "ONBOARDING",
      "draft",
      "pending",
      "in_progress",
      "onboarding",
      "not_started",
    ];
  }

  return pickAllowedConstraintValue(
    client,
    "brand_workspaces_status_check",
    phaseCandidates,
    fallback,
    { excludeTokens },
  );
}

export async function resolveInvitationStatus(client, requested) {
  const candidates = [
    requested,
    process.env.BRAND_INVITATION_STATUS_INITIAL,
    "pending",
    "created",
    "draft",
    "queued",
  ];

  return pickAllowedStatus(client, "brand_workspace_invitations_status_check", candidates);
}

export function invitationExpiresAt(days = 7) {
  const ms = days * 24 * 60 * 60 * 1000;
  return new Date(Date.now() + ms);
}

async function readBrandTableMeta(client) {
  const { rows } = await client.query(
    `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'brands'
    `,
  );
  const names = new Set(rows.map((row) => row.column_name));
  if (!names.size) return null;

  for (const variant of BRAND_COLUMN_VARIANTS) {
    if (names.has(variant.name) && names.has(variant.code)) {
      return {
        ...variant,
        columns: names,
        softDelete: names.has("deleted_at"),
      };
    }
  }
  return null;
}

function brandActiveClause(meta) {
  return meta?.softDelete ? "AND deleted_at IS NULL" : "";
}

export async function resolveOrCreateBrand(client, { brandName, brandCode, userId }) {
  const name = String(brandName || "").trim();
  const code = String(brandCode || "")
    .trim()
    .toUpperCase();

  const columns = await readBrandTableMeta(client);
  if (!columns) {
    const err = new Error("brands table is not available");
    err.statusCode = 500;
    throw err;
  }

  if (code) {
    const existing = await client.query(
      `
      SELECT id, ${columns.name} AS brand_name, ${columns.code} AS brand_code
      FROM brands
      WHERE UPPER(TRIM(${columns.code})) = $1
      ${brandActiveClause(columns)}
      LIMIT 1
      `,
      [code],
    );
    if (existing.rows.length) {
      return existing.rows[0];
    }
  }

  if (!name || !code) {
    const err = new Error("brandName and brandCode are required");
    err.statusCode = 400;
    throw err;
  }

  const insertCols = [columns.name, columns.code];
  const insertVals = [name, code];
  const placeholders = ["$1", "$2"];
  let paramIndex = 3;

  if (columns.columns.has("created_by") && userId) {
    insertCols.push("created_by");
    insertVals.push(userId);
    placeholders.push(`$${paramIndex++}`);
  }
  if (columns.columns.has("created_at")) {
    insertCols.push("created_at");
    placeholders.push("NOW()");
  }
  if (columns.columns.has("updated_at")) {
    insertCols.push("updated_at");
    placeholders.push("NOW()");
  }

  const insert = await client.query(
    `
    INSERT INTO brands (${insertCols.join(", ")})
    VALUES (${placeholders.join(", ")})
  RETURNING id, ${columns.name} AS brand_name, ${columns.code} AS brand_code
    `,
    insertVals,
  );

  return insert.rows[0];
}

export async function resolveOrCreateBrandWithId(
  client,
  { brandId, brandName, brandCode, userId },
) {
  const id = parsePositiveInt(brandId);
  if (id) {
    const columns = await readBrandTableMeta(client);
    const activeClause = brandActiveClause(columns);
    const found = await client.query(
      `
      SELECT id
      FROM brands
      WHERE id = $1::bigint ${activeClause}
      LIMIT 1
      `,
      [id],
    );
    if (!found.rows.length) {
      const err = new Error("brandId not found");
      err.statusCode = 404;
      throw err;
    }
    return { id, brand_name: brandName, brand_code: brandCode };
  }
  return resolveOrCreateBrand(client, { brandName, brandCode, userId });
}

export function mapWorkspaceRow(row, brand = {}) {
  return {
    id: Number(row.id),
    brandId: Number(row.brand_id),
    brandName: brand.brand_name ?? brand.name ?? null,
    brandCode: brand.brand_code ?? brand.code ?? null,
    legalEntity: row.legal_entity_name ?? null,
    contactName: row.primary_contact_name ?? null,
    contactEmail: row.primary_contact_email ?? null,
    contactRole: row.primary_contact_title ?? null,
    workspaceRegion: row.workspace_region ?? DEFAULT_WORKSPACE_REGION,
    reportingCurrency: row.reporting_currency ?? null,
    registrationMethod: row.registration_method ?? null,
    notes: row.notes ?? null,
    status: row.status ?? null,
    completedAt: row.completed_at ?? null,
    activatedAt: row.activated_at ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

export function mapInvitationRow(row, permissions = []) {
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    adminName: row.invitee_name ?? null,
    adminEmail: row.invitee_email ?? null,
    adminRole: row.invitee_title ?? null,
    accessLevel: mapAccessLevelForClient(row.access_level),
    status: row.status ?? null,
    expiresAt: row.expires_at ?? null,
    sentAt: row.sent_at ?? null,
    acceptedAt: row.accepted_at ?? null,
    permissions: permissions.map((p) => ({
      moduleKey: mapModuleKeyForClient(p.module_key),
      permissionLevel: p.permission_level,
    })),
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

export async function loadWorkspace(workspaceId, client = pool) {
  const result = await client.query(
    `
    SELECT bw.*
    FROM brand_workspaces bw
    WHERE bw.id = $1::bigint AND bw.deleted_at IS NULL
    LIMIT 1
    `,
    [workspaceId],
  );
  return result.rows[0] || null;
}

export const ONBOARDING_STEP_KEYS = {
  workspace: "workspace",
  invite: "invite",
  setup: "setup",
  completion: "completion",
};

const ONBOARDING_STEP_KEY_CANDIDATES = {
  workspace: [
    "WORKSPACE",
    "WORKSPACE_DETAILS",
    "workspace",
    "workspace_details",
    "CREATE_WORKSPACE",
  ],
  invite: [
    "INVITE",
    "INVITE_ADMIN",
    "INVITATION",
    "invite",
    "invite_admin",
    "INVITE_BRAND_ADMIN",
  ],
  setup: ["SETUP", "BRAND_SETUP", "setup", "brand_setup", "SETTINGS"],
  completion: ["COMPLETION", "COMPLETE", "completion", "complete", "FINISH"],
};

const ONBOARDING_EVENT_TYPE_ALIASES = {
  workspace_created: [
    "WORKSPACE_CREATED",
    "workspace_created",
    "WORKSPACE_CREATE",
  ],
  invitation_saved: [
    "INVITATION_SAVED",
    "INVITATION_CREATED",
    "invitation_saved",
    "INVITE_SAVED",
  ],
  settings_saved: [
    "SETTINGS_SAVED",
    "settings_saved",
    "BRAND_SETTINGS_SAVED",
    "SETUP_SAVED",
  ],
  onboarding_completed: [
    "ONBOARDING_COMPLETED",
    "onboarding_completed",
    "WORKSPACE_COMPLETED",
    "COMPLETED",
  ],
};

export function mapOnboardingStepKeyForClient(dbValue) {
  const token = normalizeConstraintToken(dbValue);
  if (token.includes("workspace")) return ONBOARDING_STEP_KEYS.workspace;
  if (token.includes("invite")) return ONBOARDING_STEP_KEYS.invite;
  if (token.includes("setup") || token.includes("setting")) {
    return ONBOARDING_STEP_KEYS.setup;
  }
  if (token.includes("complet") || token.includes("finish")) {
    return ONBOARDING_STEP_KEYS.completion;
  }
  return String(dbValue || "").trim() || ONBOARDING_STEP_KEYS.workspace;
}

export async function resolveOnboardingStepKeyForDb(client, logicalKey) {
  const key = String(logicalKey || ONBOARDING_STEP_KEYS.workspace)
    .trim()
    .toLowerCase();
  const mapped = ONBOARDING_STEP_KEY_CANDIDATES[key] || [logicalKey];

  return pickAllowedConstraintValue(
    client,
    "brand_onboarding_steps_step_key_check",
    [
      logicalKey,
      ...mapped,
      ...Object.values(ONBOARDING_STEP_KEY_CANDIDATES).flat(),
    ],
    mapped[0] || "WORKSPACE",
  );
}

export async function resolveOnboardingEventStepKeyForDb(client, logicalKey) {
  if (!logicalKey) return null;

  const fromSteps = await resolveOnboardingStepKeyForDb(client, logicalKey);
  const key = String(logicalKey).trim().toLowerCase();
  const mapped = ONBOARDING_STEP_KEY_CANDIDATES[key] || [];

  return pickAllowedConstraintValue(
    client,
    "brand_onboarding_events_step_key_check",
    [logicalKey, fromSteps, ...mapped],
    fromSteps,
  );
}

export async function resolveOnboardingEventTypeForDb(client, eventType) {
  const key = String(eventType || "workspace_created").trim().toLowerCase();
  const mapped = ONBOARDING_EVENT_TYPE_ALIASES[key] || [eventType];

  return pickAllowedConstraintValue(
    client,
    "brand_onboarding_events_event_type_check",
    [
      eventType,
      ...mapped,
      ...Object.values(ONBOARDING_EVENT_TYPE_ALIASES).flat(),
    ],
    mapped[0] || "WORKSPACE_CREATED",
  );
}

const MONTH_NAME_TO_NUM = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

export function resolveDefaultReportingUnit(value) {
  const token = normalizeConstraintToken(value);
  if (token === "cases" || token === "case") return "CASES";
  if (token === "bottles" || token === "bottle") return "BOTTLES";
  if (
    token.includes("nine") ||
    token.includes("liter") ||
    token.startsWith("9_") ||
    token === "units" ||
    token === "nine_liter_cases"
  ) {
    return "NINE_LITER_CASES";
  }

  const upper = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  if (upper === "CASES" || upper === "BOTTLES" || upper === "NINE_LITER_CASES") {
    return upper;
  }

  return "CASES";
}

export function mapDefaultReportingUnitForClient(dbValue) {
  const token = normalizeConstraintToken(dbValue);
  if (token === "bottles") return "Bottles";
  if (token.includes("nine") || token === "nine_liter_cases") return "9-Liter Cases";
  return "Cases";
}

export function resolveReportingFrequency(value) {
  const token = normalizeConstraintToken(value);
  if (token === "weekly" || token === "week") return "WEEKLY";
  if (token === "quarterly" || token === "quarter") return "QUARTERLY";
  if (token === "monthly" || token === "month") return "MONTHLY";
  if (token === "daily" || token === "day") return "DAILY";
  if (token === "annual" || token === "yearly" || token === "year") {
    return "ANNUAL";
  }

  const upper = String(value || "")
    .trim()
    .toUpperCase();
  if (
    upper === "WEEKLY" ||
    upper === "QUARTERLY" ||
    upper === "MONTHLY" ||
    upper === "DAILY" ||
    upper === "ANNUAL" ||
    upper === "YEARLY"
  ) {
    return upper === "YEARLY" ? "ANNUAL" : upper;
  }

  return "MONTHLY";
}

export function mapReportingFrequencyForClient(dbValue) {
  const token = normalizeConstraintToken(dbValue);
  if (token === "weekly") return "Weekly";
  if (token === "quarterly") return "Quarterly";
  if (token === "daily") return "Daily";
  if (token === "annual" || token === "yearly") return "Annual";
  return "Monthly";
}

export async function resolveDefaultReportingUnitForDb(client, value) {
  return pickAllowedConstraintValue(
    client,
    "brand_workspace_settings_default_reporting_unit_check",
    [
      value,
      resolveDefaultReportingUnit(value),
      "CASES",
      "BOTTLES",
      "NINE_LITER_CASES",
      "Cases",
      "Bottles",
    ],
    "CASES",
  );
}

export async function resolveReportingFrequencyForDb(client, value) {
  return pickAllowedConstraintValue(
    client,
    "brand_workspace_settings_reporting_frequency_check",
    [
      value,
      resolveReportingFrequency(value),
      "WEEKLY",
      "MONTHLY",
      "QUARTERLY",
      "DAILY",
      "ANNUAL",
      "Weekly",
      "Monthly",
      "Quarterly",
    ],
    "MONTHLY",
  );
}

export function resolveReportingPeriodFormat(value) {
  const raw = String(value || "MM/YYYY").trim();
  const token = normalizeConstraintToken(raw);

  if (token === "mm_yyyy" || raw === "MM/YYYY") return "MM_YYYY";
  if (token === "yyyy_mm" || raw === "YYYY-MM") return "YYYY_MM";
  if (token === "mmm_yyyy" || raw === "MMM YYYY" || token.includes("mmm")) {
    return "MMM_YYYY";
  }

  return raw
    .toUpperCase()
    .replace(/\//g, "_")
    .replace(/[\s-]+/g, "_");
}

export function mapReportingPeriodFormatForClient(dbValue) {
  const token = normalizeConstraintToken(dbValue);
  if (token === "yyyy_mm") return "YYYY-MM";
  if (token.includes("mmm") && token.includes("yyyy")) return "MMM YYYY";
  if (token === "mm_yyyy") return "MM/YYYY";
  return "MM/YYYY";
}

export async function resolveReportingPeriodFormatForDb(client, value) {
  return pickAllowedConstraintValue(
    client,
    "brand_workspace_settings_reporting_period_format_check",
    [
      value,
      resolveReportingPeriodFormat(value),
      "MM_YYYY",
      "YYYY_MM",
      "MMM_YYYY",
      "MM/YYYY",
      "YYYY-MM",
      "MMM YYYY",
    ],
    "MM_YYYY",
  );
}

export function fiscalYearStartMonth(value) {
  const asNumber = Number.parseInt(String(value ?? ""), 10);
  if (Number.isFinite(asNumber) && asNumber >= 1 && asNumber <= 12) {
    return asNumber;
  }
  const name = String(value || "January").trim().toLowerCase();
  return MONTH_NAME_TO_NUM[name] || 1;
}

export function parseSettingsBody(body) {
  return {
    brandDescription: pickField(body, ["brandDescription", "brand_description"]),
    brandLogoName: pickField(body, ["brandLogoName", "brand_logo_name", "logoFileName"]),
    logoS3Bucket: pickField(body, ["logoS3Bucket", "logo_s3_bucket"]),
    logoS3ObjectKey: pickField(body, ["logoS3ObjectKey", "logo_s3_object_key"]),
    reportingFrequency: pickField(body, [
      "reportingFrequency",
      "reporting_frequency",
    ]),
    fiscalYearStart: pickField(body, ["fiscalYearStart", "fiscal_year_start"]),
    periodFormat: pickField(body, [
      "periodFormat",
      "reporting_period_format",
    ]),
    trackDistributorInventory: body?.trackDistributorInventory ?? body?.track_distributor_inventory,
    trackImporterInventory: body?.trackImporterInventory ?? body?.track_importer_inventory,
    defaultUnit: pickField(body, ["defaultUnit", "default_reporting_unit"]),
    currency: pickField(body, ["currency", "reportingCurrency", "reporting_currency"]),
    timezone: pickField(body, ["timezone", "time_zone", "timeZone"]),
    aiAssistedProcessing:
      body?.aiAssistedProcessing ?? body?.ai_assisted_processing_enabled,
    emailNotifications:
      body?.emailNotifications ?? body?.email_notifications_enabled,
  };
}

export function mapSettingsRow(row) {
  if (!row) return null;

  const months = [
    "",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
  ];

  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    brandDescription: row.brand_description ?? null,
    brandLogoName: row.logo_s3_object_key?.split("/").pop() || row.logo_s3_object_key || null,
    logoS3Bucket: row.logo_s3_bucket ?? null,
    logoS3ObjectKey: row.logo_s3_object_key ?? null,
    logoUrl:
      row.logo_s3_bucket && row.logo_s3_object_key
        ? buildPublicObjectUrl(
            row.logo_s3_bucket,
            getBrandLogoS3Region(),
            row.logo_s3_object_key,
          )
        : null,
    reportingFrequency: mapReportingFrequencyForClient(row.reporting_frequency),
    fiscalYearStart: months[row.fiscal_year_start_month] || "January",
    periodFormat: mapReportingPeriodFormatForClient(row.reporting_period_format),
    trackDistributorInventory: Boolean(row.track_distributor_inventory),
    trackImporterInventory: Boolean(row.track_importer_inventory),
    defaultUnit: mapDefaultReportingUnitForClient(row.default_reporting_unit),
    timezone: row.time_zone ?? null,
    aiAssistedProcessing: Boolean(row.ai_assisted_processing_enabled),
    emailNotifications: Boolean(row.email_notifications_enabled),
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  };
}

export function mapOnboardingStepRow(row) {
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    stepKey: mapOnboardingStepKeyForClient(row.step_key),
    status: row.status,
    completedAt: row.completed_at ?? null,
    completedBy: row.completed_by ?? null,
  };
}

export function mapOnboardingEventRow(row) {
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    stepKey: row.step_key ? mapOnboardingStepKeyForClient(row.step_key) : null,
    eventType: row.event_type,
    eventDetails: row.event_details ?? null,
    occurredAt: row.occurred_at ?? null,
    actorUserId: row.actor_user_id ?? null,
  };
}

export async function resolveOnboardingStepStatus(client, requested, completed = true) {
  const candidates = completed
    ? [
        requested,
        "COMPLETED",
        "completed",
        "DONE",
        "done",
        "IN_PROGRESS",
        "PENDING",
      ]
    : [requested, "PENDING", "IN_PROGRESS", "DRAFT", "pending", "in_progress"];

  return pickAllowedConstraintValue(
    client,
    "brand_onboarding_steps_status_check",
    candidates,
    completed ? "COMPLETED" : "PENDING",
  );
}

export async function loadWorkspaceSettings(workspaceId, client = pool) {
  const { rows } = await client.query(
    `
    SELECT *
    FROM brand_workspace_settings
    WHERE workspace_id = $1::bigint AND deleted_at IS NULL
    LIMIT 1
    `,
    [workspaceId],
  );
  return rows[0] || null;
}

export async function loadOnboardingSteps(workspaceId, client = pool) {
  const { rows } = await client.query(
    `
    SELECT *
    FROM brand_onboarding_steps
    WHERE workspace_id = $1::bigint AND deleted_at IS NULL
    ORDER BY id ASC
    `,
    [workspaceId],
  );
  return rows;
}

export async function loadOnboardingEvents(workspaceId, client = pool, limit = 30) {
  const { rows } = await client.query(
    `
    SELECT *
    FROM brand_onboarding_events
    WHERE workspace_id = $1::bigint AND deleted_at IS NULL
    ORDER BY occurred_at DESC, id DESC
    LIMIT $2::int
    `,
    [workspaceId, limit],
  );
  return rows;
}

export async function writeOnboardingEvent(
  client,
  { workspaceId, stepKey, eventType, details, userId },
) {
  const dbStepKey = await resolveOnboardingEventStepKeyForDb(client, stepKey);
  const dbEventType = await resolveOnboardingEventTypeForDb(client, eventType);

  await client.query(
    `
    INSERT INTO brand_onboarding_events (
      workspace_id,
      step_key,
      event_type,
      event_details,
      occurred_at,
      actor_user_id,
      created_by,
      updated_by
    )
    VALUES ($1::bigint, $2, $3, $4::jsonb, NOW(), $5::bigint, $5::bigint, $5::bigint)
    `,
    [
      workspaceId,
      dbStepKey,
      dbEventType,
      JSON.stringify(details || {}),
      userId,
    ],
  );
}

export async function markOnboardingStep(
  client,
  { workspaceId, stepKey, userId, completed = true },
) {
  const dbStepKey = await resolveOnboardingStepKeyForDb(client, stepKey);
  const status = await resolveOnboardingStepStatus(client, null, completed);
  const existing = await client.query(
    `
    SELECT id
    FROM brand_onboarding_steps
    WHERE workspace_id = $1::bigint
      AND step_key = $2
      AND deleted_at IS NULL
    LIMIT 1
    `,
    [workspaceId, dbStepKey],
  );

  if (existing.rows.length) {
    const { rows } = await client.query(
      `
      UPDATE brand_onboarding_steps
      SET
        status = $3,
        completed_at = CASE WHEN $4 THEN NOW() ELSE completed_at END,
        completed_by = CASE WHEN $4 THEN $5::bigint ELSE completed_by END,
        updated_by = $5::bigint,
        updated_at = NOW()
      WHERE id = $1::bigint AND workspace_id = $2::bigint AND deleted_at IS NULL
      RETURNING *
      `,
      [existing.rows[0].id, workspaceId, status, completed, userId],
    );
    return rows[0];
  }

  const { rows } = await client.query(
    `
    INSERT INTO brand_onboarding_steps (
      workspace_id,
      step_key,
      status,
      completed_at,
      completed_by,
      created_by,
      updated_by
    )
    VALUES (
      $1::bigint,
      $2,
      $3,
      CASE WHEN $4 THEN NOW() ELSE NULL END,
      CASE WHEN $4 THEN $5::bigint ELSE NULL END,
      $5::bigint,
      $5::bigint
    )
    RETURNING *
    `,
    [workspaceId, dbStepKey, status, completed, userId],
  );
  return rows[0];
}

export async function saveWorkspaceLogo(client, workspaceId, upload, userId) {
  const existing = await loadWorkspaceSettings(workspaceId, client);

  if (existing) {
    const { rows } = await client.query(
      `
      UPDATE brand_workspace_settings
      SET
        logo_s3_bucket = $3,
        logo_s3_object_key = $4,
        updated_by = $5::bigint,
        updated_at = NOW()
      WHERE workspace_id = $1::bigint AND id = $2::bigint AND deleted_at IS NULL
      RETURNING *
      `,
      [workspaceId, existing.id, upload.bucket, upload.key, userId],
    );
    return rows[0];
  }

  return upsertWorkspaceSettings(
    client,
    workspaceId,
    {
      logoS3Bucket: upload.bucket,
      logoS3ObjectKey: upload.key,
    },
    userId,
  );
}

function settingsRowValues(payload) {
  return {
    brandDescription: payload.brandDescription || null,
    logoBucket: payload.logoS3Bucket || null,
    logoKey: payload.logoS3ObjectKey || null,
    reportingFrequency: resolveReportingFrequency(payload.reportingFrequency),
    fiscalMonth: fiscalYearStartMonth(payload.fiscalYearStart),
    periodFormat: resolveReportingPeriodFormat(payload.periodFormat),
    trackDistributor:
      payload.trackDistributorInventory !== false &&
      payload.trackDistributorInventory !== "false",
    trackImporter: Boolean(payload.trackImporterInventory),
    defaultUnit: resolveDefaultReportingUnit(payload.defaultUnit),
    timezone: payload.timezone || "America/New_York",
    aiEnabled: payload.aiAssistedProcessing !== false,
    emailEnabled: payload.emailNotifications !== false,
    currency: payload.currency ? String(payload.currency).slice(0, 3).toUpperCase() : null,
  };
}

export async function upsertWorkspaceSettings(client, workspaceId, payload, userId) {
  const values = settingsRowValues(payload);
  values.reportingFrequency = await resolveReportingFrequencyForDb(
    client,
    payload.reportingFrequency,
  );
  values.periodFormat = await resolveReportingPeriodFormatForDb(
    client,
    payload.periodFormat,
  );
  values.defaultUnit = await resolveDefaultReportingUnitForDb(
    client,
    payload.defaultUnit,
  );
  const existing = await loadWorkspaceSettings(workspaceId, client);

  let row;
  if (existing) {
    const { rows } = await client.query(
      `
      UPDATE brand_workspace_settings
      SET
        brand_description = COALESCE($3, brand_description),
        logo_s3_bucket = COALESCE($4, logo_s3_bucket),
        logo_s3_object_key = COALESCE($5, logo_s3_object_key),
        reporting_frequency = COALESCE($6, reporting_frequency),
        fiscal_year_start_month = COALESCE($7, fiscal_year_start_month),
        reporting_period_format = COALESCE($8, reporting_period_format),
        track_distributor_inventory = COALESCE($9, track_distributor_inventory),
        track_importer_inventory = COALESCE($10, track_importer_inventory),
        default_reporting_unit = COALESCE($11, default_reporting_unit),
        time_zone = COALESCE($12, time_zone),
        ai_assisted_processing_enabled = COALESCE($13, ai_assisted_processing_enabled),
        email_notifications_enabled = COALESCE($14, email_notifications_enabled),
        updated_by = $15::bigint,
        updated_at = NOW()
      WHERE workspace_id = $1::bigint AND id = $2::bigint AND deleted_at IS NULL
      RETURNING *
      `,
      [
        workspaceId,
        existing.id,
        values.brandDescription,
        values.logoBucket,
        values.logoKey,
        values.reportingFrequency,
        values.fiscalMonth,
        values.periodFormat,
        values.trackDistributor,
        values.trackImporter,
        values.defaultUnit,
        values.timezone,
        values.aiEnabled,
        values.emailEnabled,
        userId,
      ],
    );
    row = rows[0];
  } else {
    const { rows } = await client.query(
      `
      INSERT INTO brand_workspace_settings (
        workspace_id,
        brand_description,
        logo_s3_bucket,
        logo_s3_object_key,
        reporting_frequency,
        fiscal_year_start_month,
        reporting_period_format,
        track_distributor_inventory,
        track_importer_inventory,
        default_reporting_unit,
        time_zone,
        ai_assisted_processing_enabled,
        email_notifications_enabled,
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
        $8,
        $9,
        $10,
        $11,
        $12,
        $13,
        $14::bigint,
        $14::bigint
      )
      RETURNING *
      `,
      [
        workspaceId,
        values.brandDescription,
        values.logoBucket,
        values.logoKey,
        values.reportingFrequency,
        values.fiscalMonth,
        values.periodFormat,
        values.trackDistributor,
        values.trackImporter,
        values.defaultUnit,
        values.timezone,
        values.aiEnabled,
        values.emailEnabled,
        userId,
      ],
    );
    row = rows[0];
  }

  if (values.currency) {
    await client.query(
      `
      UPDATE brand_workspaces
      SET reporting_currency = $2,
          updated_by = $3::bigint,
          updated_at = NOW()
      WHERE id = $1::bigint AND deleted_at IS NULL
      `,
      [workspaceId, values.currency, userId],
    );
  }

  return row;
}

export async function loadInvitationPermissions(invitationId, client = pool) {
  const result = await client.query(
    `
    SELECT module_key, permission_level
    FROM brand_invitation_permissions
    WHERE invitation_id = $1::bigint AND deleted_at IS NULL
    ORDER BY module_key ASC
    `,
    [invitationId],
  );
  return result.rows;
}

export async function findUserIdByEmail(client, email) {
  const normalized = normalizeEmail(email);
  if (!normalized) return null;

  const { rows } = await client.query(
    `
    SELECT id
    FROM users
    WHERE LOWER(TRIM(email)) = $1
      AND deleted_at IS NULL
    LIMIT 1
    `,
    [normalized],
  );

  return rows[0]?.id ?? null;
}

export async function resolveMemberRole(client, accessLevel) {
  const invitationLevel = await resolveInvitationAccessLevel(client, accessLevel);
  return pickAllowedConstraintValue(
    client,
    "brand_workspace_members_role_check",
    [
      invitationLevel,
      accessLevel,
      "BRAND_ADMIN",
      "BRAND_EDITOR",
      "BRAND_VIEWER",
      "ADMIN",
      "EDITOR",
      "VIEWER",
    ],
    invitationLevel,
  );
}

export async function resolveMembershipStatus(client, active) {
  const candidates = active
    ? ["ACTIVE", "active", "JOINED", "joined", "COMPLETED", "PENDING"]
    : ["INVITED", "invited", "PENDING", "pending", "AWAITING_ACCEPTANCE"];

  return pickAllowedConstraintValue(
    client,
    "brand_workspace_members_membership_status_check",
    candidates,
    active ? "ACTIVE" : "INVITED",
  );
}

export function mapWorkspaceMemberRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    workspaceId: Number(row.workspace_id),
    userId: Number(row.user_id),
    sourceInvitationId: row.source_invitation_id
      ? Number(row.source_invitation_id)
      : null,
    role: row.role ?? null,
    membershipStatus: row.membership_status ?? null,
    joinedAt: row.joined_at ?? null,
  };
}

async function replaceMemberPermissions(client, memberId, invitationId, userId) {
  const permissions = await loadInvitationPermissions(invitationId, client);
  if (!permissions.length) return;

  await client.query(
    `
    UPDATE brand_member_permissions
    SET deleted_at = NOW(), deleted_by = $2::bigint
    WHERE member_id = $1::bigint AND deleted_at IS NULL
    `,
    [memberId, userId],
  );

  for (const row of permissions) {
    await client.query(
      `
      INSERT INTO brand_member_permissions (
        member_id,
        module_key,
        permission_level,
        created_by,
        updated_by
      )
      VALUES ($1::bigint, $2, $3, $4::bigint, $4::bigint)
      `,
      [memberId, row.module_key, row.permission_level, userId],
    );
  }
}

export async function syncWorkspaceMemberFromInvitation(
  client,
  { invitation, actorUserId, markActive = false },
) {
  if (!invitation?.id) {
    return { synced: false, reason: "missing_invitation" };
  }

  const inviteeUserId = await findUserIdByEmail(client, invitation.invitee_email);
  let memberUserId = inviteeUserId;
  let usedInviterFallback = false;

  if (!memberUserId) {
    const allowFallback =
      String(process.env.BRAND_MEMBER_USE_INVITER_IF_NO_USER ?? "true").toLowerCase() !==
      "false";
    if (allowFallback) {
      memberUserId = actorUserId;
      usedInviterFallback = true;
    }
  }

  if (!memberUserId) {
    return { synced: false, reason: "invite_user_not_found" };
  }

  const role = await resolveMemberRole(client, invitation.access_level);
  const membershipStatus = await resolveMembershipStatus(client, markActive);

  const existing = await client.query(
    `
    SELECT id
    FROM brand_workspace_members
    WHERE workspace_id = $1::bigint
      AND user_id = $2::bigint
      AND deleted_at IS NULL
    LIMIT 1
    FOR UPDATE
    `,
    [invitation.workspace_id, memberUserId],
  );

  let memberRow;
  if (existing.rows.length) {
    const { rows } = await client.query(
      `
      UPDATE brand_workspace_members
      SET
        source_invitation_id = $3::bigint,
        role = $4,
        membership_status = $5,
        joined_at = COALESCE(joined_at, NOW()),
        updated_by = $6::bigint,
        updated_at = NOW()
      WHERE id = $1::bigint AND workspace_id = $2::bigint AND deleted_at IS NULL
      RETURNING *
      `,
      [
        existing.rows[0].id,
        invitation.workspace_id,
        invitation.id,
        role,
        membershipStatus,
        actorUserId,
      ],
    );
    memberRow = rows[0];
  } else {
    const { rows } = await client.query(
      `
      INSERT INTO brand_workspace_members (
        workspace_id,
        user_id,
        source_invitation_id,
        role,
        membership_status,
        joined_at,
        created_by,
        updated_by
      )
      VALUES (
        $1::bigint,
        $2::bigint,
        $3::bigint,
        $4,
        $5,
        NOW(),
        $6::bigint,
        $6::bigint
      )
      RETURNING *
      `,
      [
        invitation.workspace_id,
        memberUserId,
        invitation.id,
        role,
        membershipStatus,
        actorUserId,
      ],
    );
    memberRow = rows[0];
  }

  await replaceMemberPermissions(client, memberRow.id, invitation.id, actorUserId);

  return {
    synced: true,
    member: mapWorkspaceMemberRow(memberRow),
    linkedUserId: memberUserId,
    usedInviterFallback,
  };
}

export async function syncWorkspaceMembersFromInvitations(
  client,
  workspaceId,
  actorUserId,
  { markActive = false } = {},
) {
  const { rows } = await client.query(
    `
    SELECT *
    FROM brand_workspace_invitations
    WHERE workspace_id = $1::bigint AND deleted_at IS NULL
    ORDER BY created_at ASC
    `,
    [workspaceId],
  );

  const members = [];
  for (const invitation of rows) {
    const result = await syncWorkspaceMemberFromInvitation(client, {
      invitation,
      actorUserId,
      markActive,
    });
    if (result.member) members.push(result.member);
  }

  return members;
}

export { pool as brandOnboardingPool };