import type { HarnessName } from "../../src/types.ts";

/** Native record shapes with invented values; no real session contents. */
export function sessionPrefix(harness: Exclude<HarnessName, "agy">, cwd: string, id = "fixture-session"): string {
  const timestamp = "2026-01-01T00:00:00.000Z";
  const session = { type: "session", version: 3, id, timestamp, cwd };
  const rows = harness === "omp" ? [
    { type: "title", v: 1, title: "Fixture", source: "auto", updatedAt: timestamp, pad: " ".repeat(108) },
    { ...session, title: "Fixture", titleSource: "auto" },
  ] : harness === "codex" ? [
    { timestamp, ordinal: 0, type: "session_meta", payload: { id, session_id: id, timestamp, cwd, cli_version: "0.1.0" } },
    { timestamp, ordinal: 1, type: "event_msg", payload: { type: "task_started", turn_id: "fixture-turn" } },
  ] : [
    { ...session, engineVersion: "0.1.0" },
    { type: "model_change", id: "fixture-model", parentId: null, timestamp, provider: "fixture", modelId: "model" },
  ];
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}
