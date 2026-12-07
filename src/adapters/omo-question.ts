import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { stripAnsi } from "../screen.ts";
import type { DeliveryContext } from "../types.ts";
import { omoSessionDirForCwd } from "./omo.ts";

interface QuestionOption {
  readonly label: string;
}

export interface OmoQuestion {
  readonly requestId: string;
  readonly logPath: string;
  readonly options: readonly QuestionOption[];
  readonly questionCount: number;
}

interface SessionRow {
  readonly type?: string;
  readonly customType?: string;
  readonly data?: {
    readonly requestId?: string;
    readonly state?: string;
    readonly status?: string;
    readonly waitingOn?: { readonly human?: readonly { readonly kind?: string }[] };
  };
  readonly message?: {
    readonly role?: string;
    readonly toolCallId?: string;
    readonly details?: { readonly accepted?: boolean; readonly status?: string };
    readonly isError?: boolean;
    readonly content?: unknown;
  };
}

function sessionRows(path: string): readonly SessionRow[] {
  return readFileSync(path, "utf8").split(/\r?\n/).flatMap((line) => {
    try {
      const row: unknown = JSON.parse(line);
      return row && typeof row === "object" ? [row as SessionRow] : [];
    } catch {
      // A concurrently appended final JSONL line may still be incomplete.
      return [];
    }
  });
}

export function readOmoQuestion(ctx: DeliveryContext): OmoQuestion | null | undefined {
  const dir = ctx.sessionPath ?? (ctx.pane?.cwd ? omoSessionDirForCwd(ctx.pane.cwd, ctx.env) : "");
  if (!dir || !existsSync(dir)) return undefined;
  const files = statSync(dir).isFile() ? [dir] : readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl") && (!ctx.pane?.agentSessionId || name.includes(ctx.pane.agentSessionId)))
    .map((name) => join(dir, name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  const logPath = files[0];
  if (!logPath) return undefined;
  const rows = sessionRows(logPath);
  const settled = new Set<string>();
  let lifecycle: SessionRow["data"];
  for (const row of rows) {
    if (row.customType === "session-lifecycle") lifecycle = row.data;
    if (row.customType === "ask-user:settlement" && row.data?.requestId) settled.add(row.data.requestId);
    const message = row.message;
    if (message?.role === "toolResult" && message.toolCallId &&
      !(message.details?.accepted && message.details.status === "pending")) settled.add(message.toolCallId);
  }
  // The latest lifecycle observation can disprove an old, unresolved tool call.
  if (lifecycle && !lifecycle.waitingOn?.human?.some((wait) => wait.kind === "question")) return null;
  for (const row of [...rows].reverse()) {
    if (row.message?.role !== "assistant" || !Array.isArray(row.message.content)) continue;
    for (const block of [...row.message.content].reverse()) {
      if (block?.type !== "toolCall" || !["request_user_input", "ask_user_question"].includes(block.name) ||
        typeof block.id !== "string" || settled.has(block.id)) continue;
      const questions = block.arguments?.questions;
      if (!Array.isArray(questions) || !questions.length) continue;
      return {
        requestId: block.id,
        logPath,
        options: questions[0].options ?? [],
        questionCount: questions.length,
      };
    }
  }
  return null;
}

export function hasOmoQuestion(screen: string): boolean {
  const text = stripAnsi(screen);
  const footer = text.split(/\r?\n/).slice(-6).join("\n");
  return /\bwaiting_human\b[^\n]*\bquestion\b/.test(footer) ||
    /(?:^|\n)\s*Ask user\s*·/.test(text) ||
    /(?:^|\n)\s*\??\s*Question pending\b/.test(text);
}

export function omoQuestionAnswered(question: OmoQuestion): boolean {
  return sessionRows(question.logPath).some((row) => {
    const status = row.customType === "ask-user:settlement" && row.data?.requestId === question.requestId
      ? row.data.status
      : row.message?.role === "toolResult" && row.message.toolCallId === question.requestId && !row.message.isError
        ? row.message.details?.status : undefined;
    return status === "answered" || status === "comment-submitted";
  });
}
