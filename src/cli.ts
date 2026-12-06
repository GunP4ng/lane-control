import { runClose } from "./ops/close.ts";
import { runLaunch } from "./ops/launch.ts";
import { runSend } from "./ops/send.ts";
import type { HarnessName } from "./types.ts";

const USAGE = `lane-control — harness-neutral herdr lane control (omo, agy, codex)

Usage:
  lane-control launch [options] <key> <title> <brief> <workdir> <done-file> <thread> <model> [cwd]
    --brief-gate <cmd>   Run optional brief-gate hook before launch
    --no-brief-gate      Disable brief-gate hook (same as LANE_BRIEF_GATE=0)
    --no-auto-trust      Do not auto-approve exact-cwd project trust dialog
    --host <mode>        local | laptop | desktop (default: LANE_HOST or desktop)

  lane-control send [options] <pane> <instruction-file>
  lane-control send [options] --text <msg> <pane>
  lane-control send --verify [--harness omo|agy|codex] [--timeout N] <pane> <marker>
  lane-control send --check [--harness omo|agy|codex] <session-path> <marker> <screen-file>
  lane-control send --stop <pane>

  lane-control close <key> [--note TEXT] [--lesson TEXT] [--evidence PATH] [--host local|laptop|desktop]
`;

function parseHarness(value: string | undefined): HarnessName {
  if (value === "omo" || value === "agy" || value === "codex") return value;
  throw new Error(`invalid --harness value: ${value ?? "(missing)"} (expected omo|agy|codex)`);
}

function needValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined) throw new Error(`missing value for ${flag}`);
  return value;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "-h" || subcommand === "--help") {
    console.log(USAGE);
    return subcommand ? 0 : 2;
  }

  try {
    if (subcommand === "launch") {
      let briefGateCmd: string | undefined;
      let noBriefGate = false;
      let autoApproveTrust: boolean | undefined;
      let host: string | undefined;
      const positionals: string[] = [];

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;
        if (arg === "--brief-gate") {
          briefGateCmd = needValue(rest, i, arg);
          i++;
        } else if (arg === "--no-brief-gate") {
          noBriefGate = true;
        } else if (arg === "--no-auto-trust") {
          autoApproveTrust = false;
        } else if (arg === "--approve-trust") {
          autoApproveTrust = true;
        } else if (arg === "--host") {
          host = needValue(rest, i, arg);
          i++;
        } else if (arg === "--") {
          positionals.push(...rest.slice(i + 1));
          break;
        } else if (arg.startsWith("--")) {
          console.error(`unknown option: ${arg}`);
          return 2;
        } else {
          positionals.push(arg);
        }
      }

      if (positionals.length < 7 || positionals.length > 8) {
        console.error(
          "usage: lane-launch key title brief workdir done-file thread model [cwd]",
        );
        return 2;
      }

      const [key, title, brief, workdir, doneFile, thread, model, cwd] = positionals as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string | undefined,
      ];

      return await runLaunch({
        key,
        title,
        brief,
        workdir,
        doneFile,
        thread,
        model,
        cwd,
        briefGateCmd,
        noBriefGate,
        autoApproveTrust,
        host,
      });
    }

    if (subcommand === "send") {
      let mode: "send" | "verify" | "check" | "stop" = "send";
      let harness: HarnessName | undefined;
      let timeoutSec: number | undefined;
      let marker: string | undefined;
      let text: string | undefined;
      let sendGateCmd: string | undefined;
      const positionals: string[] = [];

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;
        if (arg === "--check") {
          mode = "check";
        } else if (arg === "--verify") {
          mode = "verify";
        } else if (arg === "--stop") {
          mode = "stop";
        } else if (arg === "--harness") {
          harness = parseHarness(needValue(rest, i, arg));
          i++;
        } else if (arg === "--timeout") {
          const parsed = Number(needValue(rest, i, arg));
          if (!Number.isFinite(parsed) || parsed < 0) {
            console.error("invalid --timeout value");
            return 2;
          }
          timeoutSec = parsed;
          i++;
        } else if (arg === "--marker") {
          marker = needValue(rest, i, arg);
          i++;
        } else if (arg === "--text") {
          text = needValue(rest, i, arg);
          i++;
        } else if (arg === "--send-gate") {
          sendGateCmd = needValue(rest, i, arg);
          i++;
        } else if (arg === "--") {
          positionals.push(...rest.slice(i + 1));
          break;
        } else if (arg.startsWith("--")) {
          console.error(`unknown option: ${arg}`);
          return 2;
        } else {
          positionals.push(arg);
        }
      }

      if (mode === "check") {
        if (positionals.length !== 3) {
          console.log(
            "LANE_SEND_FAIL usage: lane-send --check [--harness omo|agy|codex] <session-path> <marker> <screen-file>",
          );
          return 1;
        }
        return await runSend({
          mode: "check",
          harness: harness ?? "omo",
          sessionPath: positionals[0]!,
          marker: positionals[1]!,
          screenFile: positionals[2]!,
        });
      }

      if (mode === "stop") {
        if (positionals.length !== 1) {
          console.log("LANE_STOP_FAIL usage: lane-send --stop <pane>");
          return 1;
        }
        return await runSend({ mode: "stop", pane: positionals[0]! });
      }

      if (mode === "verify") {
        if (positionals.length !== 2) {
          console.log("LANE_SEND_FAIL usage: lane-send --verify <pane> <marker>");
          return 1;
        }
        return await runSend({
          mode: "verify",
          pane: positionals[0]!,
          marker: positionals[1]!,
          harness,
          timeoutSec,
        });
      }

      if (text !== undefined) {
        if (positionals.length !== 1) {
          console.log("LANE_SEND_FAIL usage: lane-send --text <msg> <pane>");
          return 1;
        }
        return await runSend({
          mode: "send",
          pane: positionals[0]!,
          text,
          harness,
          timeoutSec,
          marker,
          sendGateCmd,
        });
      }

      if (positionals.length !== 2) {
        console.log("LANE_SEND_FAIL usage: lane-send <pane> <instruction-file>");
        return 1;
      }
      return await runSend({
        mode: "send",
        pane: positionals[0]!,
        instructionFile: positionals[1]!,
        harness,
        timeoutSec,
        marker,
        sendGateCmd,
      });
    }

    if (subcommand === "close") {
      let note: string | undefined;
      let lesson: string | undefined;
      let evidence: string | undefined;
      let host: string | undefined;
      const positionals: string[] = [];

      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;
        if (arg === "--note") {
          note = needValue(rest, i, arg);
          i++;
        } else if (arg === "--lesson") {
          lesson = needValue(rest, i, arg);
          i++;
        } else if (arg === "--evidence") {
          evidence = needValue(rest, i, arg);
          i++;
        } else if (arg === "--host") {
          host = needValue(rest, i, arg);
          i++;
        } else if (arg === "--") {
          positionals.push(...rest.slice(i + 1));
          break;
        } else if (arg.startsWith("--")) {
          console.error(`unknown option: ${arg}`);
          return 2;
        } else {
          positionals.push(arg);
        }
      }

      if (positionals.length !== 1) {
        console.error("usage: lane-close <key> [--note TEXT] [--lesson TEXT] [--evidence PATH]");
        return 2;
      }
      return await runClose({
        key: positionals[0]!,
        note,
        lesson,
        evidence,
        host,
      });
    }

    console.error(`unknown subcommand: ${subcommand}`);
    console.error(USAGE);
    return 2;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
}

if (import.meta.main) {
  const code = await runCli(Bun.argv.slice(2));
  process.exit(code);
}
