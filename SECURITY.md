# Security policy

Relay is an LLM gateway that sits in front of provider credentials and can hold
local user accounts, OIDC signing keys, and MCP secrets. Please report
vulnerabilities responsibly.

## Reporting a vulnerability

Do **not** open a public issue for a security problem. Report it privately to the
maintainer (see the repository owner in `package.json` / the git remote), ideally
with:

- affected version or commit,
- a description of the issue and its impact,
- reproduction steps or a proof-of-concept,
- any suggested fix.

You will get an acknowledgement as soon as possible, and a fix or mitigation
plan after triage. Please give a reasonable window for a fix before any public
disclosure.

## Supported versions

The latest `1.x` release line receives security fixes.

## Security-relevant notes for operators

- Set `ROUTER_MASTER_KEY` and `ROUTER_ENCRYPTION_KEY` from a secret manager; an
  unset master key is generated per run and printed to stdout.
- The master key is an API/bootstrap credential, not a dashboard login. Dashboard
  login is a local Relay account at `/login`.
- Treat `DATA_DIR` (SQLite database and backups) and generated Desktop setup
  bundles as sensitive.
- Run behind HTTPS with `PUBLIC_URL`, and enable `TRUST_PROXY` / `COOKIE_SECURE`
  when TLS terminates at a proxy.
- Hiding a model is not authorization; enforce access with key allow/deny globs
  and OIDC policies.
- `config_delivery` lets a key read managed policy documents, which may embed MCP
  secrets. Grant it deliberately.
