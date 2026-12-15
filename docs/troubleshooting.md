# Troubleshooting

Symptom → cause → fix. Every Relay error body is Anthropic-shaped
(`{ "type": "error", "error": { "type": …, "message": … } }`); the HTTP status
and `error.type` tell you which layer rejected the request. Check the exact
message in **Logs** (`GET /admin/logs/:id` includes `error_body`) before
guessing.

Useful first checks:

```bash
curl -s localhost:4000/readyz          # database readable + writable
curl -s localhost:4000/health          # version / uptime
curl -s localhost:4000/v1/models -H "x-api-key: $KEY"
curl -s -X POST localhost:4000/admin/access/explain \
  -H "x-api-key: $ROUTER_MASTER_KEY" -H "content-type: application/json" \
  -d '{"key_id":"<key-id>","models":["<model>"]}'
```

## Authentication (401) and upstream auth (502)

| What you see | Cause | Fix |
| --- | --- | --- |
| `401 authentication_error` — `invalid x-api-key` | The presented credential is not the master key, not an active Relay client key, and not a verifiable OIDC JWT. Typically: typo, key revoked (`DELETE /admin/keys/:id`), key expired (`expires_at` in the past), an old secret after **Rotate**, or a key created on another instance. | Re-copy the secret from its create/rotate response (the plaintext is shown once). Check **Clients** for status `revoked`/`expired`. Remember a rotated key's old secret stops working immediately. |
| `401 authentication_error` from `/managed/settings` or `/managed/desktop-profile` | Nothing authenticated: a valid credential is required (master key, admin-scope key, OIDC admin, or an inference key with `config_delivery`). A valid key that merely lacks the capability gets `403`, not `401`. | Send the intended credential; if the key is an inference key, enable **Allow managed config delivery** and retry. |
| `502 authentication_error` naming a provider (message like "provider … rejected its API key") | The **upstream provider** rejected Relay's stored key (HTTP 401). This is deliberately not forwarded as the provider's `Invalid 'Authorization' header…` body so it isn't confused with your own `ROUTER_MASTER_KEY`. | Fix the provider credential in **Providers & Keys → Edit**, or add a pooled key; press **Test connection**. A CLI login/session token (`user…`) for Command Code is not a Provider API key and will fail. |
| `502` / `500` mentioning `redirect` | Provider returned a `3xx` (e.g. base URL is an `http://` URL that redirects to `https://`, or a trailing-path redirect). Relay never follows provider redirects (`redirect: "manual"`) so credentials can't leak to a redirect target. | Set the provider `base_url` to the final canonical URL. Same rule applies to `/models` discovery and `count_tokens`. |
| Startup warning about plaintext secrets or `ROUTER_ENCRYPTION_KEY` | Provider keys, the bootstrap static key, the bootstrap token, or `OIDC_CLIENT_SECRET` are stored without encryption, or encrypted with a key that is no longer set. | Set a stable `ROUTER_ENCRYPTION_KEY` (`openssl rand -hex 32`); re-enter settings-backed secrets if you rotated the key. Warnings never print secret material. |

## Permissions (403)

`403 permission_error` always means "authenticated, but not allowed":

