import { Hono } from "hono";
import type { Context } from "hono";
import { apiKeyAuth } from "../auth";
import { getCatalog } from "../catalog";
import { countTokens, executeMessages } from "../core";
import { getHiddenModels } from "../store";
import { checkRateLimitShared } from "../limits";
import {
  buildFamilyMetadata,
  buildPublicIdMap,
  findModelByPublicId,
  getAliasTier,
  getClaudeExposure,
  isModelExposed,
  publicIdFor,
  type ClaudeExposure,
  type FamilyMetadata,
} from "../model-exposure";
import { matchesAnyModel, type ResolvedAuth } from "../keys";
import {
  captureMemoriesFromRequestBody,
  captureToolActionsFromRequestBody,
  captureToolActionsFromResponseContent,
} from "../account-sync";
import type { CatalogModel } from "../types";

type Dict = Record<string, any>;

function authAllowsModel(
  auth: ResolvedAuth | undefined,
  model: CatalogModel,
  mode: ClaudeExposure,
  ids: Map<string, string>,
): boolean {
  const patterns = auth?.allowedModels ?? [];
  const denied = auth?.deniedModels ?? [];
  const publicId = publicIdFor(model, mode, ids);
  if (
    denied.length &&
    (matchesAnyModel(model.slug, denied) ||
      matchesAnyModel(model.upstreamId, denied) ||
      matchesAnyModel(publicId, denied))
  ) {
    return false;
  }
  if (!patterns.length) return true;
  return (
    matchesAnyModel(model.slug, patterns) ||
    matchesAnyModel(model.upstreamId, patterns) ||
    matchesAnyModel(publicId, patterns)
  );
}

export const v1 = new Hono();

v1.use("*", apiKeyAuth);

/** Forward Anthropic-specific request headers verbatim (betas, version, etc.). */
function forwardedHeaders(c: Context): Record<string, string> {
  const out: Record<string, string> = {};
  c.req.raw.headers.forEach((value, key) => {
    const name = key.toLowerCase();
    if (name.startsWith("anthropic-")) out[name] = value;
  });
  return out;
}

async function rateLimited(c: Context): Promise<Response | null> {
  const auth = c.get("auth");
  const result = await checkRateLimitShared(
    auth?.id ?? "anonymous",
    auth?.rpm ?? 0,
  );
  if (result.ok) return null;
  c.header("retry-after", String(result.retryAfter ?? 60));
  return c.json(
    {
      type: "error",
      error: { type: "rate_limit_error", message: "rate limit exceeded" },
    },
    429,
  );
}

function publicModel(
  model: CatalogModel,
  mode: ClaudeExposure,
  ids?: Map<string, string>,
  family?: Map<string, FamilyMetadata>,
): Dict {
  const id = publicIdFor(model, mode, ids);
  const out: Dict = {
    id,
    display_name: model.displayName || id,
    created_at: model.createdAt,
    type: "model",
  };
  if (model.description) out.description = model.description;
  if (typeof model.maxInputTokens === "number") {
    out.max_input_tokens = model.maxInputTokens;
  }
  if (model.supports1m) out.supports_1m = true;
  const meta = family?.get(model.slug);
  if (meta?.tier) out.anthropic_family_tier = meta.tier;
  if (meta?.isDefault) out.is_family_default = true;
  return out;
}

/* -------------------------------------------------------------------------- */
/* GET /v1/models — Anthropic-shaped, flat slugs, visibility filtered          */
/* -------------------------------------------------------------------------- */

