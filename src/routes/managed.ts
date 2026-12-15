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
  const auth = await authenticate(c);
  if (!auth) return unauthenticated(c);
  return respondWithEtag(c, { settings: buildClaudeCodeManagedSettings() });
});

/**
 * Desktop managed-profile fragment (MCP servers, skills, plugins, Claude Code
 * settings) for a future CLI/applier to pull with the device's gateway key.
 */
managed.get("/managed/desktop-profile", async (c) => {
  const auth = await authenticate(c);
  if (!auth) return unauthenticated(c);
  return respondWithEtag(c, { profile: buildDesktopManagedProfile() });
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
  let authorized = verifyBootstrapToken(tokenHeader);
  if (!authorized) {
    const auth = await authenticate(c);
    authorized = !!auth;
  }
  if (!authorized) return unauthenticated(c);

  try {
    const input = buildBootstrapInput(config);
    const built = await buildDesktopConfig(input, publicOrigin(c));
    return respondWithEtag(c, built.profile);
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
