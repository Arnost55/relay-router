import type { ResolvedAuth } from "./keys";

declare module "hono" {
  interface ContextVariableMap {
    auth: ResolvedAuth;
    requestId?: string;
  }
}

export {};