| Message | Layer | Fix |
| --- | --- | --- |
| `this key is not allowed to use model '<model>'` | Key `allowed_models`/`denied_models` | Edit the key (`PATCH /admin/keys/:id`) or the OIDC policy. Deny globs beat allow globs; an empty allow-list on a manual key means all models. A mapped alias can be blocked by either the alias or the target — see the alias/deny notes below. |
| `403 permission_error` on `/v1/messages` for an OIDC user | No matching OIDC policy (default-deny), or the matched policy's `allowed_models` excludes the model / `deny_models` blocks it. | Add or fix the policy in **Settings → Enterprise SSO**; confirm `groups`/`email` claims reach Relay (`OIDC_GROUPS_CLAIM`, `OIDC_EMAIL_CLAIM`). `POST /admin/access/explain` shows `policy.matched`, `defaultDeny`, and per-model `reasons`. |
| `credential is not authorized to read managed configuration` on `/managed/settings` or `/managed/desktop-profile` | The credential lacks config delivery. Master key, admin-scope keys, and OIDC admin principals are allowed; inference keys need `config_delivery: true`. | **Clients → Edit → Allow managed config delivery**, or `PATCH /admin/keys/:id {"config_delivery":true}`, or create the key with `config_delivery: true`. |
| `403 permission_error` from a mapped alias | Model request map alias → target: the key/policy is checked against **both** the requested alias and the mapped target. `allowed_models: ["alias-*"]` does **not** grant access to the target it maps to, and denying the target blocks the alias. | Allow the target (or both), or drop the deny glob. `/admin/access/explain` reports `mappedTo` and the reasons. |

## Not found (404) and empty `/v1/models`

| What you see | Cause | Fix |
| --- | --- | --- |
| `404 not_found_error` — `model '<x>' is not available` | The model is **hidden** (Catalog visibility toggle, or a mapped target is hidden). | Show it in **Catalog** or use a visible model. Hiding is respected in `off`/`selected` exposure, not in `all` exposure. |
| `404 not_found_error` — `no provider available for model '<x>'` / `model not found` | Not discovered yet, typo in the slug, provider disabled, or the model lives behind a disabled provider. | Refresh the catalog (`POST /admin/models/refresh`), copy IDs from `GET /v1/models`, enable the provider. If you are using a **model request map**, confirm the alias spelling — map keys are lowercased and matched case-insensitively, but unused/unknown names pass through unchanged and will 404 as usual. |
| `GET /v1/models` returns an empty `data: []` | All of: no enabled provider / discovery error (Overview shows discovery errors); every model hidden; a key allow/deny combination that matches nothing; or an OIDC principal with **no matching policy** (default-deny exposes zero models). Note Claude Desktop/Code additionally filter to IDs containing `claude`/`anthropic`, so with **exposure Off** you'll see nothing in the client even though `/v1/models` lists native slugs. | Check **Overview** and **Catalog**; `GET /admin/access/explain` for policies; turn on Claude Desktop model exposure (**Settings → Claude Desktop models**) if the client is Claude. |

## Budget (402)

| What you see | Cause | Fix |
| --- | --- | --- |
| `402 billing_error` — `budget exceeded: $X of $Y (period)` | The key (or OIDC policy) is at or over its `budget_usd` cap for the period. | Raise/clear the budget (`PATCH /admin/keys/:id {"budget_usd":0}` disables the cap), or wait for the period to roll over (`daily` = UTC day, `monthly` = UTC month, `total` = all time). Spend is computed from recorded request costs; use `/admin/stats/breakdown?group_by=key` to see where it went. |

## Claude Desktop / managed configuration

