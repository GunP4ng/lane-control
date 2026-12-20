import { runClose } from "./ops/close.ts";
import { runStatus } from "./ops/status.ts";

export async function runLifecycleCli(command: "close" | "status", args: readonly string[]): Promise<number> {
  let note: string | undefined;
  let lesson: string | undefined;
  let evidence: string | undefined;
  let stopped: string | undefined;
  let host: string | undefined;
  let all = false;
  let force = false;
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) break;
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--host" || (command === "close" &&
        ["--note", "--lesson", "--evidence", "--stopped"].includes(arg))) {
      const value = args[++i];
      if (value === undefined) throw new Error(`missing value for ${arg}`);
      switch (arg) {
        case "--host": host = value; break;
        case "--note": note = value; break;
        case "--lesson": lesson = value; break;
        case "--evidence": evidence = value; break;
        case "--stopped": stopped = value; break;
      }
    } else if (command === "status" && arg === "--all") {
      all = true;
    } else if (command === "close" && arg === "--force") {
      force = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }
  if (command === "status") {
    if (positionals.length > 1) throw new Error("usage: lane-status [key] [--all] [--host local|laptop|desktop]");
    return runStatus({ key: positionals[0], all, host });
  }
  const key = positionals[0];
  if (positionals.length !== 1 || !key) {
    throw new Error("usage: lane-close <key> [--stopped REASON] [--note TEXT] [--lesson TEXT] [--evidence PATH] [--force]");
  }
  return runClose({ key, note, lesson, evidence, stopped, force, host });
}
