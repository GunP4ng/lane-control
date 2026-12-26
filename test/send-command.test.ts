import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractCommandFooter,
  parseAllowedCommand,
  verifyCommandFooter,
} from "../src/ops/send-command.ts";
import { runSend } from "../src/ops/send.ts";
import type { Runner } from "../src/types.ts";
import { writeStartupSession } from "./fixtures/startup-session.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lane-control-command-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function omoFooter(
  model: string,
  opts: { fast?: boolean; account?: string; level?: string; draft?: string } = {},
): string {
  const level = opts.level ?? "low";
  const fast = opts.fast ? "⚡ " : "";
  const account = opts.account ? `@${opts.account}` : "";
  const draft = opts.draft ? ` ${opts.draft}` : "";
  return [
    `❯${draft}`,
    "────────────",
    `~/work • 10K/200K (5%) • (chatgpt-subscription${account}) ${fast}${model}:${level} • effort ${level}`,
  ].join("\n");
}

function codexScreen(model: string): string {
  return [
    "› Ask Codex to do anything",
    `  ${model} low · /tmp/target · Context 2% used · Standard`,
  ].join("\n");
}

function commandRunner(state: {
  agent?: string;
  screen: string;
  onRun?: (command: string) => string;
  sessionHome?: string;
  modelChange?: string;
}) {
  const calls: Array<{ argv: readonly string[]; herdrGated: string | undefined }> = [];
  let screen = state.screen;
  const transcript = state.sessionHome ? writeStartupSession(state.agent === "codex" ? "codex" : "omo",
    state.sessionHome, "/tmp/fixture", state.agent === "codex" ? "old-model" : "provider/old-model", "low", "Example") : undefined;
  const runner: Runner = async (argv, opts) => {
    calls.push({ argv, herdrGated: opts?.env?.HERDR_GATED });
    if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "get") {
      return {
        code: 0,
        stdout: JSON.stringify({
          result: {
            pane: {
              pane_id: argv[3],
              cwd: "/tmp/fixture",
              agent: state.agent ?? "pi",
              agent_status: "idle",
            },
          },
        }),
        stderr: "",
      };
    }
    if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "read") {
      return { code: 0, stdout: screen, stderr: "" };
    }
    if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "run") {
      if (state.onRun) screen = state.onRun(argv[4] ?? "");
      if (transcript && state.modelChange) appendFileSync(transcript, JSON.stringify(state.agent === "codex"
        ? { type: "turn_context", timestamp: new Date().toISOString(), payload: { cwd: "/tmp/fixture", model: state.modelChange, effort: "low" } }
        : { type: "model_change", timestamp: new Date().toISOString(), provider: state.modelChange.split("/")[0], modelId: state.modelChange.slice(state.modelChange.indexOf("/") + 1) }) + "\n");
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected argv: ${argv.join(" ")}` };
  };
  return { runner, calls };
}

function readLog(root: string): string[] {
  return readFileSync(join(root, ".local", "state", "lane-send.log"), "utf8").trim().split("\n");
}

describe("send --command allowlist", () => {
  test("accepts only the three slash command shapes", () => {
    const accepted = [
      "/model chatgpt-subscription/gpt-6.1-sol",
      "/model lmstudio/unsloth/qwen3.5-35b-a3b",
      "/account chatgpt-subscription pin sol-1",
      "/account claude-sdk-oauth pin Work_Account2",
      "/fast on",
      "/fast off",
    ];
    for (const raw of accepted) {
      expect(parseAllowedCommand(raw).ok).toBe(true);
    }
  });

  test("rejects other commands, free text, bad arguments and newlines", () => {
    const rejected = [
      "/model chatgpt-subscription/gpt-6.1-sol please",
      "/model chatgpt-subscription/",
      "/model /gpt-6.1-sol",
      "/model",
      "/account chatgpt-subscription pin",
      "/account chatgpt-subscription list",
      "/account chatgpt-subscription pin bad name",
      "/account chatgpt-subscription pin -bad",
      "/fast",
      "/fast on now",
      "/fast yes",
      "/stop",
      "/compact",
      "hello",
      "/fast on\n/fast off",
      "/fast on\r",
      " /fast on",
      "/fast on ",
      "/model chatgpt-subscription/gpt-6.1-sol; rm -rf /",
    ];
    for (const raw of rejected) {
      expect(parseAllowedCommand(raw).ok).toBe(false);
    }
  });

  test("refuses invalid commands before touching the pane or writing a receipt", async () => {
    const root = makeTempDir();
    let called = 0;
    const runner: Runner = async () => {
      called++;
      return { code: 0, stdout: "", stderr: "" };
    };
    for (const bad of ["/compact", "/fast on\n/fast off", "/model openai/gpt-4 extra"]) {
      const out: string[] = [];
      const code = await runSend({
        mode: "command",
        pane: "w5Q:p12",
        command: bad,
        timeoutSec: 0,
        runner,
        env: { HOME: root, LANE_HOST: "local" },
        out: (line) => out.push(line),
      });
      expect(code).toBe(2);
      expect(out[0]).toMatch(/^COMMAND_REFUSED /);
    }
    expect(called).toBe(0);
    expect(existsSync(join(root, ".local", "state", "lane-send.log"))).toBe(false);
  });
});

describe("send --command footer verification", () => {
  test("extracts footer text below the prompt box for omo and agy", () => {
    expect(extractCommandFooter(omoFooter("gpt-6-sol"), "omo")).toContain("gpt-6-sol:low");
    const agyScreen = [
      "────────────────────────────────────────",
      "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      "────────────────────────────────────────",
      "esc to cancel  auto · Gemini 4 Neon · high",
    ].join("\n");
    expect(extractCommandFooter(agyScreen, "agy")).toContain("esc to cancel");
  });

  test("omo /model sends raw HERDR_GATED pane run and confirms a fresh model record", async () => {
    const root = makeTempDir();
    const command = "/model chatgpt-subscription/gpt-6.1-sol";
    const fixture = commandRunner({
      screen: omoFooter("gpt-6-sol"),
      sessionHome: root, modelChange: "chatgpt-subscription/gpt-6.1-sol",
      onRun: () => omoFooter("gpt-6-sol"),
    });
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command,
      timeoutSec: 2,
      pollIntervalMs: 1,
      runner: fixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (line) => out.push(line),
    });

    expect(code).toBe(0);
    const receipt = `COMMAND_OK w5Q:p12 ${command} model=chatgpt-subscription/gpt-6.1-sol`;
    expect(out).toEqual([receipt]);
    const runCall = fixture.calls.find((call) => call.argv[2] === "run");
    expect(runCall?.argv).toEqual(["herdr", "pane", "run", "w5Q:p12", command]);
    expect(runCall?.herdrGated).toBe("1");
    expect(fixture.calls.some((call) => call.argv[2] === "send-text" || call.argv[2] === "send-keys")).toBe(false);

    const log = readLog(root);
    expect(log).toHaveLength(3);
    expect(log[0]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z w5Q:p12 command$/);
    expect(log[1]).toBe(command);
    expect(log[2]).toBe(receipt);
  });

  test("omo /account confirms @name in the footer including display-name labels", async () => {
    const root = makeTempDir();
    const command = "/account chatgpt-subscription pin sol-1";
    const fixture = commandRunner({
      screen: omoFooter("gpt-6-sol"),
      onRun: () => omoFooter("gpt-6-sol", { account: "Sol (sol-1)" }),
    });
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command,
      timeoutSec: 2,
      pollIntervalMs: 1,
      runner: fixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (line) => out.push(line),
    });

    expect(code).toBe(0);
    expect(out).toEqual([`COMMAND_OK w5Q:p12 ${command} @Sol (sol-1)`]);
  });

  test("omo /fast on waits for ⚡ and /fast off confirms the marker is gone", async () => {
    const root = makeTempDir();
    const onFixture = commandRunner({
      screen: omoFooter("gpt-6-sol"),
      onRun: () => omoFooter("gpt-6-sol", { fast: true }),
    });
    const onOut: string[] = [];
    const onCode = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command: "/fast on",
      timeoutSec: 2,
      pollIntervalMs: 1,
      runner: onFixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (line) => onOut.push(line),
    });
    expect(onCode).toBe(0);
    expect(onOut).toEqual(["COMMAND_OK w5Q:p12 /fast on ⚡"]);

    const offFooter = omoFooter("gpt-6-sol");
    const offFixture = commandRunner({
      screen: omoFooter("gpt-6-sol", { fast: true }),
      onRun: () => offFooter,
    });
    const offOut: string[] = [];
    const offCode = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command: "/fast off",
      timeoutSec: 2,
      pollIntervalMs: 1,
      runner: offFixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (line) => offOut.push(line),
    });
    expect(offCode).toBe(0);
    expect(offOut[0]!.startsWith("COMMAND_OK w5Q:p12 /fast off ")).toBe(true);
    expect(offOut[0]).not.toContain("⚡");
    expect(offOut[0]).toContain("gpt-6-sol:low");
  });

  test("matches only the primary footer line, not fallback or extension status lines", () => {
    const footer = [
      "~/work • 10K/200K (5%) (opengateway) deepseek/deepseek-v4.1-flash-eco",
      "(😺 OmO Native by Q Kim) fallback: chatgpt-subscription/gpt-6-sol ⚡ ultraworking",
    ].join("\n");
    const wrongModel = parseAllowedCommand("/model chatgpt-subscription/gpt-6-sol");
    const rightModel = parseAllowedCommand("/model opengateway/deepseek/deepseek-v4.1-flash-eco");
    const fastOn = parseAllowedCommand("/fast on");
    const fastOff = parseAllowedCommand("/fast off");
    if (!wrongModel.ok || !rightModel.ok || !fastOn.ok || !fastOff.ok) throw new Error("fixture parse failed");
    expect(verifyCommandFooter(wrongModel.command, footer).ok).toBe(false);
    expect(verifyCommandFooter(rightModel.command, footer)).toEqual({
      ok: true,
      fragment: "deepseek/deepseek-v4.1-flash-eco",
    });
    expect(verifyCommandFooter(fastOn.command, footer).ok).toBe(false);
    expect(verifyCommandFooter(fastOff.command, footer).ok).toBe(true);
    const simpleAccount = parseAllowedCommand("/account chatgpt-subscription pin sol-1");
    if (!simpleAccount.ok) throw new Error("fixture parse failed");
    expect(verifyCommandFooter(simpleAccount.command, "(chatgpt-subscription@sol-1) gpt-6-sol:low")).toEqual({
      ok: true,
      fragment: "@sol-1",
    });
  });

  test("codex model confirmation uses the native turn context for --harness codex", async () => {
    const root = makeTempDir();
    const command = "/model openai/gpt-6.1-sol";
    const fixture = commandRunner({
      agent: "codex",
      sessionHome: root, modelChange: "gpt-6.1-sol",
      screen: codexScreen("GPT-6-Sol"),
      onRun: () => codexScreen("GPT-6.1-Sol"),
    });
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command,
      harness: "codex",
      timeoutSec: 2,
      pollIntervalMs: 1,
      runner: fixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(out).toEqual([`COMMAND_OK w5Q:p12 ${command} model=gpt-6.1-sol`]);
  });
});

describe("send --command unconfirmed paths", () => {
  test("times out with COMMAND_UNCONFIRMED and records the failed receipt", async () => {
    const root = makeTempDir();
    const command = "/model chatgpt-subscription/gpt-6.1-sol";
    const fixture = commandRunner({ sessionHome: root, screen: omoFooter("gpt-6-sol"), onRun: () => omoFooter("gpt-6-sol") });
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command,
      timeoutSec: 0,
      pollIntervalMs: 1,
      runner: fixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (line) => out.push(line),
    });
    expect(code).toBe(1);
    const receipt = out.at(-1)!;
    expect(
      receipt.startsWith(`COMMAND_UNCONFIRMED w5Q:p12 ${command} no new model change in the session record`),
    ).toBe(true);
    const log = readLog(root);
    expect(log[1]).toBe(command);
    expect(log[2]).toBe(receipt);
  });

  test("does not treat echoed command text in the prompt box as the footer model", async () => {
    const root = makeTempDir();
    const command = "/model chatgpt-subscription/gpt-6.1-sol";
    const fixture = commandRunner({
      sessionHome: root,
      screen: omoFooter("gpt-6-sol"),
      onRun: (sent) => omoFooter("gpt-6-sol", { draft: sent }),
    });
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command,
      timeoutSec: 0,
      pollIntervalMs: 1,
      runner: fixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (line) => out.push(line),
    });
    expect(code).toBe(1);
    expect(out.at(-1)!.startsWith(`COMMAND_UNCONFIRMED w5Q:p12 ${command} no new model change in the session record`)).toBe(
      true,
    );
    expect(verifyCommandFooter(parseAllowedCommandOk(command), omoFooter("gpt-6-sol"))).toMatchObject({ ok: false });
  });

  test("waiting for /fast off fails when ⚡ remains in the footer", async () => {
    const root = makeTempDir();
    const fixture = commandRunner({
      screen: omoFooter("gpt-6-sol", { fast: true }),
      onRun: () => omoFooter("gpt-6-sol", { fast: true }),
    });
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command: "/fast off",
      timeoutSec: 0,
      pollIntervalMs: 1,
      runner: fixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (line) => out.push(line),
    });
    expect(code).toBe(1);
    expect(
      out
        .at(-1)!
        .startsWith("COMMAND_UNCONFIRMED w5Q:p12 /fast off footer still shows the fast marker ⚡"),
    ).toBe(true);
  });

  test("refuses without sending when the input box already holds a draft", async () => {
    const root = makeTempDir();
    const fixture = commandRunner({ screen: omoFooter("gpt-6-sol", { draft: "draft text" }) });
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command: "/fast on",
      timeoutSec: 0,
      runner: fixture.runner,
      env: { HOME: root, LANE_HOST: "local" },
      out: (line) => out.push(line),
    });
    expect(code).toBe(1);
    expect(out.at(-1)).toContain("input box already holds text: draft text");
    expect(fixture.calls.some((call) => call.argv[2] === "run")).toBe(false);
    expect(existsSync(join(root, ".local", "state", "lane-send.log"))).toBe(false);
  });

  test("records the returned receipt in the local send log for a remote command", async () => {
    const root = makeTempDir();
    mkdirSync(join(root, ".local", "bin"), { recursive: true });
    const checker = join(root, ".local", "bin", "wsl-health-check");
    writeFileSync(checker, "#!/bin/sh\nexit 0\n");
    chmodSync(checker, 0o755);
    let script = "";
    const runner: Runner = async (argv, opts) => {
      if (argv[0] === checker) return { code: 0, stdout: "", stderr: "" };
      if (argv[0] === "ssh") {
        script = opts?.stdin ?? "";
        return { code: 0, stdout: "COMMAND_OK w5Q:p12 /fast on ⚡\n", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected argv: ${argv.join(" ")}` };
    };
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command: "/fast on",
      timeoutSec: 1,
      runner,
      env: {
        HOME: root,
        LANE_HOST: "desktop",
        LANE_SSH_HOST: "fixture-host",
        LANE_IN_REMOTE: "",
        PATH: process.env.PATH,
      },
      out: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(script).toContain("send --command --timeout 1 w5Q:p12 '/fast on'");
    expect(out).toEqual(["COMMAND_OK w5Q:p12 /fast on ⚡"]);
    const log = readLog(root);
    expect(log[1]).toBe("/fast on");
    expect(log[2]).toBe("COMMAND_OK w5Q:p12 /fast on ⚡");
  });

  test("reports and records COMMAND_UNCONFIRMED when raw delivery fails", async () => {
    const root = makeTempDir();
    const runner: Runner = async (argv) => {
      if (argv[2] === "get") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w5Q:p12", agent: "pi", agent_status: "idle", cwd: "/tmp/fixture" } },
          }),
          stderr: "",
        };
      }
      if (argv[2] === "read") return { code: 0, stdout: omoFooter("gpt-6-sol"), stderr: "" };
      if (argv[2] === "run") return { code: 1, stdout: "", stderr: "boom" };
      return { code: 1, stdout: "", stderr: "unexpected" };
    };
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p12",
      command: "/fast on",
      timeoutSec: 0,
      runner,
      env: { HOME: root, LANE_HOST: "local" },
      out: (line) => out.push(line),
    });
    expect(code).toBe(1);
    expect(out.at(-1)).toContain("herdr pane run failed: boom");
    expect(readLog(root)[2]).toBe(out.at(-1)!);
  });

  test("reports COMMAND_UNCONFIRMED when the pane is missing", async () => {
    const root = makeTempDir();
    let called = 0;
    const runner: Runner = async () => {
      called++;
      return { code: 1, stdout: "", stderr: "not found" };
    };
    const out: string[] = [];
    const code = await runSend({
      mode: "command",
      pane: "w5Q:p99",
      command: "/fast on",
      timeoutSec: 0,
      runner,
      env: { HOME: root, LANE_HOST: "local" },
      out: (line) => out.push(line),
    });
    expect(code).toBe(1);
    expect(out).toEqual(["COMMAND_UNCONFIRMED w5Q:p99 /fast on pane not found"]);
    expect(called).toBe(1);
  });
});

function parseAllowedCommandOk(raw: string) {
  const parsed = parseAllowedCommand(raw);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.command;
}
