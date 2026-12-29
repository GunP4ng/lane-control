import { copyFileSync, constants, existsSync, readdirSync, readFileSync, truncateSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { isUtf8 } from "node:buffer";
import { omoSessionDirForCwd } from "../adapters/omo.ts";
import { homeDir, resolveLinuxBinary } from "../config.ts";
import { ompAdapter, ompSessionsRoot } from "../adapters/omp.ts";
import { collectJsonlFiles, readJsonlPrefix } from "../adapters/session-files.ts";
import { shellQuote } from "../exec.ts";
import { paneProbe } from "../runtime.ts";
import type { Runner } from "../types.ts";
import { parseProcessShellOnly } from "./pane-state.ts";
import { replaceHcTerminal } from "./recover-terminal.ts";

type JsonRecord = Record<string, unknown>;

export interface RecoverLaneRecord {
  readonly file: string;
  readonly key: string;
  readonly status: string;
  readonly runtime: string;
  readonly pane: string;
  readonly cwd: string;
  readonly session: string;
  readonly harness?: string;
}

export interface PrepareLaneContext {
  readonly runner: Runner;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly ompSessions?: OmpSessionDiscovery;
}

export type PrepareLaneResult =
  | { readonly kind: "skip"; readonly line: string }
  | { readonly kind: "failed"; readonly line: string; readonly reason: string }
  | {
    readonly kind: "ready";
    readonly paneId: string;
    readonly session: string;
    readonly goalFile: string;
    readonly startCommand: string;
    readonly harness?: "omp";
  };

const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonText(text: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function laneText(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function readLaneRecords(stateDir: string): RecoverLaneRecord[] {
  const dir = join(stateDir, "lanes");
  if (!existsSync(dir)) return [];
  const names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
  const records: RecoverLaneRecord[] = [];
  for (const name of names) {
    const file = join(dir, name);
    const fallbackKey = name.slice(0, -".json".length);
    const parsed = parseJsonText(readFileSync(file, "utf8"));
    if (!parsed) {
      records.push({
        file,
        key: fallbackKey,
        status: "invalid",
        runtime: "",
        pane: "",
        cwd: "",
        session: "",
      });
      continue;
    }
    const key = laneText(parsed.key, fallbackKey) || fallbackKey;
    const closedAt = parsed.closedAt;
    const status = typeof closedAt === "string" && closedAt.length > 0
      ? "closed"
      : parsed.status === undefined || parsed.status === null
        ? "working"
        : String(parsed.status);
    const sessionRef = isRecord(parsed.sessionRef) ? parsed.sessionRef : undefined;
    const runtimeRaw = sessionRef?.runtime;
    const runtime = runtimeRaw === undefined || runtimeRaw === null
      ? "herdr"
      : String(runtimeRaw);
    const refId = sessionRef?.id;
    const pane = typeof refId === "string"
      ? refId
      : refId === undefined || refId === null
        ? laneText(parsed.pane)
        : String(refId);
    records.push({
      file,
      key,
      status,
      runtime,
      pane: runtime === "hc" && !pane.startsWith("hc:") ? `hc:${pane}` : pane,
      cwd: laneText(parsed.cwd),
      session: laneText(parsed.session),
      harness: laneText(parsed.harness),
    });
  }
  return records;
}

function userMessageText(row: JsonRecord): string {
  const message = isRecord(row.message) ? row.message : undefined;
  if (row.type !== "message" || !message || message.role !== "user") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (isRecord(part) && typeof part.text === "string") parts.push(part.text);
    }
    return parts.join("\n");
  }
  return "";
}

function sessionCandidateId(filePath: string, cwd: string, key: string): string | null {
  if (!existsSync(filePath)) return null;
  const lines = readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
  const firstLine = lines[0];
  if (firstLine === undefined) return null;
  const header = parseJsonText(firstLine);
  if (!header) return null;
  let firstUserText = "";
  for (let index = 1; index < lines.length; index++) {
    const row = parseJsonText(lines[index] ?? "");
    if (!row || row.type !== "message" || !isRecord(row.message) || row.message.role !== "user") {
      continue;
    }
    firstUserText = userMessageText(row);
    break;
  }
  if (!firstUserText.includes(`You are the ${key} lane`)) return null;
  if (header.type !== "session" || header.cwd !== cwd || typeof header.id !== "string") return null;
  return header.id;
}

function discoverSessionCandidates(sessionDir: string, cwd: string, key: string): string[] {
  if (!existsSync(sessionDir)) return [];
  const names = readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl")).sort();
  const candidates: string[] = [];
  for (const name of names) {
    const id = sessionCandidateId(join(sessionDir, name), cwd, key);
    if (id !== null) candidates.push(id);
  }
  return candidates;
}

function findSessionFiles(sessionDir: string, session: string): string[] {
  if (!existsSync(sessionDir)) return [];
  const suffix = `_${session}.jsonl`;
  return readdirSync(sessionDir, { withFileTypes: true })
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && entry.name.endsWith(suffix))
    .map((entry) => join(sessionDir, entry.name))
    .sort();
}

