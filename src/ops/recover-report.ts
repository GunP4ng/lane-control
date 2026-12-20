import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "../config.ts";
import { herdrPaneGet } from "../exec.ts";
import type { Runner } from "../types.ts";

export function readLeadPane(env: Readonly<Record<string, string | undefined>>): string {
  const configPath = env.DORI_CONFIG?.trim() || join(homeDir(env), ".dori", "config.json");
  if (!existsSync(configPath)) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return "";
    throw error;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !("leadPane" in parsed)) {
    return "";
  }
  return typeof parsed.leadPane === "string" ? parsed.leadPane : "";
}

export async function reportToDori(input: {
  readonly runner: Runner;
  readonly doriCli: string;
  readonly stateDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly key: string;
  readonly kind: "milestone" | "blocker";
  readonly text: string;
}): Promise<string | null> {
  const res = await input.runner(
    ["bun", input.doriCli, "report", input.key, "--kind", input.kind, "--text", input.text],
    { env: { ...input.env, DORI_STATE_DIR: input.stateDir }, timeoutMs: 60_000 },
  );
  if (res.code !== 0) return null;
  return res.stdout.trimEnd();
}

export async function notifyLead(input: {
  readonly runner: Runner;
  readonly leadPane: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly reportText: string;
  readonly emit: (line: string) => void;
}): Promise<void> {
  if (!input.leadPane) {
    input.emit("LEAD_UNCONFIGURED report-persisted");
    return;
  }
  const info = await herdrPaneGet(input.runner, input.leadPane, input.env);
  const status = info?.agentStatus ?? "";
  const ready = info !== null &&
    info.agent !== null &&
    info.agent !== undefined &&
    (status === "idle" || status === "working" || status === "done");
  if (!ready) {
    input.emit(`LEAD_NOT_READY pane=${input.leadPane}`);
    return;
  }
  const res = await input.runner(
    ["herdr", "agent", "prompt", input.leadPane, input.reportText],
    { env: input.env, timeoutMs: 30_000 },
  );
  if (res.code !== 0) input.emit(`LEAD_NOTIFY_FAILED pane=${input.leadPane}`);
}
