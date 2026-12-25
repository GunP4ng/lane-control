import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { defaultLanePrompt, extractDoriCliFromBrief, homeDir } from "../config.ts";
import { paneGet, paneRead, paneSendKeys } from "../runtime.ts";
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

const AGY_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

function agyConfigDir(env: Readonly<Record<string, string | undefined>>): string {
  return env.ANTIGRAVITY_CLI_CONFIG_DIR || join(homeDir(env), ".gemini", "antigravity-cli");
}

/**
 * Builds session-only --settings JSON that preserves existing ask/deny/allow rules
 * without mutating the persistent settings.json file.
 */
export function buildAgySessionSettings(
  briefContent: string,
  key: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const cli = extractDoriCliFromBrief(briefContent, key);
  const configPath = join(agyConfigDir(env), "settings.json");
  let permissions: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
      permissions?: Record<string, unknown>;
    };
    if (parsed.permissions && typeof parsed.permissions === "object") {
      permissions = structuredClone(parsed.permissions);
    }
  }
  const allow = Array.isArray(permissions.allow) ? [...(permissions.allow as string[])] : [];
  for (const action of ["report", "checkpoint", "checkpoints", "claim-done"]) {
    const rule = `command(${cli} ${action} ${key})`;
    if (!allow.includes(rule)) allow.push(rule);
  }
  permissions.allow = allow;
  return JSON.stringify({ permissions });
}

function findAgyTranscriptMatch(
  candidates: readonly string[],
  marker: string,
  sinceMs: number,
): string | null {
  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    try {
      if (sinceMs > 0 && statSync(filePath).mtimeMs < sinceMs) continue;
      const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line.includes(marker)) continue;
        try {
          const row = JSON.parse(line) as { type?: unknown; content?: unknown };
          if (row.type === "USER_INPUT" && typeof row.content === "string" && row.content.includes(marker)) {
            return filePath;
          }
        } catch {
          // Ignore malformed JSONL line.
        }
      }
    } catch {
      // Ignore unreadable file.
    }
  }
  return null;
}

function resolveAgyTranscriptCandidates(ctx: DeliveryContext): string[] {
  if (ctx.sessionPath) {
    if (!existsSync(ctx.sessionPath)) return [];
    const st = statSync(ctx.sessionPath);
    if (st.isFile()) return [ctx.sessionPath];
    const nested = join(ctx.sessionPath, ".system_generated", "logs", "transcript.jsonl");
    if (existsSync(nested)) return [nested];
    return readdirSync(ctx.sessionPath)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .map((f) => join(ctx.sessionPath!, f));
  }

  const brainDir = join(agyConfigDir(ctx.env), "brain");
  if (ctx.pane?.agentSessionId) {
    return [join(brainDir, ctx.pane.agentSessionId, ".system_generated", "logs", "transcript.jsonl")];
  }
  if (!existsSync(brainDir)) return [];
  const results: Array<{ path: string; mtime: number }> = [];
  for (const entry of readdirSync(brainDir)) {
    const transcript = join(brainDir, entry, ".system_generated", "logs", "transcript.jsonl");
    if (!existsSync(transcript)) continue;
    try {
      results.push({ path: transcript, mtime: statSync(transcript).mtimeMs });
    } catch {
      // Ignore vanished file.
    }
  }
  return results.sort((a, b) => b.mtime - a.mtime).map((r) => r.path);
}

export const agyAdapter: HarnessAdapter = {
  name: "agy",
  launchMode: "herdr-adopt",
  // herdr reports "agy"; hc reports the app's own name, "antigravity".
  herdrAgents: ["agy", "antigravity"],

  parseModel(raw: string): ParsedModel | null {
    if (!raw.startsWith("agy:")) return null;
    const spec = raw.slice("agy:".length);
    const firstColon = spec.indexOf(":");
    const lastColon = spec.lastIndexOf(":");
    if (firstColon <= 0 || firstColon !== lastColon) {
      throw new ModelSpecError("LAUNCH_REFUSED expected agy:<model>:<effort>");
    }
    const model = spec.slice(0, firstColon);
    const effort = spec.slice(firstColon + 1);
    if (!model || !effort) {
      throw new ModelSpecError("LAUNCH_REFUSED expected agy:<model>:<effort>");
    }
    if (!AGY_EFFORTS.has(effort)) {
      throw new ModelSpecError("LAUNCH_REFUSED invalid agy effort (low|medium|high|xhigh|max)");
    }
    return { harness: "agy", model, effort, raw };
  },

  async buildLaunch(ctx: LaunchBuildContext): Promise<LaunchPlan> {
    const briefContent = readFileSync(ctx.briefPath, "utf8");
    const settings = buildAgySessionSettings(briefContent, ctx.key, ctx.env);
    return {
      mode: "herdr-adopt",
      argv: [
        "agy",
        "--model",
        ctx.spec.model,
        "--effort",
        ctx.spec.effort!,
        "--settings",
        settings,
        "--dangerously-skip-permissions",
        "-i",
        defaultLanePrompt(ctx.key, ctx.briefPath),
      ],
      startupHint: `AGY_TRUST ${ctx.key}: inspect ${ctx.env.DORI_RUNTIME === "hc" ? "hc read {pane}" : "herdr pane read {pane} --source visible"}; approve only the named cwd and requested commands. Do not press Escape at the trust dialog.`,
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
      if (ctx.autoApproveTrust) {
        let screen = "";
        try {
          screen = await paneRead(ctx.runner, ctx.paneId, ctx.env);
        } catch {
          screen = "";
        }
        if (screen) {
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
              await paneSendKeys(ctx.runner, ctx.paneId, "enter", ctx.env);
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

      const info = await paneGet(ctx.runner, ctx.paneId, ctx.env);
      const agent = info?.agent ?? "null";
      const status = info?.agentStatus ?? "null";
      lastStatus = status;

      if (agent === "agy" && (status === "working" || status === "idle" || status === "done")) {
        return {
          ok: true,
          exitCode: 0,
          message: `STARTUP_OK ${ctx.key} ${ctx.paneId} agent_status=${status}`,
          approvedTrust: approved,
        };
      }
      if (agent === "agy" && status === "blocked") {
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
    const candidates = resolveAgyTranscriptCandidates(ctx);
    const logPath = findAgyTranscriptMatch(candidates, ctx.marker, ctx.sinceMs);
    const { typed, status } = parsePromptScreen(ctx.screenText, {
      prefixes: [">", "❯"],
      borderPrefix: "─",
      placeholders: [
        /^Auto mode:/i,
        /^Ask anything/i,
        /^Type a message/i,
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
        reason: "no user message with the marker in the agy transcript (queued or not delivered)",
        ...(typed === "" &&
        !paused &&
        !blocked &&
        /^\s*Press up to edit queued messages\b/im.test(stripAnsi(ctx.screenText))
          ? { deliveryKey: "alt+m" }
          : {}),
      };
    }
    if (blocked) {
      return { ok: false, logPath, typed, reason: "received, but agy pane is blocked on a prompt" };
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
