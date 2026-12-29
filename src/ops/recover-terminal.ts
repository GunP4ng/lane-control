import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { terminalClose, terminalCreate } from "../runtime.ts";
import type { PrepareLaneContext, RecoverLaneRecord } from "./recover-session.ts";

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readCurrent(record: RecoverLaneRecord): JsonRecord | null {
  const current: unknown = JSON.parse(readFileSync(record.file, "utf8"));
  if (!isRecord(current) || !isRecord(current.sessionRef)) return null;
  const ref = current.sessionRef;
  const id = typeof ref.id === "string" ? ref.id.replace(/^hc:/, "") : "";
  if (ref.runtime !== "hc" || `hc:${id}` !== record.pane ||
      current.closedAt || (current.status ?? "working") !== "working" ||
      current.cwd !== record.cwd || (current.session ?? "") !== record.session ||
      (current.harness ?? "") !== (record.harness ?? "")) return null;
  return current;
}

export async function replaceHcTerminal(
  record: RecoverLaneRecord,
  ctx: PrepareLaneContext,
  session: string,
  cwd = record.cwd,
): Promise<string | null> {
  const before = readCurrent(record);
  if (!before || !isRecord(before.sessionRef)) return null;
  const workspace = typeof before.sessionRef.group === "string" ? before.sessionRef.group : "";
  const terminal = await terminalCreate(ctx.runner, {
    runtime: "hc", workspace, cwd, label: record.key,
  }, ctx.env);

  let retargeted = false;
  try {
    // Official Registry.write uses temp + rename but has no update/lock. Read again after create;
    // keep read/merge/rename synchronous so no local async writer can interleave this mutation.
    const current = readCurrent(record);
    if (!current || !isRecord(current.sessionRef)) return null;
    const id = terminal.paneId.replace(/^hc:/, "");
    const next = {
      ...current,
      session,
      pane: id,
      sessionRef: { ...current.sessionRef, runtime: "hc", id },
    };
    const temp = `${record.file}.recover-${process.pid}.tmp`;
    try {
      writeFileSync(temp, `${JSON.stringify(next, null, 1)}\n`, { encoding: "utf8", mode: 0o600 });
      renameSync(temp, record.file);
    } finally {
      rmSync(temp, { force: true });
    }
    retargeted = true;
    return terminal.paneId;
  } finally {
    if (!retargeted) await terminalClose(ctx.runner, terminal.paneId, ctx.env);
  }
}
