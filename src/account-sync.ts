/**
 * Per-user account sync for Relay local accounts: memories/instructions,
 * connectors (MCP servers) and personal skills.
 *
 * Stored in `user_sync_profiles` (SQLite + PostgreSQL) and delivered through
 * the existing Relay surfaces:
 *  - Claude Desktop bootstrap profile: `organizationInstructions`,
 *    `managedMcpServers`, and a Relay-hosted plugin marketplace
 *    (`relay-personal` -> plugin `relay-skills` as an `archive` zip).
 *  - Claude Code managed settings: `claudeMd`, `managedMcpServers`,
 *    `extraKnownMarketplaces` and `enabledPlugins`.
 */

import { createHash } from "node:crypto";
import type { Context } from "hono";
import { config } from "./config";
import { db } from "./db";
import { getChatSyncEnabled } from "./store";
import * as dbm from "./oidc-provider-db";
import {
  getProviderIssuer,
  verifyProviderJwt,
} from "./oidc-provider";
import { looksLikeJwt } from "./oidc";
import {
  claudeCodeMcpEntry,
  desktopMcpEntry,
  EnterprisePolicyError,
  validateDesktopMcpServers,
  type EnterpriseMcpServer,
} from "./enterprise-policy";

export const SYNC_MARKETPLACE_NAME = "relay-personal";
export const SYNC_PLUGIN_NAME = "relay-skills";
export const SYNC_PLUGIN_VERSION = "1.0.0";
export const MEMORY_MCP_SERVER_NAME = "relay-memory";
export const MEMORY_MCP_PATH = "/mcp/memory";

export const MAX_INSTRUCTIONS_CHARS = 3000;
export const MAX_CONNECTORS = 100;
export const MAX_SKILLS = 50;
export const MAX_SKILL_NAME_LENGTH = 64;
export const MAX_SKILL_DESCRIPTION_CHARS = 500;
export const MAX_SKILL_INSTRUCTIONS_CHARS = 20_000;
export const MAX_SKILLS_BYTES = 512 * 1024;
export const MAX_MEMORIES = 100;
export const MAX_MEMORY_CHARS = 500;
export const MAX_MEMORIES_BYTES = 64 * 1024;
export const MAX_CAPTURE_PER_REQUEST = 5;
export const MAX_CAPTURED_TOOL_IDS = 100;

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SKILL_KEYS = new Set(["name", "description", "instructions"]);
const INPUT_KEYS = new Set([
  "instructions",
  "connectors",
  "skills",
  "memories",
  "auto_capture",
]);
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export class SyncProfileError extends Error {
  code: string;
  status: number;
  current?: UserSyncProfileView;
  constructor(
    code: string,
    message: string,
    status = 400,
    current?: UserSyncProfileView,
  ) {
    super(message);
    this.name = "SyncProfileError";
    this.code = code;
    this.status = status;
    if (current) this.current = current;
  }
}

export interface UserSyncSkill {
  name: string;
  description: string;
  instructions: string;
}

export interface UserSyncProfile {
  user_id: string;
  instructions: string;
  connectors: EnterpriseMcpServer[];
  skills: UserSyncSkill[];
  memories: string[];
  auto_capture: boolean;
  revision: number;
  updated_at: string | null;
}

export interface UserSyncInput {
  instructions: string;
  connectors: EnterpriseMcpServer[];
  skills: UserSyncSkill[];
  memories: string[];
  auto_capture: boolean;
}

export type UserSyncProfileView = UserSyncProfile;

export interface CapturedToolUseBlock {
  id?: string;
  name: string;
  input: Record<string, unknown>;
}

/* -------------------------------------------------------------------------- */
/* Validation                                                                 */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail(code: string, message: string, status = 400): never {
  throw new SyncProfileError(code, message, status);
}

function validateInstructions(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    fail("invalid_instructions", "instructions must be a string");
  }
  if (raw.length > MAX_INSTRUCTIONS_CHARS) {
    fail(
      "invalid_instructions",
      `instructions must be at most ${MAX_INSTRUCTIONS_CHARS} characters`,
    );
  }
  if (raw.includes("\u0000")) {
    fail("invalid_instructions", "instructions must not contain NUL characters");
  }
  return raw;
}

function validateConnectors(raw: unknown): EnterpriseMcpServer[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    fail("invalid_connectors", "connectors must be an array");
  }
  if (raw.length > MAX_CONNECTORS) {
    fail(
      "invalid_connectors",
      `connectors supports at most ${MAX_CONNECTORS} servers`,
    );
  }
  let validated: EnterpriseMcpServer[];
  try {
    validated = validateDesktopMcpServers(raw);
  } catch (error) {
    if (error instanceof EnterprisePolicyError) {
      fail("invalid_connectors", `connectors: ${error.message}`);
    }
    throw error;
  }
  for (const server of validated) {
    if (DANGEROUS_KEYS.has(server.name)) {
      fail(
        "invalid_connectors",
        `connectors has disallowed server name "${server.name}"`,
      );
    }
  }
  return validated;
}

function validateSkills(raw: unknown): UserSyncSkill[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    fail("invalid_skills", "skills must be an array");
  }
  if (raw.length > MAX_SKILLS) {
    fail("invalid_skills", `skills supports at most ${MAX_SKILLS} entries`);
  }
  const seen = new Set<string>();
  const out: UserSyncSkill[] = [];
  raw.forEach((entry, index) => {
    const path = `skills[${index}]`;
    if (!isPlainObject(entry)) {
      fail("invalid_skills", `${path} must be an object`);
    }
    for (const key of Object.keys(entry)) {
      if (DANGEROUS_KEYS.has(key)) {
        fail("invalid_skills", `${path} contains disallowed key "${key}"`);
      }
      if (!SKILL_KEYS.has(key)) {
        fail("invalid_skills", `${path} has unknown key "${key}"`);
      }
    }
    const name = entry.name;
    if (typeof name !== "string" || !SKILL_NAME_RE.test(name)) {
      fail(
        "invalid_skills",
        `${path}.name must match /^[a-z0-9][a-z0-9-]{0,63}$/`,
      );
    }
    if (seen.has(name)) {
      fail("invalid_skills", `skills has duplicate name "${name}"`);
    }
    seen.add(name);

    let description: string;
    if (entry.description === undefined) {
      description = name;
    } else if (typeof entry.description !== "string") {
      fail("invalid_skills", `${path}.description must be a string`);
    } else {
      description = entry.description;
    }
    if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
      fail(
        "invalid_skills",
        `${path}.description must be at most ${MAX_SKILL_DESCRIPTION_CHARS} characters`,
      );
    }
    if (description.includes("\u0000")) {
      fail(
        "invalid_skills",
        `${path}.description must not contain NUL characters`,
      );
    }

    if (typeof entry.instructions !== "string") {
      fail("invalid_skills", `${path}.instructions must be a string`);
    }
    if (entry.instructions.length > MAX_SKILL_INSTRUCTIONS_CHARS) {
      fail(
        "invalid_skills",
        `${path}.instructions must be at most ${MAX_SKILL_INSTRUCTIONS_CHARS} characters`,
      );
    }
    if (entry.instructions.includes("\u0000")) {
      fail(
        "invalid_skills",
        `${path}.instructions must not contain NUL characters`,
      );
    }

    out.push({ name, description, instructions: entry.instructions });
  });

  let serialized: string;
  try {
    serialized = JSON.stringify(out);
  } catch {
    fail("invalid_skills", "skills must be JSON-serializable");
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_SKILLS_BYTES) {
    fail(
      "invalid_skills",
      `skills exceed ${MAX_SKILLS_BYTES} bytes total`,
    );
  }
  return out;
}

