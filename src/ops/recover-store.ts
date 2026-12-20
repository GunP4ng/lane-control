import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "../config.ts";

export class RecoverStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecoverStoreError";
  }
}

export interface BootFailureEntry {
  readonly count: number;
  readonly lastReason: string;
  readonly updatedAt: string;
}

export interface BootFailureState {
  readonly version: 1;
  readonly bootId: string;
  readonly lanes: Readonly<Record<string, BootFailureEntry>>;
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function expandHomePath(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

export function resolveRecoverStateDir(
  option: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const home = homeDir(env);
  const raw = option?.trim() || env.DORI_STATE_DIR?.trim() || join(home, ".dori", "state");
  return expandHomePath(raw, home);
}

export function resolveRecoverBootId(option: string | undefined): string {
  const raw = option !== undefined
    ? option
    : readFileSync("/proc/sys/kernel/random/boot_id", "utf8");
  const boot = raw.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(boot)) {
    throw new RecoverStoreError(`invalid boot id: ${boot}`);
  }
  return boot;
}

export function ensureRecoverStateDir(stateDir: string): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
}

export function recoveryDonePath(stateDir: string, bootId: string): string {
  return join(stateDir, `recovery-${bootId}.done`);
}

export function writeRecoveryDone(path: string, logPath: string): void {
  writeFileSync(path, `${logPath}\n`, { encoding: "utf8", mode: 0o600 });
}

function localTimestamp(date: Date): string {
  const part = (value: number) => String(value).padStart(2, "0");
  return [
    `${date.getFullYear()}${part(date.getMonth() + 1)}${part(date.getDate())}`,
    `${part(date.getHours())}${part(date.getMinutes())}${part(date.getSeconds())}`,
  ].join("-");
}

export function recoveryLogPath(
  stateDir: string,
  date: Date = new Date(),
  pid: number = process.pid,
): string {
  return join(stateDir, `recovery-${localTimestamp(date)}-${pid}.log`);
}

function readLockPid(lockPath: string): number | null {
  const pidPath = join(lockPath, "pid");
  if (!existsSync(pidPath)) return null;
  try {
    const parsed = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errnoCode(error) === "ESRCH") return false;
    return true;
  }
}

export function acquireRecoveryLock(lockPath: string): (() => void) | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      mkdirSync(lockPath, { mode: 0o700 });
      writeFileSync(join(lockPath, "pid"), `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
      return () => rmSync(lockPath, { recursive: true, force: true });
    } catch (error) {
      if (errnoCode(error) !== "EEXIST") throw error;
      // The previous shell recovery left a plain flock file at the same path; it never holds a pid.
      if (!lstatSync(lockPath).isDirectory()) {
        rmSync(lockPath, { force: true });
        continue;
      }
      const pid = readLockPid(lockPath);
      if (pid === null || isProcessAlive(pid)) return null;
      rmSync(lockPath, { recursive: true, force: true });
    }
  }
  return null;
}

function failureStatePath(stateDir: string, bootId: string): string {
  return join(stateDir, `recovery-${bootId}.failures.json`);
}

function emptyFailureState(bootId: string): BootFailureState {
  return { version: 1, bootId, lanes: {} };
}

function parseFailureState(raw: unknown, bootId: string): BootFailureState {
  if (!isRecord(raw) || !isRecord(raw.lanes)) return emptyFailureState(bootId);
  const lanes: Record<string, BootFailureEntry> = {};
  for (const [key, entry] of Object.entries(raw.lanes)) {
    if (!isRecord(entry)) continue;
    const { count, lastReason, updatedAt } = entry;
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) continue;
    if (typeof lastReason !== "string" || typeof updatedAt !== "string") continue;
    lanes[key] = { count, lastReason, updatedAt };
  }
  return { version: 1, bootId, lanes };
}

export function readBootFailureState(stateDir: string, bootId: string): BootFailureState {
  const path = failureStatePath(stateDir, bootId);
  if (!existsSync(path)) return emptyFailureState(bootId);
  try {
    return parseFailureState(JSON.parse(readFileSync(path, "utf8")), bootId);
  } catch (error) {
    if (error instanceof SyntaxError || errnoCode(error) === "ENOENT") {
      return emptyFailureState(bootId);
    }
    throw error;
  }
}

function writeBootFailureState(stateDir: string, bootId: string, state: BootFailureState): void {
  const temp = join(stateDir, `.recovery-${bootId}.failures.${process.pid}.tmp`);
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, failureStatePath(stateDir, bootId));
}

export function bootFailureCount(stateDir: string, bootId: string, key: string): number {
  return readBootFailureState(stateDir, bootId).lanes[key]?.count ?? 0;
}

export function recordBootFailure(
  stateDir: string,
  bootId: string,
  key: string,
  reason: string,
): number {
  const state = readBootFailureState(stateDir, bootId);
  const count = (state.lanes[key]?.count ?? 0) + 1;
  const lanes = {
    ...state.lanes,
    [key]: { count, lastReason: reason, updatedAt: new Date().toISOString() },
  };
  writeBootFailureState(stateDir, bootId, { ...state, lanes });
  return count;
}

export function clearBootFailure(stateDir: string, bootId: string, key: string): void {
  const state = readBootFailureState(stateDir, bootId);
  if (!(key in state.lanes)) return;
  const lanes = { ...state.lanes };
  delete lanes[key];
  writeBootFailureState(stateDir, bootId, { ...state, lanes });
}
