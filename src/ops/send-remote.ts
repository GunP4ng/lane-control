import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkRemoteHealth, runRemoteBash, shellQuote } from "../exec.ts";
import type { Runner } from "../types.ts";
import type { SendCommandOptions, SendLiveOptions, SendStopOptions } from "./send-options.ts";

export async function runRemoteSend(
  opts: SendStopOptions | SendLiveOptions | SendCommandOptions,
  env: Readonly<Record<string, string | undefined>>,
  runner: Runner,
  out: (line: string) => void,
  err: (line: string) => void,
): Promise<number> {
  if (!await checkRemoteHealth(runner, {
    ...env, WSL_HEALTH_HOST: env.LANE_SSH_HOST,
    WSL_HEALTH_DISTRO: env.LANE_WSL_DISTRO ?? "Ubuntu-24.04",
  })) {
    out("LANE_SEND_FAIL desktop WSL unhealthy");
    return 4;
  }
  const localCli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const lines = [
    "set -euo pipefail",
    "umask 077",
    'NODE_BIN=$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)',
    'export PATH="${NODE_BIN:+$NODE_BIN:}$HOME/.bun/bin:$HOME/.local/bin:$PATH" HERDR_GATED=1 LANE_IN_REMOTE=1 LANE_HOST=local',
  ];
  const remoteArgs = ["send"];
  if (opts.mode === "send" && opts.workflow) {
    remoteArgs.push("--workflow", opts.workflow);
    if (opts.workflowTimeoutSec !== undefined) remoteArgs.push("--workflow-timeout", String(opts.workflowTimeoutSec));
  }
  if (opts.mode !== "stop" && opts.mode !== "command" && opts.waitDeliverySec !== undefined) {
    remoteArgs.push("--wait-delivery", String(opts.waitDeliverySec));
  }
  if (opts.mode === "stop") {
    remoteArgs.push("--stop", opts.pane);
  } else if (opts.mode === "command") {
    remoteArgs.push("--command");
    if (opts.harness) remoteArgs.push("--harness", opts.harness);
    if (opts.timeoutSec !== undefined) remoteArgs.push("--timeout", String(opts.timeoutSec));
    remoteArgs.push(opts.pane, opts.command);
  } else if (opts.mode === "verify") {
    remoteArgs.push("--verify");
    if (opts.harness) remoteArgs.push("--harness", opts.harness);
    if (opts.timeoutSec !== undefined) remoteArgs.push("--timeout", String(opts.timeoutSec));
    remoteArgs.push(opts.pane, opts.marker!);
  } else {
    const bodyText = opts.text ?? readFileSync(opts.instructionFile!, "utf8");
    const delim = `LANE_SEND_B64_${randomBytes(16).toString("hex")}`;
    lines.push('TMP_MSG=$(mktemp /tmp/lane-send.XXXXXX)');
    lines.push('trap \'rm -f -- "$TMP_MSG"\' EXIT');
    lines.push(`base64 -d <<'${delim}' > "$TMP_MSG"`);
    lines.push(Buffer.from(bodyText, "utf8").toString("base64"));
    lines.push(delim);
    if (opts.harness) remoteArgs.push("--harness", opts.harness);
    if (opts.timeoutSec !== undefined) remoteArgs.push("--timeout", String(opts.timeoutSec));
    if (opts.marker) remoteArgs.push("--marker", opts.marker);
    if (opts.answer) remoteArgs.push("--respond");
    remoteArgs.push(opts.pane);
  }
  const quotedArgs = remoteArgs.map(shellQuote).join(" ");
  const trailingArg = opts.mode === "send" ? ' "$TMP_MSG"' : "";
  lines.push(
    `if [ -n "\${LANE_REMOTE_BIN:-}" ]; then "$LANE_REMOTE_BIN" ${quotedArgs}${trailingArg}; ` +
      `elif command -v lane-control >/dev/null 2>&1; then lane-control ${quotedArgs}${trailingArg}; ` +
      `else bun ${shellQuote(localCli)} ${quotedArgs}${trailingArg}; fi`,
  );
  const workflowTimeout = opts.mode === "send" && opts.workflow
    ? ((opts.timeoutSec ?? Number(env.LANE_SEND_TIMEOUT ?? 60)) +
      (opts.waitDeliverySec ?? opts.workflowTimeoutSec ?? 120) + (opts.workflowTimeoutSec ?? 120) + 30) * 1000
    : 300_000;
  const res = await runRemoteBash(runner, lines.join("\n") + "\n", env, Math.max(300_000, workflowTimeout));
  if (res.stdout.trimEnd()) out(res.stdout.trimEnd());
  if (res.stderr.trimEnd()) err(res.stderr.trimEnd());
  return res.code;
}
