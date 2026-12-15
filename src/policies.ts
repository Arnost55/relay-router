import { getSetting, setSetting } from "./store";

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

export function getOidcPolicies(): OidcPolicy[] {
  const raw = getSetting<unknown>("oidc_policies", []);
  if (!Array.isArray(raw)) return [];
  const out: OidcPolicy[] = [];
  for (let i = 0; i < raw.length; i++) {
    try {
      out.push(normalizePolicy(raw[i], i));
    } catch {
      /* ignore invalid stored entries */
    }
  }
  return out;
}

export function setOidcPolicies(input: unknown): OidcPolicy[] {
  if (!Array.isArray(input)) throw new Error("oidc_policies must be an array");
  if (input.length > 200) throw new Error("too many OIDC policies");
  const policies = input.map((raw, index) => normalizePolicy(raw, index));
  setSetting("oidc_policies", policies);
  return policies;
}

/**
 * Resolve an OIDC principal's model access from its group/email claims.
 * First matching policy wins. No match → deny all models (default-deny).
 */
export function resolveOidcAccess(groups: string[], email?: string): OidcAccess {
  const groupSet = new Set(groups);
  const domain = email && email.includes("@")
    ? email.split("@").pop()!.toLowerCase()
    : "";

  for (const policy of getOidcPolicies()) {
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
    const allowed = policy.allowed_models ?? [];
    return {
      allowedModels: allowed.length ? allowed : [OIDC_DENY_ALL_MODEL],
      deniedModels: policy.deny_models ?? [],
      admin: policy.admin === true,
      policy: policy.name ?? null,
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
    matched: false,
    budgetUsd: 0,
    budgetPeriod: "monthly",
  };
}