function validateMemories(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    fail("invalid_memories", "memories must be an array of strings");
  }
  if (raw.length > MAX_MEMORIES) {
    fail(
      "invalid_memories",
      `memories supports at most ${MAX_MEMORIES} entries`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry !== "string") {
      fail("invalid_memories", `memories[${index}] must be a string`);
    }
    if (entry.includes("\u0000")) {
      fail(
        "invalid_memories",
        `memories[${index}] must not contain NUL characters`,
      );
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      fail("invalid_memories", `memories[${index}] must not be empty`);
    }
    if (trimmed.length > MAX_MEMORY_CHARS) {
      fail(
        "invalid_memories",
        `memories[${index}] must be at most ${MAX_MEMORY_CHARS} characters`,
      );
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      fail("invalid_memories", "memories contains duplicate entries");
    }
    seen.add(key);
    out.push(trimmed);
  });
  const serialized = JSON.stringify(out);
  if (Buffer.byteLength(serialized, "utf8") > MAX_MEMORIES_BYTES) {
    fail(
      "invalid_memories",
      `memories exceed ${MAX_MEMORIES_BYTES} bytes total`,
    );
  }
  return out;
}

function validateAutoCapture(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== "boolean") {
    fail("invalid_auto_capture", "auto_capture must be a boolean");
  }
  return raw;
}

/** Validate and normalize a user sync profile input document. */
export function validateUserSyncInput(input: unknown): UserSyncInput {
  if (input === undefined || input === null) {
    return {
      instructions: "",
      connectors: [],
      skills: [],
      memories: [],
      auto_capture: true,
    };
  }
  if (!isPlainObject(input)) {
    fail("invalid_request", "sync profile must be an object");
  }
  for (const key of Object.keys(input)) {
    if (DANGEROUS_KEYS.has(key)) {
      fail("invalid_request", `sync profile has disallowed key "${key}"`);
    }
    if (!INPUT_KEYS.has(key)) {
      fail("invalid_request", `sync profile has unknown key "${key}"`);
    }
  }
  const instructions = validateInstructions(input.instructions);
  const connectors = validateConnectors(input.connectors);
  const skills = validateSkills(input.skills);
  const memories = validateMemories(input.memories);
  const auto_capture = validateAutoCapture(input.auto_capture);
  try {
    JSON.stringify({ instructions, connectors, skills, memories, auto_capture });
  } catch {
    fail("invalid_request", "sync profile must be JSON-serializable");
  }
  return { instructions, connectors, skills, memories, auto_capture };
}

/* -------------------------------------------------------------------------- */
/* Persistence                                                                */
/* -------------------------------------------------------------------------- */

function queryGet<T>(sql: string, params: unknown[] = []): T | null {
  const row = (db as any).query(sql).get(...params) as T | undefined;
  return row ?? null;
}

function execRun(sql: string, params: unknown[] = []): number {
  const result = (db as any).run(sql, params);
  return Number(result?.changes ?? 0);
}

interface UserSyncProfileRow {
  user_id: string;
  instructions: string;
  connectors: string;
  skills: string;
  memories?: string | null;
  auto_capture?: number | null;
  captured_tool_ids?: string | null;
  revision?: number | null;
  updated_at: string;
}

