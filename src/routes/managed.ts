import { createHash } from "node:crypto";
import { Hono } from "hono";
import type { Context } from "hono";
import { authenticate } from "../auth";
import {
  buildClaudeCodeManagedSettings,
  buildDesktopManagedProfile,
  EnterprisePolicyError,
} from "../enterprise-policy";
import { buildDesktopConfig, DesktopConfigError } from "../desktop-config";
import {
  buildBootstrapInput,
  DesktopBootstrapError,
  getDesktopBootstrapConfig,
  verifyBootstrapToken,
} from "../desktop-bootstrap";
import { publicOrigin } from "../oidc-login";
import {
  applyUserSyncToClaudeCodeSettings,
  applyUserSyncToDesktopProfile,
  getEmailMatchedLocalUserId,
  getUserSyncProfile,
  resolveProviderBearerUser,
} from "../account-sync";

export const managed = new Hono();

function unauthenticated(c: Context): Response {
  return c.json(
    {
      type: "error",
      error: {
        type: "authentication_error",
        message: "invalid x-api-key",
      },
    },
    401,
  );
}

function forbiddenConfigDelivery(c: Context): Response {
  return c.json(
    {
      type: "error",
      error: {
        type: "permission_error",
        message: "credential is not authorized to read managed configuration",
      },
    },
    403,
  );
}

function respondWithEtag(c: Context, payload: unknown): Response {
  const serialized = JSON.stringify(payload);
  const etag = `"${createHash("sha256")
    .update(serialized, "utf8")
    .digest("hex")}"`;
  const headers = {
    "cache-control": "no-store",
    etag,
  };

  const ifNoneMatch = c.req.header("if-none-match");
  if (ifNoneMatch) {
    const matched = ifNoneMatch.split(",").some((candidate) => {
      const value = candidate.trim();
      return value === etag || value === `W/${etag}` || value === "*";
    });
    if (matched) {
      return new Response(null, { status: 304, headers });
    }
  }

  return new Response(serialized, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

/**
 * Claude Code / Claude Code sessions fetch gateway-managed settings here.
 * Authenticated like `/v1/*` (master key, Relay client key, or OIDC token).
 */
managed.get("/managed/settings", async (c) => {
  // A valid Relay OIDC Provider bearer token represents the user's own
  // account credential; allow personal sync delivery for active local users.
  const providerUser = await resolveProviderBearerUser(c);
  if (providerUser) {
    const settings = applyUserSyncToClaudeCodeSettings(
      buildClaudeCodeManagedSettings(),
      getUserSyncProfile(providerUser.user.id),
      publicOrigin(c),
      providerUser.token,
    );
    return respondWithEtag(c, { settings });
  }
  const auth = await authenticate(c);
  if (!auth) return unauthenticated(c);
  if (auth.scope !== "admin" && !auth.configDelivery) {
    return forbiddenConfigDelivery(c);
  }
  const base = buildClaudeCodeManagedSettings();
  let settings = base;
  const matchedLocalUserId = getEmailMatchedLocalUserId(auth.oidc?.email);
  if (matchedLocalUserId) {
    settings = applyUserSyncToClaudeCodeSettings(
      base,
      getUserSyncProfile(matchedLocalUserId),
      publicOrigin(c),
      null,
    );
  }
  return respondWithEtag(c, { settings });
});

/**
 * Desktop managed-profile fragment (MCP servers, skills, plugins, Claude Code
 * settings) for a future CLI/applier to pull with the device's gateway key.
 */
managed.get("/managed/desktop-profile", async (c) => {
  const providerUser = await resolveProviderBearerUser(c);
  if (providerUser) {
    const profile = applyUserSyncToDesktopProfile(
      buildDesktopManagedProfile(),
      getUserSyncProfile(providerUser.user.id),
      publicOrigin(c),
      providerUser.token,
    );
    return respondWithEtag(c, { profile });
  }
  const auth = await authenticate(c);
  if (!auth) return unauthenticated(c);
  if (auth.scope !== "admin" && !auth.configDelivery) {
    return forbiddenConfigDelivery(c);
  }
  const base = buildDesktopManagedProfile();
  let profile = base;
  const matchedLocalUserId = getEmailMatchedLocalUserId(auth.oidc?.email);
  if (matchedLocalUserId) {
    profile = applyUserSyncToDesktopProfile(
      base,
      getUserSyncProfile(matchedLocalUserId),
      publicOrigin(c),
    );
  }
  return respondWithEtag(c, { profile });
});

/**
 * Claude Desktop 3P bootstrap config endpoint.
 *
 * Claude Desktop fetches its flat managed config document from here using the
 * configured `bootstrapUrl` + `bootstrapHeaders` (or normal gateway auth when
 * the bootstrap request token is disabled). The response is the flat profile
 * object — not wrapped — and supports ETag / If-None-Match.
 */
managed.get("/desktop/bootstrap", async (c) => {
  const config = getDesktopBootstrapConfig();
  const tokenHeader = c.req.header("x-relay-bootstrap-token");
  // Accept the bootstrap request token, or (only for an explicit admin
  // credential) the master/admin key / OIDC admin. Inference client keys are
  // never a fallback for delivering managed configuration.
  let authorized = verifyBootstrapToken(tokenHeader);
  // Per-user OIDC bootstrap: a valid Relay provider bearer token identifies
  // the local user whose sync profile is overlaid onto the managed profile.
  // Static credential profiles carry a shared API key, so they still require
  // the bootstrap token or an explicit admin credential.
  const providerUser = await resolveProviderBearerUser(c);
  if (providerUser && config.credential_kind !== "static") authorized = true;
  // require_token=false may expose token-less profiles, but never a static
  // inference credential. Static bootstrap still requires token/admin auth.
  if (!authorized && !config.require_token && config.credential_kind !== "static") {
    authorized = true;
  }
  if (!authorized) {
    const auth = await authenticate(c);
    authorized = !!auth && auth.scope === "admin";
  }
  if (!authorized) return unauthenticated(c);

  try {
    const input = buildBootstrapInput(config);
    const origin = publicOrigin(c);
    const built = await buildDesktopConfig(input, origin);
    const profile = providerUser
      ? applyUserSyncToDesktopProfile(
          built.profile,
          getUserSyncProfile(providerUser.user.id),
          origin,
          providerUser.token,
        )
      : built.profile;
    return respondWithEtag(c, profile);
  } catch (error) {
    if (
      error instanceof DesktopBootstrapError ||
      error instanceof DesktopConfigError ||
      error instanceof EnterprisePolicyError
    ) {
      return c.json(
        {
          type: "error",
          error: { type: "api_error", message: error.message },
        },
        500,
      );
    }
    throw error;
  }
});
