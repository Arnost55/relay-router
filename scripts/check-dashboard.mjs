// Extract the inline <script> blocks from the single-file dashboard and make
// sure each parses as JavaScript. There is no bundler or test runner for the
// dashboard, so this is the cheap syntax gate CI can run.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const htmlPath = fileURLToPath(new URL("../src/dashboard.html", import.meta.url));
const html = readFileSync(htmlPath, "utf8");

const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
if (scripts.length === 0) {
  console.error("dashboard: no <script> blocks found");
  process.exit(1);
}

let failed = false;
scripts.forEach((match, i) => {
  const source = match[1] ?? "";
  try {
    // Parse only; never execute.
    new Function(source);
  } catch (err) {
    failed = true;
    console.error(`dashboard: script block #${i + 1} failed to parse:`);
    console.error(err instanceof Error ? err.message : err);
  }
});

if (failed) process.exit(1);
console.log(`dashboard: ${scripts.length} script block(s) parsed OK`);