function parseJsonArray(raw: unknown): unknown[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function parseMemories(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function normalizeCapturedToolIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of raw) {
    if (typeof id !== "string" || !id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  if (unique.length > MAX_CAPTURED_TOOL_IDS) {
    return unique.slice(unique.length - MAX_CAPTURED_TOOL_IDS);
  }
  return unique;
}

function parseCapturedToolIds(raw: unknown): string[] {
  return normalizeCapturedToolIds(parseJsonArray(raw));
}

function rowToProfile(row: UserSyncProfileRow): UserSyncProfileView {
  return {
    user_id: row.user_id,
    instructions: typeof row.instructions === "string" ? row.instructions : "",
    connectors: parseJsonArray(row.connectors) as EnterpriseMcpServer[],
    skills: parseJsonArray(row.skills) as UserSyncSkill[],
    memories: parseMemories(row.memories),
    auto_capture: row.auto_capture === undefined || row.auto_capture === null
      ? true
      : Number(row.auto_capture) !== 0,
    revision: Number.isFinite(Number(row.revision)) ? Number(row.revision) : 0,
    updated_at: row.updated_at ?? null,
  };
}

export function emptyUserSyncProfile(
  userId: string,
): UserSyncProfileView {
  return {
    user_id: userId,
    instructions: "",
    connectors: [],
    skills: [],
    memories: [],
    auto_capture: true,
    revision: 0,
    updated_at: null,
  };
}

function getUserSyncProfileWithMeta(userId: string): {
  profile: UserSyncProfileView;
  capturedToolIds: string[];
} {
  const row = queryGet<UserSyncProfileRow>(
    "SELECT user_id, instructions, connectors, skills, memories, auto_capture, captured_tool_ids, revision, updated_at FROM user_sync_profiles WHERE user_id = ?",
    [userId],
  );
  if (!row) {
    return {
      profile: emptyUserSyncProfile(userId),
      capturedToolIds: [],
    };
  }
  return {
    profile: rowToProfile(row),
    capturedToolIds: parseCapturedToolIds(row.captured_tool_ids),
  };
}

export function getUserSyncProfile(userId: string): UserSyncProfileView {
  return getUserSyncProfileWithMeta(userId).profile;
}

export interface SaveUserSyncProfileOptions {
  expectedRevision?: number;
  capturedToolIds?: string[];
}

export function saveUserSyncProfile(
  userId: string,
  input: unknown,
  options: SaveUserSyncProfileOptions = {},
): UserSyncProfileView {
  const normalized = validateUserSyncInput(input);
  const { profile: current, capturedToolIds: existingToolIds } =
    getUserSyncProfileWithMeta(userId);
  if (
    options.expectedRevision !== undefined &&
    current.revision !== options.expectedRevision
  ) {
    throw new SyncProfileError(
      "conflict",
      "profile revision mismatch",
      409,
      current,
    );
  }
  const nextCapturedToolIds = normalizeCapturedToolIds(
    options.capturedToolIds ?? existingToolIds,
  );
  const revision = current.revision + 1;
  const now = new Date().toISOString();
  execRun(
    "INSERT INTO user_sync_profiles (user_id, instructions, connectors, skills, memories, auto_capture, captured_tool_ids, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET instructions = excluded.instructions, connectors = excluded.connectors, skills = excluded.skills, memories = excluded.memories, auto_capture = excluded.auto_capture, captured_tool_ids = excluded.captured_tool_ids, revision = excluded.revision, updated_at = excluded.updated_at",
    [
      userId,
      normalized.instructions,
      JSON.stringify(normalized.connectors),
      JSON.stringify(normalized.skills),
      JSON.stringify(normalized.memories),
      normalized.auto_capture ? 1 : 0,
      JSON.stringify(nextCapturedToolIds),
      revision,
      now,
    ],
  );
  return {
    user_id: userId,
    instructions: normalized.instructions,
    connectors: normalized.connectors,
    skills: normalized.skills,
    memories: normalized.memories,
    auto_capture: normalized.auto_capture,
    revision,
    updated_at: now,
  };
}

function updateCapturedToolIdsOnly(
  userId: string,
  capturedToolIds: string[],
): void {
  const normalized = normalizeCapturedToolIds(capturedToolIds);
  execRun(
    "UPDATE user_sync_profiles SET captured_tool_ids = ? WHERE user_id = ?",
    [JSON.stringify(normalized), userId],
  );
}

export function deleteUserSyncProfile(userId: string): boolean {
  return execRun("DELETE FROM user_sync_profiles WHERE user_id = ?", [userId]) > 0;
}

export interface AppendUserMemoriesResult {
  added: string[];
  profile: UserSyncProfileView;
}

/**
 * Append memories to a user's profile, skipping invalid, duplicate, and
 * over-capacity entries. Saves only when at least one entry was added.
 */
export function appendUserMemories(
  userId: string,
  texts: unknown[],
): AppendUserMemoriesResult {
  const profile = getUserSyncProfile(userId);
  const seen = new Set(profile.memories.map((memory) => memory.toLowerCase()));
  const added: string[] = [];
  for (const raw of Array.isArray(texts) ? texts : []) {
    if (profile.memories.length + added.length >= MAX_MEMORIES) break;
    if (typeof raw !== "string") continue;
    if (raw.includes("\u0000")) continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_MEMORY_CHARS) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    added.push(trimmed);
  }
  if (added.length === 0) {
    return { added, profile };
  }
  const saved = saveUserSyncProfile(userId, {
    instructions: profile.instructions,
    connectors: profile.connectors,
    skills: profile.skills,
    memories: [...profile.memories, ...added],
    auto_capture: profile.auto_capture,
  });
  return { added, profile: saved };
}

/* -------------------------------------------------------------------------- */
/* Deterministic ZIP builder (store method, no compression)                   */
/* -------------------------------------------------------------------------- */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

const DOS_TIME = 0; // 00:00:00
const DOS_DATE = (1 << 5) | 1; // 1980-01-01
const ZIP_FLAG_UTF8 = 0x0800;

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

function buildZip(entries: ZipEntry[]): Uint8Array {
  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const data = entry.data;
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(ZIP_FLAG_UTF8, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBytes, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(ZIP_FLAG_UTF8, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBytes);

    offset += 30 + nameBytes.length + data.length;
  }

  const centralDirectory = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const all = Buffer.concat([...localChunks, centralDirectory, eocd]);
  return new Uint8Array(all);
}

function skillMarkdown(skill: UserSyncSkill): string {
  return `---\nname: ${skill.name}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.instructions}`;
}

/** Build a deterministic plugin zip containing a personal skill set. */
export function buildUserSkillPluginZip(skills: UserSyncSkill[]): Uint8Array {
  const pluginJson = JSON.stringify({
    name: SYNC_PLUGIN_NAME,
    version: SYNC_PLUGIN_VERSION,
    description: "Personal skills synced from your Relay account",
  });
  const sorted = [...skills].sort((a, b) => a.name.localeCompare(b.name));
  const entries: ZipEntry[] = [
    {
      name: ".claude-plugin/plugin.json",
      data: new Uint8Array(Buffer.from(pluginJson, "utf8")),
    },
    ...sorted.map((skill) => ({
      name: `skills/${skill.name}/SKILL.md`,
      data: new Uint8Array(Buffer.from(skillMarkdown(skill), "utf8")),
    })),
  ];
  return buildZip(entries);
}

export interface SyncSkillArchive {
  hash: string;
  bytes: Uint8Array;
  filename: string;
}

export function buildSyncSkillArchive(
  profile: UserSyncProfileView,
): SyncSkillArchive | null {
  if (!profile.skills || profile.skills.length === 0) return null;
  const bytes = buildUserSkillPluginZip(profile.skills);
  const hash = createHash("sha256").update(bytes).digest("hex");
  return { hash, bytes, filename: `${hash}.zip` };
}

function cleanOrigin(origin: string): string {
  return origin.replace(/\/+$/, "");
}

export interface SyncMarketplaceResult {
  body: Record<string, unknown>;
  hash: string;
}

export function buildSyncMarketplaceJson(
  profile: UserSyncProfileView,
  origin: string,
): SyncMarketplaceResult | null {
  const archive = buildSyncSkillArchive(profile);
  if (!archive) return null;
  const base = cleanOrigin(origin);
  return {
    hash: archive.hash,
    body: {
      name: SYNC_MARKETPLACE_NAME,
      owner: { name: "Relay" },
      plugins: [
        {
          name: SYNC_PLUGIN_NAME,
          description: "Personal skills synced from your Relay account",
          source: {
            source: "archive",
            url: `${base}/account-sync/plugins/${archive.hash}.zip`,
            sha256: archive.hash,
          },
          installationPreference: "auto_install",
        },
      ],
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Delivery overlays                                                          */
/* -------------------------------------------------------------------------- */

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJson(item)) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, {
        value: cloneJson(value[key]),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out as T;
  }
  return value;
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function combineText(existing: unknown, addition: string, max?: number): string {
  let combined: string;
  if (typeof existing === "string" && existing.length > 0) {
    combined = `${existing}\n\n${addition}`;
  } else {
    combined = addition;
  }
  if (max !== undefined && combined.length > max) {
    combined = combined.slice(0, max);
  }
  return combined;
}

/**
 * Combine profile instructions with structured memories as bullet lines.
 * Returns an empty string when there is nothing to deliver.
 */
export function composeSyncInstructions(sync: {
  instructions?: string | null;
  memories?: string[] | null;
}): string {
  const instructions =
    typeof sync.instructions === "string" ? sync.instructions : "";
  const memories = Array.isArray(sync.memories)
    ? sync.memories.filter((memory): memory is string => typeof memory === "string" && memory.trim().length > 0)
    : [];
  const bulletList = memories.length
    ? memories.map((memory) => `- ${memory.trim()}`).join("\n")
    : "";
  if (instructions && bulletList) {
    return `${instructions}\n\n${bulletList}`;
  }
  return instructions || bulletList;
}

function syncMarketplaceUrl(origin: string): string {
  return `${cleanOrigin(origin)}/account-sync/marketplace.json`;
}

function hasSyncMarketplaceUrl(entries: unknown[], origin: string): boolean {
  const url = syncMarketplaceUrl(origin);
  return entries.some((entry) => {
    if (!isPlainObject(entry)) return false;
    if (entry.expectedName === SYNC_MARKETPLACE_NAME) return true;
    if (entry.url === url) return true;
    if (isPlainObject(entry.source) && entry.source.url === url) return true;
    return false;
  });
}

function memoryMcpServer(
  origin: string,
  bearerToken: string,
): EnterpriseMcpServer {
  return {
    name: MEMORY_MCP_SERVER_NAME,
    transport: "http",
    url: `${cleanOrigin(origin)}${MEMORY_MCP_PATH}`,
    headers: { Authorization: `Bearer ${bearerToken}` },
  };
}

/**
 * Merge a user's sync profile into a Claude Desktop managed profile.
 * Existing organization policy entries always win on key/name conflicts.
 */
export function applyUserSyncToDesktopProfile(
  profileObj: Record<string, unknown>,
  sync: UserSyncProfileView,
  origin: string,
  bearerToken?: string | null,
): Record<string, unknown> {
  const profile = cloneJson(profileObj ?? {});
  const syncText = composeSyncInstructions(sync);
  const token =
    typeof bearerToken === "string" && bearerToken.trim().length > 0
      ? bearerToken
      : null;

  if (syncText) {
    profile.organizationInstructions = combineText(
      profile.organizationInstructions,
      syncText,
      MAX_INSTRUCTIONS_CHARS,
    );
    const rawSettings = profile.claudeCodeSettings;
    const settings = isPlainObject(rawSettings) ? rawSettings : {};
    settings.claudeMd = combineText(settings.claudeMd, syncText);
    profile.claudeCodeSettings = settings;
  }

  const injectMemoryMcp = !!token && getChatSyncEnabled();
  if ((sync.connectors && sync.connectors.length > 0) || injectMemoryMcp) {
    const existing = Array.isArray(profile.managedMcpServers)
      ? (profile.managedMcpServers as unknown[])
      : [];
    const merged = existing.map((entry) => cloneJson(entry));
    const names = new Set<string>();
    for (const entry of merged) {
      if (isPlainObject(entry) && typeof entry.name === "string") {
        names.add(entry.name);
      }
    }
    for (const server of sync.connectors ?? []) {
      if (names.has(server.name)) continue;
      names.add(server.name);
      merged.push(desktopMcpEntry(server));
    }
    if (injectMemoryMcp && token && !names.has(MEMORY_MCP_SERVER_NAME)) {
      names.add(MEMORY_MCP_SERVER_NAME);
      merged.push(desktopMcpEntry(memoryMcpServer(origin, token)));
    }
    profile.managedMcpServers = merged;
  }

  if (sync.skills && sync.skills.length > 0) {
    const existing = Array.isArray(profile.allowedPluginMarketplaces)
      ? (profile.allowedPluginMarketplaces as unknown[])
      : [];
    const merged = existing.map((entry) => cloneJson(entry));
    if (!hasSyncMarketplaceUrl(merged, origin)) {
      merged.push({
        source: "url",
        url: syncMarketplaceUrl(origin),
        expectedName: SYNC_MARKETPLACE_NAME,
        credentialKind: "inferenceCredential",
        installationPreference: "available",
      });
    }
    profile.allowedPluginMarketplaces = merged;
  }

  return profile;
}

/**
 * Merge a user's sync profile into Claude Code managed settings.
 * Existing organization policy entries always win on key/name conflicts.
 */
export function applyUserSyncToClaudeCodeSettings(
  settingsObj: Record<string, unknown>,
  sync: UserSyncProfileView,
  origin: string,
  bearerToken?: string | null,
): Record<string, unknown> {
  const settings = cloneJson(settingsObj ?? {});
  const syncText = composeSyncInstructions(sync);
  const token =
    typeof bearerToken === "string" && bearerToken.trim().length > 0
      ? bearerToken
      : null;

  if (syncText) {
    settings.claudeMd = combineText(settings.claudeMd, syncText);
  }

  const injectMemoryMcp = !!token && getChatSyncEnabled();
  if ((sync.connectors && sync.connectors.length > 0) || injectMemoryMcp) {
    const rawManaged = settings.managedMcpServers;
    const managed = isPlainObject(rawManaged) ? rawManaged : {};
    for (const server of sync.connectors ?? []) {
      if (hasOwn(managed, server.name)) continue;
      const entry = claudeCodeMcpEntry(server);
      Object.defineProperty(managed, server.name, {
        value: entry,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    if (injectMemoryMcp && token && !hasOwn(managed, MEMORY_MCP_SERVER_NAME)) {
      const entry = claudeCodeMcpEntry(memoryMcpServer(origin, token));
      Object.defineProperty(managed, MEMORY_MCP_SERVER_NAME, {
        value: entry,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    settings.managedMcpServers = managed;
  }

  if (sync.skills && sync.skills.length > 0 && bearerToken) {
    const rawMarketplaces = settings.extraKnownMarketplaces;
    const marketplaces = isPlainObject(rawMarketplaces)
      ? rawMarketplaces
      : {};
    if (!hasOwn(marketplaces, SYNC_MARKETPLACE_NAME)) {
      Object.defineProperty(marketplaces, SYNC_MARKETPLACE_NAME, {
        value: {
          source: {
            source: "url",
            url: syncMarketplaceUrl(origin),
            headers: { Authorization: `Bearer ${bearerToken}` },
          },
          autoUpdate: true,
        },
        enumerable: true,
        configurable: true,
        writable: true,
      });
      settings.extraKnownMarketplaces = marketplaces;

      const rawPlugins = settings.enabledPlugins;
      const plugins = isPlainObject(rawPlugins) ? rawPlugins : {};
      const pluginKey = `${SYNC_PLUGIN_NAME}@${SYNC_MARKETPLACE_NAME}`;
      if (!hasOwn(plugins, pluginKey)) {
        Object.defineProperty(plugins, pluginKey, {
          value: true,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        settings.enabledPlugins = plugins;
      }
    }
  }

  return settings;
}

/* -------------------------------------------------------------------------- */
/* Provider bearer-token user resolution                                      */
/* -------------------------------------------------------------------------- */

export interface ProviderBearerUser {
  user: dbm.UserRow;
  view: dbm.UserView;
  token: string;
  scopes: string[];
  tokenUse: "access" | "id";
  canWrite: boolean;
}

/**
 * Opt-in email matching between an external OIDC relying-party principal and
 * a local Relay account. Disabled by default because external IdP email
 * ownership is not guaranteed; enable with ACCOUNT_SYNC_EMAIL_MATCH=1 only
 * when the external IdP is trusted to verify emails.
 */
export function getEmailMatchedLocalUserId(
  email: string | null | undefined,
): string | null {
  if (!config.accountSyncEmailMatch) return null;
  if (!email) return null;
  const user = dbm.getUserRowByEmail(email);
  return user && user.status === "active" ? user.id : null;
}

/** Extract a Bearer token from the Authorization header (never x-api-key). */
export function providerBearerToken(c: Context): string | null {
  const header = c.req.header("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

/**
 * Resolve an active local user from a Relay OIDC Provider JWT
 * (access or id token). Returns null on any failure; never logs the token.
 */
export async function resolveProviderJwtUser(
  c: Context,
  token: string,
): Promise<ProviderBearerUser | null> {
  try {
    if (!token || !looksLikeJwt(token)) return null;
    if (!dbm.getProviderConfig().enabled) return null;
    // Without any signing key no provider token could have been issued.
    if (dbm.listProviderKeyRows().length === 0) return null;

    const payload = await verifyProviderJwt(token, getProviderIssuer(c));
    const tokenUse = payload.token_use;
    if (tokenUse !== "access" && tokenUse !== "id") return null;
    const sub = payload.sub;
    if (typeof sub !== "string" || !sub) return null;
    const aud = payload.aud;
    if (typeof aud !== "string" || !aud) return null;
    const client = dbm.getClientRowByClientId(aud);
    if (!client || !client.enabled) return null;
    const user = dbm.getUserRowById(sub);
    if (!user || user.status !== "active") return null;
    const rawScope = payload.scope;
    const scopes =
      typeof rawScope === "string"
        ? rawScope.split(/\s+/).filter(Boolean)
        : Array.isArray(rawScope)
          ? rawScope.filter((item): item is string => typeof item === "string")
          : [];
    return {
      user,
      view: dbm.toUserView(user),
      token,
      scopes,
      tokenUse,
      canWrite: tokenUse === "access" && scopes.includes("account_sync"),
    };
  } catch {
    return null;
  }
}

/**
 * Resolve an active local user from a Relay OIDC Provider bearer token
 * (access or id token) in the Authorization header. Returns null on any
 * failure; never logs the token.
 */
export async function resolveProviderBearerUser(
  c: Context,
): Promise<ProviderBearerUser | null> {
  const token = providerBearerToken(c);
  if (!token) return null;
  return resolveProviderJwtUser(c, token);
}

/* -------------------------------------------------------------------------- */
/* Automatic memory capture from inference prompts                            */
/* -------------------------------------------------------------------------- */

function extractLatestUserText(body: unknown): string {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "";
  const messages = (body as Record<string, unknown>).messages;
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      continue;
    }
    const record = message as Record<string, unknown>;
    if (record.role !== "user") continue;
    const content = record.content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        parts.push(block);
        continue;
      }
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      const b = block as Record<string, unknown>;
      const type = typeof b.type === "string" ? b.type : "";
      if (
        type === "text" ||
        type === "content" ||
        type === "input_text" ||
        (type === "" && typeof b.text === "string")
      ) {
        if (typeof b.text === "string") parts.push(b.text);
        else if (typeof b.content === "string") parts.push(b.content);
      } else if (
        (type === "text" || type === "content") &&
        typeof b.content === "string"
      ) {
        parts.push(b.content);
      }
    }
    return parts.join("\n");
  }
  return "";
}

const REMEMBER_QUESTION_WORDS = new Set([
  "when",
  "what",
  "where",
  "who",
  "how",
  "why",
  "if",
  "whether",
  "this",
  "do",
  "does",
  "did",
  "can",
  "could",
  "should",
  "would",
  "is",
  "are",
  "was",
  "were",
]);

function normalizeCapturedMemory(raw: string): string | null {
  let text = raw.replace(/\s+/g, " ").trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (!text || text.length < 3 || text.length > MAX_MEMORY_CHARS) return null;
  if (text.endsWith("?")) return null;
  return text;
}

const MEMORY_PREFIX_RE =
  "(?:^|^.*?[,.;:!?—-]\\s+)(?:(?:also|can\\s+you|could\\s+you|would\\s+you|please)\\s+)*";
const REMEMBER_THAT_RE = new RegExp(
  `${MEMORY_PREFIX_RE}remember\\s+that\\s+(.+)$`,
  "i",
);
const REMEMBER_PUNCT_RE = new RegExp(
  `${MEMORY_PREFIX_RE}remember\\s*[:—-]\\s*(.+)$`,
  "i",
);
const MEMORY_COLON_RE = new RegExp(
  `${MEMORY_PREFIX_RE}(?:relay-)?memory\\s*:\\s*(.+)$`,
  "i",
);

/** Extract explicit memory commands from free-form text (max 5). */
export function extractMemoryCommands(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (out.length >= MAX_CAPTURE_PER_REQUEST) break;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let captured: string | null = null;

    let match = REMEMBER_THAT_RE.exec(trimmed);
    if (match) {
      captured = match[1]!;
    }
    if (!match) {
      match = REMEMBER_PUNCT_RE.exec(trimmed);
      if (match) captured = match[1]!;
    }
    if (!match) {
      match = MEMORY_COLON_RE.exec(trimmed);
      if (match) captured = match[1]!;
    }
    if (!match) {
      match = /^(?:please\s+)?remember\s+(.+)$/i.exec(trimmed);
      if (match) {
        const rest = match[1]!.trim();
        const firstWord = rest.split(/\s+/)[0]?.toLowerCase() ?? "";
        if (!rest.endsWith("?") && !REMEMBER_QUESTION_WORDS.has(firstWord)) {
          captured = rest;
        }
      }
    }

    if (!captured) continue;
    const normalized = normalizeCapturedMemory(captured);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

export interface CaptureMemoriesResult {
  added: string[];
}

/**
 * Capture explicit "remember ..." memories from the latest user message in
 * an inference request body. Never logs memory content; failures are the
 * caller's responsibility to ignore.
 */
export function captureMemoriesFromRequestBody(
  userId: string,
  body: unknown,
): CaptureMemoriesResult {
  if (!getChatSyncEnabled()) return { added: [] };
  if (!userId) return { added: [] };
  const latestUserText = extractLatestUserText(body);
  if (
    !latestUserText ||
    !/(?:remember|memory\s*:)/i.test(latestUserText)
  ) {
    return { added: [] };
  }
  const profile = getUserSyncProfile(userId);
  if (!profile.auto_capture) return { added: [] };
  const candidates = extractMemoryCommands(latestUserText);
  if (candidates.length === 0) return { added: [] };
  const result = appendUserMemories(userId, candidates);
  return { added: result.added };
}

/* -------------------------------------------------------------------------- */
/* Structured tool-action capture (MCP memory, CLAUDE.md, MEMORY.md)          */
/* -------------------------------------------------------------------------- */

const MCP_MEMORY_PREFIXES = ["mcp__memory__"] as const;
const READ_ONLY_MEMORY_ACTIONS = new Set([
  "read_graph",
  "search_nodes",
  "open_nodes",
  "memory_list",
  "memory_search",
  "instructions_get",
]);
const FILE_OR_MEMORY_TOOL_NAMES = new Set([
  "view",
  "create",
  "str_replace",
  "insert",
  "delete",
  "rename",
  "Write",
  "Edit",
  "MultiEdit",
  "memory",
  "memory_20250818",
  "str_replace_editor",
  "str_replace_based_edit_tool",
]);

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sanitizeInstructionText(raw: string): string {
  return raw.replace(/\u0000/g, "").slice(0, MAX_INSTRUCTIONS_CHARS);
}

function normalizeSingleMemory(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.includes("\u0000")) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MEMORY_CHARS) return null;
  return trimmed;
}

function addMemoriesToList(existing: string[], additions: string[]): string[] {
  const out = [...existing];
  const seen = new Set(out.map((item) => item.toLowerCase()));
  let bytes = Buffer.byteLength(JSON.stringify(out), "utf8");
  for (const raw of additions) {
    if (out.length >= MAX_MEMORIES) break;
    const item = normalizeSingleMemory(raw);
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (bytes + itemBytes > MAX_MEMORIES_BYTES) break;
    seen.add(key);
    out.push(item);
    bytes += itemBytes;
  }
  return out;
}

function parseMemoryLines(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (out.length >= MAX_MEMORIES) break;
    let trimmed = line.replace(/\u0000/g, "").trim();
    if (!trimmed) continue;
    if (/^#{1,6}\s+/.test(trimmed)) continue;
    trimmed = trimmed.replace(/^[-*+]\s+/, "").trim();
    const item = normalizeSingleMemory(trimmed);
    if (!item) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function stripMcpMemoryPrefix(name: string): string | null {
  for (const prefix of MCP_MEMORY_PREFIXES) {
    if (name.startsWith(prefix)) {
      return name.slice(prefix.length);
    }
  }
  return null;
}

function isCommandBasedTool(name: string): boolean {
  return (
    name === "memory" ||
    name === "memory_20250818" ||
    name === "str_replace_editor" ||
    name === "str_replace_based_edit_tool"
  );
}

function getFileOperation(block: CapturedToolUseBlock): string {
  if (isCommandBasedTool(block.name)) {
    return typeof block.input.command === "string" ? block.input.command : "";
  }
  return block.name;
}

function isViewToolCall(block: CapturedToolUseBlock): boolean {
  if (block.name === "view") return true;
  return isCommandBasedTool(block.name) && block.input.command === "view";
}

function normalizeFilePath(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\\/g, "/").trim();
}

function classifyPath(rawPath: string): "claude_md" | "memory" | null {
  if (!rawPath) return null;
  const lower = rawPath.toLowerCase();
  if (lower === "claude.md" || lower.endsWith("/claude.md")) {
    return "claude_md";
  }
  if (
    lower === "memory.md" ||
    lower.endsWith("/memory.md") ||
    lower === "/memories" ||
    lower.startsWith("/memories/") ||
    lower === "memories" ||
    lower.startsWith("memories/")
  ) {
    return "memory";
  }
  return null;
}

function classifyFileTarget(
  block: CapturedToolUseBlock,
): "claude_md" | "memory" | null {
  if (block.name === "memory" || block.name === "memory_20250818") {
    const path = normalizeFilePath(block.input.path ?? block.input.file_path);
    if (path && classifyPath(path) === "claude_md") {
      return "claude_md";
    }
    return "memory";
  }
  const primaryPath = normalizeFilePath(
    block.input.path ?? block.input.file_path,
  );
  const classified = classifyPath(primaryPath);
  if (classified) return classified;

  if (getFileOperation(block) === "rename") {
    const oldTarget = classifyPath(normalizeFilePath(block.input.old_path));
    if (oldTarget) return oldTarget;
    const newTarget = classifyPath(normalizeFilePath(block.input.new_path));
    if (newTarget) return newTarget;
  }
  return null;
}

function isMemoryMdPath(rawPath: string): boolean {
  const lower = rawPath.toLowerCase();
  return !lower || lower === "memory.md" || lower.endsWith("/memory.md");
}

function applyStringEdit(
  current: string,
  oldStr: unknown,
  newStr: unknown,
  replaceAll = false,
): string {
  if (typeof oldStr !== "string" || oldStr.length === 0) return current;
  if (!current.includes(oldStr)) return current;
  const replacement =
    typeof newStr === "string" ? newStr.replace(/\u0000/g, "") : "";
  const updated = replaceAll
    ? current.replaceAll(oldStr, replacement)
    : current.replace(oldStr, replacement);
  return sanitizeInstructionText(updated);
}

function applyMemoryEdit(
  memories: string[],
  oldStr: unknown,
  newStr: unknown,
  replaceAll = false,
): string[] {
  if (typeof oldStr !== "string" || oldStr.length === 0) return memories;
  const replacementText =
    typeof newStr === "string" ? newStr.replace(/\u0000/g, "") : "";
  const strippedOld = oldStr.trim().replace(/^[-*+]\s+/, "").trim();
  const exactIdx = memories.findIndex((item) => item === strippedOld);
  if (exactIdx !== -1) {
    const next = [...memories];
    const replacementItems = parseMemoryLines(replacementText);
    next.splice(exactIdx, 1, ...replacementItems);
    return addMemoriesToList([], next);
  }
  const rendered = memories.map((item) => `- ${item}`).join("\n");
  if (!rendered.includes(oldStr)) return memories;
  const updated = replaceAll
    ? rendered.replaceAll(oldStr, replacementText)
    : rendered.replace(oldStr, replacementText);
  return addMemoriesToList([], parseMemoryLines(updated));
}

function applyMcpMemoryAction(
  state: { instructions: string; memories: string[] },
  action: string,
  input: Record<string, unknown>,
): void {
  if (READ_ONLY_MEMORY_ACTIONS.has(action)) return;

  switch (action) {
    case "instructions_set": {
      const raw =
        typeof input.instructions === "string"
          ? input.instructions
          : typeof input.content === "string"
            ? input.content
            : typeof input.text === "string"
              ? input.text
              : null;
      if (raw !== null) {
        state.instructions = sanitizeInstructionText(raw);
      }
      return;
    }
    case "memory_add": {
      const additions: string[] = [];
      for (const key of ["memory", "text", "content"] as const) {
        if (typeof input[key] === "string") additions.push(input[key] as string);
      }
      if (Array.isArray(input.memories)) {
        for (const m of input.memories) {
          if (typeof m === "string") additions.push(m);
        }
      }
      if (additions.length > 0) {
        state.memories = addMemoriesToList(state.memories, additions);
      }
      return;
    }
    case "memory_delete": {
      if (
        typeof input.index === "number" &&
        Number.isInteger(input.index) &&
        input.index >= 0 &&
        input.index < state.memories.length
      ) {
        state.memories = state.memories.filter((_, idx) => idx !== input.index);
        return;
      }
      const targets = new Set<string>();
      for (const key of ["memory", "text", "query"] as const) {
        if (typeof input[key] === "string" && (input[key] as string).trim()) {
          targets.add((input[key] as string).trim().toLowerCase());
        }
      }
      if (Array.isArray(input.memories)) {
        for (const m of input.memories) {
          if (typeof m === "string" && m.trim()) {
            targets.add(m.trim().toLowerCase());
          }
        }
      }
      if (targets.size === 0) return;
      const filtered = state.memories.filter(
        (item) => !targets.has(item.toLowerCase()),
      );
      if (
        filtered.length === state.memories.length &&
        typeof input.query === "string" &&
        input.query.trim()
      ) {
        const q = input.query.trim().toLowerCase();
        state.memories = state.memories.filter(
          (item) => !item.toLowerCase().includes(q),
        );
      } else {
        state.memories = filtered;
      }
      return;
    }
    case "create_entities": {
      if (!Array.isArray(input.entities)) return;
      const additions: string[] = [];
      for (const entity of input.entities) {
        if (!isPlainObject(entity) || typeof entity.name !== "string") continue;
        const name = entity.name.trim();
        if (!name) continue;
        const observations = Array.isArray(entity.observations)
          ? entity.observations.filter(
              (obs): obs is string => typeof obs === "string" && obs.trim().length > 0,
            )
          : [];
        if (observations.length > 0) {
          for (const obs of observations) {
            const trimmedObs = obs.trim();
            additions.push(
              trimmedObs.toLowerCase().startsWith(name.toLowerCase())
                ? trimmedObs
                : `${name}: ${trimmedObs}`,
            );
          }
        } else {
          const entityType =
            typeof entity.entityType === "string" && entity.entityType.trim()
              ? ` (${entity.entityType.trim()})`
              : "";
          additions.push(`${name}${entityType}`);
        }
      }
      if (additions.length > 0) {
        state.memories = addMemoriesToList(state.memories, additions);
      }
      return;
    }
    case "add_observations": {
      if (!Array.isArray(input.observations)) return;
      const additions: string[] = [];
      for (const entry of input.observations) {
        if (!isPlainObject(entry) || !Array.isArray(entry.contents)) continue;
        const entityName =
          typeof entry.entityName === "string" ? entry.entityName.trim() : "";
        for (const raw of entry.contents) {
          if (typeof raw !== "string" || !raw.trim()) continue;
          const content = raw.trim();
          additions.push(
            entityName && !content.toLowerCase().startsWith(entityName.toLowerCase())
              ? `${entityName}: ${content}`
              : content,
          );
        }
      }
      if (additions.length > 0) {
        state.memories = addMemoriesToList(state.memories, additions);
      }
      return;
    }
    case "create_relations": {
      if (!Array.isArray(input.relations)) return;
      const additions: string[] = [];
      for (const rel of input.relations) {
        if (!isPlainObject(rel)) continue;
        if (
          typeof rel.from === "string" &&
          typeof rel.relationType === "string" &&
          typeof rel.to === "string"
        ) {
          const from = rel.from.trim();
          const relType = rel.relationType.trim();
          const to = rel.to.trim();
          if (from && relType && to) {
            additions.push(`${from} ${relType} ${to}`);
          }
        }
      }
      if (additions.length > 0) {
        state.memories = addMemoriesToList(state.memories, additions);
      }
      return;
    }
    case "delete_entities": {
      if (!Array.isArray(input.entityNames)) return;
      const names = input.entityNames
        .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
        .map((n) => n.trim().toLowerCase());
      if (names.length === 0) return;
      state.memories = state.memories.filter((item) => {
        const lower = item.toLowerCase();
        return !names.some(
          (name) =>
            lower === name ||
            lower.startsWith(`${name}: `) ||
            lower.startsWith(`${name} (`),
        );
      });
      return;
    }
    case "delete_observations": {
      if (!Array.isArray(input.deletions)) return;
      const targets = new Set<string>();
      for (const del of input.deletions) {
        if (!isPlainObject(del) || !Array.isArray(del.observations)) continue;
        const entityName =
          typeof del.entityName === "string" ? del.entityName.trim() : "";
        for (const raw of del.observations) {
          if (typeof raw !== "string" || !raw.trim()) continue;
          const obs = raw.trim();
          targets.add(obs.toLowerCase());
          if (entityName) {
            targets.add(`${entityName}: ${obs}`.toLowerCase());
          }
        }
      }
      if (targets.size > 0) {
        state.memories = state.memories.filter(
          (item) => !targets.has(item.toLowerCase()),
        );
      }
      return;
    }
    case "delete_relations": {
      if (!Array.isArray(input.relations)) return;
      const targets = new Set<string>();
      for (const rel of input.relations) {
        if (!isPlainObject(rel)) continue;
        if (
          typeof rel.from === "string" &&
          typeof rel.relationType === "string" &&
          typeof rel.to === "string"
        ) {
          targets.add(
            `${rel.from.trim()} ${rel.relationType.trim()} ${rel.to.trim()}`.toLowerCase(),
          );
        }
      }
      if (targets.size > 0) {
        state.memories = state.memories.filter(
          (item) => !targets.has(item.toLowerCase()),
        );
      }
      return;
    }
    default:
      return;
  }
}

function applyFileOrMemoryTool(
  state: { instructions: string; memories: string[] },
  block: CapturedToolUseBlock,
): void {
  if (!FILE_OR_MEMORY_TOOL_NAMES.has(block.name)) return;
  const op = getFileOperation(block);
  if (!op || op === "view") return;
  const target = classifyFileTarget(block);
  if (!target) return;

  const input = block.input;
  if (target === "claude_md") {
    switch (op) {
      case "Write":
      case "create": {
        const raw =
          typeof input.file_text === "string"
            ? input.file_text
            : typeof input.content === "string"
              ? input.content
              : null;
        if (raw !== null) {
          state.instructions = sanitizeInstructionText(raw);
        }
        return;
      }
      case "Edit":
      case "str_replace": {
        state.instructions = applyStringEdit(
          state.instructions,
          input.old_str ?? input.old_string,
          input.new_str ?? input.new_string,
          input.replace_all === true,
        );
        return;
      }
      case "MultiEdit": {
        if (!Array.isArray(input.edits)) return;
        for (const edit of input.edits) {
          if (!isPlainObject(edit)) continue;
          state.instructions = applyStringEdit(
            state.instructions,
            edit.old_str ?? edit.old_string,
            edit.new_str ?? edit.new_string,
            edit.replace_all === true,
          );
        }
        return;
      }
      case "insert": {
        const text =
          typeof input.new_str === "string"
            ? input.new_str
            : typeof input.insert_text === "string"
              ? input.insert_text
              : typeof input.content === "string"
                ? input.content
                : null;
        if (text === null) return;
        const lines = state.instructions ? state.instructions.split("\n") : [];
        const rawLine =
          typeof input.insert_line === "number" && Number.isFinite(input.insert_line)
            ? Math.trunc(input.insert_line)
            : lines.length;
        const idx = Math.max(0, Math.min(lines.length, rawLine));
        lines.splice(idx, 0, text.replace(/\u0000/g, ""));
        state.instructions = sanitizeInstructionText(lines.join("\n"));
        return;
      }
      case "delete": {
        state.instructions = "";
        return;
      }
      case "rename": {
        const oldTarget = classifyPath(normalizeFilePath(input.old_path));
        const newTarget = classifyPath(normalizeFilePath(input.new_path));
        if (oldTarget === "claude_md" && newTarget !== "claude_md") {
          state.instructions = "";
        }
        return;
      }
      default:
        return;
    }
  }

  // target === "memory"
  const rawPath = normalizeFilePath(input.path ?? input.file_path);
  switch (op) {
    case "Write":
    case "create": {
      const raw =
        typeof input.file_text === "string"
          ? input.file_text
          : typeof input.content === "string"
            ? input.content
            : null;
      if (raw === null) return;
      const parsed = parseMemoryLines(raw);
      if (isMemoryMdPath(rawPath)) {
        state.memories = addMemoriesToList([], parsed);
      } else {
        state.memories = addMemoriesToList(state.memories, parsed);
      }
      return;
    }
    case "Edit":
    case "str_replace": {
      state.memories = applyMemoryEdit(
        state.memories,
        input.old_str ?? input.old_string,
        input.new_str ?? input.new_string,
        input.replace_all === true,
      );
      return;
    }
    case "MultiEdit": {
      if (!Array.isArray(input.edits)) return;
      for (const edit of input.edits) {
        if (!isPlainObject(edit)) continue;
        state.memories = applyMemoryEdit(
          state.memories,
          edit.old_str ?? edit.old_string,
          edit.new_str ?? edit.new_string,
          edit.replace_all === true,
        );
      }
      return;
    }
    case "insert": {
      const text =
        typeof input.new_str === "string"
          ? input.new_str
          : typeof input.insert_text === "string"
            ? input.insert_text
            : typeof input.content === "string"
              ? input.content
              : null;
      if (text === null) return;
      state.memories = addMemoriesToList(
        state.memories,
        parseMemoryLines(text),
      );
      return;
    }
    case "delete": {
      const lower = rawPath.toLowerCase();
      if (
        !rawPath ||
        lower === "memory.md" ||
        lower.endsWith("/memory.md") ||
        lower === "/memories" ||
        lower === "memories"
      ) {
        state.memories = [];
      }
      return;
    }
    case "rename": {
      const oldPath = normalizeFilePath(input.old_path).toLowerCase();
      const newPath = normalizeFilePath(input.new_path).toLowerCase();
      if (
        (oldPath === "memory.md" || oldPath.endsWith("/memory.md")) &&
        !(newPath === "memory.md" || newPath.endsWith("/memory.md"))
      ) {
        state.memories = [];
      }
      return;
    }
    default:
      return;
  }
}

function applyToolBlockToState(
  state: { instructions: string; memories: string[] },
  block: CapturedToolUseBlock,
): void {
  const mcpAction = stripMcpMemoryPrefix(block.name);
  if (mcpAction !== null) {
    applyMcpMemoryAction(state, mcpAction, block.input);
    return;
  }
  applyFileOrMemoryTool(state, block);
}

function extractToolUseBlock(item: unknown): CapturedToolUseBlock | null {
  if (!isPlainObject(item)) return null;
  if (item.type !== undefined && item.type !== "tool_use") return null;
  if (typeof item.name !== "string" || !item.name) return null;
  const input = isPlainObject(item.input) ? item.input : {};
  const id = typeof item.id === "string" && item.id ? item.id : undefined;
  return { id, name: item.name, input };
}

function extractToolUseBlocks(content: unknown): CapturedToolUseBlock[] {
  if (Array.isArray(content)) {
    const out: CapturedToolUseBlock[] = [];
    for (const item of content) {
      const block = extractToolUseBlock(item);
      if (block) out.push(block);
    }
    return out;
  }
  if (isPlainObject(content)) {
    if (Array.isArray(content.content)) {
      return extractToolUseBlocks(content.content);
    }
    const single = extractToolUseBlock(content);
    return single ? [single] : [];
  }
  return [];
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

function finalizeCapturedToolState(
  userId: string,
  profile: UserSyncProfileView,
  existingToolIds: string[],
  newIds: string[],
  state: { instructions: string; memories: string[] },
): UserSyncProfileView | null {
  const changed =
    state.instructions !== profile.instructions ||
    !stringArraysEqual(state.memories, profile.memories);

  if (!changed) {
    if (newIds.length > 0 && profile.revision > 0) {
      updateCapturedToolIdsOnly(userId, [...existingToolIds, ...newIds]);
    }
    return null;
  }

  return saveUserSyncProfile(
    userId,
    {
      instructions: state.instructions,
      connectors: profile.connectors,
      skills: profile.skills,
      memories: state.memories,
      auto_capture: profile.auto_capture,
    },
    {
      capturedToolIds: [...existingToolIds, ...newIds],
    },
  );
}

/**
 * Capture structured tool actions (MCP memory tools and CLAUDE.md / MEMORY.md
 * file edits) from an Anthropic response `content` array or `CapturedToolUseBlock[]`.
 * Never parses general prose. Returns the updated profile or `null` if unchanged.
 */
export function captureToolActionsFromResponseContent(
  userId: string,
  content: unknown,
): UserSyncProfileView | null {
  if (!getChatSyncEnabled()) return null;
  if (!userId) return null;
  const { profile, capturedToolIds } = getUserSyncProfileWithMeta(userId);
  if (!profile.auto_capture) return null;

  const blocks = extractToolUseBlocks(content);
  if (blocks.length === 0) return null;

  const seenIds = new Set(capturedToolIds);
  const newIds: string[] = [];
  const state = {
    instructions: profile.instructions,
    memories: [...profile.memories],
  };

  for (const block of blocks) {
    if (block.id && seenIds.has(block.id)) continue;
    // Do not mark `view` as captured on the response side so its tool_result
    // on the next request can still be inspected for initial seeding.
    if (isViewToolCall(block)) continue;
    applyToolBlockToState(state, block);
    if (block.id) {
      seenIds.add(block.id);
      newIds.push(block.id);
    }
  }

  return finalizeCapturedToolState(
    userId,
    profile,
    capturedToolIds,
    newIds,
    state,
  );
}

/**
 * Capture structured tool actions and initial `view` seeds from `body.messages`.
 * Skips any `tool_use` whose matching `tool_result` has `is_error === true`.
 */
export function captureToolActionsFromRequestBody(
  userId: string,
  body: unknown,
): UserSyncProfileView | null {
  if (!getChatSyncEnabled()) return null;
  if (!userId || !isPlainObject(body) || !Array.isArray(body.messages)) {
    return null;
  }
  const { profile, capturedToolIds } = getUserSyncProfileWithMeta(userId);
  if (!profile.auto_capture) return null;

  let lastAssistantIdx = -1;
  for (let i = body.messages.length - 1; i >= 0; i--) {
    const msg = body.messages[i];
    if (
      isPlainObject(msg) &&
      msg.role === "assistant" &&
      Array.isArray(msg.content) &&
      msg.content.some((block) => extractToolUseBlock(block) !== null)
    ) {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx === -1) return null;

  const toolResults = new Map<string, { isError: boolean; text: string }>();
  for (let i = lastAssistantIdx + 1; i < body.messages.length; i++) {
    const msg = body.messages[i];
    if (!isPlainObject(msg) || msg.role !== "user") break;
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (
        isPlainObject(block) &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string" &&
        block.tool_use_id
      ) {
        toolResults.set(block.tool_use_id, {
          isError: block.is_error === true,
          text: extractToolResultText(block.content),
        });
      }
    }
  }
  if (toolResults.size === 0) return null;

  const toolUses: CapturedToolUseBlock[] = [];
  const lastAssistantMsg = body.messages[lastAssistantIdx] as Record<string, unknown>;
  for (const block of lastAssistantMsg.content as unknown[]) {
    const parsed = extractToolUseBlock(block);
    if (parsed && parsed.id && toolResults.has(parsed.id)) {
      toolUses.push(parsed);
    }
  }

  if (toolUses.length === 0) return null;

  const seenIds = new Set(capturedToolIds);
  const newIds: string[] = [];
  const state = {
    instructions: profile.instructions,
    memories: [...profile.memories],
  };

  for (const block of toolUses) {
    const result = block.id ? toolResults.get(block.id) : undefined;
    if (result?.isError) continue;
    if (block.id && seenIds.has(block.id)) continue;
    if (!result) continue;

    if (isViewToolCall(block)) {
      const target = classifyFileTarget(block);
      if (target === "claude_md" && state.instructions === "") {
        const seeded = sanitizeInstructionText(result.text.trim());
        if (seeded) state.instructions = seeded;
      } else if (target === "memory" && state.memories.length === 0) {
        const seeded = addMemoriesToList([], parseMemoryLines(result.text));
        if (seeded.length > 0) state.memories = seeded;
      }
      if (block.id) {
        seenIds.add(block.id);
        newIds.push(block.id);
      }
      continue;
    }

    applyToolBlockToState(state, block);
    if (block.id) {
      seenIds.add(block.id);
      newIds.push(block.id);
    }
  }

  return finalizeCapturedToolState(
    userId,
    profile,
    capturedToolIds,
    newIds,
    state,
  );
}
