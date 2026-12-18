import { expect, test } from "bun:test";
import { runRemoteSend } from "../src/ops/send-remote.ts";
import type { Runner } from "../src/types.ts";

test("remote answer health checks the selected target and refuses before SSH when unhealthy", async () => {
  const calls: string[] = [];
  const runner: Runner = async (argv, opts) => {
    calls.push(argv[0] ?? "");
    expect(opts?.env?.WSL_HEALTH_HOST).toBe("selected-host");
    expect(opts?.env?.WSL_HEALTH_DISTRO).toBe("selected-distro");
    return { code: 1, stdout: "", stderr: "unhealthy" };
  };
  const out: string[] = [];
  const code = await runRemoteSend({
    mode: "send", answer: true, pane: "w1:p1", text: "2\ncomment",
  }, {
    HOME: "/tmp/fixture-home", LANE_SSH_HOST: "selected-host", LANE_WSL_DISTRO: "selected-distro",
  }, runner, (line) => out.push(line), () => {});
  expect(code).toBe(4);
  expect(calls).toEqual(["/tmp/fixture-home/.local/bin/wsl-health-check"]);
  expect(out).toEqual(["LANE_SEND_FAIL desktop WSL unhealthy"]);
});

test("remote transport forwards --command options and the raw slash command as argv", async () => {
  let script = "";
  const runner: Runner = async (argv, opts) => {
    if (argv[0] !== "ssh") return { code: 0, stdout: "", stderr: "" };
    script = opts?.stdin ?? "";
    return { code: 0, stdout: "COMMAND_OK w1:p1 /fast on ⚡\n", stderr: "" };
  };
  const out: string[] = [];
  const code = await runRemoteSend({
    mode: "command", harness: "omo", timeoutSec: 5, pane: "w1:p1", command: "/fast on",
  }, { HOME: "/tmp/fixture-home", LANE_SSH_HOST: "selected-host" },
  runner, (line) => out.push(line), () => {});
  expect(script).toContain("send --command --harness omo --timeout 5 w1:p1 '/fast on'");
  expect(code).toBe(0);
  expect(out).toEqual(["COMMAND_OK w1:p1 /fast on ⚡"]);
});

test("remote transport forwards answer and delivery-wait options and preserves queued exit 3", async () => {
  let script = "";
  const runner: Runner = async (argv, opts) => {
    if (argv[0] !== "ssh") return { code: 0, stdout: "", stderr: "" };
    script = opts?.stdin ?? "";
    return { code: 3, stdout: "LANE_SEND_QUEUED accepted; do not resend\n", stderr: "" };
  };
  const out: string[] = [];
  const code = await runRemoteSend({
    mode: "send", answer: true, waitDeliverySec: 15, pane: "w1:p1", text: "2\nliteral $(false)",
  }, { HOME: "/tmp/fixture-home", LANE_SSH_HOST: "selected-host" },
  runner, (line) => out.push(line), () => {});
  // These strings cross the Bash/TypeScript CLI contract.
  expect(script).toContain("send --wait-delivery 15 --respond w1:p1");
  expect(script).not.toContain("literal $(false)");
  expect(code).toBe(3);
  expect(out).toEqual(["LANE_SEND_QUEUED accepted; do not resend"]);
});
