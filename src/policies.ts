import { getSetting, setSetting } from "./store";
import {
  explainModelAccess,
  type ModelAccessVerdict,
} from "./core";
import { listApiKeys } from "./keys";

export interface OidcPolicy {
  name?: string;
  groups?: string[];
  email_domains?: string[];
  allowed_models?: string[];
  deny_models?: string[];
  admin?: boolean;
  budget_usd?: number;
  budget_period?: string;
}

export interface OidcAccess {
  allowedModels: string[];
  deniedModels: string[];
  admin: boolean;
  /** Named policy that matched, or null (policies may be unnamed). */
  policy: string | null;
  /** Index of the matched policy in the stored policy list, or null. */
  policyIndex: number | null;
  /** True when any policy matched; false on the default-deny fallthrough. */
  matched: boolean;
  budgetUsd: number;
  budgetPeriod: string;
}

/**
 * Sentinel that matches no model. Lets an OIDC principal be default-denied
 * without changing the "empty allow-list means all models" semantics used by
 * manually-created client keys.
 */
export const OIDC_DENY_ALL_MODEL = "__oidc_denied__";

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function normalizePolicy(raw: unknown, index: number): OidcPolicy {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`policy #${index + 1} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const policy: OidcPolicy = {};
  if (typeof obj.name === "string" && obj.name.trim()) {
    policy.name = obj.name.trim();
  }
  if ("groups" in obj) {
    if (!Array.isArray(obj.groups)) throw new Error(`policy #${index + 1}: groups must be an array`);
    policy.groups = stringArray(obj.groups);
  }
  if ("email_domains" in obj) {
    if (!Array.isArray(obj.email_domains)) {
      throw new Error(`policy #${index + 1}: email_domains must be an array`);
    }
    policy.email_domains = stringArray(obj.email_domains);
  }
  if ("allowed_models" in obj) {
    if (!Array.isArray(obj.allowed_models)) {
      throw new Error(`policy #${index + 1}: allowed_models must be an array`);
    }
    policy.allowed_models = stringArray(obj.allowed_models);
  }
  if ("deny_models" in obj) {
    if (!Array.isArray(obj.deny_models)) {
      throw new Error(`policy #${index + 1}: deny_models must be an array`);
    }
    policy.deny_models = stringArray(obj.deny_models);
  }
  if (typeof obj.admin === "boolean") policy.admin = obj.admin;
  if ("budget_usd" in obj && obj.budget_usd !== null && obj.budget_usd !== undefined) {
    const value = Number(obj.budget_usd);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`policy #${index + 1}: budget_usd must be a non-negative number`);
    }
    policy.budget_usd = value;
  }
  if ("budget_period" in obj && obj.budget_period !== undefined) {
    if (
      typeof obj.budget_period !== "string" ||
      !["monthly", "daily", "total"].includes(obj.budget_period)
    ) {
      throw new Error(
        `policy #${index + 1}: budget_period must be monthly, daily, or total`,
      );
    }
    policy.budget_period = obj.budget_period;
  }
  if (!policy.groups?.length && !policy.email_domains?.length) {
    throw new Error(
      `policy #${index + 1} must match by groups and/or email_domains`,
    );
  }
  return policy;
}

let lastOidcPoliciesRaw: unknown = undefined;
let lastOidcPolicies: OidcPolicy[] = [];

export function getOidcPolicies(): OidcPolicy[] {
  const raw = getSetting<unknown>("oidc_policies", []);
  if (raw === lastOidcPoliciesRaw) return lastOidcPolicies;
  if (!Array.isArray(raw)) {
    lastOidcPoliciesRaw = raw;
    lastOidcPolicies = [];
    return lastOidcPolicies;
  }
  const out: OidcPolicy[] = [];
  for (let i = 0; i < raw.length; i++) {
    try {
      out.push(normalizePolicy(raw[i], i));
    } catch {
      /* ignore invalid stored entries */
    }
  }
  lastOidcPoliciesRaw = raw;
  lastOidcPolicies = out;
  return out;
}

export function setOidcPolicies(input: unknown): OidcPolicy[] {
  if (!Array.isArray(input)) throw new Error("oidc_policies must be an array");
  if (input.length > 200) throw new Error("too many OIDC policies");
  const policies = input.map((raw, index) => normalizePolicy(raw, index));
  setSetting("oidc_policies", policies);
  return policies;
}

export interface OidcPolicyMatch {
  policy: OidcPolicy;
  index: number;
}

/**
 * Find the first OIDC policy matching the supplied group/email claims.
 * Shared by enforcement (`resolveOidcAccess`) and the access explainer.
 */
