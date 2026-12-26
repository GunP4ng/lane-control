import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { omoSessionDirForCwd } from "../src/adapters/omo.ts";
import { runSend } from "../src/ops/send.ts";
import { inspectPaneState } from "../src/ops/pane-state.ts";
import { findLaneKeyForPane } from "../src/ops/pending-store.ts";
import { newLaneRuntime } from "../src/runtime.ts";
import type { Runner } from "../src/types.ts";

const roots: string[] = [];
const scripts = process.env.DORI_SCRIPTS_DIR ??
  join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src");
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lane-hc-send-"));
  roots.push(root);
  const env = {
    ...process.env, HOME: root, LANE_HOST: "local", DORI_SCRIPTS_DIR: scripts,
    DORI_CONFIG: join(root, "config.json"), DORI_STATE_DIR: join(root, ".dori/state"),
  };
  const logs = omoSessionDirForCwd(root, env);
  mkdirSync(logs, { recursive: true });
  const context = join(logs, "context.jsonl");
  const calls: (readonly string[])[] = [];
  const f = {
    root, env, calls, writes: 0, screen: "────────────\n❯\n────────────\nidle\n",
    status: "idle", foreground: "omo", app: "omo", failSend: false, persist: true,
  };
  const runner: Runner = async (argv) => {
    calls.push(argv);
    if (argv[0] !== "hc") throw new Error(`unexpected runtime: ${argv.join(" ")}`);
    const action = argv[2];
    let data: unknown = {};
    switch (action) {
      case "get":
        data = {
          address: "t7", state: "live", pid: 41, cwd: root,
          foreground: { name: f.foreground, argv: [f.foreground], pid: 42 },
          status: { state: f.status, app: f.app },
        };
        break;
      case "read": data = { text: f.screen }; break;
      case "send": {
        f.writes++;
        if (f.failSend) return { code: 10, stdout: "", stderr: '{"error":{"kind":"status_mismatch"}}' };
        const payload = argv.at(-1) ?? "";
        if (argv[3] === "--force") {
          f.screen = "❯\n───\nidle\n";
          break;
        }
        if (payload.startsWith("/model ")) {
          f.screen = `❯\n───\n${payload.slice(7)}:high\n`;
          const [provider, ...parts] = payload.slice(7).split("/");
          appendFileSync(context, JSON.stringify({ type: "model_change", provider, modelId: parts.join("/") }) + "\n");
        } else if (f.persist) {
          writeFileSync(join(logs, "fixture.jsonl"), JSON.stringify({
            type: "message", message: { role: "user", content: payload },
          }) + "\n");
        }
        break;
      }
      case "keys":
        if (argv[4] === "esc") f.status = "idle";
        if (argv[4] === "ctrl+enter") f.screen = "❯\n───\nidle\n";
        break;
      default: throw new Error(`unexpected hc operation ${action}`);
    }
    return { code: 0, stdout: JSON.stringify(data), stderr: "" };
  };
  const out: string[] = [];
  return { f, runner, out, options: {
    pane: "hc:t7", env, runner, out: (line: string) => out.push(line),
    sleep: async () => {}, pollIntervalMs: 1, timeoutSec: 0,
  } };
}

test("hc send submits once and requires a real session-log user record", async () => {
  const { f, options, out } = fixture();
  const code = await runSend({ ...options, mode: "send", text: "literal $(no shell)", marker: "[hc-proof]" });
  expect(code).toBe(0);
  expect(out.at(-1)).toBe("LANE_SEND_OK");
  expect(f.writes).toBe(1);
  expect(f.calls.some((argv) => argv[2] === "keys")).toBe(false);
});

test("hc send without a session-log receipt never claims delivery or presses Enter again", async () => {
  const { f, options, out } = fixture();
  f.persist = false;
  const code = await runSend({ ...options, mode: "send", text: "hello", marker: "[hc-no-proof]" });
  expect(code).toBe(1);
  expect(out.at(-1)).toContain("no user message with the marker");
  expect(f.writes).toBe(1);
  expect(f.calls.some((argv) => argv[2] === "keys")).toBe(false);
});

test.each(["❯ person's draft\n───\nidle\n", "no visible input\n"])(
  "hc holds delivery when the input is occupied or cannot be verified: %s", async (screen) => {
    const { f, options } = fixture();
    f.screen = screen;
    expect(await runSend({ ...options, mode: "send", text: "hello" })).toBe(1);
    expect(f.writes).toBe(0);
  },
);

// Antigravity CLI 1.6.4 in hc, working: hc names the app "antigravity" and the empty input shows the mode hint.
const agyScreen = (input: string) => [
  "⣷ 1/6 steps · Running command...", "─".repeat(40), `> ${input}`, "─".repeat(40),
  "esc to cancel                                    auto · Gemini Neon · high", "",
].join("\n");

function agyFixture(screen: string, status = "working") {
  const fixtureSet = fixture();
  Object.assign(fixtureSet.f, { app: "antigravity", foreground: "agy", status, screen, persist: false });
  return fixtureSet;
}

test("an agy lane whose empty input shows the auto-mode hint is sent to", async () => {
  const { f, options, out } = agyFixture(agyScreen("Auto mode: edits & safe commands auto-approved (shift+tab to cycle)"));
  await runSend({ ...options, mode: "send", text: "hello", marker: "[agy-hint]" });
  expect(out.join("\n")).not.toContain("nothing sent");
  expect(f.writes).toBe(1);
});

