import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { defaultLanePrompt, homeDir, resolveLinuxBinary } from "../config.ts";
import { herdrPaneGet, herdrPaneRead, herdrPaneSendKeys } from "../exec.ts";
import { evaluateTrustDialog, parsePromptScreen, stripAnsi } from "../screen.ts";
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

function ompSessionsRoot(env: Readonly<Record<string, string | undefined>>): string {
  const configDir = env.PI_CONFIG_DIR?.trim() || ".omp";
  const profile = (env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE)?.trim();
  if (profile) return join(homeDir(env), configDir, "profiles", profile, "agent", "sessions");
  const agentDir = env.PI_CODING_AGENT_DIR?.trim();
  return join(agentDir || join(homeDir(env), configDir, "agent"), "sessions");
}

function collectJsonlFiles(root: string, sinceMs: number): Array<{ path: string; mtime: number }> {
  if (!existsSync(root)) return [];
  const results: Array<{ path: string; mtime: number }> = [];
  const walk = (target: string): void => {
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(target);
    } catch {
      return;
    }
    if (st.isFile()) {
      if (target.endsWith(".jsonl") && (sinceMs <= 0 || st.mtimeMs >= sinceMs)) {
        results.push({ path: target, mtime: st.mtimeMs });
      }
      return;
    }
    if (!st.isDirectory()) return;
    let entries: string[];
    try {
      entries = readdirSync(target);
    } catch {
      return;
    }
    for (const entry of entries) walk(join(target, entry));
  };
  walk(root);
  return results.sort((a, b) => b.mtime - a.mtime);
}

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

  async waitReady(ctx: ReadyContext): Promise<ReadyResult> {
    const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
    const pollMs = ctx.pollIntervalMs ?? 2000;
    const deadlineMs = Date.now() + ctx.waitSeconds * 1000;
    let approved = false;
    let postApproveGrace = 0;
    let lastStatus = "unknown";

    for (let attempt = 0; ; attempt++) {
      let screen = "";
      try {
        screen = await herdrPaneRead(ctx.runner, ctx.paneId, ctx.env);
      } catch {
        screen = "";
      }

      if (screen) {
        const fatal = detectOmpFatalScreen(screen);
        if (fatal) {
          return {
            ok: false,
            exitCode: 3,
            message: `STARTUP_BLOCKED ${ctx.key} ${ctx.paneId}: ${fatal}`,
          };
        }
        const trust = evaluateTrustDialog(screen, ctx.cwd);
        if (trust.kind !== "none") {
          if (!ctx.autoApproveTrust) {
            return {
              ok: false,
              exitCode: 3,
              message: `TRUST_BLOCKED ${ctx.key} ${ctx.paneId}: ${
                trust.kind === "refuse" ? trust.reason : "project trust dialog requires manual approval"
              }`,
            };
          }
          if (trust.kind === "refuse") {
            return {
              ok: false,
              exitCode: 3,
              message: `TRUST_BLOCKED ${ctx.key} ${ctx.paneId}: ${trust.reason}`,
            };
          }
          if (!approved) {
            await herdrPaneSendKeys(ctx.runner, ctx.paneId, "enter", ctx.env);
            approved = true;
            postApproveGrace = 5;
          } else if (postApproveGrace > 0) {
            postApproveGrace--;
          } else {
            return {
              ok: false,
              exitCode: 3,
              message: `TRUST_BLOCKED ${ctx.key} ${ctx.paneId}: trust dialog remained after Enter`,
            };
          }
          await sleep(Math.min(pollMs, 200));
          continue;
        }
      }

      const info = await herdrPaneGet(ctx.runner, ctx.paneId, ctx.env);
      const agent = info?.agent ?? "null";
      const status = info?.agentStatus ?? "null";
      const effectiveStatus = resolveOmpAgentStatus(agent, status, screen);
      lastStatus = effectiveStatus;

      if (
        agent === "omp" &&
        (effectiveStatus === "working" || effectiveStatus === "idle" || effectiveStatus === "done")
      ) {
        return {
          ok: true,
          exitCode: 0,
          message: `STARTUP_OK ${ctx.key} ${ctx.paneId} agent_status=${effectiveStatus}`,
          approvedTrust: approved,
        };
      }
      if (agent === "omp" && effectiveStatus === "blocked") {
        if (approved && postApproveGrace > 0) {
          postApproveGrace--;
          await sleep(Math.min(pollMs, 200));
          continue;
        }
        return {
          ok: false,
          exitCode: 3,
          message: `STARTUP_BLOCKED ${ctx.key} ${ctx.paneId} agent_status=blocked; inspect the visible prompt`,
        };
      }

      if (Date.now() >= deadlineMs && attempt > 0) break;
      if (ctx.waitSeconds === 0 && !approved) break;
      await sleep(pollMs);
    }

    return {
      ok: false,
      exitCode: 3,
      message: `STARTUP_UNCONFIRMED ${ctx.key} ${ctx.paneId} agent_status=${lastStatus}`,
    };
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
