import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRemoteSend } from "../src/ops/send-remote.ts";
import type { Runner } from "../src/types.ts";
import { defaultRunner } from "../src/exec.ts";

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

const workflowRoots: string[] = [];
afterEach(() => { for (const root of workflowRoots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test.each([true, false])("remote workflow real CLI requires a native receipt: %s", async (native) => {
  const home = mkdtempSync(join(tmpdir(), "lane-remote-workflow-"));
  workflowRoots.push(home);
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(join(home, ".local/bin/herdr"),
    readFileSync(join(import.meta.dir, "fixtures/workflow-herdr.ts")), { mode: 0o755 });
  if (native) writeFileSync(join(home, "native"), "");
  const runner: Runner = async (argv, opts) => {
    if (argv[0] !== "ssh") return { code: 0, stdout: "", stderr: "" };
    const script = opts?.stdin ?? "";
    const source = new URL("../src/cli.ts", import.meta.url).pathname;
    const prelude = `lane-control() { bun '${source}' "$@"; }\n`;
    return defaultRunner(["bash", "-s"], {
      env: { ...process.env, HOME: home, LANE_HOST: "local" },
      stdin: prelude + script,
    });
  };
  const out: string[] = [];
  const errors: string[] = [];
  const code = await runRemoteSend({
    mode: "send", workflow: "mass-ulw", workflowTimeoutSec: 0,
    pane: "w1:p1", text: "Do nothing.",
  }, { ...process.env, HOME: home, LANE_SSH_HOST: "selected-host" },
  runner, (line) => out.push(line), (line) => errors.push(line));
  expect(code).toBe(native ? 0 : 1);
  expect(out.join("\n")).toContain(native ? "WORKFLOW_OK w1:p1 mass-ulw dag_1234-abcd" : "WORKFLOW_UNCONFIRMED ");
  expect(readFileSync(join(home, "submissions"), "utf8")).toBe("sent\n");
  expect(errors).toEqual([]);
});

test("remote workflow transport deadline includes delivery and receipt waits", async () => {
  let timeoutMs: number | undefined;
  const runner: Runner = async (argv, opts) => {
    if (argv[0] === "ssh") timeoutMs = opts?.timeoutMs;
    return { code: 0, stdout: "", stderr: "" };
  };
  await runRemoteSend({
    mode: "send", workflow: "mass-ulw", workflowTimeoutSec: 200, pane: "w1:p1", text: "Receipt QA.",
  }, { HOME: "/tmp/fixture-home", LANE_SSH_HOST: "selected-host" }, runner, () => {}, () => {});
  expect(timeoutMs).toBe(490_000);
});
