/**
 * Admin management API for Relay's local accounts + OIDC provider:
 * users, groups, roles, invites, waitlist, OIDC clients and provider config.
 * Mounted by the parent app under `/admin`.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { adminAuth } from "../auth";
import * as dbm from "../oidc-provider-db";
import * as prov from "../oidc-provider";
import { hashPassword, randomBytes, randomToken, sha256Hex } from "../oidc-provider-crypto";
import { trustedPublicOrigin } from "../oidc-login";
import { clientIp } from "../middleware";
import {
  bodyLimitMiddleware,
  MAX_ADMIN_BODY_BYTES,
  readJsonObjectLimited,
} from "../body-limit";
import { insertAudit } from "../store";
import { revokeDeviceFlowFamiliesForUser } from "../device-flow";
import {
  deleteUserSyncProfile,
  getUserSyncProfile,
  saveUserSyncProfile,
  SyncProfileError,
} from "../account-sync";

export const adminOidc = new Hono();

adminOidc.use("*", bodyLimitMiddleware(MAX_ADMIN_BODY_BYTES));
adminOidc.use("*", adminAuth);

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function jsonError(
  c: Context,
  status: number,
  code: string,
  message: string,
) {
  return c.json({ ok: false, error: { code, message } }, status as any);
}

async function readJson(
  c: Context,
): Promise<Record<string, unknown> | null> {
  try {
    return await readJsonObjectLimited(c, MAX_ADMIN_BODY_BYTES);
  } catch {
    /* ignore */
  }
  return null;
}

function adminActor(c: Context): string {
  const cookie = getCookie(c, prov.USER_SESSION_COOKIE_NAME);
  if (cookie) {
    const session = prov.resolveLocalUserSession(cookie);
    if (session) return session.view.email;
  }
  return "master";
}

function audit(
  c: Context,
  event: string,
  outcome: "success" | "failure" | "denied",
  detail?: string | null,
  extra?: { principal?: string | null; email?: string | null },
): void {
  insertAudit({
    event,
    outcome,
    principal: extra?.principal ?? adminActor(c),
    email: extra?.email ?? null,
    detail: detail ?? null,
    ip: clientIp(c),
  });
}

function has(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,49}$/;

function validatePermissions(
  raw: unknown,
): { ok: true; permissions: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "permissions must be an array of strings" };
  }
  if (raw.length > 200) {
    return { ok: false, error: "too many permissions" };
  }
  const permissions: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, error: "permissions must be non-empty strings" };
    }
    if (item.length > 120) {
      return { ok: false, error: "permission is too long" };
    }
    if (!permissions.includes(item.trim())) permissions.push(item.trim());
  }
  return { ok: true, permissions };
}

function validateRoleName(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "name is required" };
  }
  const value = raw.trim();
  if (value.length > 120) {
    return { ok: false, error: "name must be at most 120 characters" };
  }
  return { ok: true, value };
}

function validateDescription(
  raw: unknown,
  max: number,
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, value: "" };
  if (typeof raw !== "string") {
    return { ok: false, error: "description must be a string" };
  }
  if (raw.length > max) {
    return { ok: false, error: `description must be at most ${max} characters` };
  }
  return { ok: true, value: raw.trim() };
}

interface InviteInput {
  email: string | null;
  role_id: string | null;
  group_ids: string[];
  expires_in_days: number;
  max_uses: number;
}

function parseInviteInput(
  body: Record<string, unknown>,
): { ok: true; value: InviteInput } | { ok: false; error: string } {
  let email: string | null = null;
  if (has(body, "email") && body.email !== null && body.email !== "") {
    if (typeof body.email !== "string") {
      return { ok: false, error: "email must be a string" };
    }
    const normalized = prov.normalizeEmail(body.email);
    if (!prov.isValidEmail(normalized)) {
      return { ok: false, error: "email is not valid" };
    }
    email = normalized;
  }
  let roleId: string | null = null;
  if (has(body, "role_id") && body.role_id !== null && body.role_id !== "") {
    if (typeof body.role_id !== "string") {
      return { ok: false, error: "role_id must be a string" };
    }
    const role = dbm.getRoleById(body.role_id.trim());
    if (!role) return { ok: false, error: "role_id does not reference a role" };
    roleId = role.id;
  }
  let groupIds: string[] = [];
  if (has(body, "group_ids") && body.group_ids !== null) {
    const groups = prov.validateGroupIds(body.group_ids);
    if (!groups.ok) return { ok: false, error: groups.error };
    groupIds = groups.ids;
  }
  let expiresInDays = 7;
  if (has(body, "expires_in_days") && body.expires_in_days !== undefined) {
    const value = body.expires_in_days;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      Math.trunc(value) !== value ||
      value < 1 ||
      value > 365
    ) {
      return {
        ok: false,
        error: "expires_in_days must be an integer between 1 and 365",
      };
    }
    expiresInDays = value;
  }
  let maxUses = 1;
  if (has(body, "max_uses") && body.max_uses !== undefined) {
    const value = body.max_uses;
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      Math.trunc(value) !== value ||
      value < 1 ||
      value > 100
    ) {
      return {
        ok: false,
        error: "max_uses must be an integer between 1 and 100",
      };
    }
    maxUses = value;
  }
  return {
    ok: true,
    value: {
      email,
      role_id: roleId,
      group_ids: groupIds,
      expires_in_days: expiresInDays,
      max_uses: maxUses,
    },
  };
}

