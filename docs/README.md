# Relay documentation

Start with the [project README](../README.md) for the feature overview,
environment variables, and API reference. The guides below go deeper.

| Document | What it covers |
| --- | --- |
| [README.md](../README.md) | Product overview, features, full environment/API reference, dashboard and admin API, Docker, notes, tests. |
| [getting-started.md](./getting-started.md) | First run end to end: install → provider → catalog → model exposure → client key → delivery choice → first request → access explainer. |
| [claude-desktop-mdm.md](./claude-desktop-mdm.md) | Claude Desktop 3P managed deployment: credential kinds (static, helper script, OIDC, interactive), MDM profile keys, central Desktop bootstrap server, enterprise policy delivery, Test connection, rollout checklist. |
| [troubleshooting.md](./troubleshooting.md) | Symptom → cause → fix matrix: 401/403/404/402, empty `/v1/models`, Claude Desktop config warnings, bootstrap 401, stream truncation/timeout, `/readyz` 503, backup restore, redirect errors, OAuth rate limits. |
| [planned-features.md](./planned-features.md) | Research-backed roadmap with implementation status (Done / Planned / Not planned) and explicit non-goals. |

## Suggested reading order

- **First install:** [getting-started.md](./getting-started.md) → then
  [README → Environment](../README.md#environment) for tuning.
- **Rolling out to Claude Desktop:** [claude-desktop-mdm.md](./claude-desktop-mdm.md)
  → [troubleshooting.md](./troubleshooting.md) if a device misbehaves.
- **Auditing capabilities:** [planned-features.md](./planned-features.md).

## Key concepts

- **Gateway credential vs. config delivery.** Client keys authenticate
  inference (`/v1/*`). Reading managed configuration (`/managed/settings`,
  `/managed/desktop-profile`) additionally requires `config_delivery` on the
  key (admin UI: *Allow managed config delivery*), or an admin-scope/OIDC
  admin/master credential. `/desktop/bootstrap` accepts the bootstrap token or
  an admin credential only when `require_token` is true.
- **Exposure vs. authorization.** Claude Desktop model exposure only controls
  which IDs are *listed* (`claude-<tier>--<short-hash>` aliases). Access is
  enforced by key `allowed_models`/`denied_models` and OIDC policies — never by
  hiding models in the Catalog.
- **Model request map.** Admin-defined `alias → catalog/upstream target`
  mappings (`/admin/model-map`); exact catalog IDs win over a map entry, and
  mapped targets still respect hidden flags and key/policy allow/deny.
- **Durable budgets, spend, and backups.** Look in the README under
  *Security and operations* for budgets/spend accounting, online backups, and
  readiness checks.
