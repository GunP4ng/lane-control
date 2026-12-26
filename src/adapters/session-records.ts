import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { PaneInfo } from "../types.ts";
import { collectJsonlFiles } from "./session-files.ts";

export interface TranscriptEvent {
  readonly kind: "user" | "answer" | "model" | "effort" | "error";
  readonly offset: number;
  readonly at: number;
  readonly text?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly unsupportedEffort?: boolean;
}
export interface Transcript {
  readonly path: string;
  readonly identity: string;
  readonly bytes: number;
  readonly events: readonly TranscriptEvent[];
}
export type SessionReader = (snapshot?: ReadonlyMap<string, Transcript>) => readonly Transcript[];

interface SessionRow {
  type?: string;
  timestamp?: string;
  cwd?: string;
  id?: string;
  session_id?: string;
  provider?: string;
  modelId?: string;
  model?: string;
  thinkingLevel?: string;
  thinkingSelection?: { clampReason?: string };
  message?: {
    role?: string; content?: unknown; timestamp?: number; provider?: string; model?: string;
    stopReason?: string; errorMessage?: string;
  };
  payload?: {
    type?: string; cwd?: string; id?: string; session_id?: string; model?: string;
    effort?: string; message?: string; role?: string; content?: unknown;
  };
}
function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(p => p && typeof p.text === "string").map(p => p.text).join("\n");
}

/** Retain only evidence, never assistant bodies or provider payloads. Read appended bytes once per observation. */
export function createSessionReader(
  root: string,
  format: "omo" | "omp" | "codex",
  pane: PaneInfo,
  sinceMs = 0,
): SessionReader {
  type State = { identity: string; bytes: number; mtime: number; pending: Buffer; cwd?: string; id?: string; excluded?: boolean; events: TranscriptEvent[] };
  const states = new Map<string, State>();
  const buffer = Buffer.allocUnsafe(64 * 1024);
  return (snapshot) => {
    const results: Transcript[] = [];
    // Filesystem mtimes can lag Date.now() or have coarse resolution. User-row timestamps prove freshness.
    // Command verification freezes its file set before submission; never discover new child sessions afterward.
    const files = snapshot ? [...snapshot.values()] : collectJsonlFiles(root, Math.max(0, sinceMs - 2000));
    const present = snapshot ?? new Set(files.map(f => f.path));
    for (const path of states.keys()) if (!present.has(path)) states.delete(path);
    for (const file of files) {
      if (basename(file.path) === "changes.jsonl") continue;
      try {
        const st = statSync(file.path);
        const identity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
        if (snapshot && snapshot.get(file.path)?.identity !== identity) continue;
        let state = states.get(file.path);
        if (!state || state.identity !== identity || st.size < state.bytes ||
          (st.size === state.bytes && st.mtimeMs !== state.mtime)) {
          state = { identity, bytes: 0, mtime: st.mtimeMs, pending: Buffer.alloc(0), events: [] };
          states.set(file.path, state);
        }
        if (state.excluded) state.bytes = st.size;
        if (state.bytes < st.size) {
          const fd = openSync(file.path, "r");
          try {
            while (state.bytes < st.size) {
              const count = readSync(fd, buffer, 0, Math.min(buffer.length, st.size - state.bytes), state.bytes);
              if (!count) break;
              const base = state.bytes - state.pending.length;
              const data: Buffer = state.pending.length ? Buffer.concat([state.pending, buffer.subarray(0, count)]) : buffer.subarray(0, count);
              let start = 0;
              for (;;) {
                const end = data.indexOf(10, start);
                if (end < 0) break;
                try {
                  const row: SessionRow = JSON.parse(data.subarray(start, end).toString("utf8"));
                  const meta = format === "codex" && row.type === "session_meta" ? row.payload : format !== "codex" && row.type === "session" ? row : undefined;
                  if (meta) {
                    state.cwd = meta.cwd; state.id = meta.id ?? meta.session_id;
                    if (state.cwd !== pane.cwd || (pane.agentSessionId && state.id !== pane.agentSessionId)) {
                      state.excluded = true;
                      state.events.length = 0;
                      break;
                    }
                  }
                  // Once metadata excludes a file, do not retain any of its message evidence.
                  if (state.cwd === pane.cwd && (!pane.agentSessionId || state.id === pane.agentSessionId)) {
                    const at = typeof row.message?.timestamp === "number" ? row.message.timestamp : Date.parse(row.timestamp ?? "");
                    const common = { offset: base + start, at };
                    const p = row.payload;
                    if (format === "codex") {
                      if (row.type === "event_msg" && p?.type === "user_message") state.events.push({ ...common, kind: "user", text: p.message });
                      else if (row.type === "response_item" && p?.type === "message" && p.role === "user") state.events.push({ ...common, kind: "user", text: textContent(p.content) });
                      else if (row.type === "turn_context") {
                        state.events.push({ ...common, kind: "model", model: p?.model });
                        if (typeof p?.effort === "string") state.events.push({ ...common, kind: "effort", effort: p.effort });
                      } else if (row.type === "event_msg" && p?.type === "error") state.events.push({ ...common, kind: "error", text: p.message });
                      else if ((row.type === "response_item" && (p?.type === "reasoning" || (p?.type === "message" && p.role === "assistant"))) ||
                        (row.type === "event_msg" && ["agent_message", "agent_reasoning"].includes(p?.type ?? ""))) state.events.push({ ...common, kind: "answer" });
                    } else {
                      if (row.type === "model_change") {
                        const model = format === "omp" ? row.model : typeof row.provider === "string" && typeof row.modelId === "string" ? `${row.provider}/${row.modelId}` : undefined;
                        state.events.push({ ...common, kind: "model", model });
                      } else if (row.type === "thinking_level_change") {
                        state.events.push({ ...common, kind: "effort", effort: row.thinkingLevel,
                          unsupportedEffort: row.thinkingSelection?.clampReason === "model-not-reasoning" });
                      } else if (row.type === "message") {
                        const message = row.message;
                        if (message?.role === "user") state.events.push({ ...common, kind: "user", text: textContent(message.content) });
                        if (message?.role === "assistant") {
                          const model = typeof message.provider === "string" && typeof message.model === "string" ? `${message.provider}/${message.model}` : undefined;
                          if (message.stopReason === "error" || message.errorMessage) state.events.push({ ...common, kind: "error", text: message.errorMessage });
                          else state.events.push({ ...common, kind: "answer", model, effort: row.thinkingLevel });
                        }
                      }
                    }
                  }
                } catch (error) {
                  if (!(error instanceof SyntaxError) && !(error instanceof TypeError)) throw error;
                  // A malformed row is not evidence. An unterminated row is retained below, not parsed.
                }
                start = end + 1;
              }
              if (state.excluded) {
                state.pending = Buffer.alloc(0);
                state.bytes = st.size;
                break;
              }
              state.pending = Buffer.from(data.subarray(start));
              state.bytes += count;
            }
            state.mtime = st.mtimeMs;
          } finally { closeSync(fd); }
        }
        if (state.cwd === pane.cwd && (!pane.agentSessionId || state.id === pane.agentSessionId)) {
          results.push({ path: file.path, identity: state.identity, bytes: state.bytes, events: state.events });
        }
      } catch {
        // Rotated or unreadable files cannot establish a fact.
      }
    }
    return results;
  };
}
