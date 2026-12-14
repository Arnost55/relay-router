import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate every test run from the user's real data/ directory and give all
// test files the same config, so module-cache ordering can't leak state.
const dir = mkdtempSync(join(tmpdir(), "relay-test-"));
process.env.DATA_DIR = dir;
// Force test credentials even if a developer .env supplied real ones.
process.env.ROUTER_MASTER_KEY = "test-key";
process.env.ROUTER_ENCRYPTION_KEY = "integration-encryption-key";
process.env.MODEL_CACHE_TTL_MS = "1";
process.env.RESPONSE_CACHE_TTL_MS = "0";
process.env.RATE_LIMIT_RPM = "0";
process.env.COMMANDCODE_API_KEY = "";
process.env.COMMAND_CODE_API_KEY = "";

process.on("exit", () => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});
