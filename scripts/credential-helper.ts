#!/usr/bin/env bun
/**
 * Claude Desktop "Helper script" credential provider.
 *
 * Configure in the managed profile:
 *   inferenceCredentialKind: "helper-script"
 *   inferenceCredentialHelper: "<absolute path to credential-helper.sh (or .cmd on Windows)>"
 *   inferenceGatewayAuthScheme: "bearer" (or "x-api-key")
 *
 * The helper prints a Relay client key (`sk-relay-...`) to stdout. Read it from
 * RELAY_CLIENT_KEY or RELAY_CLIENT_KEY_FILE. Pass `--json` to emit the
 * `{ "token": "...", "headers": {} }` form.
 */

const fromEnv = (process.env.RELAY_CLIENT_KEY || "").trim();
const fromFile = (process.env.RELAY_CLIENT_KEY_FILE || "").trim();

let token = fromEnv;
if (!token && fromFile) {
  try {
    token = (await Bun.file(fromFile).text()).trim();
  } catch {
    token = "";
  }
}

if (!token) {
  console.error(
    "relay-credential-helper: set RELAY_CLIENT_KEY or RELAY_CLIENT_KEY_FILE",
  );
  process.exit(1);
}

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ token, headers: {} }));
} else {
  console.log(token);
}
