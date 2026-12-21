import { readFileSync } from "node:fs";

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface WorkflowReceiptContext {
  readonly logPath: string;
  readonly marker: string;
  readonly sinceMs: number;
  readonly sessionId?: string | null;
}

/** Read only native tool receipts, never assistant text or eval's printed JSON. */
export function readOmoWorkflowReceipt(ctx: WorkflowReceiptContext): string | null {
  if (ctx.sessionId && !ctx.logPath.endsWith(`_${ctx.sessionId}.jsonl`)) return null;
  let delivered = false;
  for (const line of readFileSync(ctx.logPath, "utf8").split(/\r?\n/)) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch (error) {
      if (error instanceof SyntaxError) continue; // The writer may be appending a final line.
      throw error;
    }
    if (!record(row) || row.type !== "message" || !record(row.message)) continue;
    const time = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (!Number.isFinite(time) || time < ctx.sinceMs) continue;
    const message = row.message;
    if (message.role === "user") {
      const text = typeof message.content === "string" ? message.content :
        Array.isArray(message.content) ? message.content.flatMap((part: unknown) =>
          record(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n") : "";
      if (text.includes(ctx.marker)) delivered = true;
      continue;
    }
    if (!delivered || message.role !== "toolResult" || message.isError || !record(message.details)) continue;
    const details = message.details;
    if (message.toolName === "workflow" && details.kind === "started" && details.reused === false &&
      typeof details.run_id === "string" && /^dag_[0-9a-f-]+$/.test(details.run_id)) return details.run_id;
    if (message.toolName !== "eval" || !Array.isArray(details.toolCalls)) continue;
    for (const call of details.toolCalls) {
      if (!record(call) || call.name !== "workflow" || call.ok !== true ||
        !record(call.args) || call.args.action !== "start" || typeof call.resultPreview !== "string") continue;
      // resultPreview is emitted by eval's native tool recorder, not by cell print/display.
      const match = /^Started dag run (dag_[0-9a-f-]+) \(\d+ nodes\)\.$/.exec(call.resultPreview);
      if (match?.[1]) return match[1];
    }
  }
  return null;
}
