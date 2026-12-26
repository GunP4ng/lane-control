import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveAdapterForModel } from "../adapters/index.ts";
import { homeDir, readDoriConfig } from "../config.ts";
import {
  buildShellCommand,
  checkRemoteHealth,
  defaultRunner,
  isRemoteHost,
  normalizePaneId,
  runRemoteBash,
  shellQuote,
} from "../exec.ts";
import { resolveHostEnvironment } from "../hosts.ts";
import {
  isHcPane,
  newLaneRuntime,
  paneRun,
  terminalCreate,
  type LaneRuntime,
} from "../runtime.ts";
import { ModelSpecError, type ParsedModel, type Runner } from "../types.ts";

export interface LaunchOptions {
  readonly key: string;
  readonly title: string;
  readonly brief: string;
  readonly workdir: string;
  readonly doneFile: string;
  readonly thread: string;
  readonly model: string;
  readonly cwd?: string;
  readonly briefGateCmd?: string;
  readonly noBriefGate?: boolean;
  readonly autoApproveTrust?: boolean;
  readonly host?: string;
  readonly pollIntervalMs?: number;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

function resolveBriefGateCommand(
  opts: LaunchOptions,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (opts.noBriefGate || env.LANE_BRIEF_GATE === "0") return null;
  if (opts.briefGateCmd) return opts.briefGateCmd;
  if (env.LANE_BRIEF_GATE_CMD && env.LANE_BRIEF_GATE_CMD.trim()) {
    return env.LANE_BRIEF_GATE_CMD.trim();
  }
  if (env.LANE_BRIEF_GATE === "1") {
    const localHook = join(homeDir(env), ".local", "bin", "brief-gate");
    return existsSync(localHook) ? localHook : "brief-gate";
  }
  return null;
}

function parsePaneFromDoriSync(syncOutput: string, key: string): string {
  for (const line of syncOutput.split(/\r?\n/)) {
    const parts = line.split(" | ");
    if (parts[0]?.trim() === key && parts[2]?.trim()) {
      return parts[2].trim();
    }
  }
  return "";
}

function parsePaneFromLaunchOut(out: string): string {
  const match = /^LAUNCHED \S+ (?:pane|session)=(\S+)/m.exec(out);
  return match?.[1] ?? "";
}

function launchPaneAddress(raw: string, runtime: LaneRuntime): string {
  const pane = normalizePaneId(raw);
  return runtime === "hc" && /^t[0-9a-z]+$/.test(pane) ? `hc:${pane}` : pane;
}

function doriLaunchEnv(
  env: Readonly<Record<string, string | undefined>>,
  runtime: LaneRuntime,
  spec: ParsedModel,
): Record<string, string | undefined> {
  const forced = { ...env, DORI_RUNTIME: runtime, DORI_LANE_RUNTIME: runtime, DORI_GATED: "1", HERDR_GATED: "1" };
  const configPath = env.DORI_CONFIG ?? join(homeDir(env), ".dori", "config.json");
  if (!existsSync(configPath)) return forced;
  const config: Record<string, unknown> = JSON.parse(readFileSync(configPath, "utf8"));
  const overrides: Record<string, unknown> = { laneRuntime: runtime };
  if (spec.harness === "omo") {
    // dori still owns launch and registration, but its goal/footer check is not evidence of receipt.
    overrides.goalMarker = "";
    overrides.startupWaitSeconds = 0;
    if (spec.effort) {
      const command = Array.isArray(config.agentCommand) ? [...config.agentCommand] :
        ["omo", "--model", "{model}", "{prompt}"];
      const index = command.indexOf("--thinking");
      if (index >= 0) command.splice(index + 1, 1, spec.effort);
      else command.splice(command.indexOf("{prompt}") >= 0 ? command.indexOf("{prompt}") : command.length, 0, "--thinking", spec.effort);
      overrides.agentCommand = command;
    }
  } else if (config.laneRuntime === undefined || config.laneRuntime === runtime) return forced;
  // Installed dori gives config.laneRuntime priority and does not read DORI_LANE_RUNTIME.
  // Keep the copy beside the original: dori uses the config's directory as its token home.
  // Retain it because a launched shell may inherit DORI_CONFIG.
  const launchConfig = join(dirname(configPath), `.lane-control-${randomBytes(16).toString("hex")}.json`);
  writeFileSync(launchConfig, JSON.stringify({ ...config, ...overrides }), { mode: 0o600, flag: "wx" });
  return { ...forced, DORI_CONFIG: resolve(launchConfig) };
}

function cliEntrypointPath(): string {
  return resolve(fileURLToPath(new URL("../cli.ts", import.meta.url)));
}

function briefFileName(key: string): string {
  return `brief-${key.replace(/[^A-Za-z0-9._-]/g, "_")}.md`;
}

export async function runLaunch(opts: LaunchOptions): Promise<number> {
  const inputEnv = {
    ...(opts.env ?? process.env),
    ...(opts.host !== undefined ? { LANE_HOST: opts.host } : {}),
  };
  const runner = opts.runner ?? defaultRunner;
  const out = opts.out ?? ((line: string) => console.log(line));
  const err = opts.err ?? ((line: string) => console.error(line));

  let runtime: LaneRuntime;
  let env;
  try {
    env = resolveHostEnvironment(inputEnv);
    runtime = newLaneRuntime(env);
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return 2;
  }

  let adapter;
  let parsed;
  try {
    ({ adapter, parsed } = resolveAdapterForModel(opts.model));
  } catch (e) {
    if (e instanceof ModelSpecError) {
      err(e.message);
      return e.exitCode;
    }
    throw e;
  }

  const gateCmd = resolveBriefGateCommand(opts, env);
  if (gateCmd) {
    const gate = await runner([gateCmd, opts.brief, opts.model], { env, timeoutMs: 60_000 });
    if (gate.stdout.trimEnd()) out(gate.stdout.trimEnd());
    if (gate.stderr.trimEnd()) err(gate.stderr.trimEnd());
    if (gate.code !== 0) {
      out(`LAUNCH_REFUSED ${opts.key} (brief-gate failed)`);
      return 3;
    }
  }

  if (!existsSync(opts.brief)) {
    err(`LAUNCH_REFUSED ${opts.key} (brief file not found: ${opts.brief})`);
    return 2;
  }

  const cwd = opts.cwd || opts.workdir;
  const donePath = isAbsolute(opts.doneFile) ? opts.doneFile : join(opts.workdir, opts.doneFile);
  const doneSignal = `file ${donePath} json:.done=true`;

  if (isRemoteHost(env)) {
    const healthy = await checkRemoteHealth(runner, env);
    if (!healthy) {
      out(`LAUNCH_REFUSED ${opts.key} (desktop WSL unhealthy)`);
      return 4;
    }
    const briefBytes = readFileSync(opts.brief);
    const appendText = env.LANE_BRIEF_APPEND ?? "";
    const fullBytes = appendText
      ? Buffer.concat([briefBytes, Buffer.from(appendText, "utf8")])
      : briefBytes;
    const delim = `LANE_BRIEF_${randomBytes(16).toString("hex")}`;
    const remoteBrief = join(opts.workdir, briefFileName(opts.key));
    const localCli = cliEntrypointPath();
    const remoteArgs = [
      "launch",
      "--no-brief-gate",
      ...(opts.autoApproveTrust === false ? ["--no-auto-trust"] : []),
      opts.key,
      opts.title,
      remoteBrief,
      opts.workdir,
      donePath,
      opts.thread,
      opts.model,
      cwd,
    ];
    const remoteCmd = remoteArgs.map(shellQuote).join(" ");
    const script = [
      "set -euo pipefail",
      "umask 077",
      'NODE_BIN=$(ls -d "$HOME"/.nvm/versions/node/*/bin 2>/dev/null | sort -V | tail -n 1 || true)',
      'export PATH="${NODE_BIN:+$NODE_BIN:}$HOME/.bun/bin:$HOME/.local/bin:$PATH" HERDR_GATED=1 LANE_IN_REMOTE=1 LANE_HOST=local',
      `export LANE_RUNTIME=${runtime}`,
      `mkdir -p -- ${shellQuote(opts.workdir)}`,
      `base64 -d > ${shellQuote(remoteBrief)} <<'${delim}'`,
      fullBytes.toString("base64"),
      delim,
      `if [ -n "\${LANE_REMOTE_BIN:-}" ]; then "$LANE_REMOTE_BIN" ${remoteCmd}; ` +
        `elif command -v lane-control >/dev/null 2>&1; then lane-control ${remoteCmd}; ` +
        `else bun ${shellQuote(localCli)} ${remoteCmd}; fi`,
    ].join("\n") + "\n";

    const res = await runRemoteBash(runner, script, env);
    if (res.stdout.trimEnd()) out(res.stdout.trimEnd());
    if (res.stderr.trimEnd()) err(res.stderr.trimEnd());
    return res.code;
  }

  // Local execution on the target host.
  mkdirSync(opts.workdir, { recursive: true, mode: 0o700 });
  const targetBrief = join(opts.workdir, briefFileName(opts.key));
  const sourceBriefBytes = readFileSync(opts.brief);
  const appendText = env.LANE_BRIEF_APPEND ?? "";
  const stagedBytes = appendText
    ? Buffer.concat([sourceBriefBytes, Buffer.from(appendText, "utf8")])
    : sourceBriefBytes;
  if (resolve(opts.brief) !== resolve(targetBrief) || appendText.length > 0) {
    writeFileSync(targetBrief, stagedBytes, { mode: 0o600 });
  }

  const startupWaitSeconds = readDoriConfig(env).startupWaitSeconds;
  const gatedEnv = doriLaunchEnv(env, runtime, parsed);
  const sinceMs = Date.now();
  const initialPrompt = `Read and execute the lane brief at ${targetBrief} in full.`;
  const autoApproveTrust =
    opts.autoApproveTrust !== undefined
      ? opts.autoApproveTrust
      : env.LANE_AUTO_TRUST !== "0";

  if (adapter.launchMode === "dori-launch") {
    const plan = await adapter.buildLaunch({
      key: opts.key,
      title: opts.title,
      briefPath: targetBrief,
      doneSignal,
      thread: opts.thread,
      cwd,
      spec: parsed,
      env: gatedEnv,
    });
    const doriRes = await runner(
      [
        "dori",
        "launch",
        opts.key,
        "--title",
        opts.title,
        "--brief",
        targetBrief,
        "--done",
        doneSignal,
        "--thread",
        opts.thread,
        "--model",
        plan.doriModel ?? parsed.model,
        "--cwd",
        cwd,
      ],
      { env: gatedEnv, timeoutMs: 240_000 },
    );
    if (doriRes.stdout.trimEnd()) out(doriRes.stdout.trimEnd());
    if (doriRes.stderr.trimEnd()) err(doriRes.stderr.trimEnd());
    const launchedPane = parsePaneFromLaunchOut(doriRes.stdout);
    let pane = launchPaneAddress(launchedPane, runtime);
    if (doriRes.code !== 0 && !pane) {
      out(`DORI_LAUNCH_EXIT=${doriRes.code}`);
      return doriRes.code;
    }

    if (!pane) {
      const sync = await runner(["dori", "sync"], { env: gatedEnv, timeoutMs: 30_000 });
      pane = launchPaneAddress(parsePaneFromDoriSync(sync.stdout, opts.key), runtime);
    }
    out(`PANE=${pane}`);

    const ready = await adapter.waitReady({
      sinceMs,
      initialPrompt,
      key: opts.key,
      paneId: normalizePaneId(pane),
      cwd,
      spec: parsed,
      waitSeconds: startupWaitSeconds,
      autoApproveTrust,
      pollIntervalMs: opts.pollIntervalMs,
      runner,
      env: gatedEnv,
      sleep: opts.sleep,
    });
    if (ready.message) out(ready.message);
    return ready.exitCode;
  }

  // Adoption mode (agy, codex, and future third-party harnesses):
  // 1. Reuse official `dori launch --dry-run` for validation, lessons, and footer generation.
  const dryRun = await runner(
    [
      "dori",
      "launch",
      opts.key,
      "--title",
      opts.title,
      "--brief",
      targetBrief,
      "--done",
      doneSignal,
      "--thread",
      opts.thread,
      "--cwd",
      cwd,
      "--dry-run",
    ],
    { env: gatedEnv, timeoutMs: 60_000 },
  );
  if (dryRun.stderr.trimEnd()) err(dryRun.stderr.trimEnd());
  if (dryRun.code !== 0) {
    if (dryRun.stdout.trimEnd()) out(dryRun.stdout.trimEnd());
    return dryRun.code;
  }
  writeFileSync(targetBrief, dryRun.stdout, { mode: 0o600 });

  // 2. Ask the harness adapter for its launch command BEFORE opening any pane.
  let plan;
  try {
    plan = await adapter.buildLaunch({
      key: opts.key,
      title: opts.title,
      briefPath: targetBrief,
      doneSignal,
      thread: opts.thread,
      cwd,
      spec: parsed,
      env: gatedEnv,
    });
  } catch (e) {
    err(`LAUNCH_REFUSED ${opts.key}: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  if (!plan.argv || plan.argv.length === 0) {
    err(`LAUNCH_REFUSED ${opts.key}: adapter ${adapter.name} returned empty launch argv`);
    return 2;
  }

  // 3. Open a terminal on the selected runtime and adopt via official `dori adopt`.
  const doriCfg = readDoriConfig(gatedEnv);
  const { paneId } = await terminalCreate(runner, {
    runtime, workspace: doriCfg.laneWorkspace, cwd, label: opts.title,
  }, gatedEnv);
  out(`PANE=${paneId}`);

  const adopt = await runner(
    [
      "dori",
      "adopt",
      opts.key,
      "--pane",
      isHcPane(paneId) ? paneId : `herdr:${paneId}`,
      "--title",
      opts.title,
      "--brief",
      targetBrief,
      "--done",
      doneSignal,
      "--thread",
      opts.thread,
    ],
    { env: gatedEnv, timeoutMs: 30_000 },
  );
  if (adopt.stdout.trimEnd()) out(adopt.stdout.trimEnd());
  if (adopt.stderr.trimEnd()) err(adopt.stderr.trimEnd());
  if (adopt.code !== 0) return adopt.code;

  // 4. Start the harness inside the pane and run the adapter's readiness check.
  const shellCmd = buildShellCommand(plan.argv, plan.prependPath);
  await paneRun(runner, paneId, shellCmd, gatedEnv);
  if (plan.startupHint) {
    out(plan.startupHint.replace("{pane}", isHcPane(paneId) ? paneId.slice(3) : paneId));
  }

  const ready = await adapter.waitReady({
    sinceMs,
    initialPrompt,
    key: opts.key,
    paneId,
    cwd,
    spec: parsed,
    waitSeconds: doriCfg.startupWaitSeconds,
    autoApproveTrust,
    pollIntervalMs: opts.pollIntervalMs,
    runner,
    env: gatedEnv,
    sleep: opts.sleep,
  });
  if (ready.message) out(ready.message);
  return ready.exitCode;
}
