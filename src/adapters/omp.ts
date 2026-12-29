import { readFileSync } from "node:fs";
import { collectJsonlFiles, createSessionProgressReader } from "./session-files.ts";
import { join } from "node:path";
import { defaultLanePrompt, homeDir, resolveLinuxBinary } from "../config.ts";
import { parsePromptScreen, stripAnsi } from "../screen.ts";
import { createSessionReader } from "./session-records.ts";
import { waitForStartup } from "./startup.ts";
import {
  type DeliveryContext,
  type DeliveryResult,
  type HarnessAdapter,
  type LaunchBuildContext,
  type LaunchPlan,
  ModelSpecError,
  type ParsedModel,
  type ReadyContext,
  type ReadyResult,
} from "../types.ts";

const OMP_EFFORTS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "persistent",
  "auto",
]);

const OMP_SPEC_HELP = "LAUNCH_REFUSED expected omp:<provider>/<model>[:<effort>]";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function ompSessionsRoot(env: Readonly<Record<string, string | undefined>>): string {
  const configDir = env.PI_CONFIG_DIR?.trim() || ".omp";
  const profile = (env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE)?.trim();
  if (profile) return join(homeDir(env), configDir, "profiles", profile, "agent", "sessions");
  const agentDir = env.PI_CODING_AGENT_DIR?.trim();
  return join(agentDir || join(homeDir(env), configDir, "agent"), "sessions");
}

const sessionProgress = createSessionProgressReader("omp");

function extractOmpUserText(row: Record<string, unknown>): string {
  if (row.type !== "message") return "";
  const message = row.message;
  if (!isRecord(message) || message.role !== "user") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && typeof part.text === "string") parts.push(part.text);
  }
  return parts.join("\n");
}

function matchesOmpContext(
  lines: readonly string[],
  expectedCwd?: string,
  expectedSessionId?: string | null,
): boolean {
  if (!expectedCwd && !expectedSessionId) return true;
  let cwdMatched = !expectedCwd;
  let sessionMatched = !expectedSessionId;
  let sawCwd = false;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || row.type !== "session") continue;
    if (expectedCwd && typeof row.cwd === "string") {
      sawCwd = true;
      if (row.cwd === expectedCwd) cwdMatched = true;
    }
    if (
      expectedSessionId &&
      (row.id === expectedSessionId || row.session_id === expectedSessionId)
    ) {
      sessionMatched = true;
    }
  }
  if (expectedCwd && sawCwd && !cwdMatched) return false;
  return cwdMatched && sessionMatched;
}

function findOmpSessionMatch(
  root: string,
  marker: string,
  sinceMs: number,
  expectedCwd?: string,
  expectedSessionId?: string | null,
): string | null {
  for (const { path: filePath } of collectJsonlFiles(root, sinceMs)) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    if (!raw.includes(marker)) continue;
    const lines = raw.split(/\r?\n/);
    if (!matchesOmpContext(lines, expectedCwd, expectedSessionId)) continue;
    for (const line of lines) {
      if (!line.includes(marker)) continue;
      let row: unknown;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (isRecord(row) && extractOmpUserText(row).includes(marker)) return filePath;
    }
  }
  return null;
}

const OMP_WORKING_STATUS_LINE =
  /^[ \t]*[\u2800-\u28FF][ \t]+\d+(?:\.\d+)?(?:ms|s|m|h|d)(?:[ \t]*\d+(?:\.\d+)?(?:ms|s|m|h|d))*[ \t]*(?:>|·)/m;

export function resolveOmpAgentStatus(agent: string, status: string, rawScreen: string): string {
  return agent === "omp" && status === "idle" && OMP_WORKING_STATUS_LINE.test(stripAnsi(rawScreen))
    ? "working"
    : status;
}

function detectOmpFatalScreen(rawScreen: string): string | null {
  const clean = stripAnsi(rawScreen);
  if (/Setup step \d+ of \d+|exit setup/i.test(clean)) {
    return "omp first-run setup is not complete";
  }
  if (
    /No models available\. (?:Set API keys|Use --model)|Sign in with \/login|Add an API key in config to sign in|No API key (?:found for|for|available)|Set [A-Z0-9_]+ to sign in/i.test(
      clean,
    )
  ) {
    return "omp is not signed in to a model provider";
  }
  return null;
}

