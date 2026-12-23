import { statusLines } from "../dori.ts";
import {
  checkRemoteHealth, defaultRunner, isRemoteHost, runRemoteBash, shellQuote,
} from "../exec.ts";
import { resolveHostEnvironment } from "../hosts.ts";
import type { Runner } from "../types.ts";

export interface StatusOptions {
  readonly key?: string;
  /** Without a key, closed lanes are listed only when this is set. */
  readonly all?: boolean;
  readonly host?: string;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
}

export async function runStatus(opts: StatusOptions): Promise<number> {
  const inputEnv = {
    ...(opts.env ?? process.env), ...(opts.host !== undefined ? { LANE_HOST: opts.host } : {}),
  };
  const runner = opts.runner ?? defaultRunner;
  const out = opts.out ?? console.log;
  const err = opts.err ?? console.error;
  try {
    const env = resolveHostEnvironment(inputEnv);
    if (isRemoteHost(env)) {
      if (!(await checkRemoteHealth(runner, env))) {
        err("STATUS_REFUSED (desktop WSL unhealthy)");
        return 4;
      }
      const argv = [env.LANE_REMOTE_BIN || "lane-control", "status", ...(opts.key ? [opts.key] : []), ...(opts.all ? ["--all"] : [])];
      const script = [
        "set -euo pipefail",
        'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH" LANE_IN_REMOTE=1 LANE_HOST=local',
        argv.map(shellQuote).join(" "),
      ].join("\n") + "\n";
      const res = await runRemoteBash(runner, script, env);
      if (res.stdout.trimEnd()) out(res.stdout.trimEnd());
      if (res.stderr.trimEnd()) err(res.stderr.trimEnd());
      return res.code;
    }
    for (const line of await statusLines(opts.key, env, runner, opts.all ?? false)) out(line);
    return 0;
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    return 2;
  }
}
