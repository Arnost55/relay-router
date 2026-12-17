// Bump the version in package.json and scripts/package.json together.
//
// The root package (@arnost55/relay-router) and the standalone applier
// (relay-apply-desktop-config in scripts/) are published together by
// .github/workflows/npm-publish.yml from v* tags, so their versions must always
// match. Usage:
//   node scripts/release.mjs 0.1.3     # set an explicit version
//   node scripts/release.mjs patch     # 0.1.2 -> 0.1.3
//   node scripts/release.mjs minor|major
//
// Rewrites only the "version" field (preserves key order and indentation).
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const files = [
  `${root}package.json`,
  `${root}scripts/package.json`,
];

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

function readVersion(path) {
  const text = readFileSync(path, "utf8");
  const match = text.match(/"version"\s*:\s*"([^"]+)"/);
  if (!match) throw new Error(`release: no "version" field in ${path}`);
  return match[1];
}

function nextVersion(current, spec) {
  if (SEMVER.test(spec)) return spec;
  const match = current.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) throw new Error(`release: current version ${current} is not semver`);
  let [major, minor, patch] = match.slice(1).map(Number);
  if (spec === "patch") patch += 1;
  else if (spec === "minor") {
    minor += 1;
    patch = 0;
  } else if (spec === "major") {
    major += 1;
    minor = 0;
    patch = 0;
  } else {
    throw new Error(`release: invalid version or bump "${spec}" (use semver, patch, minor, or major)`);
  }
  return `${major}.${minor}.${patch}`;
}

const spec = process.argv[2];
if (!spec) {
  console.error("usage: node scripts/release.mjs <version|patch|minor|major>");
  process.exit(1);
}

const current = readVersion(files[0]);
const target = nextVersion(current, spec);

for (const path of files) {
  const text = readFileSync(path, "utf8");
  const updated = text.replace(/("version"\s*:\s*")[^"]+(")/, `$1${target}$2`);
  writeFileSync(path, updated);
}

console.log(`release: bumped ${current} -> ${target} in package.json and scripts/package.json`);
console.log("Next: commit the bump, then `git tag v" + target + " && git push --tags`.");