function sessionHeaderMatches(filePath: string, cwd: string, session: string): boolean {
  if (!existsSync(filePath)) return false;
  const firstLine = readFileSync(filePath, "utf8").split(/\r?\n/, 1)[0] ?? "";
  const header = parseJsonText(firstLine);
  return header !== null &&
    header.type === "session" &&
    header.cwd === cwd &&
    header.id === session;
}

function failed(line: string, reason: string): PrepareLaneResult {
  return { kind: "failed", line, reason };
}

export interface OmpSessionDiscovery {
  readonly filesRead: number;
  find(record: Pick<RecoverLaneRecord, "key" | "session">): readonly string[];
}

/** Lazy, per-recovery index: at most 64 KiB per transcript, once, not per lane. */
export function createOmpSessionDiscovery(env: PrepareLaneContext["env"]): OmpSessionDiscovery {
  const bySession = new Map<string, string[]>();
  const byLane = new Map<string, string[]>();
  let indexed = false;
  let filesRead = 0;
  const add = (index: Map<string, string[]>, key: string, path: string) => {
    const paths = index.get(key);
    if (paths) paths.push(path);
    else index.set(key, [path]);
  };
  return {
    get filesRead() { return filesRead; },
    find(record: Pick<RecoverLaneRecord, "key" | "session">): readonly string[] {
      if (!indexed) {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        for (const { path } of collectJsonlFiles(ompSessionsRoot(env), 0)) {
          let prefix: string;
          try {
            prefix = readJsonlPrefix(path, buffer);
            filesRead++;
          } catch {
            // Concurrent rotation or unreadable files cannot establish an identity.
            continue;
          }
          const rows = prefix.replace(/\0+$/, "").split(/\r?\n/).map(parseJsonText);
          const header = rows.find(row => row?.type === "session");
          if (typeof header?.id !== "string" || typeof header.cwd !== "string") continue;
          add(bySession, header.id, path);
          const keys = new Set<string>();
          for (const row of rows) {
            if (!row) continue;
            for (const match of userMessageText(row).matchAll(/You are the (\S+) lane\b/g)) {
              keys.add(match[1]!);
            }
          }
          for (const key of keys) add(byLane, key, path);
        }
        indexed = true;
      }
      return (record.session ? bySession.get(record.session) : byLane.get(record.key)) ?? [];
    },
  };
}

