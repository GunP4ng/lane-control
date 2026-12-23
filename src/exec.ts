import { accessSync, constants } from "node:fs";
import { join } from "node:path";
import { homeDir } from "./config.ts";
import { isBuiltinHost, validateRemoteDestination } from "./hosts.ts";
import type { ExecOptions, ExecResult, PaneInfo, Runner } from "./types.ts";

export function shellQuote(value: string): string {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildShellCommand(
  argv: readonly string[],
  prependPath?: readonly string[],
): string {
  const quoted = argv.map(shellQuote).join(" ");
  if (!prependPath || prependPath.length === 0) return quoted;
  const prefix = prependPath.map(shellQuote).join(":");
  return `PATH=${prefix}:"$PATH" ${quoted}`;
}

export const defaultRunner: Runner = async (
  argv: readonly string[],
  opts: ExecOptions = {},
): Promise<ExecResult> => {
  const child = Bun.spawn([...argv], {
    cwd: opts.cwd,
    env: opts.env as Record<string, string | undefined> | undefined,
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: opts.timeoutMs ?? 240_000,
    killSignal: "SIGTERM",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
};

/** Call with the environment returned by resolveHostEnvironment. */
export function isRemoteHost(env: Readonly<Record<string, string | undefined>>): boolean {
  const host = env.LANE_HOST ?? "desktop";
  if (host === "local" || host === "laptop" || env.LANE_IN_REMOTE === "1") return false;
  if (!isBuiltinHost(host)) return true;
  const checker = join(homeDir(env), ".local", "bin", "wsl-health-check");
  try {
    accessSync(checker, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export async function checkRemoteHealth(
  runner: Runner,
  env: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  if (!isBuiltinHost(env.LANE_HOST ?? "desktop")) return true;
  const checker = join(homeDir(env), ".local", "bin", "wsl-health-check");
  const result = await runner([checker], { env, timeoutMs: 30_000 });
  return result.code === 0;
}

export async function runRemoteBash(
  runner: Runner,
  script: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs = 300_000,
): Promise<ExecResult> {
  const sshHost = env.LANE_SSH_HOST;
  if (!sshHost) return { code: 2, stdout: "", stderr: "LANE_SSH_HOST is not set (user@host of the remote WSL machine)" };
  const wslDistro = env.LANE_WSL_DISTRO || "Ubuntu-24.04";
  validateRemoteDestination(sshHost, wslDistro);
  const remoteBin = env.LANE_REMOTE_BIN
    ? `export LANE_REMOTE_BIN=${shellQuote(env.LANE_REMOTE_BIN)}\n` : "";
  return runner(
    ["ssh", "-o", "ConnectTimeout=10", sshHost, `wsl --cd ~ -d ${wslDistro} -- bash -s`],
    { env, stdin: remoteBin + script, timeoutMs },
  );
}

export function normalizePaneId(raw: string): string {
  return raw.replace(/^herdr:/, "");
}

export function isHerdrPaneId(paneId: string): boolean {
  return /^w[A-Za-z0-9]+:p[A-Za-z0-9]+$/.test(paneId);
}

export async function herdrTabCreate(
  runner: Runner,
  workspace: string,
  cwd: string,
  label: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ paneId: string; tabId?: string }> {
  const res = await runner(
    ["herdr", "tab", "create", "--workspace", workspace, "--cwd", cwd, "--label", label, "--no-focus"],
    { env: { ...env, HERDR_GATED: "1" }, timeoutMs: 30_000 },
  );
  if (res.code !== 0) {
    throw new Error(`herdr tab create failed: ${(res.stderr || res.stdout).trim()}`);
  }
  const data = JSON.parse(res.stdout) as {
    result?: { root_pane?: { pane_id?: string }; tab?: { tab_id?: string } };
  };
  const paneId = data.result?.root_pane?.pane_id;
  if (!paneId) throw new Error(`herdr tab create returned no pane_id: ${res.stdout.trim()}`);
  return { paneId, tabId: data.result?.tab?.tab_id };
}

export async function herdrPaneRun(
  runner: Runner,
  paneId: string,
  command: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const res = await runner(["herdr", "pane", "run", paneId, command], {
    env: { ...env, HERDR_GATED: "1" },
    timeoutMs: 30_000,
  });
  if (res.code !== 0) {
    throw new Error(`herdr pane run failed: ${(res.stderr || res.stdout).trim()}`);
  }
}

export async function herdrPaneGet(
  runner: Runner,
  paneId: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<PaneInfo | null> {
  const res = await runner(["herdr", "pane", "get", paneId], { env, timeoutMs: 15_000 });
  if (res.code !== 0) return null;
  const data = JSON.parse(res.stdout) as {
    result?: {
      pane?: {
        pane_id?: string;
        cwd?: string;
        agent?: string | null;
        agent_status?: string | null;
        agent_session?: { value?: string | null } | null;
      };
    };
  };
  const pane = data.result?.pane;
  if (!pane) return null;
  return {
    paneId: pane.pane_id ?? paneId,
    cwd: pane.cwd,
    agent: pane.agent ?? null,
    agentStatus: pane.agent_status ?? null,
    agentSessionId: pane.agent_session?.value ?? null,
  };
}

export interface HerdrPaneReadOptions {
  readonly source?: "visible" | "recent" | "recent-unwrapped" | "detection";
  readonly lines?: number;
  readonly format?: "text" | "ansi";
}

export async function herdrPaneRead(
  runner: Runner,
  paneId: string,
  env: Readonly<Record<string, string | undefined>>,
  opts: HerdrPaneReadOptions = {},
): Promise<string> {
  const argv = [
    "herdr", "pane", "read", paneId,
    "--source", opts.source ?? "visible",
    "--format", opts.format ?? "text",
  ];
  if (opts.lines !== undefined) argv.push("--lines", String(opts.lines));
  const res = await runner(
    argv,
    { env, timeoutMs: 15_000 },
  );
  if (res.code !== 0) {
    throw new Error(`herdr pane read failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout;
}

export async function herdrPaneSendText(
  runner: Runner,
  paneId: string,
  text: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const res = await runner(["herdr", "pane", "send-text", paneId, text], {
    env: { ...env, HERDR_GATED: "1" },
    timeoutMs: 15_000,
  });
  if (res.code !== 0) {
    throw new Error(`herdr pane send-text failed: ${(res.stderr || res.stdout).trim()}`);
  }
}

export async function herdrPaneSendKeys(
  runner: Runner,
  paneId: string,
  keys: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const res = await runner(["herdr", "pane", "send-keys", paneId, keys], {
    env: { ...env, HERDR_GATED: "1" },
    timeoutMs: 15_000,
  });
  if (res.code !== 0) {
    throw new Error(`herdr pane send-keys failed: ${(res.stderr || res.stdout).trim()}`);
  }
}
