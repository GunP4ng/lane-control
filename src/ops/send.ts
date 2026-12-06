import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectAdapterForPane, getAdapter } from "../adapters/index.ts";
import {
  checkRemoteHealth,
  defaultRunner,
  herdrPaneGet,
  herdrPaneRead,
  herdrPaneSendKeys,
  herdrPaneSendText,
  isHerdrPaneId,
  isRemoteDesktop,
  normalizePaneId,
  runRemoteBash,
  shellQuote,
} from "../exec.ts";
import type { HarnessName, Runner } from "../types.ts";

export interface SendCheckOptions {
  readonly mode: "check";
  readonly harness: HarnessName;
  readonly sessionPath: string;
  readonly marker: string;
  readonly screenFile: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
}

export interface SendStopOptions {
  readonly mode: "stop";
  readonly pane: string;
  readonly pollIntervalMs?: number;
  readonly maxAttempts?: number;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SendLiveOptions {
  readonly mode: "send" | "verify";
  readonly pane: string;
  readonly harness?: HarnessName;
  readonly marker?: string;
  readonly instructionFile?: string;
  readonly text?: string;
  readonly timeoutSec?: number;
  readonly pollIntervalMs?: number;
  readonly enterRetryDelayMs?: number;
  readonly sendGateCmd?: string;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type SendOptions = SendCheckOptions | SendStopOptions | SendLiveOptions;

function makeMarker(): string {
  const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const rand = randomBytes(3).toString("hex");
  return `[lane-send-${ts}-${process.pid}-${rand}]`;
}

function cliEntrypointPath(): string {
  return resolve(fileURLToPath(new URL("../cli.ts", import.meta.url)));
}

async function runRemoteSend(
  opts: SendStopOptions | SendLiveOptions,
  env: Readonly<Record<string, string | undefined>>,
  runner: Runner,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  const healthy = await checkRemoteHealth(runner, env);
  if (!healthy) {
    out("LANE_SEND_FAIL desktop WSL unhealthy");
    return 4;
  }

  const localCli = cliEntrypointPath();
  const lines = [
    "set -euo pipefail",
    "umask 077",
    'NODE_BIN=$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)',
    'export PATH="${NODE_BIN:+$NODE_BIN:}$HOME/.bun/bin:$HOME/.local/bin:$PATH" HERDR_GATED=1 LANE_IN_REMOTE=1 LANE_HOST=local',
  ];

  const remoteArgs = ["send"];
  if (opts.mode === "stop") {
    remoteArgs.push("--stop", opts.pane);
  } else if (opts.mode === "verify") {
    remoteArgs.push("--verify");
    if (opts.harness) remoteArgs.push("--harness", opts.harness);
    if (opts.timeoutSec !== undefined) remoteArgs.push("--timeout", String(opts.timeoutSec));
    remoteArgs.push(opts.pane, opts.marker!);
  } else {
    const bodyText =
      opts.text !== undefined ? opts.text : readFileSync(opts.instructionFile!, "utf8");
    const delim = `LANE_SEND_B64_${randomBytes(16).toString("hex")}`;
    lines.push('TMP_MSG=$(mktemp /tmp/lane-send.XXXXXX)');
    lines.push('trap \'rm -f -- "$TMP_MSG"\' EXIT');
    lines.push(`base64 -d <<'${delim}' > "$TMP_MSG"`);
    lines.push(Buffer.from(bodyText, "utf8").toString("base64"));
    lines.push(delim);
    if (opts.harness) remoteArgs.push("--harness", opts.harness);
    if (opts.timeoutSec !== undefined) remoteArgs.push("--timeout", String(opts.timeoutSec));
    if (opts.marker) remoteArgs.push("--marker", opts.marker);
    remoteArgs.push(opts.pane);
  }

  const quotedArgs = remoteArgs.map(shellQuote).join(" ");
  const trailingArg = opts.mode === "send" ? ' "$TMP_MSG"' : "";
  lines.push(
    `if [ -n "\${LANE_REMOTE_BIN:-}" ]; then "$LANE_REMOTE_BIN" ${quotedArgs}${trailingArg}; ` +
      `elif command -v lane-control >/dev/null 2>&1; then lane-control ${quotedArgs}${trailingArg}; ` +
      `else bun ${shellQuote(localCli)} ${quotedArgs}${trailingArg}; fi`,
  );

  const res = await runRemoteBash(runner, lines.join("\n") + "\n", env);
  if (res.stdout.trimEnd()) out(res.stdout.trimEnd());
  if (res.stderr.trimEnd()) err(res.stderr.trimEnd());
  return res.code;
}

export async function runSend(opts: SendOptions): Promise<number> {
  const env = opts.env ?? process.env;
  const out = opts.out ?? ((line: string) => console.log(line));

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
    out(`LANE_SEND_FAIL ${verdict.reason ?? "delivery check failed"}`);
    return 1;
  }

  const runner = opts.runner ?? defaultRunner;
  const err = opts.err ?? ((line: string) => console.error(line));
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));
  const paneId = normalizePaneId(opts.pane);

  if (!isHerdrPaneId(paneId)) {
    const prefix = opts.mode === "stop" ? "LANE_STOP_FAIL" : "LANE_SEND_FAIL";
    out(`${prefix} not a herdr pane id (hc terminals are not supported): ${opts.pane}`);
    return 1;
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

  if (isRemoteDesktop(env)) {
    return runRemoteSend({ ...opts, pane: paneId }, env, runner, out, err);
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

  // Live send or verify on local host.
  const pane = await herdrPaneGet(runner, paneId, env);
  if (!pane) {
    out(`LANE_SEND_FAIL pane not found: ${paneId}`);
    return 1;
  }

  const adapter = detectAdapterForPane(pane, opts.harness);
  const marker = opts.marker ?? makeMarker();
  out(`MARKER ${marker}`);

  const timeoutSec = opts.timeoutSec ?? Number(env.LANE_SEND_TIMEOUT ?? 60);
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  const enterRetryDelayMs = opts.enterRetryDelayMs ?? Math.min(pollIntervalMs, 800);
  let sinceMs = 0;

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
    if (preCheck.typed) {
      out(`LANE_SEND_FAIL nothing sent: the input box already holds text: ${preCheck.typed.slice(0, 60)}`);
      return 1;
    }

    const body =
      opts.text !== undefined ? opts.text : readFileSync(opts.instructionFile!, "utf8");
    const payload = `${marker}\n${body}`;
    sinceMs = Date.now() - 5000;

    await herdrPaneSendText(runner, paneId, payload, env);
    await herdrPaneSendKeys(runner, paneId, "enter", env);

    // Lesson check: re-read screen after Enter; if unsent text still sits in the prompt box,
    // send one extra Enter and re-verify (never Escape).
    await sleep(enterRetryDelayMs);
    const afterEnterScreen = await herdrPaneRead(runner, paneId, env);
    const afterEnterPane = (await herdrPaneGet(runner, paneId, env)) ?? pane;
    const firstCheck = await adapter.verifyDelivery({
      pane: afterEnterPane,
      marker,
      screenText: afterEnterScreen,
      sinceMs,
      env,
    });
    if (firstCheck.ok) {
      out("LANE_SEND_OK");
      return 0;
    }
    if (!firstCheck.logPath && firstCheck.typed) {
      await herdrPaneSendKeys(runner, paneId, "enter", env);
    }
  }

  const deadlineMs = Date.now() + Math.max(0, timeoutSec) * 1000;
  let lastReason = "delivery verification timed out";
  let immediateDeliverySent = false;
  for (let attempt = 0; ; attempt++) {
    const currentPane = (await herdrPaneGet(runner, paneId, env)) ?? pane;
    const screen = await herdrPaneRead(runner, paneId, env);
    const verdict = await adapter.verifyDelivery({
      pane: currentPane,
      marker,
      screenText: screen,
      sinceMs,
      env,
    });
    if (verdict.ok) {
      out("LANE_SEND_OK");
      return 0;
    }
    lastReason = verdict.reason ?? lastReason;
    if (opts.mode === "send" && verdict.deliveryKey && !immediateDeliverySent) {
      await herdrPaneSendKeys(runner, paneId, verdict.deliveryKey, env);
      immediateDeliverySent = true;
      await sleep(pollIntervalMs);
      continue;
    }
    if (Date.now() >= deadlineMs && attempt > 0) break;
    if (timeoutSec <= 0) break;
    await sleep(pollIntervalMs);
  }

  out(`LANE_SEND_FAIL ${lastReason}`);
  return 1;
}
