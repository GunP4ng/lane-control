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

const CODEX_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "ultra"]);

function codexSessionsRoot(env: Readonly<Record<string, string | undefined>>): string {
  const codexHome = env.CODEX_HOME || join(homeDir(env), ".codex");
  return join(codexHome, "sessions");
}

function collectJsonlFiles(root: string, sinceMs: number): Array<{ path: string; mtime: number }> {
  if (!existsSync(root)) return [];
  const results: Array<{ path: string; mtime: number }> = [];
  const walk = (target: string): void => {
    let st;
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
    for (const entry of readdirSync(target)) {
      walk(join(target, entry));
    }
  };
  walk(root);
  return results.sort((a, b) => b.mtime - a.mtime);
}

function extractCodexUserText(row: Record<string, unknown>): string {
  const payload = row.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object") return "";

  if (row.type === "response_item" && payload.type === "message" && payload.role === "user") {
    const content = payload.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : ""))
        .join("\n");
    }
  }

  if (row.type === "event_msg" && payload.type === "user_message" && typeof payload.message === "string") {
    return payload.message;
  }

  if (row.type === "event_msg" && payload.type === "item_completed") {
    const item = payload.item as Record<string, unknown> | undefined;
    if (item && item.type === "UserMessage") {
      if (typeof item.text === "string") return item.text;
      if (Array.isArray(item.content)) {
        return item.content
          .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
            ? (part as { text: string }).text
            : ""))
          .join("\n");
      }
    }
  }

  return "";
}

function fileMatchesCodexContext(
  lines: readonly string[],
  expectedCwd?: string,
  expectedSessionId?: string | null,
): boolean {
  if (!expectedCwd && !expectedSessionId) return true;
  let sawCwd = false;
  let cwdMatched = !expectedCwd;
  let sessionMatched = !expectedSessionId;

  for (const line of lines) {
    if (!line.trim()) continue;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = row.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") continue;

    if (row.type === "session_meta") {
      if (expectedCwd && typeof payload.cwd === "string") {
        sawCwd = true;
        if (payload.cwd === expectedCwd) cwdMatched = true;
      }
      if (expectedSessionId && (payload.id === expectedSessionId || payload.session_id === expectedSessionId)) {
        sessionMatched = true;
      }
    } else if (row.type === "turn_context" && expectedCwd && typeof payload.cwd === "string") {
      sawCwd = true;
      if (payload.cwd === expectedCwd) cwdMatched = true;
    }
    if (cwdMatched && sessionMatched) return true;
  }

  // If a session file carries cwd metadata and it differs, reject it.
  if (expectedCwd && sawCwd && !cwdMatched) return false;
  return cwdMatched && sessionMatched;
}

function findCodexSessionMatch(
  root: string,
  marker: string,
  sinceMs: number,
  expectedCwd?: string,
  expectedSessionId?: string | null,
): string | null {
  const files = collectJsonlFiles(root, sinceMs);
  for (const { path: filePath } of files) {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    if (!raw.includes(marker)) continue;
    const lines = raw.split(/\r?\n/);
    if (!fileMatchesCodexContext(lines, expectedCwd, expectedSessionId)) continue;
    for (const line of lines) {
      if (!line.includes(marker)) continue;
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (extractCodexUserText(row).includes(marker)) return filePath;
      } catch {
        // Ignore partial line.
      }
    }
  }
  return null;
}

function detectCodexFatalScreen(rawScreen: string): string | null {
  const clean = stripAnsi(rawScreen);
  if (/Daybreak support for model .+ could not be confirmed/i.test(clean)) {
    return "codex rejected turn due to incompatible daybreak setting for the chosen model";
  }
  if (/Sign in with ChatGPT|Please log in|codex login/i.test(clean) && !/Worked for /i.test(clean)) {
    return "codex CLI is not logged in";
  }
  return null;
}

