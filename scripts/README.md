# relay-apply-desktop-config

Standalone applier for [Relay](https://github.com/Arnost55/relay-router) Claude Desktop 3P setup bundles. It decodes and strictly validates a Relay-generated base64/JSON config bundle, then merges the managed profile into Claude Desktop's local `configLibrary` location — preserving unrelated keys and clearing stale Relay credential fields — and sets `deploymentMode: "3p"`. The profile may also include bootstrap polling keys (`bootstrapEnabled`, `bootstrapUrl`, `bootstrapHeaders` or `bootstrapOidc`, `trustBootstrapDelivery`, `configRecheckIntervalMinutes`, `relaunchEnforcementHours`), so applying a bundle with a configured Relay bootstrap server makes Claude Desktop poll managed configuration automatically.

Zero runtime dependencies: Node.js built-ins only, so it runs with **Node** or **Bun**.

## Run without cloning

```bash
npx relay-apply-desktop-config --from-file relay-desktop-bundle.txt
# or
bunx relay-apply-desktop-config --from-file relay-desktop-bundle.txt
```

For large bundles, pass a **file** (`--from-file`) or pipe via stdin (`--stdin`) rather than an inline base64 argument, which can exceed the operating-system command-line length limit (Windows `cmd.exe` ~8 KB).

```bash
# stdin
cat relay-desktop-bundle.txt | npx relay-apply-desktop-config --stdin
# PowerShell:
# Get-Content -Raw relay-desktop-bundle.txt | npx relay-apply-desktop-config --stdin
```

A single-file release asset is also attached to each [GitHub release](https://github.com/Arnost55/relay-router/releases): download `apply-desktop-config.mjs` and run `node apply-desktop-config.mjs --from-file relay-desktop-bundle.txt`.

## Options

- `--from-file <path>` — read the bundle from a file (base64 text or raw JSON)
- `--stdin` — read the bundle from standard input
- `--bundle <base64>` / positional argument — inline bundle (small bundles only)
- `--dry-run` — validate and print target files without writing
- `--json` — machine-readable output
- `--config-library <dir>`, `--claude-user-data-dir <dir>`, `--profile-id <id>`, `--name <name>`
- `-h, --help`

The unscoped `relay-router` npm name is an unrelated third-party package — use **`relay-apply-desktop-config`** for this tool. The full Relay gateway/server is the separate [`@arnost55/relay-router`](https://www.npmjs.com/package/@arnost55/relay-router) package.

See the [Claude Desktop deployment guide](https://github.com/Arnost55/relay-router/blob/main/docs/claude-desktop-mdm.md) for bundle generation, credential kinds, MDM rollout, and managed profiles.

## License

MIT — see [LICENSE](./LICENSE). Part of the [Relay Router](https://github.com/Arnost55/relay-router) project.