v1.get("/models", async (c) => {
  const catalog = await getCatalog();
  const hidden = getHiddenModels();
  const mode = getClaudeExposure();
  const ids = buildPublicIdMap(catalog.models, mode);
  const family = buildFamilyMetadata(catalog.models, mode, getAliasTier());
  const auth = c.get("auth") as ResolvedAuth | undefined;

  const visible = catalog.models.filter(
    (model) =>
      isModelExposed(model, mode, hidden) &&
      authAllowsModel(auth, model, mode, ids),
  );

  const rawLimit = Number(c.req.query("limit"));
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(Math.trunc(rawLimit), 1000)
      : null;
  const afterId = c.req.query("after_id");
  const beforeId = c.req.query("before_id");

  let start = 0;
  let end = visible.length;
  if (afterId) {
    const index = visible.findIndex(
      (model) => publicIdFor(model, mode, ids) === afterId,
    );
    if (index >= 0) start = index + 1;
  }
  if (beforeId) {
    const index = visible.findIndex(
      (model) => publicIdFor(model, mode, ids) === beforeId,
    );
    if (index >= 0) end = Math.min(end, index);
  }
  const page = visible
    .slice(start, limit === null ? end : Math.min(end, start + limit))
    .map((model) => publicModel(model, mode, ids, family));
  const hasMore = limit !== null && start + page.length < end;

  return c.json({
    data: page,
    has_more: hasMore,
    first_id: page[0]?.id ?? null,
    last_id: page[page.length - 1]?.id ?? null,
  });
});

/* -------------------------------------------------------------------------- */
/* GET /v1/models/:id — single model lookup (Anthropic returns the object)     */
/* -------------------------------------------------------------------------- */

v1.get("/models/:id", async (c) => {
  const slug = c.req.param("id");
  const hidden = getHiddenModels();
  const mode = getClaudeExposure();
  const catalog = await getCatalog();
  const ids = buildPublicIdMap(catalog.models, mode);
  const family = buildFamilyMetadata(catalog.models, mode, getAliasTier());
  const auth = c.get("auth") as ResolvedAuth | undefined;
  const model = findModelByPublicId(catalog.models, slug, mode, ids);
  if (
    !model ||
    !isModelExposed(model, mode, hidden) ||
    !authAllowsModel(auth, model, mode, ids)
  ) {
    return c.json(
      { type: "error", error: { type: "not_found_error", message: "model not found" } },
      404,
    );
  }
  return c.json(publicModel(model, mode, ids, family));
});

/* -------------------------------------------------------------------------- */
/* POST /v1/messages                                                          */
/* -------------------------------------------------------------------------- */

v1.post("/messages", async (c) => {
  let body: Dict;
  try {
    body = (await c.req.json()) as Dict;
  } catch {
    return c.json(
      { type: "error", error: { type: "invalid_request_error", message: "invalid JSON body" } },
      400,
    );
  }
  const limited = await rateLimited(c);
  if (limited) return limited;
  const auth = c.get("auth") as ResolvedAuth | undefined;
  if (auth?.localUserId) {
    try {
      captureMemoriesFromRequestBody(auth.localUserId, body);
      captureToolActionsFromRequestBody(auth.localUserId, body);
    } catch {
      /* memory capture must never break inference */
    }
  }

  const requestId =
    c.get("requestId") || c.req.header("x-request-id") || crypto.randomUUID();
  return executeMessages(body, {
    path: "/v1/messages",
    headers: forwardedHeaders(c),
    signal: c.req.raw.signal,
    clientKey: c.get("auth"),
    requestId,
    requestClass:
      c.req.header("x-claude-code-request-class") ||
      c.req.header("x-request-class") ||
      undefined,
    onToolUseBlocks: auth?.localUserId
      ? (blocks) => {
          try {
            captureToolActionsFromResponseContent(auth.localUserId!, blocks);
          } catch {
            /* tool capture must never break inference */
          }
        }
      : undefined,
  });
});

/* -------------------------------------------------------------------------- */
/* POST /v1/messages/count_tokens                                             */
/* -------------------------------------------------------------------------- */

v1.post("/messages/count_tokens", async (c) => {
  let body: Dict;
  try {
    body = (await c.req.json()) as Dict;
  } catch {
    return c.json(
      {
        type: "error",
        error: { type: "invalid_request_error", message: "invalid JSON body" },
      },
      400,
    );
  }
  const limited = await rateLimited(c);
  if (limited) return limited;

  const input_tokens = await countTokens(body, {
    headers: forwardedHeaders(c),
    signal: c.req.raw.signal,
    clientKey: c.get("auth"),
  });
  return c.json({ input_tokens });
});
