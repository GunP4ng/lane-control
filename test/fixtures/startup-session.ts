import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { omoSessionDirForCwd } from "../../src/adapters/omo.ts";
import type { HarnessName } from "../../src/types.ts";

/** Invented contents using the observed native header, model, thinking and message shapes. */
export function writeStartupSession(
  harness: Exclude<HarnessName, "agy">, home: string, cwd: string, model: string, effort: string,
  prompt: string, error?: string, sessionEnv: Readonly<Record<string, string | undefined>> = { HOME: home },
): string {
  const timestamp = new Date().toISOString();
  const path = harness === "omo" ? join(omoSessionDirForCwd(cwd, sessionEnv), "startup.jsonl") :
    join(home, `.${harness}`, harness === "omp" ? "agent/sessions" : "sessions", "startup.jsonl");
  const session = { type: "session", version: 3, id: "fixture-session", timestamp, cwd };
  const rows = harness === "codex" ? [
    { timestamp, type: "session_meta", payload: { id: "fixture-session", timestamp, cwd } },
    { timestamp, type: "event_msg", payload: { type: "user_message", message: prompt } },
    { timestamp, type: "turn_context", payload: { cwd, model, effort } },
    { timestamp, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Ready" }] } },
  ] : [
    ...(harness === "omp" ? [{ type: "title", v: 1, title: "Fixture", source: "auto", updatedAt: timestamp, pad: " ".repeat(108) }] : []),
    session,
    harness === "omo" ? { type: "model_change", timestamp, provider: model.split("/")[0], modelId: model.slice(model.indexOf("/") + 1) } :
      { type: "model_change", timestamp, model, resolvedModelIsFallback: false },
    { type: "thinking_level_change", timestamp, thinkingLevel: effort },
    { type: "message", timestamp, message: { role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() } },
    { type: "message", timestamp, message: { role: "assistant", provider: model.split("/")[0], model: model.slice(model.indexOf("/") + 1), content: [{ type: "text", text: "Ready" }], stopReason: error ? "error" : "stop", ...(error ? { errorMessage: error } : {}) }, thinkingLevel: effort },
  ];
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  return path;
}

if (import.meta.main && process.env.FIXTURE_NO_RECORD !== "1") {
  const [harness, cwd, model, rawEffort, prompt] = process.argv.slice(2);
  let effort = rawEffort?.replace(/^"|"$/g, "") || "medium";
  if (harness === "omo" && process.env.DORI_CONFIG) {
    const command = JSON.parse(readFileSync(process.env.DORI_CONFIG, "utf8")).agentCommand ?? [];
    const index = command.indexOf("--thinking");
    if (index >= 0) effort = command[index + 1] ?? effort;
  }
  writeStartupSession(harness as "omo" | "omp" | "codex", process.env.HOME!, cwd!, model!,
    process.env.FIXTURE_ACTUAL_EFFORT ?? effort, prompt!, undefined, process.env);
}