export function matchOidcPolicy(
  groups: string[],
  email?: string,
): OidcPolicyMatch | null {
  const groupSet = new Set(groups);
  const domain = email && email.includes("@")
    ? email.split("@").pop()!.toLowerCase()
    : "";

  const policies = getOidcPolicies();
  for (let index = 0; index < policies.length; index++) {
    const policy = policies[index]!;
    const groupsCfg = policy.groups ?? [];
    if (groupsCfg.length) {
      const groupMatch =
        groupsCfg.includes("*") || groupsCfg.some((group) => groupSet.has(group));
      if (!groupMatch) continue;
    }
    const domainsCfg = policy.email_domains ?? [];
    if (domainsCfg.length) {
      if (!domain) continue;
      const domainMatch = domainsCfg.some(
        (candidate) => candidate.toLowerCase() === domain,
      );
      if (!domainMatch) continue;
    }
    return { policy, index };
  }
  return null;
}

/**
 * Resolve an OIDC principal's model access from its group/email claims.
 * First matching policy wins. No match → deny all models (default-deny).
 */
export function resolveOidcAccess(groups: string[], email?: string): OidcAccess {
  const match = matchOidcPolicy(groups, email);
  if (match) {
    const { policy, index } = match;
    const allowed = policy.allowed_models ?? [];
    return {
      allowedModels: allowed.length ? allowed : [OIDC_DENY_ALL_MODEL],
      deniedModels: policy.deny_models ?? [],
      admin: policy.admin === true,
      policy: policy.name ?? null,
      policyIndex: index,
      matched: true,
      budgetUsd: policy.budget_usd ?? 0,
      budgetPeriod: policy.budget_period ?? "monthly",
    };
  }

  return {
    allowedModels: [OIDC_DENY_ALL_MODEL],
    deniedModels: [],
    admin: false,
    policy: null,
    policyIndex: null,
    matched: false,
    budgetUsd: 0,
    budgetPeriod: "monthly",
  };
}

/* -------------------------------------------------------------------------- */
/* Access explainer                                                           */
/* -------------------------------------------------------------------------- */

export interface ExplainAccessInput {
  email?: string;
  groups?: string[];
  keyId?: string;
  models?: string[];
}

export interface ExplainAccessResult {
  identity: Record<string, unknown>;
  policy: Record<string, unknown> | null;
  key: Record<string, unknown> | null;
  verdicts: ModelAccessVerdict[];
}

function unavailableVerdicts(
  models: string[],
  reasons: string[],
  status: number,
): ModelAccessVerdict[] {
  return models.map((model) => ({
    model,
    allowed: false,
    reasons: [...reasons],
    hidden: false,
    visible: false,
    status,
  }));
}

/**
 * Explain the effective model access for a client key or OIDC identity.
 * Uses the same policy resolution and model-visibility helpers as request
 * enforcement so the explanation cannot drift from actual behavior.
 */
export async function explainAccess(
  input: ExplainAccessInput,
): Promise<ExplainAccessResult> {
  const models = Array.isArray(input.models) ? input.models : [];
  const groups = Array.isArray(input.groups) ? input.groups : [];
  const email = input.email;

  if (input.keyId) {
    const found = listApiKeys().find((key) => key.id === input.keyId) ?? null;
    const identity = {
      kind: "key",
      keyId: input.keyId,
      email: email ?? null,
      groups,
    };
    if (!found) {
      return {
        identity,
        policy: null,
        key: { found: false, id: input.keyId },
        verdicts: unavailableVerdicts(models, ["key_not_found"], 403),
      };
    }
    const key = {
      found: true,
      id: found.id,
      name: found.name,
      prefix: found.prefix,
      scope: found.scope,
      status: found.status,
      active: found.status === "active",
      expired: found.status === "expired",
      revoked: found.status === "revoked",
      allowedModels: found.allowed_models,
      deniedModels: found.denied_models,
      budgetUsd: found.budget_usd,
      budgetPeriod: found.budget_period,
      configDelivery: found.config_delivery,
      expiresAt: found.expires_at,
      revokedAt: found.revoked_at,
    };
    if (found.status !== "active") {
      const reason = found.status === "revoked" ? "key_revoked" : "key_expired";
      return {
        identity,
        policy: null,
        key,
        verdicts: unavailableVerdicts(models, [reason], 401),
      };
    }
    const verdicts = await explainModelAccess(models, {
      allowedModels: found.allowed_models,
      deniedModels: found.denied_models,
    });
    return { identity, policy: null, key, verdicts };
  }

  const access = resolveOidcAccess(groups, email);
  const identity = {
    kind: "oidc",
    keyId: null,
    email: email ?? null,
    groups,
  };
  const policy = {
    matched: access.matched,
    index: access.policyIndex,
    name: access.policy,
    admin: access.admin,
    allowedModels: access.allowedModels,
    deniedModels: access.deniedModels,
    budgetUsd: access.budgetUsd,
    budgetPeriod: access.budgetPeriod,
    defaultDeny: !access.matched,
    reason: access.matched ? null : "no_matching_policy",
  };
  const verdicts = await explainModelAccess(models, {
    allowedModels: access.allowedModels,
    deniedModels: access.deniedModels,
  });
  return { identity, policy, key: null, verdicts };
}