| What you see | Cause | Fix |
| --- | --- | --- |
| Claude Desktop warns **“Configuration may need attention”** and drops non-Claude models | Desktop's managed-profile validator rejects gateway model names containing competitor brand tokens (`glm`, `qwen`, `deepseek`, `gpt`, `gemini`, `kimi`, `minimax`, …). Hand-written `claude-<slug>` names (e.g. `claude-glm-4-6`) are rejected; only generated aliases `claude-<tier>--<short-hash>` pass. | Enable exposure in Relay and **copy IDs from `GET /v1/models`** into `inferenceModels` — never hand-write them. Real Claude IDs keep their name. See [Reference → Claude Desktop model IDs](./reference.md#claude-desktop-model-ids). |
| `GET /desktop/bootstrap` returns `401 authentication_error` | With `require_token: true`, the endpoint accepts only the `X-Relay-Bootstrap-Token` header or an **admin** credential (master key, admin-scope client key, OIDC admin). A missing/wrong token, or an **inference** client key (even with `config_delivery`), is rejected. Also `require_token: true` with no stored token → nothing authenticates. | Re-save/rotate the bootstrap config (`POST /admin/bootstrap-config {"rotate_token":true}`) and copy the token shown **once** into `bootstrapHeaders`. Or press **Test as device** (`POST /admin/bootstrap-config/test`) to see whether a given token is accepted and which warnings apply. |
| A device gets an empty `inferenceModels` list | Bootstrap `models` scope (`visible`/`all`/custom) selects nothing: exposure off, all models hidden, or custom IDs that don't exist. | Fix visibility/exposure, or set `models` to `all`; **Test as device** reports `modelCount` and a warning when it is 0. |
| `500 api_error` from `/desktop/bootstrap` | The stored config cannot be built (e.g. `static` key cannot be decrypted after an encryption-key change; `helper-script` path missing; `external-idp` OIDC block missing). | Re-save the config in **Enterprise → Desktop bootstrap server (3P)**; check `ROUTER_ENCRYPTION_KEY`. |
| `/managed/settings` returns `304` and the client "has no settings" | The client sent `If-None-Match` matching the current ETag — that's a cache hit, not an error. | Nothing to fix; the config is unchanged. If you expect a change, check that policy edits were saved. |

## Streaming: truncation, idle timeout, buffer cap

All streams must terminate cleanly. A silent truncation is now an **error**,
not a successful partial response.

| What you see | Cause | Fix |
| --- | --- | --- |
| SSE `event: error` — `upstream stream ended unexpectedly` | The upstream closed the connection without a terminal marker (`message_stop` for Anthropic passthrough; `finish_reason` or `[DONE]` for translated OpenAI streams). The request is logged with `ok = 0`. | This is the upstream's bug or a proxy cutting the connection. Retry; check provider health; raise any proxy read timeout. |
| SSE `event: error` — `idle timeout` | No bytes arrived from the upstream for `STREAM_IDLE_TIMEOUT_MS` (default `120000`, `0` disables). | Increase `STREAM_IDLE_TIMEOUT_MS` for slow reasoning models, or disable with `0`; keep it below your reverse-proxy idle timeout so Relay reports the error instead of a silent proxy cut. |
| SSE `event: error` — `SSE buffer exceeded maximum size of N bytes` | An upstream sent more than `MAX_SSE_BUFFER_BYTES` (default 16 MiB) without an SSE event delimiter; buffering was capped to protect the process. | Investigate the provider; raise `MAX_SSE_BUFFER_BYTES` only if the provider legitimately emits huge single events. |
| Claude Desktop stream stops silently but Relay logs `ok = 1` | Look for a proxy/ingress idle timeout cutting the *client* side after Relay finished. | Set Desktop's `inferenceStreamIdleTimeoutSec` below Relay's `UPSTREAM_TIMEOUT_MS` and your proxy's idle timeout — see [claude-desktop-mdm.md](./claude-desktop-mdm.md). |
| A streaming request returns `200` with an `error` event instead of an HTTP error | Headers were already sent when the failure occurred (mid-stream idle, truncation, buffer cap, upstream error event). | Clients must treat the SSE `error` event as a failure; the request log records `ok = 0` and `/metrics` increments `relay_stream_errors_total{kind=…}`. |

## Readiness (`/readyz` 503)

`GET /readyz` returns `200 {"status":"ready","checks":{"database":"ok","writable":"ok"}}`
only when the database answers `SELECT 1` **and** a write probe succeeds
(`BEGIN IMMEDIATE` + `ROLLBACK`, plus a write-access check on `DATA_DIR`).
`503` carries `checks.database` and `checks.writable`.

