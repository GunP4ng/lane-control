import { existsSync, readFileSync } from "node:fs";
import { collectJsonlFiles } from "./session-files.ts";
import { join } from "node:path";
import { homeDir } from "../config.ts";
import { createSessionReader } from "./session-records.ts";
import { waitForStartup } from "./startup.ts";
import { parsePromptScreen, stripAnsi } from "../screen.ts";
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

const OMO_EFFORTS = new Set(["low", "medium", "high", "xhigh"]);

function extractOmoUserText(row: Record<string, unknown>): string {
  const message = row.message as Record<string, unknown> | undefined;
  if (row.type !== "message" || !message || typeof message !== "object" || message.role !== "user") {
    return "";
  }
  const content = message.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : ""))
      .join("\n");
  }
  return "";
}

function findOmoSessionLog(
  sessionDir: string,
  marker: string,
  sinceMs: number,
): string | null {
  for (const { path: filePath } of collectJsonlFiles(sessionDir, sinceMs)) {
    try {
      const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line.includes(marker)) continue;
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (extractOmoUserText(row).includes(marker)) return filePath;
        } catch {
          // Ignore partial or malformed JSONL line.
        }
      }
    } catch {
      // Ignore unreadable file.
    }
  }
  return null;
}

export function omoSessionDirForCwd(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): string {
  const base = env.OMO_SESSIONS_DIR || join(homeDir(env), ".omo", "agent", "sessions");
  const slug = cwd.replace(/^\/+|\/+$/g, "").replace(/\//g, "-");
  return join(base, `--${slug}--`);
}

export const omoAdapter: HarnessAdapter = {
  name: "omo",
  launchMode: "dori-launch",
  herdrAgents: ["pi", "omo"],
  sessionProgressMs(cwd, env) {
    return collectJsonlFiles(omoSessionDirForCwd(cwd, env), 0)[0]?.mtime ?? null;
  },

  parseModel(raw: string): ParsedModel | null {
    if (raw.startsWith("agy:") || raw.startsWith("codex:") || raw.startsWith("omp:")) return null;
    const stripped = raw.startsWith("omo:") ? raw.slice("omo:".length) : raw;
    if (!stripped) {
      throw new ModelSpecError("LAUNCH_REFUSED expected omo:<model>[:<effort>]");
    }
    const lastColon = stripped.lastIndexOf(":");
    if (lastColon >= 0) {
      const model = stripped.slice(0, lastColon);
      const effort = stripped.slice(lastColon + 1);
      if (!model) {
        throw new ModelSpecError("LAUNCH_REFUSED expected <model>:<effort>");
      }
      if (!OMO_EFFORTS.has(effort)) {
        throw new ModelSpecError("LAUNCH_REFUSED invalid effort suffix (low|medium|high|xhigh)");
      }
      return { harness: "omo", model, effort, raw };
    }
    return { harness: "omo", model: stripped, raw };
  },

  async buildLaunch(ctx: LaunchBuildContext): Promise<LaunchPlan> {
    return {
      mode: "dori-launch",
      doriModel: ctx.spec.model,
    };
  },

  sessionReader(pane, env, sinceMs) {
    return createSessionReader(omoSessionDirForCwd(pane.cwd ?? "", env), "omo", pane, sinceMs);
  },

  async waitReady(ctx: ReadyContext): Promise<ReadyResult> {
    return waitForStartup(ctx, this.sessionReader!({ paneId: ctx.paneId, cwd: ctx.cwd }, ctx.env, ctx.sinceMs));
  },

  async verifyDelivery(ctx: DeliveryContext): Promise<DeliveryResult> {
    const { typed, status } = parsePromptScreen(ctx.screenText, {
      prefixes: ["❯"],
      borderPrefix: "─",
    });
    const queued = typed === "" && (
      /\b[1-9]\d*\s+queued messages?\b/i.test(stripAnsi(ctx.screenText)) ||
      (ctx.screenText.includes(ctx.marker) && /\bqueued messages?\b/i.test(stripAnsi(ctx.screenText)))
    );

    let sessionDir = ctx.sessionPath;
    if (!sessionDir) {
      if (!ctx.pane?.cwd) {
        return {
          ok: false,
          logPath: null,
          typed,
          reason: "pane cwd unknown; cannot locate omo session log",
          queued,
        };
      }
      sessionDir = omoSessionDirForCwd(ctx.pane.cwd, ctx.env);
      if (!existsSync(sessionDir)) {
        return {
          ok: false,
          logPath: null,
          typed,
          reason: `no omo session log for the pane's cwd ${ctx.pane.cwd}`,
          queued,
        };
      }
    }

    const logPath = findOmoSessionLog(sessionDir, ctx.marker, ctx.sinceMs);
    const paused = status.toLowerCase().includes("goal paused");

    if (logPath && typed === "" && !paused) {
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
        reason: queued ? "accepted in the omo queue; do not resend" : "no user message with the marker in the session log",
        queued,
      };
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
