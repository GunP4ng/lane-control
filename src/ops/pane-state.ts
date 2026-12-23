import { resolveOmpAgentStatus } from "../adapters/omp.ts";
import { paneGet as herdrPaneGet, paneRead as herdrPaneRead, isHcPane } from "../runtime.ts";
import type { Runner } from "../types.ts";

export type PaneState = "missing" | "shell" | "working" | "idle" | "blocked" | "done" | "unknown";

type JsonRecord = Record<string, unknown>;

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

export function parseProcessShellOnly(stdout: string): boolean | null {
  const root = parseJsonText(stdout);
  if (!root || !isRecord(root.result) || !isRecord(root.result.process_info)) return null;
  const info = root.result.process_info;
  const shellPid = info.shell_pid;
  const groupId = info.foreground_process_group_id;
  const processes = info.foreground_processes;
  if (typeof shellPid !== "number" || typeof groupId !== "number" || !Array.isArray(processes)) {
    return null;
  }
  return groupId === shellPid &&
    processes.every((entry: unknown) => isRecord(entry) && entry.pid === shellPid);
}

export async function inspectPaneState(
  runner: Runner,
  paneId: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<PaneState> {
  if (!paneId) return "missing";
  if (isHcPane(paneId)) {
    try {
      const pane = await herdrPaneGet(runner, paneId, env);
      if (!pane) return "missing";
      switch (pane.agentStatus) {
        case "shell": case "working": case "idle": case "blocked": case "done":
          return pane.agentStatus;
        default: return "unknown";
      }
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return "unknown";
    }
  }
  let proc;
  try {
    proc = await runner(["herdr", "pane", "process-info", "--pane", paneId], {
      env,
      timeoutMs: 15_000,
    });
  } catch {
    return "missing";
  }
  if (proc.code !== 0) return "missing";
  const shellOnly = parseProcessShellOnly(proc.stdout);
  if (shellOnly === null) return "unknown";
  if (shellOnly) return "shell";
  let pane;
  try {
    pane = await herdrPaneGet(runner, paneId, env);
  } catch {
    return "unknown";
  }
  if (!pane) return "unknown";
  const status = pane.agentStatus;
  if (status === "working" || status === "idle" || status === "blocked" || status === "done") {
    if (pane.agent === "omp" && status === "idle") {
      let screen = "";
      try {
        screen = await herdrPaneRead(runner, paneId, env);
      } catch {
        screen = "";
      }
      if (resolveOmpAgentStatus(pane.agent, status, screen) === "working") return "working";
    }
    return status;
  }
  return "unknown";
}

export function paneMismatch(doriStatus: string, paneState: PaneState): boolean {
  if (doriStatus === "working") {
    return paneState === "missing" || paneState === "shell" || paneState === "unknown";
  }
  if (doriStatus === "paused") {
    return paneState === "missing" || paneState === "shell" || paneState === "unknown" || paneState === "working";
  }
  if (doriStatus === "closed") return paneState === "working";
  return paneState === "working";
}