| Cause | Fix |
| --- | --- |
| Another process holds a write lock and the probe times out | Make sure only one Relay writer uses the SQLite file; stop a stray process or a second container sharing `DATA_DIR`. |
| Filesystem or volume is read-only / permissions wrong | Mount `DATA_DIR` writable and owned by the runtime user. With `docker-compose.yml` the root FS is read-only and only `/data` (named volume) and `/tmp` are writable — make sure your volume is mounted at `/data`. |
| Disk full / quota exceeded | Free space; SQLite cannot write its WAL/journal. |
| Database corruption | Restore from a snapshot — see the next section. |

Docker's `HEALTHCHECK` (image and compose) polls `/readyz`, so an unwritable
database marks the container unhealthy instead of "healthy but failing every
write".

## Backups and restore

- List: `GET /admin/backups` → `{ backups, dir: "backups", retentionCount, restoreHint }`.
  Each entry is `{ file, path: "backups/<file>", sizeBytes, createdAt }` — no
  absolute paths are exposed.
- Create: `POST /admin/backups` with optional `{"label":"before-upgrade"}`, or
  the CLI `bun run scripts/backup.ts [--label <text>]` (add `--list` to list,
  `--help` for usage). Snapshots are taken online with `VACUUM INTO`, verified
  with `PRAGMA integrity_check`, and written atomically (temp file then rename)
  under `DATA_DIR/backups`. Retention keeps the newest
  `BACKUP_RETENTION_COUNT` snapshots (default `7`; `0` disables pruning).
- Delete: `DELETE /admin/backups/:name` (only names matching the backup
  pattern — path traversal and non-backup files are rejected with `400`).

**Restore is manual** — Relay never swaps the live database from a running
process:

1. Stop the Relay process/container.
2. Keep a copy of the current `DATA_DIR/router.db` (and `-wal`/`-shm`) in case
   you need to go back.
3. Copy `DATA_DIR/backups/<file>` over `DATA_DIR/router.db`.
4. Remove `DATA_DIR/router.db-wal` and `DATA_DIR/router.db-shm`.
5. Start Relay and confirm `GET /readyz` returns `200`.

## OAuth / device flow

| What you see | Cause | Fix |
| --- | --- | --- |
| `429` `{"error":"slow_down","error_description":"too many token requests","retry_after":N}` + `Retry-After` | `POST /oauth/token` is limited to **120 requests/minute per IP**. Device polling at the RFC 8628 5 s interval is 12/min, so normal clients never hit it. | Honour `retry_after` / `Retry-After`. If you are behind a proxy, set `TRUST_PROXY=1` so Relay keys limits on the real client IP rather than the proxy's. |
| `400 invalid_grant` — `refresh token reuse detected` | A rotated refresh token was replayed. Relay treats the whole refresh family as compromised and **revokes every access key and refresh token** descended from that login. | Sign in again on the device. One device using a stolen/duplicated refresh token invalidates the family for everyone on it — that's intended. |
| `400 invalid_grant` — `OIDC policy no longer grants access` | On refresh, the captured claims no longer match any policy (policy deleted or groups changed). The family is revoked. | Restore the policy or have the user sign in again with current groups. |
| Device login stopped working after a restart | Pending device requests live in process memory (single instance); issued keys persist in SQLite. | Re-run sign-in; the connector restarts the device flow. |

## Still stuck

- **Overview** shows discovery errors, success rate, average latency.
- **Analytics → Spend & blocked breakdown** (`GET /admin/stats/breakdown?hours=24&group_by=key|policy|model`)
  shows which key/policy/model is responsible for cost, errors, and 402/403 blocks.
- **Access explainer** (`POST /admin/access/explain`) answers "why is this model allowed/denied" for a key or OIDC identity.
- **Logs** (`GET /admin/logs/:id`) includes `error_body` from the upstream.
- `/metrics` exposes `relay_client_requests_total`, `relay_upstream_attempts_total`,
  `relay_stream_errors_total`, `relay_inflight_requests`,
  `relay_concurrency_rejected_total`, `relay_request_duration_seconds` and more.
