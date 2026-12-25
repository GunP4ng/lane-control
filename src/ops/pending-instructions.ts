import { resolve } from "node:path";
import { getAdapter } from "../adapters/index.ts";
import type { HarnessName, PaneInfo } from "../types.ts";
import {
  appendInstructionReport,
  findLaneKeyForPane,
  lockPendingInstructions,
  lockPendingInstructionsAsync,
  readLaneSummary,
  readPendingInstructions,
  writePendingInstructions,
  type LaneSummary,
  type PendingInstructionRecord,
} from "./pending-store.ts";

export type {
  InstructionReportKind,
  PendingInstructionRecord,
  PendingStatus,
} from "./pending-store.ts";

export interface PendingReconcileSummary {
  readonly total: number;
  readonly pending: number;
  readonly delivered: number;
  readonly lost: number;
  readonly late: number;
}

export interface PendingReconcileOptions {
  /** Report a still-pending instruction once when it has waited this long; omitted, nothing is reported late. */
  readonly lateAfterMs?: number;
  readonly now?: number;
}

export function recordQueuedInstruction(input: {
  readonly pane: PaneInfo;
  readonly paneId: string;
  readonly marker: string;
  readonly queuedAt: string;
  readonly instructionFile?: string | null;
  readonly harness: HarnessName;
  readonly env: Readonly<Record<string, string | undefined>>;
}): PendingInstructionRecord | null {
  const key = findLaneKeyForPane(input.paneId, input.env);
  if (!key) return null;
  const unlock = lockPendingInstructions(key, input.env);
  try {
    return recordLocked(key, input);
  } finally {
    unlock();
  }
}

function recordLocked(key: string, input: Parameters<typeof recordQueuedInstruction>[0]): PendingInstructionRecord {
  const records = readPendingInstructions(key, input.env);
  const existing = records.find((record) => record.marker === input.marker);
  if (existing) return existing;
  const record: PendingInstructionRecord = {
    marker: input.marker,
    queuedAt: input.queuedAt,
    instructionFile: input.instructionFile ? resolve(input.instructionFile) : null,
    pane: input.pane.paneId || input.paneId,
    cwd: input.pane.cwd ?? null,
    agentSessionId: input.pane.agentSessionId ?? null,
    harness: input.harness,
    status: "pending",
  };
  writePendingInstructions(key, input.env, [...records, record]);
  return record;
}

export function markInstructionDelivered(input: {
  readonly paneId: string;
  readonly marker: string;
  readonly logPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): boolean {
  const key = findLaneKeyForPane(input.paneId, input.env);
  if (!key) return false;
  const unlock = lockPendingInstructions(key, input.env);
  try {
    return markLocked(key, input);
  } finally {
    unlock();
  }
}

function markLocked(key: string, input: Parameters<typeof markInstructionDelivered>[0]): boolean {
  const records = readPendingInstructions(key, input.env);
  const index = records.findIndex((record) => record.marker === input.marker && record.status === "pending");
  if (index < 0) return false;
  const record = records[index];
  if (!record) return false;
  const deliveredAt = new Date().toISOString();
  const updated: PendingInstructionRecord[] = [...records];
  updated[index] = { ...record, status: "delivered", deliveredAt, deliveredLog: input.logPath };
  writePendingInstructions(key, input.env, updated);
  appendInstructionReport(
    key,
    "instruction_delivered",
    `instruction ${record.marker} delivered after queue acceptance (file ${record.instructionFile ?? "inline text"}; session ${input.logPath})`,
    input.env,
  );
  return true;
}

async function deliveryLogFor(
  record: PendingInstructionRecord,
  lane: LaneSummary | null,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const adapter = getAdapter(record.harness);
  const cwd = record.cwd ?? lane?.cwd;
  const pane: PaneInfo = {
    paneId: record.pane ?? lane?.pane ?? "",
    agent: adapter.herdrAgents[0] ?? null,
    agentSessionId: record.agentSessionId,
    ...(cwd ? { cwd } : {}),
  };
  const verdict = await adapter.verifyDelivery({
    pane,
    marker: record.marker,
    screenText: "",
    sinceMs: 0,
    env,
  });
  return verdict.logPath;
}

function isDoneOrClosed(lane: LaneSummary | null): boolean {
  if (!lane) return false;
  return lane.closed || lane.status === "done-claimed" || lane.status === "verified-done";
}

export async function reconcilePendingInstructions(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
  opts: PendingReconcileOptions = {},
): Promise<PendingReconcileSummary> {
  if (readPendingInstructions(key, env).length === 0) return { total: 0, pending: 0, delivered: 0, lost: 0, late: 0 };
  const unlock = await lockPendingInstructionsAsync(key, env);
  try {
    return await reconcileLocked(key, env, opts);
  } finally {
    unlock();
  }
}

async function reconcileLocked(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
  opts: PendingReconcileOptions,
): Promise<PendingReconcileSummary> {
  const records = readPendingInstructions(key, env);
  const lane = readLaneSummary(key, env);
  let changed = false;
  let delivered = 0;
  let lost = 0;
  let late = 0;
  const updated: PendingInstructionRecord[] = [];
  for (const record of records) {
    if (record.status !== "pending") {
      updated.push(record);
      continue;
    }
    const logPath = await deliveryLogFor(record, lane, env);
    const now = new Date().toISOString();
    if (logPath) {
      updated.push({ ...record, status: "delivered", deliveredAt: now, deliveredLog: logPath });
      appendInstructionReport(
        key,
        "instruction_delivered",
        `instruction ${record.marker} delivered after queue acceptance (file ${record.instructionFile ?? "inline text"}; session ${logPath})`,
        env,
      );
      changed = true;
      delivered++;
      continue;
    }
    if (isDoneOrClosed(lane) && record.lostReportedAt === undefined) {
      updated.push({ ...record, lostReportedAt: now });
      const state = lane?.closed ? "closed" : lane?.status ?? "done";
      appendInstructionReport(
        key,
        "instruction_lost_on_done",
        `instruction ${record.marker} still undelivered on ${key} (${state}; queued ${record.queuedAt}; file ${record.instructionFile ?? "inline text"}); dori watch auto-close is outside lane-control`,
        env,
      );
      changed = true;
      lost++;
      continue;
    }
    const waitedMs = (opts.now ?? Date.now()) - Date.parse(record.queuedAt);
    if (opts.lateAfterMs !== undefined && waitedMs >= opts.lateAfterMs && record.lateReportedAt === undefined) {
      updated.push({ ...record, lateReportedAt: now });
      appendInstructionReport(
        key,
        "instruction_late",
        `instruction ${record.marker} not in the session log ${Math.round(waitedMs / 60_000)} min after queue acceptance on ${key} (queued ${record.queuedAt}; file ${record.instructionFile ?? "inline text"}); not resent`,
        env,
      );
      changed = true;
      late++;
      continue;
    }
    updated.push(record);
  }
  if (changed) writePendingInstructions(key, env, updated);
  return {
    total: updated.length,
    pending: updated.filter((record) => record.status === "pending").length,
    delivered,
    lost,
    late,
  };
}
