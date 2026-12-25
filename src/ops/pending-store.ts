import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { homeDir } from "../config.ts";
import type { HarnessName } from "../types.ts";
import { storedPaneAddress } from "../runtime.ts";

export type PendingStatus = "pending" | "delivered";
export type InstructionReportKind = "instruction_delivered" | "instruction_late" | "instruction_lost_on_done";

export interface PendingInstructionRecord {
  readonly marker: string;
  readonly queuedAt: string;
  readonly instructionFile: string | null;
  readonly pane: string | null;
  readonly cwd: string | null;
  readonly agentSessionId: string | null;
  readonly harness: HarnessName;
  readonly status: PendingStatus;
  readonly deliveredAt?: string;
  readonly deliveredLog?: string;
  readonly lostReportedAt?: string;
  readonly lateReportedAt?: string;
}

export interface LaneSummary {
  readonly key: string;
  readonly cwd: string | null;
  readonly pane: string | null;
  readonly status: string | null;
  readonly closed: boolean;
}

export class PendingInstructionsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PendingInstructionsError";
  }
}

function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHarness(value: unknown): value is HarnessName {
  return value === "omo" || value === "agy" || value === "codex" || value === "omp";
}

export function doriStateDir(env: Readonly<Record<string, string | undefined>>): string {
  const home = homeDir(env);
  const override = env.DORI_STATE_DIR?.trim();
  if (override) return expandHome(override, home);
  const configPath = env.DORI_CONFIG?.trim() || join(home, ".dori/config.json");
  if (existsSync(configPath)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(configPath, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new PendingInstructionsError(`dori config is not valid JSON: ${configPath}`);
      }
      throw error;
    }
    if (isRecord(parsed) && typeof parsed.stateDir === "string" && parsed.stateDir.trim()) {
      return expandHome(parsed.stateDir, home);
    }
  }
  return join(home, ".dori", "state");
}

export function pendingInstructionsPath(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  return join(doriStateDir(env), "lanes", key, "pending-instructions.json");
}

function nullableString(value: unknown, field: string, source: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new PendingInstructionsError(`pending instruction has invalid ${field} in ${source}`);
  }
  return value;
}

function optionalString(value: unknown, field: string, marker: string, source: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new PendingInstructionsError(`pending instruction ${marker} has invalid ${field} in ${source}`);
  }
  return value;
}

function parseRecord(value: unknown, source: string): PendingInstructionRecord {
  if (!isRecord(value)) throw new PendingInstructionsError(`invalid pending instruction in ${source}`);
  const marker = value.marker;
  if (typeof marker !== "string" || !marker.trim()) {
    throw new PendingInstructionsError(`pending instruction missing marker in ${source}`);
  }
  const queuedAt = value.queuedAt;
  if (typeof queuedAt !== "string" || !Number.isFinite(Date.parse(queuedAt))) {
    throw new PendingInstructionsError(`pending instruction ${marker} has invalid queuedAt in ${source}`);
  }
  const status = value.status;
  if (status !== "pending" && status !== "delivered") {
    throw new PendingInstructionsError(`pending instruction ${marker} has invalid status in ${source}`);
  }
  if (!isHarness(value.harness)) {
    throw new PendingInstructionsError(`pending instruction ${marker} has invalid harness in ${source}`);
  }
  const optional = {
    deliveredAt: optionalString(value.deliveredAt, "deliveredAt", marker, source),
    deliveredLog: optionalString(value.deliveredLog, "deliveredLog", marker, source),
    lostReportedAt: optionalString(value.lostReportedAt, "lostReportedAt", marker, source),
    lateReportedAt: optionalString(value.lateReportedAt, "lateReportedAt", marker, source),
  };
  return {
    marker,
    queuedAt,
    instructionFile: nullableString(value.instructionFile, "instructionFile", source),
    pane: nullableString(value.pane, "pane", source),
    cwd: nullableString(value.cwd, "cwd", source),
    agentSessionId: nullableString(value.agentSessionId, "agentSessionId", source),
    harness: value.harness,
    status,
    ...(optional.deliveredAt !== undefined ? { deliveredAt: optional.deliveredAt } : {}),
    ...(optional.deliveredLog !== undefined ? { deliveredLog: optional.deliveredLog } : {}),
    ...(optional.lostReportedAt !== undefined ? { lostReportedAt: optional.lostReportedAt } : {}),
    ...(optional.lateReportedAt !== undefined ? { lateReportedAt: optional.lateReportedAt } : {}),
  };
}

export function readPendingInstructions(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): readonly PendingInstructionRecord[] {
  const path = pendingInstructionsPath(key, env);
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new PendingInstructionsError(`invalid pending instruction file: ${path}`);
    throw error;
  }
  if (!Array.isArray(parsed)) throw new PendingInstructionsError(`pending instruction file is not an array: ${path}`);
  return parsed.map((entry) => parseRecord(entry, path));
}