test("an agy lane holding a person's draft is still refused", async () => {
  const { f, options, out } = agyFixture(agyScreen("person's unfinished draft"));
  expect(await runSend({ ...options, mode: "send", text: "hello" })).toBe(1);
  expect(out.at(-1)).toBe("LANE_SEND_FAIL nothing sent: the input box already holds text: person's unfinished draft");
  expect(f.writes).toBe(0);
});

test("an agy lane blocked on a permission dialog is still refused", async () => {
  const dialog = [
    "Allow agy to run this command?", "  rm -rf build", "> Yes, allow once", "  No, and tell agy what to do differently", "",
  ].join("\n");
  const { f, options } = agyFixture(dialog, "blocked");
  expect(await runSend({ ...options, mode: "send", text: "hello" })).toBe(1);
  expect(f.writes).toBe(0);
});

test("hc status uses dori's idle-screen correction while the agent reports working", async () => {
  const { f, runner } = fixture();
  f.status = "working";
  expect(await inspectPaneState(runner, "hc:t7", f.env)).toBe("idle");
});

test("hc never delivers to an interactive shell with a stale agent report", async () => {
  const { f, options } = fixture();
  f.foreground = "bash";
  expect(await runSend({ ...options, mode: "send", text: "hello" })).toBe(1);
  expect(f.writes).toBe(0);
});

test("hc delivers after a failed turn, whose error status clears only on the next message", async () => {
  const { f, options, out } = fixture();
  f.status = "error";
  expect(await runSend({ ...options, mode: "send", text: "hello", marker: "[hc-after-error]" })).toBe(0);
  expect(out.at(-1)).toBe("LANE_SEND_OK");
  expect(f.writes).toBe(1);
});

test("hc still refuses an open question unless the send is an answer", async () => {
  const { f, options } = fixture();
  f.status = "blocked";
  expect(await runSend({ ...options, mode: "send", text: "hello" })).toBe(1);
  expect(f.writes).toBe(0);
});

test("hc refuses a status race without resending", async () => {
  const { f, options, out } = fixture();
  f.failSend = true;
  expect(await runSend({ ...options, mode: "send", text: "hello" })).toBe(1);
  expect(out.at(-1)).toContain("hc delivery refused");
  expect(f.writes).toBe(1);
});

test("hc command mode verifies a fresh model record", async () => {
  const { f, options, out } = fixture();
  writeFileSync(join(omoSessionDirForCwd(f.root, f.env), "context.jsonl"),
    JSON.stringify({ type: "session", id: "fixture-session", cwd: f.root }) + "\n");
  expect(await runSend({ ...options, mode: "command", command: "/model provider/example" })).toBe(0);
  expect(out.at(-1)).toContain("COMMAND_OK hc:t7 /model provider/example");
  expect(f.writes).toBe(1);
});

test("hc stop sends Escape and observes the agent status", async () => {
  const { f, options, out } = fixture();
  f.status = "working";
  f.screen = "esc to interrupt\n";
  expect(await runSend({ ...options, mode: "stop", maxAttempts: 1 })).toBe(0);
  expect(out).toEqual(["LANE_STOP_OK idle"]);
});

test("hc verify observes a prior receipt without typing", async () => {
  const { f, options } = fixture();
  writeFileSync(join(omoSessionDirForCwd(f.root, f.env), "fixture.jsonl"), JSON.stringify({
    type: "message", message: { role: "user", content: "[hc-existing]\nhello" },
  }) + "\n");
  expect(await runSend({ ...options, mode: "verify", marker: "[hc-existing]" })).toBe(0);
  expect(f.writes).toBe(0);
  expect(f.calls.some((argv) => argv[2] === "keys")).toBe(false);
});

test("hc pastes a Hangul answer into a visible question instead of typing it as key names", async () => {
  const { f, options, out } = fixture();
  f.status = "blocked";
  f.screen = "Ask user · 1m\nChoose\n❯ 1. One\n  2. Two\n";
  expect(await runSend({ ...options, mode: "send", answer: true, text: "2\n그대로 진행해 주세요" })).toBe(0);
  expect(out.at(-1)).toBe("LANE_SEND_OK");
  expect(f.calls.filter((argv) => argv[2] === "send")).toEqual([
    ["hc", "--json", "send", "--force", "t7", "그대로 진행해 주세요"],
  ]);
  expect(f.calls.filter((argv) => argv[2] === "keys").at(-1)?.[4]).toBe("c");
});

test("stored hc addresses retain runtime when matching pending instruction lanes", () => {
  const { f } = fixture();
  const lanes = join(f.root, ".dori/state/lanes");
  mkdirSync(lanes, { recursive: true });
  writeFileSync(join(lanes, "hc.json"), JSON.stringify({ key: "hc", sessionRef: { runtime: "hc", id: "t7" } }));
  writeFileSync(join(lanes, "herdr.json"), JSON.stringify({ key: "legacy", pane: "w1:p3" }));
  expect(findLaneKeyForPane("hc:t7", f.env)).toBe("hc");
  expect(findLaneKeyForPane("w1:p3", f.env)).toBe("legacy");
  expect(findLaneKeyForPane("t7", f.env)).toBeNull();
});

test("new lanes stay herdr regardless of ambient dori runtime until LANE_RUNTIME opts into hc", () => {
  expect(newLaneRuntime({ DORI_RUNTIME: "hc", HC_TERMINAL_ID: "t7" })).toBe("herdr");
  expect(newLaneRuntime({ LANE_RUNTIME: "hc" })).toBe("hc");
  expect(() => newLaneRuntime({ LANE_RUNTIME: "typo" })).toThrow("invalid LANE_RUNTIME");
});
