import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { detectAdapterForPane, getAdapter } from "../adapters/index.ts";
import { readOmoWorkflowReceipt } from "../adapters/omo-workflow.ts";
import {
  defaultRunner,
  isRemoteHost,
  normalizePaneId,
} from "../exec.ts";
import { resolveHostEnvironment } from "../hosts.ts";
import {
  paneGet as herdrPaneGet,
  paneRead as herdrPaneRead,
  paneSendKeys as herdrPaneSendKeys,
  paneDeliver,
  isHcPane,
  isPaneId,
} from "../runtime.ts";
import type { PaneInfo } from "../types.ts";
import { CLOSED_SEND, prepareLaneSend, type LaneSendTransaction } from "../dori.ts";
import { findLaneKeyForPane } from "./pending-store.ts";
import { runAnswer } from "./answer.ts";
import { markInstructionDelivered, recordQueuedInstruction } from "./pending-instructions.ts";
import {
  appendCommandReceipt,
  parseAllowedCommand,
  type ParsedCommand,
} from "./send-command.ts";
import { runCommandMode } from "./command.ts";
import { runRemoteSend } from "./send-remote.ts";
import type { SendOptions } from "./send-options.ts";
export type { SendCheckOptions, SendStopOptions, SendCommandOptions, SendLiveOptions, SendOptions } from "./send-options.ts";

function makeMarker(): string {
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const rand = randomBytes(3).toString("hex");
  return `[lane-send-${ts}-${process.pid}-${rand}]`;
}