function validateRedirectUris(
  raw: unknown,
  field: string,
  minCount: number,
): { ok: true; uris: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${field} must be an array of URLs` };
  }
  if (raw.length < minCount) {
    return { ok: false, error: `${field} must contain at least ${minCount} URL(s)` };
  }
  if (raw.length > 20) {
    return { ok: false, error: `${field} may contain at most 20 URLs` };
  }
  const uris: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      return { ok: false, error: `${field} must contain non-empty URL strings` };
    }
    const value = item.trim();
    if (value.length > 2048) {
      return { ok: false, error: `${field} contains an overly long URL` };
    }
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return { ok: false, error: `${field} contains an invalid URL: ${value}` };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, error: `${field} URLs must use http or https` };
    }
    if (!parsed.hostname) {
      return { ok: false, error: `${field} URLs must include a hostname` };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: `${field} URLs must not include credentials` };
    }
    if (value.includes("#")) {
      return { ok: false, error: `${field} URLs must not include a fragment` };
    }
    if (!uris.includes(value)) uris.push(value);
  }
  return { ok: true, uris };
}

function validateClientScopes(
  raw: unknown,
): { ok: true; scopes: string } | { ok: false; error: string } {
  let list: string[];
  if (raw === undefined || raw === null) {
    list = [...prov.OIDC_SUPPORTED_SCOPES];
  } else if (typeof raw === "string") {
    list = raw.split(/\s+/).filter(Boolean);
  } else if (Array.isArray(raw)) {
    if (raw.some((item) => typeof item !== "string")) {
      return { ok: false, error: "scopes must be strings" };
    }
    list = (raw as string[]).map((s) => s.trim()).filter(Boolean);
  } else {
    return { ok: false, error: "scopes must be a string or array of strings" };
  }
  for (const scope of list) {
    if (!(prov.OIDC_SUPPORTED_SCOPES as readonly string[]).includes(scope)) {
      return { ok: false, error: `unsupported scope: ${scope}` };
    }
  }
  const unique = Array.from(new Set(list));
  if (!unique.includes("openid")) {
    return { ok: false, error: "scopes must include openid" };
  }
  return { ok: true, scopes: unique.join(" ") };
}

function validateClientName(
  raw: unknown,
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) {
    return { ok: false, error: "name is required" };
  }
  const value = raw.trim();
  if (value.length > 120) {
    return { ok: false, error: "name must be at most 120 characters" };
  }
  return { ok: true, value };
}

/* -------------------------------------------------------------------------- */
/* Roles                                                                      */
/* -------------------------------------------------------------------------- */

adminOidc.get("/roles", (c) => {
  return c.json({ ok: true, roles: dbm.listRoles() });
});

adminOidc.post("/roles", async (c) => {
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const slugRaw = typeof body.slug === "string" ? body.slug.trim().toLowerCase() : "";
  if (!SLUG_RE.test(slugRaw)) {
    return jsonError(
      c,
      400,
      "invalid_slug",
      "slug must be 1-50 lowercase letters, digits, '-' or '_'",
    );
  }
  const name = validateRoleName(body.name);
  if (!name.ok) return jsonError(c, 400, "invalid_name", name.error);
  const description = validateDescription(body.description, 500);
  if (!description.ok) {
    return jsonError(c, 400, "invalid_description", description.error);
  }
  let admin = false;
  if (has(body, "admin")) {
    if (typeof body.admin !== "boolean") {
      return jsonError(c, 400, "invalid_admin", "admin must be a boolean");
    }
    admin = body.admin;
  }
  let permissions: string[] = [];
  if (has(body, "permissions")) {
    const parsed = validatePermissions(body.permissions);
    if (!parsed.ok) {
      return jsonError(c, 400, "invalid_permissions", parsed.error);
    }
    permissions = parsed.permissions;
  }
  if (dbm.getRoleBySlug(slugRaw)) {
    return jsonError(c, 409, "role_exists", "A role with that slug already exists");
  }
  const role = dbm.createRole({
    slug: slugRaw,
    name: name.value,
    description: description.value,
    admin,
    permissions,
  });
  audit(c, "oidc.role.create", "success", role.slug);
  return c.json({ ok: true, role }, 201);
});

adminOidc.patch("/roles/:id", async (c) => {
  const id = c.req.param("id");
  const role = dbm.getRoleById(id);
  if (!role) return jsonError(c, 404, "not_found", "role not found");
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  if (has(body, "slug") && body.slug !== role.slug) {
    return jsonError(c, 400, "slug_immutable", "role slug is immutable");
  }
  const patch: Partial<dbm.RoleInput> = {};
  if (has(body, "name")) {
    const name = validateRoleName(body.name);
    if (!name.ok) return jsonError(c, 400, "invalid_name", name.error);
    patch.name = name.value;
  }
  if (has(body, "description")) {
    const description = validateDescription(body.description, 500);
    if (!description.ok) {
      return jsonError(c, 400, "invalid_description", description.error);
    }
    patch.description = description.value;
  }
  if (has(body, "admin")) {
    if (typeof body.admin !== "boolean") {
      return jsonError(c, 400, "invalid_admin", "admin must be a boolean");
    }
    if (role.slug === "admin" && body.admin === false) {
      return jsonError(
        c,
        409,
        "system_role",
        "the system admin role must remain an admin role",
      );
    }
    if (role.admin && body.admin === false) {
      const adminsInRole = dbm.countActiveAdminUsersWithRole(role.id);
      if (adminsInRole > 0 && dbm.countActiveAdminUsers() <= adminsInRole) {
        return jsonError(
          c,
          409,
          "last_admin",
          "cannot remove admin from the role of the last active administrator",
        );
      }
    }
    patch.admin = body.admin;
  }
  if (has(body, "permissions")) {
    const parsed = validatePermissions(body.permissions);
    if (!parsed.ok) {
      return jsonError(c, 400, "invalid_permissions", parsed.error);
    }
    patch.permissions = parsed.permissions;
  }
  const updated = dbm.updateRole(id, patch);
  audit(c, "oidc.role.update", "success", role.slug);
  return c.json({ ok: true, role: updated });
});

adminOidc.delete("/roles/:id", (c) => {
  const id = c.req.param("id");
  const role = dbm.getRoleById(id);
  if (!role) return jsonError(c, 404, "not_found", "role not found");
  if (role.slug === "admin" || role.slug === "member") {
    return jsonError(c, 409, "system_role", "system roles cannot be deleted");
  }
  if (dbm.countUsersWithRole(id) > 0) {
    return jsonError(
      c,
      409,
      "role_in_use",
      "role is assigned to one or more users",
    );
  }
  dbm.deleteRole(id);
  audit(c, "oidc.role.delete", "success", role.slug);
  return c.json({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Groups                                                                     */
/* -------------------------------------------------------------------------- */

adminOidc.get("/groups", (c) => {
  return c.json({ ok: true, groups: dbm.listGroups() });
});

adminOidc.post("/groups", async (c) => {
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const name = validateRoleName(body.name);
  if (!name.ok) return jsonError(c, 400, "invalid_name", name.error);
  const description = validateDescription(body.description, 500);
  if (!description.ok) {
    return jsonError(c, 400, "invalid_description", description.error);
  }
  if (dbm.getGroupByName(name.value)) {
    return jsonError(c, 409, "group_exists", "a group with that name already exists");
  }
  const group = dbm.createGroup({
    name: name.value,
    description: description.value,
  });
  audit(c, "oidc.group.create", "success", group.name);
  return c.json({ ok: true, group }, 201);
});

adminOidc.patch("/groups/:id", async (c) => {
  const id = c.req.param("id");
  const group = dbm.getGroupById(id);
  if (!group) return jsonError(c, 404, "not_found", "group not found");
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const patch: { name?: string; description?: string } = {};
  if (has(body, "name")) {
    const name = validateRoleName(body.name);
    if (!name.ok) return jsonError(c, 400, "invalid_name", name.error);
    const existing = dbm.getGroupByName(name.value);
    if (existing && existing.id !== id) {
      return jsonError(c, 409, "group_exists", "a group with that name already exists");
    }
    patch.name = name.value;
  }
  if (has(body, "description")) {
    const description = validateDescription(body.description, 500);
    if (!description.ok) {
      return jsonError(c, 400, "invalid_description", description.error);
    }
    patch.description = description.value;
  }
  let memberIds: string[] | undefined;
  if (has(body, "member_ids")) {
    if (!Array.isArray(body.member_ids)) {
      return jsonError(c, 400, "invalid_members", "member_ids must be an array");
    }
    memberIds = [];
    for (const item of body.member_ids) {
      if (typeof item !== "string" || !item.trim()) {
        return jsonError(c, 400, "invalid_members", "member_ids must be user id strings");
      }
      const user = dbm.getUserRowById(item.trim());
      if (!user) {
        return jsonError(c, 400, "invalid_members", `unknown user: ${item}`);
      }
      if (!memberIds.includes(user.id)) memberIds.push(user.id);
    }
  }
  if (patch.name !== undefined || patch.description !== undefined) {
    dbm.updateGroup(id, patch);
  }
  if (memberIds !== undefined) {
    dbm.setGroupMembers(id, memberIds);
  }
  audit(c, "oidc.group.update", "success", group.name);
  return c.json({ ok: true, group: dbm.getGroupById(id) });
});

adminOidc.delete("/groups/:id", (c) => {
  const id = c.req.param("id");
  const group = dbm.getGroupById(id);
  if (!group) return jsonError(c, 404, "not_found", "group not found");
  dbm.deleteGroup(id);
  audit(c, "oidc.group.delete", "success", group.name);
  return c.json({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Users                                                                      */
/* -------------------------------------------------------------------------- */

adminOidc.get("/users", (c) => {
  return c.json({ ok: true, users: dbm.listUserViews() });
});

adminOidc.get("/users/:id", (c) => {
  const view = dbm.getUserViewById(c.req.param("id"));
  if (!view) return jsonError(c, 404, "not_found", "user not found");
  return c.json({ ok: true, user: view });
});

adminOidc.post("/users", async (c) => {
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const email = typeof body.email === "string" ? body.email : "";
  const password = typeof body.password === "string" ? body.password : "";
  const username = has(body, "username")
    ? (body.username as string | null)
    : undefined;
  const displayName = has(body, "display_name")
    ? (body.display_name as string | null)
    : undefined;
  const roleId =
    typeof body.role_id === "string" && body.role_id
      ? body.role_id
      : undefined;
  let groupIds: string[] | undefined;
  if (has(body, "group_ids") && body.group_ids !== null) {
    if (!Array.isArray(body.group_ids)) {
      return jsonError(c, 400, "invalid_group", "group_ids must be an array");
    }
    groupIds = body.group_ids as string[];
  }
  let status = "active";
  if (has(body, "status") && body.status !== undefined) {
    if (typeof body.status !== "string") {
      return jsonError(c, 400, "invalid_status", "status must be a string");
    }
    status = body.status;
  }
  try {
    const user = await prov.createLocalUser({
      email,
      password,
      username,
      display_name: displayName,
      role_id: roleId,
      group_ids: groupIds,
      status,
    });
    audit(c, "oidc.user.create", "success", user.id, {
      principal: adminActor(c),
      email: user.email,
    });
    return c.json({ ok: true, user }, 201);
  } catch (error) {
    if (error instanceof prov.LocalUserError) {
      return jsonError(c, error.status, error.code, error.message);
    }
    throw error;
  }
});

adminOidc.patch("/users/:id", async (c) => {
  const id = c.req.param("id");
  const existing = dbm.getUserRowById(id);
  if (!existing) return jsonError(c, 404, "not_found", "user not found");
  const existingView = dbm.toUserView(existing);
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");

  const patch: {
    email?: string;
    username?: string | null;
    display_name?: string | null;
    password_hash?: string;
    role_id?: string;
    status?: string;
  } = {};
  let nextGroupIds: string[] | undefined;

  if (has(body, "email")) {
    const email = prov.normalizeEmail(body.email);
    if (!prov.isValidEmail(email)) {
      return jsonError(c, 400, "invalid_email", "Enter a valid email address");
    }
    const other = dbm.getUserRowByEmail(email);
    if (other && other.id !== id) {
      return jsonError(c, 409, "email_taken", "An account with this email already exists");
    }
    patch.email = email;
  }
  if (has(body, "username")) {
    if (body.username === null) {
      patch.username = null;
    } else if (typeof body.username !== "string") {
      return jsonError(c, 400, "invalid_username", "username must be a string or null");
    } else {
      const trimmed = body.username.trim();
      if (!trimmed) {
        patch.username = null;
      } else if (trimmed.length > 64) {
        return jsonError(c, 400, "invalid_username", "username must be at most 64 characters");
      } else if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
        return jsonError(
          c,
          400,
          "invalid_username",
          "username may only contain letters, digits, '.', '_' and '-'",
        );
      } else {
        patch.username = trimmed.toLowerCase();
      }
    }
  }
  if (has(body, "display_name")) {
    const displayName = prov.normalizeDisplayName(body.display_name);
    if (!displayName.ok) {
      return jsonError(c, 400, "invalid_display_name", displayName.error);
    }
    patch.display_name = displayName.value;
  }
  if (has(body, "role_id")) {
    if (typeof body.role_id !== "string" || !body.role_id.trim()) {
      return jsonError(c, 400, "invalid_role", "role_id must be a role id string");
    }
    const role = dbm.getRoleById(body.role_id.trim());
    if (!role) return jsonError(c, 400, "invalid_role", "unknown role");
    patch.role_id = role.id;
  }
  if (has(body, "status")) {
    if (
      typeof body.status !== "string" ||
      !(prov.USER_STATUSES as readonly string[]).includes(body.status)
    ) {
      return jsonError(c, 400, "invalid_status", "status must be active or disabled");
    }
    patch.status = body.status;
  }
  if (has(body, "password")) {
    const pwdError = prov.passwordError(body.password);
    if (pwdError) return jsonError(c, 400, "invalid_password", pwdError);
    patch.password_hash = await hashPassword(body.password as string);
  }
  if (has(body, "group_ids")) {
    if (body.group_ids === null) {
      nextGroupIds = [];
    } else {
      const groups = prov.validateGroupIds(body.group_ids);
      if (!groups.ok) return jsonError(c, 400, "invalid_group", groups.error);
      nextGroupIds = groups.ids;
    }
  }

  const nextRoleId = patch.role_id ?? existing.role_id;
  const nextRole = dbm.getRoleById(nextRoleId);
  const nextStatus = patch.status ?? existing.status;
  const wasActiveAdmin = existingView.admin && existing.status === "active";
  const willBeActiveAdmin = !!nextRole?.admin && nextStatus === "active";
  if (wasActiveAdmin && !willBeActiveAdmin && dbm.countActiveAdminUsers() <= 1) {
    return jsonError(
      c,
      409,
      "last_admin",
      "cannot remove or disable the last active administrator",
    );
  }

  dbm.updateUserRow(id, patch);
  if (nextGroupIds !== undefined) {
    dbm.setUserGroups(id, nextGroupIds);
  }
  if (patch.password_hash !== undefined || nextStatus !== "active") {
    dbm.deleteUserSessionsByUser(id);
    dbm.revokeUserOidcGrants(id);
    revokeDeviceFlowFamiliesForUser(id);
    dbm.deletePasswordResetTokensByUser(id);
  }
  const updated = dbm.getUserViewById(id)!;
  audit(c, "oidc.user.update", "success", id, { email: updated.email });
  return c.json({ ok: true, user: updated });
});

/* -------------------------------------------------------------------------- */
/* Per-user account sync profile                                              */
/* -------------------------------------------------------------------------- */

adminOidc.get("/users/:id/sync", (c) => {
  const id = c.req.param("id");
  const existing = dbm.getUserRowById(id);
  if (!existing) return jsonError(c, 404, "not_found", "user not found");
  return c.json({ ok: true, profile: getUserSyncProfile(id) });
});

async function updateUserSync(c: Context) {
  const id = c.req.param("id") || "";
  const existing = dbm.getUserRowById(id);
  if (!existing) return jsonError(c, 404, "not_found", "user not found");
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  try {
    const input =
      c.req.method === "PATCH"
        ? (() => {
            const current = getUserSyncProfile(id);
            const has = (key: string) =>
              Object.prototype.hasOwnProperty.call(body, key);
            return {
              instructions: has("instructions")
                ? body.instructions
                : current.instructions,
              connectors: has("connectors")
                ? body.connectors
                : current.connectors,
              skills: has("skills") ? body.skills : current.skills,
              memories: has("memories") ? body.memories : current.memories,
              auto_capture: has("auto_capture")
                ? body.auto_capture
                : current.auto_capture,
            };
          })()
        : body;
    const profile = saveUserSyncProfile(id, input);
    audit(c, "oidc.user.sync_update", "success", id, {
      principal: adminActor(c),
      email: existing.email,
    });
    return c.json({ ok: true, profile });
  } catch (error) {
    if (error instanceof SyncProfileError) {
      return jsonError(c, error.status, error.code, error.message);
    }
    throw error;
  }
}

adminOidc.put("/users/:id/sync", updateUserSync);
adminOidc.patch("/users/:id/sync", updateUserSync);

adminOidc.delete("/users/:id/sync", (c) => {
  const id = c.req.param("id");
  const existing = dbm.getUserRowById(id);
  if (!existing) return jsonError(c, 404, "not_found", "user not found");
  deleteUserSyncProfile(id);
  audit(c, "oidc.user.sync_update", "success", "reset", {
    principal: adminActor(c),
    email: existing.email,
  });
  return c.json({ ok: true, profile: getUserSyncProfile(id) });
});

adminOidc.delete("/users/:id/2fa", (c) => {
  const id = c.req.param("id");
  const existing = dbm.getUserRowById(id);
  if (!existing) return jsonError(c, 404, "not_found", "user not found");
  dbm.disableUserTotp(id);
  const updated = dbm.getUserViewById(id)!;
  audit(c, "oidc.user.2fa_reset", "success", id, { email: updated.email });
  return c.json({ ok: true, user: updated });
});

adminOidc.delete("/users/:id", (c) => {
  const id = c.req.param("id");
  const existing = dbm.getUserRowById(id);
  if (!existing) return jsonError(c, 404, "not_found", "user not found");
  const view = dbm.toUserView(existing);
  if (
    view.admin &&
    existing.status === "active" &&
    dbm.countActiveAdminUsers() <= 1
  ) {
    return jsonError(
      c,
      409,
      "last_admin",
      "cannot delete the last active administrator",
    );
  }
  dbm.deleteUserCascade(id);
  revokeDeviceFlowFamiliesForUser(id);
  audit(c, "oidc.user.delete", "success", id, { email: existing.email });
  return c.json({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Invites                                                                    */
/* -------------------------------------------------------------------------- */

adminOidc.get("/invites", (c) => {
  return c.json({ ok: true, invites: dbm.listInviteViews() });
});

adminOidc.post("/invites", async (c) => {
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const parsed = parseInviteInput(body);
  if (!parsed.ok) return jsonError(c, 400, "invalid_request", parsed.error);
  const origin = trustedPublicOrigin(c);
  if (!origin) {
    return jsonError(
      c,
      503,
      "public_url_required",
      "PUBLIC_URL must be configured before creating invite links for a non-loopback host",
    );
  }
  const issued = prov.issueInvite(
    {
      email: parsed.value.email,
      role_id: parsed.value.role_id,
      group_ids: parsed.value.group_ids,
      created_by: adminActor(c),
      expires_in_days: parsed.value.expires_in_days,
      max_uses: parsed.value.max_uses,
    },
    origin,
  );
  audit(c, "oidc.invite.create", "success", issued.invite.id, {
    email: issued.invite.email,
  });
  return c.json(
    {
      ok: true,
      invite: issued.invite,
      token: issued.token,
      accept_url: issued.accept_url,
      invite_url: issued.accept_url,
    },
    201,
  );
});

adminOidc.delete("/invites/:id", (c) => {
  const id = c.req.param("id");
  const existing = dbm.getInviteRowById(id);
  if (!existing) return jsonError(c, 404, "not_found", "invite not found");
  dbm.revokeInviteRow(id);
  const updated = dbm.getInviteRowById(id)!;
  audit(c, "oidc.invite.revoke", "success", id, { email: existing.email });
  return c.json({ ok: true, invite: dbm.inviteRowToView(updated) });
});

/* -------------------------------------------------------------------------- */
/* Waitlist                                                                   */
/* -------------------------------------------------------------------------- */

adminOidc.get("/waitlist", (c) => {
  const status = c.req.query("status");
  if (
    status &&
    status !== "pending" &&
    status !== "approved" &&
    status !== "rejected"
  ) {
    return jsonError(
      c,
      400,
      "invalid_status",
      "status must be pending, approved, or rejected",
    );
  }
  return c.json({ ok: true, entries: dbm.listWaitlistRows(status || undefined) });
});

adminOidc.patch("/waitlist/:id", async (c) => {
  const id = c.req.param("id");
  const entry = dbm.getWaitlistRowById(id);
  if (!entry) return jsonError(c, 404, "not_found", "waitlist entry not found");
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const decisionRaw =
    typeof body.decision === "string" ? body.decision.trim().toLowerCase() : "";
  const decision =
    decisionRaw === "approve" || decisionRaw === "approved"
      ? "approve"
      : decisionRaw === "reject" || decisionRaw === "rejected"
        ? "reject"
        : "";
  if (!decision) {
    return jsonError(c, 400, "invalid_decision", "decision must be approve or reject");
  }
  if (entry.status !== "pending") {
    return jsonError(c, 409, "already_decided", "waitlist entry has already been decided");
  }
  const actor = adminActor(c);
  if (decision === "reject") {
    if (!dbm.decideWaitlistRow(id, "rejected", null, actor)) {
      return jsonError(c, 409, "already_decided", "waitlist entry has already been decided");
    }
    audit(c, "oidc.waitlist.reject", "success", id, { email: entry.email });
    return c.json({ ok: true, entry: dbm.getWaitlistRowById(id) });
  }

  const policy = dbm.getRegistrationPolicy();
  let roleId = prov.defaultRoleId(policy);
  if (has(body, "role_id") && body.role_id !== null && body.role_id !== "") {
    if (typeof body.role_id !== "string") {
      return jsonError(c, 400, "invalid_role", "role_id must be a string");
    }
    const role = dbm.getRoleById(body.role_id.trim());
    if (!role) return jsonError(c, 400, "invalid_role", "unknown role");
    roleId = role.id;
  }
  let groupIds = prov.defaultGroupIds(policy);
  if (has(body, "group_ids") && body.group_ids !== null) {
    const groups = prov.validateGroupIds(body.group_ids);
    if (!groups.ok) return jsonError(c, 400, "invalid_group", groups.error);
    groupIds = groups.ids;
  }
  const inviteOrigin = trustedPublicOrigin(c);
  if (!inviteOrigin) {
    return jsonError(
      c,
      503,
      "public_url_required",
      "PUBLIC_URL must be configured before issuing invite links for a non-loopback host",
    );
  }
  const issued = prov.issueInvite(
    {
      email: entry.email,
      role_id: roleId,
      group_ids: groupIds,
      created_by: actor,
      expires_in_days: 7,
      max_uses: 1,
    },
    inviteOrigin,
  );
  if (!dbm.decideWaitlistRow(id, "approved", issued.invite.id, actor)) {
    dbm.revokeInviteRow(issued.invite.id);
    return jsonError(c, 409, "already_decided", "waitlist entry has already been decided");
  }
  audit(c, "oidc.waitlist.approve", "success", id, { email: entry.email });
  return c.json({
    ok: true,
    entry: dbm.getWaitlistRowById(id),
    invite: issued.invite,
    token: issued.token,
    accept_url: issued.accept_url,
    invite_url: issued.accept_url,
  });
});

adminOidc.delete("/waitlist/:id", (c) => {
  const id = c.req.param("id");
  const entry = dbm.getWaitlistRowById(id);
  if (!entry) return jsonError(c, 404, "not_found", "waitlist entry not found");
  if (entry.status !== "pending") {
    return jsonError(c, 409, "not_pending", "only pending waitlist entries can be removed");
  }
  dbm.deleteWaitlistRow(id);
  audit(c, "oidc.waitlist.delete", "success", id, { email: entry.email });
  return c.json({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* OIDC clients                                                               */
/* -------------------------------------------------------------------------- */

adminOidc.get("/oidc-clients", (c) => {
  return c.json({ ok: true, clients: dbm.listClientViews() });
});

adminOidc.get("/oidc-clients/:id", (c) => {
  const row = dbm.getClientRowById(c.req.param("id"));
  if (!row) return jsonError(c, 404, "not_found", "client not found");
  return c.json({ ok: true, client: dbm.clientRowToView(row) });
});

adminOidc.post("/oidc-clients", async (c) => {
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const name = validateClientName(body.name);
  if (!name.ok) return jsonError(c, 400, "invalid_name", name.error);

  let clientId = "";
  if (has(body, "client_id") && body.client_id !== undefined && body.client_id !== null) {
    if (typeof body.client_id !== "string") {
      return jsonError(c, 400, "invalid_client_id", "client_id must be a string");
    }
    clientId = body.client_id.trim();
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(clientId)) {
      return jsonError(
        c,
        400,
        "invalid_client_id",
        "client_id must be 3-64 characters: letters, digits, '.', '_' or '-'",
      );
    }
    if (dbm.getClientRowByClientId(clientId)) {
      return jsonError(c, 409, "client_exists", "client_id already exists");
    }
  } else {
    clientId = `relay-${Buffer.from(randomBytes(12)).toString("hex")}`;
  }

  const redirectUris = validateRedirectUris(body.redirect_uris, "redirect_uris", 1);
  if (!redirectUris.ok) {
    return jsonError(c, 400, "invalid_redirect_uris", redirectUris.error);
  }
  let postLogoutUris: string[] = [];
  if (has(body, "post_logout_redirect_uris") && body.post_logout_redirect_uris !== null) {
    const parsed = validateRedirectUris(
      body.post_logout_redirect_uris,
      "post_logout_redirect_uris",
      0,
    );
    if (!parsed.ok) {
      return jsonError(c, 400, "invalid_post_logout_uris", parsed.error);
    }
    postLogoutUris = parsed.uris;
  }
  const scopes = validateClientScopes(body.scopes);
  if (!scopes.ok) return jsonError(c, 400, "invalid_scopes", scopes.error);

  let confidential = true;
  if (has(body, "confidential")) {
    if (typeof body.confidential !== "boolean") {
      return jsonError(c, 400, "invalid_confidential", "confidential must be a boolean");
    }
    confidential = body.confidential;
  }
  let enabled = true;
  if (has(body, "enabled")) {
    if (typeof body.enabled !== "boolean") {
      return jsonError(c, 400, "invalid_enabled", "enabled must be a boolean");
    }
    enabled = body.enabled;
  }

  const clientSecret = confidential ? randomToken(32) : null;
  const row = dbm.insertClientRow({
    client_id: clientId,
    name: name.value,
    client_secret_hash: clientSecret ? sha256Hex(clientSecret) : null,
    confidential,
    redirect_uris: redirectUris.uris,
    post_logout_redirect_uris: postLogoutUris,
    scopes: scopes.scopes,
    enabled,
  });
  audit(c, "oidc.client.create", "success", row.client_id);
  return c.json(
    {
      ok: true,
      client: dbm.clientRowToView(row),
      ...(clientSecret ? { client_secret: clientSecret } : {}),
    },
    201,
  );
});

adminOidc.patch("/oidc-clients/:id", async (c) => {
  const id = c.req.param("id");
  const row = dbm.getClientRowById(id);
  if (!row) return jsonError(c, 404, "not_found", "client not found");
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");

  if (has(body, "confidential")) {
    if (typeof body.confidential !== "boolean") {
      return jsonError(c, 400, "invalid_confidential", "confidential must be a boolean");
    }
    if (body.confidential !== !!row.confidential) {
      return jsonError(
        c,
        400,
        "confidential_immutable",
        "confidential cannot be changed via PATCH; use POST /:id/rotate-secret to issue a secret",
      );
    }
  }

  const patch: {
    name?: string;
    redirect_uris?: string[];
    post_logout_redirect_uris?: string[];
    scopes?: string;
    enabled?: boolean;
  } = {};
  if (has(body, "name")) {
    const name = validateClientName(body.name);
    if (!name.ok) return jsonError(c, 400, "invalid_name", name.error);
    patch.name = name.value;
  }
  if (has(body, "redirect_uris")) {
    const parsed = validateRedirectUris(body.redirect_uris, "redirect_uris", 1);
    if (!parsed.ok) {
      return jsonError(c, 400, "invalid_redirect_uris", parsed.error);
    }
    patch.redirect_uris = parsed.uris;
  }
  if (has(body, "post_logout_redirect_uris")) {
    const parsed = validateRedirectUris(
      body.post_logout_redirect_uris,
      "post_logout_redirect_uris",
      0,
    );
    if (!parsed.ok) {
      return jsonError(c, 400, "invalid_post_logout_uris", parsed.error);
    }
    patch.post_logout_redirect_uris = parsed.uris;
  }
  if (has(body, "scopes")) {
    const scopes = validateClientScopes(body.scopes);
    if (!scopes.ok) return jsonError(c, 400, "invalid_scopes", scopes.error);
    patch.scopes = scopes.scopes;
  }
  if (has(body, "enabled")) {
    if (typeof body.enabled !== "boolean") {
      return jsonError(c, 400, "invalid_enabled", "enabled must be a boolean");
    }
    patch.enabled = body.enabled;
  }
  const updated = dbm.updateClientRow(id, patch);
  audit(c, "oidc.client.update", "success", row.client_id);
  return c.json({ ok: true, client: dbm.clientRowToView(updated!) });
});

adminOidc.post("/oidc-clients/:id/rotate-secret", (c) => {
  const id = c.req.param("id");
  const row = dbm.getClientRowById(id);
  if (!row) return jsonError(c, 404, "not_found", "client not found");
  const secret = randomToken(32);
  const updated = dbm.updateClientRow(id, {
    client_secret_hash: sha256Hex(secret),
    confidential: true,
  });
  audit(c, "oidc.client.rotate_secret", "success", row.client_id);
  return c.json({
    ok: true,
    client: dbm.clientRowToView(updated!),
    client_secret: secret,
  });
});

adminOidc.delete("/oidc-clients/:id", (c) => {
  const id = c.req.param("id");
  const row = dbm.getClientRowById(id);
  if (!row) return jsonError(c, 404, "not_found", "client not found");
  dbm.deleteClientRow(id);
  audit(c, "oidc.client.delete", "success", row.client_id);
  return c.json({ ok: true });
});

/* -------------------------------------------------------------------------- */
/* Provider config + registration policy                                      */
/* -------------------------------------------------------------------------- */

adminOidc.get("/oidc-provider/config", (c) => {
  return c.json({ ok: true, config: dbm.getProviderConfig() });
});

adminOidc.post("/oidc-provider/config", async (c) => {
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const input =
    body.config &&
    typeof body.config === "object" &&
    !Array.isArray(body.config)
      ? (body.config as Record<string, unknown>)
      : body;
  try {
    const config = dbm.saveProviderConfig(input);
    audit(c, "oidc.provider.config.update", "success");
    return c.json({ ok: true, config });
  } catch (error) {
    return jsonError(
      c,
      400,
      "invalid_config",
      error instanceof Error ? error.message : "invalid config",
    );
  }
});

adminOidc.get("/registration-policy", (c) => {
  return c.json({ ok: true, policy: dbm.getRegistrationPolicy() });
});

adminOidc.post("/registration-policy", async (c) => {
  const body = await readJson(c);
  if (!body) return jsonError(c, 400, "invalid_request", "invalid JSON body");
  const input =
    body.policy &&
    typeof body.policy === "object" &&
    !Array.isArray(body.policy)
      ? (body.policy as Record<string, unknown>)
      : body;
  try {
    const policy = dbm.saveRegistrationPolicy(input);
    audit(c, "oidc.registration_policy.update", "success");
    return c.json({ ok: true, policy });
  } catch (error) {
    return jsonError(
      c,
      400,
      "invalid_policy",
      error instanceof Error ? error.message : "invalid policy",
    );
  }
});