async function prepareOmp(
  record: RecoverLaneRecord, ctx: PrepareLaneContext, files: readonly string[], replaceTerminal: boolean,
): Promise<PrepareLaneResult> {
  const fail = (reason: string) => failed(`FAILED key=${record.key} ${reason} workload=unverified`, reason);
  if (files.length !== 1) return fail(files.length ? "ambiguous-session" : "missing-session");
  const file = files[0]!;
  const bytes = readFileSync(file);
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end--;
  const content = bytes.subarray(0, end);
  if (!isUtf8(content)) return fail("corrupt-session");
  const rows: JsonRecord[] = [];
  for (const line of content.toString("utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = parseJsonText(line);
    if (!row) return fail("corrupt-session");
    rows.push(row);
  }
  const header = rows.find(row => row.type === "session");
  if (!header || typeof header.id !== "string" || !header.id ||
      typeof header.cwd !== "string" || !header.cwd.startsWith("/")) return fail("session-mismatch");
  // Restore the launch settings, not a later fallback/model switch.
  const model = rows.find(row => row.type === "model_change")?.model;
  const effort = rows.find(row => row.type === "thinking_level_change")?.thinkingLevel;
  if (typeof model !== "string" || typeof effort !== "string") return fail("missing-model-settings");
  try {
    if (!ompAdapter.parseModel(`omp:${model}:${effort}`)) return fail("invalid-model-settings");
  } catch {
    return fail("invalid-model-settings");
  }
  const bin = resolveLinuxBinary("omp", ctx.env, ctx.env.LANE_OMP_BIN);
  if (!bin) return fail("missing-omp");
  if (end !== bytes.length) {
    // Every repair retains its own evidence, including after subsequent reboots.
    let backup = `${file}.nul-bak`;
    for (;;) {
      try {
        copyFileSync(file, backup, constants.COPYFILE_EXCL);
        break;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
        backup = `${file}.nul-bak.${randomUUID()}`;
      }
    }
    truncateSync(file, end);
  }
  const session = header.id;
  const cwd = header.cwd;
  const paneId = replaceTerminal ? await replaceHcTerminal(record, ctx, session, cwd) : record.pane;
  if (paneId === null) return fail("registry-changed");
  const argv = [bin.path, "--restore", file, "--model", model, "--thinking", effort,
    "--cwd", cwd, "--approval-mode", "yolo"];
  return {
    kind: "ready", paneId, session, goalFile: "", harness: "omp",
    startCommand: `cd ${shellQuote(cwd)} && ${argv.map(shellQuote).join(" ")}`,
  };
}

export async function prepareLane(
  record: RecoverLaneRecord,
  ctx: PrepareLaneContext,
): Promise<PrepareLaneResult> {
  const { key } = record;
  if (!record.pane) return failed(`FAILED key=${key} missing-pane`, "missing-pane");
  let replaceTerminal = false;
  if (record.runtime === "hc") {
    const probe = await paneProbe(ctx.runner, record.pane, ctx.env);
    replaceTerminal = probe.status === "gone";
    if (!replaceTerminal) {
      // Existing terminals may hold a person or their shell draft. Recovery only owns a fresh terminal.
      return { kind: "skip", line: `SKIP key=${key} pane=${record.pane} occupied` };
    }
  } else {
    const proc = await ctx.runner(
      ["herdr", "pane", "process-info", "--pane", record.pane],
      { env: ctx.env, timeoutMs: 15_000 },
    );
    if (proc.code !== 0) return failed(`FAILED key=${key} missing-pane`, "missing-pane");
    const shellOnly = parseProcessShellOnly(proc.stdout);
    if (shellOnly === null || !shellOnly) {
      return { kind: "skip", line: `SKIP key=${key} pane=${record.pane} occupied` };
    }
  }

  const cwd = record.cwd;
  if (!record.harness || record.harness === "omp") {
    const candidates = (ctx.ompSessions ?? createOmpSessionDiscovery(ctx.env)).find(record);
    if (record.harness === "omp" || candidates.length > 0) {
      return prepareOmp(record, ctx, candidates, replaceTerminal);
    }
  }
  const sessionDir = omoSessionDirForCwd(cwd, ctx.env);
  let session = record.session;
  if (!session) {
    const candidates = discoverSessionCandidates(sessionDir, cwd, key);
    if (candidates.length > 1) {
      return failed(
        `FAILED key=${key} ambiguous-session candidates=${candidates.length} workload=unverified`,
        "ambiguous-session",
      );
    }
    session = candidates[0] ?? "";
  }
  if (!SESSION_UUID.test(session)) {
    return failed(`FAILED key=${key} missing-session`, "missing-session");
  }
  const files = findSessionFiles(sessionDir, session);
  const sessionFile = files[0];
  if (files.length !== 1 || sessionFile === undefined || !sessionHeaderMatches(sessionFile, cwd, session)) {
    return failed(
      `FAILED key=${key} session-mismatch session=${session} workload=unverified`,
      "session-mismatch",
    );
  }

  const home = homeDir(ctx.env);
  const nativeOmo = join(home, ".local", "bin", "omo");
  const omoBin = existsSync(nativeOmo) ? nativeOmo : join(home, ".bun", "bin", "omo");
  const startCommand = `cd ${shellQuote(cwd)} && ${shellQuote(omoBin)} --session ${shellQuote(session)}`;
  const goalFile = join(sessionDir, "extensions", "goal", `${session}.json`);
  const paneId = replaceTerminal ? await replaceHcTerminal(record, ctx, session) : record.pane;
  if (paneId === null) return failed(`FAILED key=${key} registry-changed`, "registry-changed");
  return {
    kind: "ready",
    paneId,
    session,
    goalFile,
    startCommand,
  };
}
