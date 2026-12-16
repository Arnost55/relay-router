import { Hono } from "hono";
import { adminAuth } from "../auth";
import {
  getModelRequestMap,
  setModelRequestMap,
} from "../model-map";
import { explainAccess } from "../policies";

const MAX_MODEL_ID_LENGTH = 256;
const MAX_EXPLAIN_MODELS = 500;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function badRequest(c: any, message: string) {
  return c.json({ ok: false, error: { message } }, 400);
}

export const adminAccess = new Hono();

adminAccess.use("*", adminAuth);

adminAccess.get("/model-map", (c) => {
  return c.json({ ok: true, map: getModelRequestMap() });
});

adminAccess.post("/model-map", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return badRequest(c, "invalid JSON body");
  }
  if (!isPlainObject(body)) {
    return badRequest(c, "body must be an object");
  }
  // Accept `{ map: {...} }`, or a raw alias -> target object.
  let input: unknown;
  if (Object.prototype.hasOwnProperty.call(body, "map")) {
    if (isPlainObject(body.map)) {
      input = body.map;
    } else if (Object.keys(body).length === 1 && typeof body.map === "string") {
      input = body; // raw map whose sole alias happens to be "map"
    } else {
      input = body.map;
    }
  } else {
    input = body;
  }
  try {
    const map = setModelRequestMap(input);
    return c.json({ ok: true, map });
  } catch (error) {
    return badRequest(
      c,
      error instanceof Error ? error.message : "invalid model map",
    );
  }
});

function validateModelString(value: unknown, _label: string): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_MODEL_ID_LENGTH) return null;
  return trimmed;
}

adminAccess.post("/access/explain", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return badRequest(c, "invalid JSON body");
  }
  if (!isPlainObject(body)) {
    return badRequest(c, "body must be an object");
  }

  let email: string | undefined;
  if (body.email !== undefined && body.email !== null) {
    if (typeof body.email !== "string") {
      return badRequest(c, "email must be a string");
    }
    const trimmed = body.email.trim();
    if (trimmed.length > 320) {
      return badRequest(c, "email must be at most 320 characters");
    }
    email = trimmed || undefined;
  }

  let groups: string[] | undefined;
  if (body.groups !== undefined && body.groups !== null) {
    if (
      !Array.isArray(body.groups) ||
      body.groups.some((item) => typeof item !== "string")
    ) {
      return badRequest(c, "groups must be an array of strings");
    }
    if (body.groups.length > 500) {
      return badRequest(c, "too many groups (max 500)");
    }
    if (body.groups.some((item) => (item as string).length > 256)) {
      return badRequest(c, "each group must be at most 256 characters");
    }
    groups = body.groups.map((item) => (item as string).trim()).filter(Boolean);
  }

  let keyId: string | undefined;
  if (body.key_id !== undefined && body.key_id !== null) {
    if (typeof body.key_id !== "string") {
      return badRequest(c, "key_id must be a string");
    }
    const trimmed = body.key_id.trim();
    if (!trimmed || trimmed.length > 256) {
      return badRequest(c, "key_id must be a non-empty string of at most 256 characters");
    }
    keyId = trimmed;
  }

  const models: string[] = [];
  const seen = new Set<string>();
  const addModel = (value: string) => {
    if (seen.has(value)) return;
    seen.add(value);
    models.push(value);
  };

  if (body.model !== undefined && body.model !== null) {
    const model = validateModelString(body.model, "model");
    if (model === null) {
      return badRequest(c, "model must be a non-empty string of at most 256 characters");
    }
    addModel(model);
  }

  if (body.models !== undefined && body.models !== null) {
    if (!Array.isArray(body.models)) {
      return badRequest(c, "models must be an array of strings");
    }
    if (body.models.length > MAX_EXPLAIN_MODELS) {
      return badRequest(c, `too many models (max ${MAX_EXPLAIN_MODELS})`);
    }
    for (const item of body.models) {
      const model = validateModelString(item, "models[]");
      if (model === null) {
        return badRequest(
          c,
          "each model must be a non-empty string of at most 256 characters",
        );
      }
      addModel(model);
    }
  }

  if (models.length > MAX_EXPLAIN_MODELS) {
    return badRequest(c, `too many models (max ${MAX_EXPLAIN_MODELS})`);
  }

  const result = await explainAccess({
    email,
    groups,
    keyId,
    models,
  });
  return c.json({ ok: true, ...result });
});