const LOCK_WAIT_MS = 10_000;
const LOCK_STALE_MS = 60_000;

/**
 * One writer at a time per lane: lane-send, lane-status and every watch source reconcile the same file, and each
 * read-modify-write appends a report, so two concurrent passes would report one delivery twice.
 */
function lockPath(key: string, env: Readonly<Record<string, string | undefined>>): string {
  const dir = join(doriStateDir(env), "lanes", key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, ".pending-instructions.lock");
}

function tryLock(path: string): (() => void) | null {
  try {
    closeSync(openSync(path, "wx", 0o600));
    return () => unlinkSync(path);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
  }
  // A holder that died leaves its lock behind; no pass legitimately holds it this long.
  try {
    if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) unlinkSync(path);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  return null;
}

export function lockPendingInstructions(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): () => void {
  const path = lockPath(key, env);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let unlock = tryLock(path); ; unlock = tryLock(path)) {
    if (unlock) return unlock;
    if (Date.now() >= deadline) throw new PendingInstructionsError(`pending instructions of ${key} stayed locked: ${path}`);
    Bun.sleepSync(20);
  }
}

/** Waits without blocking the event loop, so an async holder in the same process can finish and release. */
export async function lockPendingInstructionsAsync(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<() => void> {
  const path = lockPath(key, env);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (let unlock = tryLock(path); ; unlock = tryLock(path)) {
    if (unlock) return unlock;
    if (Date.now() >= deadline) throw new PendingInstructionsError(`pending instructions of ${key} stayed locked: ${path}`);
    await Bun.sleep(20);
  }
}

export function writePendingInstructions(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
  records: readonly PendingInstructionRecord[],
): void {
  const dir = join(doriStateDir(env), "lanes", key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const temp = join(dir, `.pending-instructions.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(temp, `${JSON.stringify(records, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, pendingInstructionsPath(key, env));
}

export function readLaneSummary(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): LaneSummary | null {
  const path = join(doriStateDir(env), "lanes", `${key}.json`);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) throw new PendingInstructionsError(`lane record is not valid JSON: ${path}`);
    throw error;
  }
  if (!isRecord(parsed)) return null;
  const sessionRef = isRecord(parsed.sessionRef) ? parsed.sessionRef : undefined;
  const pane = storedPaneAddress({
    runtime: typeof sessionRef?.runtime === "string" ? sessionRef.runtime : undefined,
    id: typeof sessionRef?.id === "string" ? sessionRef.id : undefined,
  }, typeof parsed.pane === "string" ? parsed.pane : "") || null;
  return {
    key: typeof parsed.key === "string" ? parsed.key : key,
    cwd: typeof parsed.cwd === "string" ? parsed.cwd : null,
    pane,
    status: typeof parsed.status === "string" ? parsed.status : null,
    closed: typeof parsed.closedAt === "string" || parsed.status === "closed",
  };
}

export function findLaneKeyForPane(
  paneId: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const dir = join(doriStateDir(env), "lanes");
  if (!existsSync(dir)) return null;
  const open: string[] = [];
  const all: string[] = [];
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!isRecord(parsed)) continue;
    const key = typeof parsed.key === "string" ? parsed.key : name.slice(0, -".json".length);
    const sessionRef = isRecord(parsed.sessionRef) ? parsed.sessionRef : undefined;
    const ref = storedPaneAddress({
      runtime: typeof sessionRef?.runtime === "string" ? sessionRef.runtime : undefined,
      id: typeof sessionRef?.id === "string" ? sessionRef.id : undefined,
    }, typeof parsed.pane === "string" ? parsed.pane : "");
    if (ref !== paneId) continue;
    all.push(key);
    if (typeof parsed.closedAt !== "string" && parsed.status !== "closed") open.push(key);
  }
  if (open.length === 1) {
    const [only] = open;
    if (only) return only;
  }
  if (open.length === 0 && all.length === 1) {
    const [only] = all;
    if (only) return only;
  }
  return null;
}

export function appendInstructionReport(
  key: string,
  kind: InstructionReportKind,
  text: string,
  env: Readonly<Record<string, string | undefined>>,
): void {
  const dir = join(doriStateDir(env), "lanes", key);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  // Official dori Reports.read rejects unknown report kinds, while the report watcher
  // prints any {kind,text} object. An activity record keeps both consumers working.
  const event = {
    type: "activity",
    key,
    at: new Date().toISOString(),
    state: "running",
    kind,
    text: text.trim(),
  };
  appendFileSync(join(dir, "reports.jsonl"), `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
}
