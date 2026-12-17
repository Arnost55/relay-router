// Fail when package.json and scripts/package.json versions drift apart.
// The npm release workflow publishes both from a single v* tag, so a version
// mismatch means one package would publish a stale/ambiguous release.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

function readVersion(relPath) {
  const text = readFileSync(`${root}${relPath}`, "utf8");
  const match = text.match(/"version"\s*:\s*"([^"]+)"/);
  if (!match) {
    console.error(`versions: no "version" field in ${relPath}`);
    process.exit(1);
  }
  return match[1];
}

const rootVersion = readVersion("package.json");
const applierVersion = readVersion("scripts/package.json");

if (rootVersion !== applierVersion) {
  console.error(
    `versions: mismatch - package.json is ${rootVersion}, scripts/package.json is ${applierVersion}. ` +
      "Run `node scripts/release.mjs <version>` to bump both together.",
  );
  process.exit(1);
}

console.log(`versions: package.json and scripts/package.json both at ${rootVersion}`);