export const ompAdapter: HarnessAdapter = {
  name: "omp",
  launchMode: "herdr-adopt",
  herdrAgents: ["omp"],
  sessionProgressMs(cwd, env) {
    return sessionProgress(ompSessionsRoot(env), cwd);
  },

  parseModel(raw: string): ParsedModel | null {
    if (!raw.startsWith("omp:")) return null;
    const spec = raw.slice("omp:".length);
    const firstColon = spec.indexOf(":");
    const lastColon = spec.lastIndexOf(":");
    if (!spec || (firstColon >= 0 && firstColon !== lastColon)) {
      throw new ModelSpecError(OMP_SPEC_HELP);
    }
    let model = spec;
    let effort: string | undefined;
    if (firstColon >= 0) {
      model = spec.slice(0, firstColon);
      effort = spec.slice(firstColon + 1);
      if (!effort) throw new ModelSpecError(OMP_SPEC_HELP);
      if (!OMP_EFFORTS.has(effort)) {
        throw new ModelSpecError(
          "LAUNCH_REFUSED invalid omp effort (off|minimal|low|medium|high|xhigh|max|persistent|auto)",
        );
      }
    }
    const segments = model.split("/");
    if (segments.length < 2 || segments.some((part) => part.length === 0) || /\s/.test(model)) {
      throw new ModelSpecError(OMP_SPEC_HELP);
    }
    return { harness: "omp", model, ...(effort ? { effort } : {}), raw };
  },

  async buildLaunch(ctx: LaunchBuildContext): Promise<LaunchPlan> {
    const resolved = resolveLinuxBinary("omp", ctx.env, ctx.env.LANE_OMP_BIN);
    if (!resolved) {
      throw new Error(
        "Linux omp CLI not found (Windows /mnt/<drive>/... binaries are refused). Install oh-my-pi inside WSL (omp update) or set LANE_OMP_BIN.",
      );
    }
    const argv = [
      resolved.path,
      "--model",
      ctx.spec.model,
      ...(ctx.spec.effort ? ["--thinking", ctx.spec.effort] : []),
      "--cwd",
      ctx.cwd,
      "--approval-mode",
      "yolo",
      defaultLanePrompt(ctx.key, ctx.briefPath),
    ];
    return { mode: "herdr-adopt", argv, prependPath: [resolved.binDir] };
  },

  sessionReader(pane, env, sinceMs) {
    return createSessionReader(ompSessionsRoot(env), "omp", pane, sinceMs);
  },

  async waitReady(ctx: ReadyContext): Promise<ReadyResult> {
    return waitForStartup(ctx, this.sessionReader!({ paneId: ctx.paneId, cwd: ctx.cwd }, ctx.env, ctx.sinceMs));
  },

  async verifyDelivery(ctx: DeliveryContext): Promise<DeliveryResult> {
    const root = ctx.sessionPath ?? ompSessionsRoot(ctx.env);
    const expectedCwd = ctx.sessionPath ? undefined : ctx.pane?.cwd;
    const expectedSessionId = ctx.sessionPath ? undefined : ctx.pane?.agentSessionId;
    const logPath = findOmpSessionMatch(
      root,
      ctx.marker,
      ctx.sinceMs,
      expectedCwd,
      expectedSessionId,
    );

    const fatal = detectOmpFatalScreen(ctx.screenText);
    if (fatal) {
      return { ok: false, logPath, typed: null, reason: fatal };
    }

    const parsed = parsePromptScreen(ctx.screenText, {
      prefixes: ["╰─", "╰"],
      placeholders: [/^[─━╭╮╰╯│]+$/, /^Ask anything/i, /^Type a message/i],
    });
    const status = parsed.status;
    // While subagents run, omp right-aligns "←← to see N running agents" on the bottom border line.
    const typed = parsed.typed === null ? null : parsed.typed.replace(/\s*←+\s*to see \d+ running agents?\s*$/i, "").trim();
    const blocked = ctx.pane?.agentStatus === "blocked";
    const paused = status.toLowerCase().includes("goal paused");

    if (logPath && typed === "" && !paused && !blocked) {
      return { ok: true, logPath, typed, reason: null };
    }
    if (!logPath && typed) {
      return {
        ok: false,
        logPath: null,
        typed,
        reason: `text is still in the input box, Enter was not accepted: ${typed.slice(0, 60)}`,
      };
    }
    if (!logPath) {
      return {
        ok: false,
        logPath: null,
        typed,
        reason: "no user message with the marker in omp sessions (~/.omp/agent/sessions)",
      };
    }
    if (blocked) {
      return { ok: false, logPath, typed, reason: "received, but omp pane is blocked on a prompt" };
    }
    if (paused) {
      return { ok: false, logPath, typed, reason: "received, but the screen says Goal paused" };
    }
    if (typed === null) {
      return { ok: false, logPath, typed, reason: "received, but no input line is visible on the screen" };
    }
    return {
      ok: false,
      logPath,
      typed,
      reason: `received, but the input box still holds text: ${typed.slice(0, 60)}`,
    };
  },
};
