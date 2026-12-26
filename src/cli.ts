import { fileURLToPath } from "node:url";
import { runLifecycleCli } from "./cli-lifecycle.ts";
import { runLaunch } from "./ops/launch.ts";
import { runRecoverCli } from "./ops/recover.ts";
import { runSend } from "./ops/send.ts";
import { runWatchCli } from "./ops/watch.ts";
import type { HarnessName } from "./types.ts";

const USAGE = `lane-control — harness-neutral herdr lane control (omo, agy, codex, omp)

Usage:
  lane-control launch [options] <key> <title> <brief> <workdir> <done-file> <thread> <model> [cwd]
    --brief-gate <cmd>   Run optional brief-gate hook before launch
    --no-brief-gate      Disable brief-gate hook (same as LANE_BRIEF_GATE=0)
    --no-auto-trust      Do not auto-approve exact-cwd project trust dialog
    --host <name>        local | laptop | desktop | configured name (default: LANE_HOST or desktop)

  lane-control send [options] <pane> <instruction-file>
  lane-control send --amend [--force-amend] [--answer] <pane> <policy-instruction-file>
  lane-control send --answer <pane> <policy-answer-file>
  lane-control send [options] --text <msg> <pane>
  lane-control send --verify [--harness omo|agy|codex|omp] [--timeout N] <pane> <marker>
  lane-control send --check [--harness omo|agy|codex|omp] <session-path> <marker> <screen-file>
  lane-control send --stop <pane>
  lane-control send --command [--harness omo|agy|codex|omp] [--timeout N] <pane> "<slash command>"
    --wait-delivery N    Wait up to N seconds for an accepted queue item; never resend
    --workflow mass-ulw [--workflow-timeout N]  Require a new native OmO DAG receipt (default: 120s); never resend

  lane-control close <key> [--stopped REASON] [--note TEXT] [--lesson TEXT] [--evidence PATH] [--force] [--host NAME]
  lane-control status [key] [--all] [--host NAME]
  lane-control recover [--state-dir DIR] [--boot-id ID]
    Resume working herdr lanes after a host restart and verify prompt submission / turn start
  lane-control watch [--host NAME]... [--state-dir DIR] [--adopt-cursor DIR] [--interval SEC] [--late-after SEC] [--stall-after SEC]
    Run on the receiving computer: one line per lane report (DREPORT), open question or permission
    dialog (DQUESTION), hc lane idle or done without a done report, silent after --stall-after seconds (default 1800) or hc lane
    stuck in error for 2 minutes (DSTALL), late or later-delivered instruction (DINSTR) and watch
    problem (DWATCH)
`;

function parseHarness(value: string | undefined): HarnessName {
  if (value === "omo" || value === "agy" || value === "codex" || value === "omp") return value;
  throw new Error(`invalid --harness value: ${value ?? "(missing)"} (expected omo|agy|codex|omp)`);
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
    if (subcommand === "recover") {
      return await runRecoverCli(rest);
    }

    if (subcommand === "watch") {
      return await runWatchCli(rest);
    }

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
      if (rest[0] === "--amend" || rest[0] === "--answer") {
        const args = rest[0] === "--amend" ? rest.slice(1) : rest;
        const child = Bun.spawn(
          ["bash", fileURLToPath(new URL("./ops/instruction.sh", import.meta.url)), ...args],
          {
            env: {
              ...process.env,
              LANE_CONTROL_BIN: fileURLToPath(new URL("../bin/lane-control", import.meta.url)),
            },
            stdin: "ignore", stdout: "inherit", stderr: "inherit",
          },
        );
        return await child.exited;
      }
      let mode: "send" | "verify" | "check" | "stop" | "command" = "send";
      let harness: HarnessName | undefined;
      let timeoutSec: number | undefined;
      let answer = false;
      let waitDeliverySec: number | undefined;
      let workflow: "mass-ulw" | undefined;
      let workflowTimeoutSec: number | undefined;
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
        } else if (arg === "--command") {
          mode = "command";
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
        } else if (arg === "--respond") {
          answer = true;
        } else if (arg === "--workflow") {
          const value = needValue(rest, i, arg);
          if (value !== "mass-ulw") throw new Error("invalid --workflow value (expected mass-ulw)");
          workflow = value;
          i++;
        } else if (arg === "--workflow-timeout") {
          const value = Number(needValue(rest, i, arg));
          if (!Number.isFinite(value) || value < 0) throw new Error("invalid --workflow-timeout value");
          workflowTimeoutSec = value;
          i++;
        } else if (arg === "--wait-delivery") {
          const parsed = Number(needValue(rest, i, arg));
          if (!Number.isFinite(parsed) || parsed < 0) {
            console.error("invalid --wait-delivery value");
            return 2;
          }
          waitDeliverySec = parsed;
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

      if ((workflow && (mode !== "send" || answer || (harness && harness !== "omo"))) ||
        (workflowTimeoutSec !== undefined && !workflow)) {
        throw new Error("--workflow requires an ordinary omo send; --workflow-timeout requires --workflow");
      }

      if (mode === "check") {
        if (positionals.length !== 3) {
          console.log(
            "LANE_SEND_FAIL usage: lane-send --check [--harness omo|agy|codex|omp] <session-path> <marker> <screen-file>",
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
          waitDeliverySec,
        });
      }

      if (mode === "command") {
        if (text !== undefined || answer) {
          console.log("COMMAND_REFUSED cannot combine --command with --text or --respond");
          return 2;
        }
        if (positionals.length !== 2) {
          console.log(
            'COMMAND_REFUSED usage: lane-send --command [--harness omo|agy|codex|omp] [--timeout N] <pane> "<slash command>"',
          );
          return 2;
        }
        return await runSend({
          mode: "command",
          pane: positionals[0]!,
          command: positionals[1]!,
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
          answer,
          harness,
          timeoutSec,
          waitDeliverySec,
          marker,
          sendGateCmd,
          workflow,
          workflowTimeoutSec,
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
        answer,
        waitDeliverySec,
        harness,
        timeoutSec,
        marker,
        sendGateCmd,
        workflow,
        workflowTimeoutSec,
      });
    }

    if (subcommand === "close" || subcommand === "status") {
      return await runLifecycleCli(subcommand, rest);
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
  process.exit(await runCli(Bun.argv.slice(2)));
}
