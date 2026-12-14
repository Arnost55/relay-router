import type { ResolvedAuth } from "./keys";

declare module "hono" {
  interface ContextVariableMap {
    auth: ResolvedAuth;
  }
}

export {};
