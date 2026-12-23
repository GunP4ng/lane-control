import {
  checkRemoteHealth,
  defaultRunner,
  isRemoteHost,
  runRemoteBash,
  shellQuote,
} from "../exec.ts";
import { resolveHostEnvironment } from "../hosts.ts";
import type { Runner } from "../types.ts";
import { markStopped } from "../dori.ts";
import { reconcilePendingInstructions } from "./pending-instructions.ts";

export interface CloseOptions {
  readonly key: string;
  readonly stopped?: string;
  readonly note?: string;
  readonly lesson?: string;
  readonly evidence?: string;
  readonly force?: boolean;
  readonly host?: string;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
}

/**
 * Closes a lane strictly through the official `dori close` CLI so Done signals
 * are always verified live and registry/tab/worktree cleanup stays owned by dori.
 */
export async function runClose(opts: CloseOptions): Promise<number> {
  const inputEnv = {
    ...(opts.env ?? process.env),
    ...(opts.host !== undefined ? { LANE_HOST: opts.host } : {}),
  };
  const runner = opts.runner ?? defaultRunner;
  const out = opts.out ?? ((line: string) => console.log(line));
  const err = opts.err ?? ((line: string) => console.error(line));

  if (!opts.key || !opts.key.trim()) {
    err("usage: lane-close <key> [--note TEXT] [--lesson TEXT] [--evidence PATH] [--force]");
    return 2;
  }

  let env;
  try {
    env = resolveHostEnvironment(inputEnv);
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    return 2;
  }

  const argv = ["dori", "close", opts.key];
  if (opts.note !== undefined) argv.push("--note", opts.note);
  if (opts.lesson !== undefined) argv.push("--lesson", opts.lesson);
  if (opts.evidence !== undefined) argv.push("--evidence", opts.evidence);

  if (isRemoteHost(env)) {
    const healthy = await checkRemoteHealth(runner, env);
    if (!healthy) {
      out(`CLOSE_REFUSED ${opts.key} (desktop WSL unhealthy)`);
      return 4;
    }
    const remoteArgv = [
      env.LANE_REMOTE_BIN || "lane-control", "close", opts.key,
      ...(opts.stopped === undefined ? [] : ["--stopped", opts.stopped]),
      ...(opts.force ? ["--force"] : []),
      ...argv.slice(3),
    ];
    const script = [
      "set -euo pipefail",
      'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH" HERDR_GATED=1 LANE_IN_REMOTE=1 LANE_HOST=local',
      remoteArgv.map(shellQuote).join(" "),
    ].join("\n") + "\n";
    const res = await runRemoteBash(runner, script, env);
    if (res.stdout.trimEnd()) out(res.stdout.trimEnd());
    if (res.stderr.trimEnd()) err(res.stderr.trimEnd());
    return res.code;
  }

  const pending = await reconcilePendingInstructions(opts.key, env);
  if (pending.pending > 0 && !opts.force) {
    out(`LANE_CLOSE_BLOCKED pending_instructions=${pending.pending}`);
    return 2;
  }

  if (opts.stopped !== undefined) {
    try {
      await markStopped({ key: opts.key, reason: opts.stopped }, env);
    } catch (error) {
      err(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }
  const res = await runner(argv, { env: { ...env, HERDR_GATED: "1" }, timeoutMs: 120_000 });
  if (res.stdout.trimEnd()) out(res.stdout.trimEnd());
  if (res.stderr.trimEnd()) err(res.stderr.trimEnd());
  return res.code;
}