export const codexAdapter: HarnessAdapter = {
  name: "codex",
  launchMode: "herdr-adopt",
  herdrAgents: ["codex"],

  parseModel(raw: string): ParsedModel | null {
    if (!raw.startsWith("codex:")) return null;
    const spec = raw.slice("codex:".length);
    if (!spec) {
      throw new ModelSpecError("LAUNCH_REFUSED expected codex:<model>[:<effort>]");
    }
    const firstColon = spec.indexOf(":");
    const lastColon = spec.lastIndexOf(":");
    if (firstColon >= 0) {
      if (firstColon !== lastColon) {
        throw new ModelSpecError("LAUNCH_REFUSED expected codex:<model>[:<effort>]");
      }
      const model = spec.slice(0, firstColon);
      const effort = spec.slice(firstColon + 1);
      if (!model || !effort) {
        throw new ModelSpecError("LAUNCH_REFUSED expected codex:<model>[:<effort>]");
      }
      if (!CODEX_EFFORTS.has(effort)) {
        throw new ModelSpecError(
          "LAUNCH_REFUSED invalid codex effort (low|medium|high|xhigh|max|ultra)",
        );
      }
      return { harness: "codex", model, effort, raw };
    }
    return { harness: "codex", model: spec, raw };
  },

  async buildLaunch(ctx: LaunchBuildContext): Promise<LaunchPlan> {
    const resolved = resolveLinuxBinary("codex", ctx.env, ctx.env.LANE_CODEX_BIN);
    if (!resolved) {
      throw new Error(
        "Linux codex CLI not found (Windows /mnt/<drive>/... binaries are refused). Install @openai/codex inside WSL or set LANE_CODEX_BIN.",
      );
    }

    const argv = [
      resolved.path,
      "--model",
      ctx.spec.model,
      ...(ctx.spec.effort ? ["-c", `model_reasoning_effort="${ctx.spec.effort}"`] : []),
      "-C",
      ctx.cwd,
      "--dangerously-bypass-approvals-and-sandbox",
      defaultLanePrompt(ctx.key, ctx.briefPath),
    ];

    return {
      mode: "herdr-adopt",
      argv,
      prependPath: [resolved.binDir],
    };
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
        const fatal = detectCodexFatalScreen(screen);
        if (fatal) {
          return {
            ok: false,
            exitCode: 3,
            message: `STARTUP_BLOCKED ${ctx.key} ${ctx.paneId}: ${fatal}`,
          };
        }
        if (ctx.autoApproveTrust) {
          const trust = evaluateTrustDialog(screen, ctx.cwd);
          if (trust.kind === "refuse") {
            return {
              ok: false,
              exitCode: 3,
              message: `TRUST_BLOCKED ${ctx.key} ${ctx.paneId}: ${trust.reason}`,
            };
          }
          if (trust.kind === "approve") {
            if (!approved) {
              await herdrPaneSendKeys(ctx.runner, ctx.paneId, "enter", ctx.env);
              approved = true;
              postApproveGrace = 5;
              await sleep(Math.min(pollMs, 200));
              continue;
            }
            if (postApproveGrace > 0) {
              postApproveGrace--;
              await sleep(Math.min(pollMs, 200));
              continue;
            }
            return {
              ok: false,
              exitCode: 3,
              message: `TRUST_BLOCKED ${ctx.key} ${ctx.paneId}: trust dialog remained after Enter`,
            };
          }
        }
      }

      const info = await herdrPaneGet(ctx.runner, ctx.paneId, ctx.env);
      const agent = info?.agent ?? "null";
      const status = info?.agentStatus ?? "null";
      lastStatus = status;

      if (agent === "codex" && (status === "working" || status === "idle" || status === "done")) {
        return {
          ok: true,
          exitCode: 0,
          message: `STARTUP_OK ${ctx.key} ${ctx.paneId} agent_status=${status}`,
          approvedTrust: approved,
        };
      }
      if (agent === "codex" && status === "blocked") {
        if (approved && postApproveGrace > 0) {
          postApproveGrace--;
          await sleep(Math.min(pollMs, 200));
          continue;
        }
        return {
          ok: false,
          exitCode: 3,
          message: `STARTUP_BLOCKED ${ctx.key} ${ctx.paneId} agent_status=blocked; inspect the visible trust/permission prompt`,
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
    const root = ctx.sessionPath ?? codexSessionsRoot(ctx.env);
    const expectedCwd = ctx.sessionPath ? undefined : ctx.pane?.cwd;
    const expectedSessionId = ctx.sessionPath ? undefined : ctx.pane?.agentSessionId;
    const logPath = findCodexSessionMatch(
      root,
      ctx.marker,
      ctx.sinceMs,
      expectedCwd,
      expectedSessionId,
    );

    const fatal = detectCodexFatalScreen(ctx.screenText);
    if (fatal) {
      return { ok: false, logPath, typed: null, reason: fatal };
    }

    const { typed, status } = parsePromptScreen(ctx.screenText, {
      prefixes: ["›", "❯"],
      placeholders: [
        /^Ask Codex\b/i,
        /^Explain this codebase/i,
        /^Use \/skills/i,
      ],
    });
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
        reason: "no user message with the marker in codex sessions (~/.codex/sessions)",
      };
    }
    if (blocked) {
      return { ok: false, logPath, typed, reason: "received, but codex pane is blocked on a prompt" };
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
