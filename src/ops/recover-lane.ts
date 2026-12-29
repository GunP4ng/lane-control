import { existsSync, readFileSync } from "node:fs";
import { paneGet, paneRead, paneRun, paneSendKeys } from "../runtime.ts";
import type { Runner } from "../types.ts";
import { CONTINUATION_MESSAGE, evaluateRecoveryScreen } from "./recover-screen.ts";
import { runSend } from "./send.ts";
import { parsePromptScreen } from "../screen.ts";
import { resolveOmpAgentStatus } from "../adapters/omp.ts";

const MAX_RESUME_ATTEMPTS = 3;
const RESUME_GRACE_POLLS = 1;
const ACTIVE_GOAL_GRACE_POLLS = 2;

export interface LaneRecoveryContext {
  readonly key: string;
  readonly paneId: string;
  readonly goalFile: string;
  readonly harness?: "omp";
  readonly runner: Runner;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly pollIntervalMs: number;
  readonly maxPolls: number;
  readonly sendTimeoutSec: number;
  readonly emit: (line: string) => void;
}

export type LaneRecoveryOutcome =
  | { readonly ok: true; readonly status: "working"; readonly goal: "active" | "not-applicable" }
  | { readonly ok: false; readonly reason: string; readonly status: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readGoalStatus(goalFile: string): string {
  if (!existsSync(goalFile)) return "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(goalFile, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return "";
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
  if (!isRecord(parsed) || !isRecord(parsed.goal)) return "";
  return typeof parsed.goal.status === "string" ? parsed.goal.status : "";
}

function isIdleOrBlocked(status: string): boolean {
  return status === "idle" || status === "blocked";
}

async function sendContinuation(ctx: LaneRecoveryContext): Promise<boolean> {
  const code = await runSend({
    mode: "send",
    pane: ctx.paneId,
    text: CONTINUATION_MESSAGE,
    timeoutSec: ctx.sendTimeoutSec,
    pollIntervalMs: ctx.pollIntervalMs,
    runner: ctx.runner,
    env: { ...ctx.env, LANE_HOST: "local", LANE_IN_REMOTE: "1" },
    sleep: ctx.sleep,
    out: () => {},
    err: () => {},
  });
  ctx.emit(`CONTINUATION key=${ctx.key} pane=${ctx.paneId} result=${code === 0 ? "ok" : `failed_${code}`}`);
  return code === 0;
}

export async function recoverLane(ctx: LaneRecoveryContext): Promise<LaneRecoveryOutcome> {
  let resumeMode: "none" | "dialog" | "command" = "none";
  let resumeAttempts = 0;
  let enterRetryUsed = false;
  let lastActionPoll = -100;
  let idleReadyPolls = 0;
  let continuationSent = false;
  let lastStatus = "unknown";
  const polls = Math.max(1, ctx.maxPolls);

  for (let poll = 0; poll < polls; poll++) {
    if (poll > 0) await ctx.sleep(ctx.pollIntervalMs);
    let screenText: string;
    try {
      screenText = await paneRead(ctx.runner, ctx.paneId, ctx.env, {
        source: "detection",
        lines: 35,
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      ctx.emit(`PANE_READ_FAILED key=${ctx.key} pane=${ctx.paneId}`);
      return { ok: false, reason: "pane_read_failed", status: lastStatus };
    }
    const live = await paneGet(ctx.runner, ctx.paneId, ctx.env);
    lastStatus = live?.agentStatus ?? "unknown";
    if (ctx.harness === "omp") {
      // --restore owns interrupted turns and child tasks. Never send omo goal commands or
      // continuation prompts into an omp session.
      const { typed } = parsePromptScreen(screenText, {
        prefixes: ["╰─", "╰"], placeholders: [/^[─━╭╮╰╯│]+$/, /^Ask anything/i, /^Type a message/i],
      });
      const status = resolveOmpAgentStatus(live?.agent ?? "", lastStatus, screenText);
      if (typed === "" && status === "working") {
        return { ok: true, status: "working", goal: "not-applicable" };
      }
      continue;
    }
    const goalStatus = readGoalStatus(ctx.goalFile);
    const screen = evaluateRecoveryScreen(screenText);
    const promptEmpty = screen.typed === "";
    const sinceAction = poll - lastActionPoll;

    if (screen.sessionInUse) {
      return { ok: false, reason: "session_in_use", status: lastStatus };
    }
    if (screen.permissionPrompt) {
      return { ok: false, reason: "permission_prompt", status: lastStatus };
    }
    const ownCommand = resumeMode === "command" && screen.typed === "/goal resume";
    const dialogSelection = screen.dialogVisible &&
      /^Resume goal(?: Leave stopped)?$/.test(screen.typed ?? "");
    if (screen.typed && !ownCommand && !dialogSelection) {
      return { ok: false, reason: "draft_present", status: lastStatus };
    }
    const turnStarted = lastStatus === "working" || screen.turnStartedVisible;
    if (goalStatus === "active" && promptEmpty && turnStarted) {
      return { ok: true, status: "working", goal: "active" };
    }

    if (resumeMode === "none" && !continuationSent) {
      if (screen.dialogVisible) {
        await paneSendKeys(ctx.runner, ctx.paneId, "enter", ctx.env);
        resumeMode = "dialog";
        resumeAttempts = 1;
        lastActionPoll = poll;
        ctx.emit(`RESUME key=${ctx.key}`);
        continue;
      }
      if (
        (goalStatus === "paused" || goalStatus === "blocked") &&
        screen.goalLabelVisible &&
        promptEmpty &&
        !turnStarted
      ) {
        await paneRun(ctx.runner, ctx.paneId, "/goal resume", ctx.env);
        resumeMode = "command";
        resumeAttempts = 1;
        lastActionPoll = poll;
        ctx.emit(`RESUME_COMMAND key=${ctx.key}`);
        continue;
      }
      if (
        goalStatus === "active" &&
        isIdleOrBlocked(lastStatus) &&
        promptEmpty &&
        !turnStarted &&
        !screen.goalLabelVisible
      ) {
        idleReadyPolls++;
        if (idleReadyPolls >= ACTIVE_GOAL_GRACE_POLLS) {
          const sent = await sendContinuation(ctx);
          if (!sent) return { ok: false, reason: "continuation_send_failed", status: lastStatus };
          continuationSent = true;
          lastActionPoll = poll;
          continue;
        }
      } else {
        idleReadyPolls = 0;
      }
      continue;
    }

    if (continuationSent) continue;

    if (screen.typed !== null && screen.typed.length > 0) {
      if (sinceAction < RESUME_GRACE_POLLS) continue;
      if (resumeAttempts >= MAX_RESUME_ATTEMPTS) {
        return { ok: false, reason: "prompt_not_cleared", status: lastStatus };
      }
      let action: string;
      if (!enterRetryUsed) {
        await paneSendKeys(ctx.runner, ctx.paneId, "enter", ctx.env);
        enterRetryUsed = true;
        action = "enter";
      } else {
        await paneSendKeys(ctx.runner, ctx.paneId, "ctrl+u", ctx.env);
        await paneRun(ctx.runner, ctx.paneId, "/goal resume", ctx.env);
        resumeMode = "command";
        action = "clear-reenter";
      }
      resumeAttempts++;
      lastActionPoll = poll;
      ctx.emit(`RESUME_RETRY key=${ctx.key} attempt=${resumeAttempts} action=${action}`);
      continue;
    }

    if (screen.dialogVisible && resumeMode === "dialog") {
      if (sinceAction < RESUME_GRACE_POLLS) continue;
      if (resumeAttempts >= MAX_RESUME_ATTEMPTS) {
        return { ok: false, reason: "resume_dialog_unconfirmed", status: lastStatus };
      }
      await paneSendKeys(ctx.runner, ctx.paneId, "enter", ctx.env);
      resumeAttempts++;
      lastActionPoll = poll;
      ctx.emit(`RESUME_RETRY key=${ctx.key} attempt=${resumeAttempts} action=enter`);
      continue;
    }

    if (promptEmpty && !turnStarted) {
      if (
        (goalStatus === "paused" || goalStatus === "blocked") &&
        screen.goalLabelVisible &&
        sinceAction >= RESUME_GRACE_POLLS
      ) {
        if (resumeAttempts >= MAX_RESUME_ATTEMPTS) {
          return { ok: false, reason: "resume_not_confirmed", status: lastStatus };
        }
        await paneRun(ctx.runner, ctx.paneId, "/goal resume", ctx.env);
        resumeAttempts++;
        lastActionPoll = poll;
        ctx.emit(`RESUME_RETRY key=${ctx.key} attempt=${resumeAttempts} action=command`);
        continue;
      }
      if (goalStatus === "active" && isIdleOrBlocked(lastStatus) && sinceAction >= ACTIVE_GOAL_GRACE_POLLS) {
        const sent = await sendContinuation(ctx);
        if (!sent) return { ok: false, reason: "continuation_send_failed", status: lastStatus };
        continuationSent = true;
        lastActionPoll = poll;
        continue;
      }
    }
  }

  if (continuationSent || resumeMode !== "none") {
    return { ok: false, reason: "turn_not_started", status: lastStatus };
  }
  return { ok: false, reason: "recovery_timeout", status: lastStatus };
}
