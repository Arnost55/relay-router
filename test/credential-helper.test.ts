import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "relay-helper-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runHelper(args: string[], env: Record<string, string>) {
  return Bun.spawnSync({
    cmd: [process.execPath, "scripts/credential-helper.ts", ...args],
    env: { ...process.env, ...env } as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("credential helper", () => {
  test("prints a bare token from the environment", () => {
    const proc = runHelper([], { RELAY_CLIENT_KEY: "sk-relay-test-123" });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString().trim()).toBe("sk-relay-test-123");
  });

  test("supports the JSON form and a key file", () => {
    const path = join(dir, "key.txt");
    writeFileSync(path, "sk-relay-file-456\n");
    const proc = runHelper(["--json"], {
      RELAY_CLIENT_KEY: "",
      RELAY_CLIENT_KEY_FILE: path,
    });
    expect(proc.exitCode).toBe(0);
    expect(JSON.parse(proc.stdout.toString())).toEqual({
      token: "sk-relay-file-456",
      headers: {},
    });
  });

  test("fails with a non-zero exit when no key is configured", () => {
    const proc = runHelper([], { RELAY_CLIENT_KEY: "", RELAY_CLIENT_KEY_FILE: "" });
    expect(proc.exitCode).not.toBe(0);
    expect(proc.stderr.toString()).toContain("RELAY_CLIENT_KEY");
  });
});
