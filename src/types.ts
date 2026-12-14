export type ProviderType = "commandcode" | "openai" | "anthropic" | "ollama";

export interface Provider {
  id: string;
  name: string;
  type: ProviderType;
  base_url: string;
  api_key: string;
  enabled: number;
  priority: number;
  created_at: string;
}

export interface ProviderKey {
  id: string;
  provider_id: string;
  label: string;
  enabled: boolean;
  created_at: string;
  last_used_at: string | null;
  cooldown_until: string | null;
  has_key: boolean;
  key_hint: string;
}

export interface CatalogModel {
  slug: string;
  upstreamId: string;
  providerId: string;
  providerName: string;
  displayName: string;
  createdAt: string;
  description?: string;
  maxInputTokens?: number;
  supports1m?: boolean;
  familyTier?: string;
}

export interface CatalogError {
  providerId: string;
  providerName: string;
  error: string;
}

export interface Catalog {
  at: number;
  models: CatalogModel[];
  bySlug: Map<string, CatalogModel>;
  byUpstreamId: Map<string, CatalogModel>;
  errors: CatalogError[];
}

export interface RequestLog {
  id: number;
  ts: string;
  method: string;
  path: string;
  model: string;
  upstream_model: string;
  provider: string;
  status: number;
  ok: number;
  latency_ms: number;
  stream: number;
  input_tokens: number;
  output_tokens: number;
  error: string | null;
  attempt: number;
  key_id: string | null;
  key_name: string | null;
  error_body: string | null;
  cost_usd: number;
  cached: number;
  request_id: string | null;
  principal_sub?: string | null;
  principal_email?: string | null;
  principal_groups?: string | null;
  policy_name?: string | null;
}
