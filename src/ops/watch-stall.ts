import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ADAPTERS } from "../adapters/index.ts";
import { stripAnsi } from "../screen.ts";
import type { Runner } from "../types.ts";
import { doriStateDir } from "./pending-store.ts";

type Env = Readonly<Record<string, string | undefined>>;

export interface HcLane {
  readonly key: string;
  readonly status: string;
  readonly cwd?: string;
  readonly harness?: string;
}

export interface StalledItem {
  readonly lane: string;
  readonly terminal: string;
  readonly key: string;
  readonly minutes: number;
  readonly line: string;
  readonly error?: string;
}

export interface StallTimes {
  readonly nowMs: number;
  readonly stallAfterMs: number;
  readonly statusSinceMs: number | null;
  readonly createdMs: number | null;
  readonly reportMs: number | null;
  readonly sessionMs?: number | null;
}

export interface ErrorTimes {
  readonly nowMs: number;
  readonly errorSinceMs: number | null;
}

const ERROR_ALERT_AFTER_MS = 2 * 60_000;

export interface StalledItemsInput {
  readonly env: Env;
  readonly runner: Runner;
  readonly lanes: ReadonlyMap<string, HcLane>;
  readonly rows: readonly Record<string, unknown>[];
  readonly journalPath: (lane: string) => string;
  readonly nowMs: number;
  readonly stallAfterMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oneLine(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(" ");
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function statusWord(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value.state === "string") return value.state;
  return undefined;
}

function statusMessage(value: unknown): string {
  return isRecord(value) && typeof value.msg === "string" ? value.msg : "";
}

/** Progress is the newest report, status transition, or transcript mtime. */
export function stallInfo(times: StallTimes): { readonly key: string; readonly minutes: number } | null {
  const last = Math.max(times.statusSinceMs ?? times.createdMs ?? -Infinity,
    times.reportMs ?? -Infinity, times.sessionMs ?? -Infinity);
  if (!Number.isFinite(last)) return null;
  const age = times.nowMs - last;
  if (age < times.stallAfterMs) return null;
  return { key: String(last), minutes: Math.max(1, Math.floor(age / 60_000)) };
}

/**
 * status_ms is when the status word last changed, so for an errored lane it is the start of the error.
 * Short errors that recover before the fixed grace are never reported, and a missing status_ms cannot prove the age.
 */
export function errorInfo(times: ErrorTimes): { readonly key: string; readonly minutes: number } | null {
  if (times.errorSinceMs === null) return null;
  const age = times.nowMs - times.errorSinceMs;
  if (age < ERROR_ALERT_AFTER_MS) return null;
  return { key: `error:${times.errorSinceMs}`, minutes: Math.max(1, Math.floor(age / 60_000)) };
}

export function lastMeaningfulLine(screenText: string): string {
  const lines = stripAnsi(screenText).split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = (lines[i] ?? "").trim();
    if (!line) continue;
    if (/^[\s\u2500-\u257f\-_=~]+$/u.test(line)) continue;
    if (/^[❯›>$#%]+\s*$/u.test(line)) continue;
    return oneLine(line);
  }
  return "";
}

export function lastKindReportMs(path: string): number | null {
  if (!existsSync(path)) return null;
  let last: number | null = null;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    let record: unknown;
    try {
      record = JSON.parse(raw);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
    if (!isRecord(record) || typeof record.kind !== "string" || typeof record.at !== "string") continue;
    const at = Date.parse(record.at);
    if (Number.isFinite(at)) last = Math.max(last ?? -Infinity, at);
  }
  return last;
}

export function hcLaneMap(env: Env): Map<string, HcLane> {
  const dir = join(doriStateDir(env), "lanes");
  const lanes = new Map<string, HcLane>();
  if (!existsSync(dir)) return lanes;
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!isRecord(parsed) || typeof parsed.closedAt === "string" || parsed.status === "closed") continue;
    const ref = isRecord(parsed.sessionRef) ? parsed.sessionRef : undefined;
    if (ref?.runtime !== "hc" || typeof ref.id !== "string") continue;
    const key = typeof parsed.key === "string" ? parsed.key : name.slice(0, -".json".length);
    const status = typeof parsed.status === "string" ? parsed.status : "working";
    lanes.set(ref.id.replace(/^hc:/, ""), {
      key, status,
      ...(typeof parsed.cwd === "string" ? { cwd: parsed.cwd } : {}),
      ...(typeof parsed.harness === "string" ? { harness: parsed.harness } : {}),
    });
  }
  return lanes;
}

export async function hcTerminalRows(env: Env, runner: Runner): Promise<readonly Record<string, unknown>[]> {
  const listed = await runner(["hc", "--json", "ls"], { env, timeoutMs: 15_000 });
  if (listed.code !== 0) throw new Error(`hc ls failed: ${(listed.stderr || listed.stdout).trim()}`);
  const parsed: unknown = JSON.parse(listed.stdout);
  const rows = isRecord(parsed) && Array.isArray(parsed.terminals) ? parsed.terminals : [];
  return rows.filter(isRecord);
}

export async function stalledItems(input: StalledItemsInput): Promise<StalledItem[]> {
  const items: StalledItem[] = [];
  for (const row of input.rows) {
    if (typeof row.address !== "string") continue;
    const lane = input.lanes.get(row.address);
    if (!lane || lane.status !== "working") continue;
    const got = await input.runner(["hc", "--json", "get", row.address], { env: input.env, timeoutMs: 15_000 });
    if (got.code !== 0) throw new Error(`hc get ${row.address} failed: ${(got.stderr || got.stdout).trim()}`);
    const terminal: unknown = JSON.parse(got.stdout);
    if (!isRecord(terminal)) continue;
    const word = statusWord(terminal.status);
    if (word === "error") {
      const info = errorInfo({ nowMs: input.nowMs, errorSinceMs: finite(terminal.status_ms) });
      if (!info) continue;
      items.push({
        lane: lane.key, terminal: row.address, key: info.key, minutes: info.minutes,
        line: "", error: statusMessage(terminal.status),
      });
      continue;
    }
    const cwd = lane.cwd ?? (typeof terminal.cwd === "string" ? terminal.cwd : undefined);
    const app = lane.harness ?? (isRecord(terminal.status) && typeof terminal.status.app === "string"
      ? terminal.status.app : undefined);
    const adapter = ADAPTERS.find((entry) => entry.name === app || entry.herdrAgents.includes(app ?? ""));
    const sessionMs = cwd ? adapter?.sessionProgressMs?.(cwd, input.env) ?? null : null;
    // Without a transcript, a long-running foreground task cannot be distinguished from a stall.
    if (sessionMs === null && word === "working") continue;
    const info = stallInfo({
      nowMs: input.nowMs,
      stallAfterMs: input.stallAfterMs,
      statusSinceMs: finite(terminal.status_ms),
      createdMs: finite(terminal.created_ms),
      reportMs: lastKindReportMs(input.journalPath(lane.key)),
      sessionMs,
    });
    if (!info) continue;
    const read = await input.runner(["hc", "--json", "read", row.address], { env: input.env, timeoutMs: 15_000 });
    if (read.code !== 0) throw new Error(`hc read ${row.address} failed: ${(read.stderr || read.stdout).trim()}`);
    const page: unknown = JSON.parse(read.stdout);
    const text = isRecord(page) && typeof page.text === "string" ? page.text : "";
    items.push({
      lane: lane.key, terminal: row.address, key: info.key, minutes: info.minutes,
      line: lastMeaningfulLine(text),
    });
  }
  return items;
}