export async function runSend(opts: SendOptions): Promise<number> {
  if (opts.mode !== "send") return send(opts);
  const env = resolveHostEnvironment(opts.env ?? process.env);
  // Remote sends reopen using the registry and files on the destination, not this host.
  if (isRemoteHost(env)) return send(opts);
  const paneId = normalizePaneId(opts.pane);
  const out = opts.out ?? console.log;
  let transaction: LaneSendTransaction | undefined;
  let keepReopened = false;
  let success: string | undefined;
  const fail = (error: unknown) => {
    out(error instanceof Error && error.message.startsWith("LANE_SEND_FAIL")
      ? error.message : `LANE_SEND_FAIL ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  };
  try {
    const key = findLaneKeyForPane(paneId, env);
    if (!key) return send(opts);
    transaction = await prepareLaneSend(key, env, opts.runner ?? defaultRunner, out);
    let code: number;
    try {
      code = await send({
        ...opts, env,
        out: (line) => {
          if (line === "LANE_SEND_OK" || line.startsWith("WORKFLOW_OK ") ||
              line.startsWith("LANE_SEND_QUEUED")) success = line;
          else out(line);
        },
      }, () => { keepReopened = true; });
    } catch (error) {
      code = fail(error);
    }
    if (keepReopened || code === 0) {
      // Queue acceptance is work too, even if a later delivery wait fails.
      keepReopened = true;
      // A watch may already have passed its last Done check before this send reopened the lane.
      const open = await transaction.isOpen();
      const pane = await herdrPaneGet(opts.runner ?? defaultRunner, paneId, env);
      if (!open || !pane) {
        out(CLOSED_SEND);
        return 1;
      }
    }
    if (success) out(success);
    return code;
  } catch (error) {
    return fail(error);
  } finally {
    if (transaction && !keepReopened) await transaction.rollback();
  }
}

async function send(opts: SendOptions, onAccepted?: () => void): Promise<number> {
  const env = opts.mode === "check" ? opts.env ?? process.env
    : resolveHostEnvironment(opts.env ?? process.env);
  const out = opts.out ?? ((line: string) => console.log(line));
  let parsedCommand: ParsedCommand | undefined;
  if (opts.mode === "command") {
    const parsed = parseAllowedCommand(opts.command);
    if (!parsed.ok) {
      out(`COMMAND_REFUSED ${parsed.reason}`);
      return 2;
    }
    parsedCommand = parsed.command;
  }

  if (opts.mode === "check") {
    if (!existsSync(opts.screenFile)) {
      out(`LANE_SEND_FAIL screen file not found: ${opts.screenFile}`);
      return 1;
    }
    const screenText = readFileSync(opts.screenFile, "utf8");
    const adapter = getAdapter(opts.harness);
    const verdict = await adapter.verifyDelivery({
      sessionPath: opts.sessionPath,
      marker: opts.marker,
      screenText,
      sinceMs: 0,
      env,
    });
    if (verdict.ok) {
      out("LANE_SEND_OK");
      return 0;
    }
    if (verdict.queued) {
      out("LANE_SEND_QUEUED accepted; do not resend");
      return 3;
    }
    out(`LANE_SEND_FAIL ${verdict.reason ?? "delivery check failed"}`);
    return 1;
  }

  const runner = opts.runner ?? defaultRunner;
  const err = opts.err ?? ((line: string) => console.error(line));
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const paneId = normalizePaneId(opts.pane);

  if (!isPaneId(paneId)) {
    const prefix = opts.mode === "stop" ? "LANE_STOP_FAIL" : opts.mode === "command" ? "COMMAND_REFUSED" : "LANE_SEND_FAIL";
    out(`${prefix} invalid pane address (expected w1:p3 or hc:t7): ${opts.pane}`);
    return opts.mode === "command" ? 2 : 1;
  }

  if (opts.mode === "send") {
    let body = "";
    if (opts.text !== undefined) {
      body = opts.text;
    } else if (opts.instructionFile) {
      if (!existsSync(opts.instructionFile)) {
        out(`LANE_SEND_FAIL empty or missing instruction file: ${opts.instructionFile}`);
        return 1;
      }
      body = readFileSync(opts.instructionFile, "utf8");
    }
    if (!body.trim()) {
      out("LANE_SEND_FAIL empty instruction text");
      return 1;
    }

    const sendGate = opts.sendGateCmd ?? env.LANE_SEND_GATE_CMD;
    if (sendGate && env.LANE_SEND_GATE !== "0" && opts.instructionFile) {
      const gateRes = await runner([sendGate, paneId, opts.instructionFile], { env, timeoutMs: 30_000 });
      if (gateRes.stdout.trimEnd()) out(gateRes.stdout.trimEnd());
      if (gateRes.stderr.trimEnd()) err(gateRes.stderr.trimEnd());
      if (gateRes.code !== 0) {
        out("LANE_SEND_FAIL send-gate refused instruction");
        return 1;
      }
    }
  }

  if (isRemoteHost(env)) {
    if (opts.mode !== "command") {
      return runRemoteSend({ ...opts, pane: paneId }, env, runner, out, err);
    }
    let receipt: string | undefined;
    const code = await runRemoteSend(
      { ...opts, pane: paneId },
      env,
      runner,
      (line) => {
        out(line);
        if (line.startsWith("COMMAND_OK ") || line.startsWith("COMMAND_UNCONFIRMED ")) receipt = line;
      },
      err,
    );
    if (receipt) appendCommandReceipt(env, paneId, opts.command, receipt);
    return code;
  }

  if (opts.mode === "stop") {
    try {
      await herdrPaneSendKeys(runner, paneId, "escape", env);
    } catch {
      out("LANE_STOP_FAIL escape not delivered");
      return 1;
    }
    const maxAttempts = opts.maxAttempts ?? 10;
    const intervalMs = opts.pollIntervalMs ?? 2000;
    let lastStatus = "unknown";
    for (let i = 0; i < maxAttempts; i++) {
      await sleep(intervalMs);
      const info = await herdrPaneGet(runner, paneId, env);
      const status = info?.agentStatus ?? "";
      if (status) lastStatus = status;
      if (status && status !== "working") {
        out(`LANE_STOP_OK ${status}`);
        return 0;
      }
    }
    out(`LANE_STOP_FAIL still ${lastStatus} after ${Math.round((maxAttempts * intervalMs) / 1000)}s`);
    return 1;
  }

  if (opts.mode === "command") {
    if (!parsedCommand) {
      out("COMMAND_REFUSED command validation missing");
      return 2;
    }
    return await runCommandMode(opts, parsedCommand, paneId, runner, env, out, sleep);
  }

  // Live send or verify on local host.
  const pane = await herdrPaneGet(runner, paneId, env);
  if (!pane) {
    out(`LANE_SEND_FAIL pane not found: ${paneId}`);
    return 1;
  }

  const adapter = detectAdapterForPane(pane, opts.harness);
  if (opts.workflow && (opts.mode !== "send" || opts.answer || adapter.name !== "omo")) {
    out("WORKFLOW_UNCONFIRMED --workflow requires an ordinary omo send; nothing sent");
    return 2;
  }
  if (opts.mode === "send" && opts.answer) {
    if (adapter.name !== "omo") {
      out("LANE_SEND_FAIL --answer currently requires an omo pane; nothing sent");
      return 1;
    }
    return runAnswer({
      pane,
      body: opts.text ?? readFileSync(opts.instructionFile!, "utf8"),
      runner, env, out, sleep,
      timeoutSec: opts.timeoutSec ?? 60,
      pollIntervalMs: opts.pollIntervalMs ?? 800,
    });
  }
  const marker = opts.marker ?? makeMarker();
  out(`MARKER ${marker}`);
  const instructionFile = opts.mode === "send" ? opts.instructionFile ?? null : null;
  let queueRecorded = false;
  const recordQueued = (recordPane: PaneInfo) => {
    onAccepted?.();
    if (queueRecorded) return;
    try {
      recordQueuedInstruction({
        pane: recordPane,
        paneId,
        marker,
        queuedAt: new Date().toISOString(),
        instructionFile,
        harness: adapter.name,
        env,
      });
      queueRecorded = true;
    } catch (error) {
      err(`LANE_SEND_WARN could not record queued instruction: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const reportDelivered = (logPath: string | null) => {
    if (!logPath) return;
    try {
      markInstructionDelivered({ paneId, marker, logPath, env });
    } catch (error) {
      err(`LANE_SEND_WARN could not record queued delivery: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const timeoutSec = opts.timeoutSec ?? Number(env.LANE_SEND_TIMEOUT ?? 60);
  const workflowTimeoutSec = opts.workflowTimeoutSec ?? 120;
  const waitDeliverySec = opts.waitDeliverySec ?? (opts.workflow ? workflowTimeoutSec : undefined);
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  const enterRetryDelayMs = opts.enterRetryDelayMs ?? Math.min(pollIntervalMs, 800);
  let sinceMs = 0;
  let queuedDeadline: number | undefined;
  const delivered = async (logPath: string | null, sessionId?: string | null): Promise<number> => {
    onAccepted?.();
    reportDelivered(logPath);
    if (!opts.workflow) {
      out("LANE_SEND_OK");
      return 0;
    }
    const deadline = Date.now() + workflowTimeoutSec * 1000;
    for (;;) {
      const runId = logPath ? readOmoWorkflowReceipt({ logPath, marker, sinceMs, sessionId }) : null;
      if (runId) {
        out(`WORKFLOW_OK ${paneId} ${opts.workflow} ${runId}`);
        return 0;
      }
      if (Date.now() >= deadline) break;
      await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    }
    out(`WORKFLOW_UNCONFIRMED ${paneId} ${opts.workflow} native start receipt timed out; do not resend`);
    return 1;
  };

  if (opts.mode === "send") {
    // Check that the input box is currently empty before typing anything.
    const initialScreen = await herdrPaneRead(runner, paneId, env);
    const preCheck = await adapter.verifyDelivery({
      pane,
      marker: "__LANE_SEND_PRECHECK__",
      screenText: initialScreen,
      sinceMs: Date.now() + 60_000,
      env,
    });
    if (preCheck.typed || (isHcPane(paneId) && preCheck.typed === null)) {
      out(`LANE_SEND_FAIL nothing sent: ${preCheck.typed
        ? `the input box already holds text: ${preCheck.typed.slice(0, 60)}`
        : "the input box is not visible"}`);
      return 1;
    }

    const body =
      opts.text !== undefined ? opts.text : readFileSync(opts.instructionFile!, "utf8");
    const workflowBody = opts.workflow
      ? `${opts.workflow}\nExecute this instruction using the native workflow tool. Start a new DAG run; do not substitute a plan, todo, or manual local run.\n${body}`
      : body;
    const payload = `${marker}\n${workflowBody}`;
    sinceMs = opts.workflow ? Date.now() : Date.now() - 5000;

    try {
      await paneDeliver(runner, paneId, payload, env);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      out(`LANE_SEND_FAIL ${error.message}`);
      return 1;
    }

    // Lesson check: re-read screen after Enter; if unsent text still sits in the prompt box,
    // send one extra Enter and re-verify (never Escape).
    await sleep(enterRetryDelayMs);
    const afterEnterScreen = await herdrPaneRead(runner, paneId, env);
    const afterEnterPane = (await herdrPaneGet(runner, paneId, env)) ?? pane;
    const firstCheck = await adapter.verifyDelivery({
      pane: afterEnterPane,
      marker,
      screenText: afterEnterScreen,
      // Delivery uses filesystem mtime (coarse on some hosts); receipts use exact row time.
      sinceMs: opts.workflow ? sinceMs - 5000 : sinceMs,
      env,
    });
    if (firstCheck.ok) {
      return delivered(firstCheck.logPath, afterEnterPane.agentSessionId);
    }
    if (firstCheck.queued) {
      recordQueued(afterEnterPane);
      if (!waitDeliverySec) {
        out(opts.workflow ? "WORKFLOW_UNCONFIRMED delivery queued; do not resend" : "LANE_SEND_QUEUED accepted; do not resend");
        return 3;
      }
      queuedDeadline = Date.now() + waitDeliverySec * 1000;
    } else if (!isHcPane(paneId) && !firstCheck.logPath && firstCheck.typed) {
      await herdrPaneSendKeys(runner, paneId, "enter", env);
    }
  }

  const deadlineMs = Date.now() + Math.max(0, timeoutSec) * 1000;
  let lastReason = "delivery verification timed out";
  let immediateDeliverySent = false;
  let sawQueued = queuedDeadline !== undefined;
  for (let attempt = 0; ; attempt++) {
    const currentPane = (await herdrPaneGet(runner, paneId, env)) ?? pane;
    const screen = await herdrPaneRead(runner, paneId, env);
    const verdict = await adapter.verifyDelivery({
      pane: currentPane,
      marker,
      screenText: screen,
      sinceMs: opts.workflow ? sinceMs - 5000 : sinceMs,
      env,
    });
    if (verdict.ok) {
      return delivered(verdict.logPath, currentPane.agentSessionId);
    }
    if (verdict.queued) {
      sawQueued = true;
      recordQueued(currentPane);
      if (!waitDeliverySec) {
        out(opts.workflow ? "WORKFLOW_UNCONFIRMED delivery queued; do not resend" : "LANE_SEND_QUEUED accepted; do not resend");
        return 3;
      }
      queuedDeadline ??= Date.now() + waitDeliverySec * 1000;
    }
    lastReason = verdict.reason ?? lastReason;
    if (opts.mode === "send" && !isHcPane(paneId) && verdict.deliveryKey && !immediateDeliverySent) {
      await herdrPaneSendKeys(runner, paneId, verdict.deliveryKey, env);
      immediateDeliverySent = true;
      await sleep(pollIntervalMs);
      continue;
    }
    if (Date.now() >= (queuedDeadline ?? deadlineMs) && attempt > 0) break;
    if (timeoutSec <= 0 && queuedDeadline === undefined) break;
    await sleep(pollIntervalMs);
  }

  if (sawQueued) recordQueued(pane);
  if (opts.workflow) {
    out(`WORKFLOW_UNCONFIRMED ${paneId} ${opts.workflow} delivery ${sawQueued ? "queued" : "failed"}; do not resend`);
    return sawQueued ? 3 : 1;
  }
  out(sawQueued ? "LANE_SEND_QUEUED delivery not yet confirmed; do not resend" : `LANE_SEND_FAIL ${lastReason}`);
  return sawQueued ? 3 : 1;
}
