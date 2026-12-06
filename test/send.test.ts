import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSend } from "../src/ops/send.ts";
import type { Runner } from "../src/types.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lane-control-send-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("lane-control send --check (ported from lane-send.test.sh + new harnesses)", () => {
  test("omo check rejects unsent, missing-log, paused and accepts delivered", async () => {
    const root = makeTempDir();
    const sessionDir = join(root, "session");
    mkdirSync(sessionDir, { recursive: true });
    const screenFile = join(root, "screen");
    const logFile = join(sessionDir, "messages.jsonl");
    const marker = "[lane-send-fixture]";

    const failCases: Array<{ name: string; log: string; screen: string }> = [
      { name: "unsent", log: "", screen: "❯ still typed\n───\nworking\n" },
      { name: "missing-log", log: "", screen: "❯\n───\nworking\n" },
      {
        name: "paused",
        log: JSON.stringify({ type: "message", message: { role: "user", content: marker } }) + "\n",
        screen: "❯\n───\nGoal paused\n",
      },
    ];

    for (const scenario of failCases) {
      writeFileSync(logFile, scenario.log);
      writeFileSync(screenFile, scenario.screen);
      const out: string[] = [];
      const code = await runSend({
        mode: "check",
        harness: "omo",
        sessionPath: sessionDir,
        marker,
        screenFile,
        out: (l) => out.push(l),
      });
      expect(code).toBe(1);
      expect(out[0]).toMatch(/^LANE_SEND_FAIL /);
    }

    // Passing case
    writeFileSync(
      logFile,
      JSON.stringify({ type: "message", message: { role: "user", content: `${marker}\nhello` } }) + "\n",
    );
    writeFileSync(screenFile, "❯\n───\nworking\n");
    const okOut: string[] = [];
    const okCode = await runSend({
      mode: "check",
      harness: "omo",
      sessionPath: sessionDir,
      marker,
      screenFile,
      out: (l) => okOut.push(l),
    });
    expect(okCode).toBe(0);
    expect(okOut).toEqual(["LANE_SEND_OK"]);
  });

  test("codex check verifies rollout JSONL and empty prompt", async () => {
    const root = makeTempDir();
    const sessionDir = join(root, "codex-sessions", "2026", "12", "06");
    mkdirSync(sessionDir, { recursive: true });
    const screenFile = join(root, "screen");
    const marker = "[lane-send-codex-check]";

    writeFileSync(
      join(sessionDir, "rollout-1.jsonl"),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: `${marker}\necho ok` }] },
      }) + "\n",
    );
    writeFileSync(screenFile, "› Ask Codex to do anything\n  GPT-6-Sol low · /tmp/x · Context 1% used\n");

    const out: string[] = [];
    const code = await runSend({
      mode: "check",
      harness: "codex",
      sessionPath: join(root, "codex-sessions"),
      marker,
      screenFile,
      out: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(out).toEqual(["LANE_SEND_OK"]);
  });
});

describe("lane-control send live flow, Enter retry, and --stop", () => {
  test("retries Enter once when text remains in the prompt box after first Enter", async () => {
    const root = makeTempDir();
    const codexHome = join(root, ".codex");
    const sessionsDir = join(codexHome, "sessions", "2026", "12", "06");
    mkdirSync(sessionsDir, { recursive: true });
    const cwd = "/tmp/codex-live";
    const marker = "[lane-send-retry-test]";
    let enterCount = 0;
    let sentPayload = "";

    const runner: Runner = async (argv) => {
      if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "get") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w5Q:p77", cwd, agent: "codex", agent_status: "idle" } },
          }),
          stderr: "",
        };
      }
      if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "send-text") {
        sentPayload = argv[4] ?? "";
        return { code: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "send-keys" && argv[4] === "enter") {
        enterCount++;
        if (enterCount >= 2) {
          // Second Enter actually submits the turn and writes the rollout log.
          writeFileSync(
            join(sessionsDir, "rollout-retry.jsonl"),
            [
              JSON.stringify({ type: "session_meta", payload: { cwd, id: "s1" } }),
              JSON.stringify({
                type: "response_item",
                payload: {
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: sentPayload }],
                },
              }),
            ].join("\n") + "\n",
          );
        }
        return { code: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === "herdr" && argv[1] === "pane" && argv[2] === "read") {
        // Before send: empty box. After 1st Enter: text still stuck. After 2nd Enter: cleared.
        if (enterCount === 0 || enterCount >= 2) {
          return { code: 0, stdout: "› Ask Codex to do anything\n  GPT-6-Sol low · /tmp/codex-live\n", stderr: "" };
        }
        return { code: 0, stdout: `› ${marker} echo ok\n  GPT-6-Sol low · /tmp/codex-live\n`, stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected argv: ${argv.join(" ")}` };
    };

    const out: string[] = [];
    const code = await runSend({
      mode: "send",
      pane: "w5Q:p77",
      text: "echo ok",
      marker,
      timeoutSec: 2,
      pollIntervalMs: 1,
      enterRetryDelayMs: 1,
      runner,
      env: { HOME: root, CODEX_HOME: codexHome, LANE_HOST: "local" },
      sleep: async () => {},
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(0);
    expect(enterCount).toBe(2);
    expect(out).toContain(`MARKER ${marker}`);
    expect(out.at(-1)).toBe("LANE_SEND_OK");
  });

  test("refuses to send when input box already holds text", async () => {
    const root = makeTempDir();
    let sendTextCalled = false;
    const runner: Runner = async (argv) => {
      if (argv[2] === "get") {
        return {
          code: 0,
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w5Q:p12", cwd: "/tmp/x", agent: "pi", agent_status: "idle" } },
          }),
          stderr: "",
        };
      }
      if (argv[2] === "read") {
        return { code: 0, stdout: "❯ draft text already here\n───\nidle\n", stderr: "" };
      }
      if (argv[2] === "send-text") {
        sendTextCalled = true;
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const out: string[] = [];
    const code = await runSend({
      mode: "send",
      pane: "w5Q:p12",
      text: "hello",
      runner,
      env: { HOME: root, LANE_HOST: "local" },
      out: (l) => out.push(l),
    });
    expect(code).toBe(1);
    expect(sendTextCalled).toBe(false);
    expect(out.at(-1)).toContain("nothing sent: the input box already holds text");
  });

  test("--stop sends escape and reports LANE_STOP_OK once pane leaves working", async () => {
    const root = makeTempDir();
    let polls = 0;
    const keys: string[] = [];
    const runner: Runner = async (argv) => {
      if (argv[2] === "send-keys") {
        keys.push(argv[4] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      }
      if (argv[2] === "get") {
        polls++;
        return {
          code: 0,
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w5Q:p12", agent: "codex", agent_status: polls >= 2 ? "idle" : "working" } },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const out: string[] = [];
    const code = await runSend({
      mode: "stop",
      pane: "w5Q:p12",
      pollIntervalMs: 1,
      maxAttempts: 5,
      runner,
      env: { HOME: root, LANE_HOST: "local" },
      sleep: async () => {},
      out: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(keys).toEqual(["escape"]);
    expect(out).toEqual(["LANE_STOP_OK idle"]);
  });
});
