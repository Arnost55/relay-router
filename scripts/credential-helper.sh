#!/bin/sh
# Wrapper so Claude Desktop can execute the credential helper directly on
# macOS/Linux (Desktop spawns the path; it cannot execute a bare .ts file).
set -eu
DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BUN_BIN="${RELAY_BUN_PATH:-bun}"
exec "$BUN_BIN" "$DIR/credential-helper.ts" "$@"
