import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSend } from "../src/ops/send.ts";
import type { Runner } from "../src/types.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const emptyScreen = "❯ Auto mode: enabled\n───\nworking\n";
const queuedScreen = [
  "▸ Queued instruction... (alt+m to send immediately)",
  "❯ Auto mode: enabled",
  "───",
  "  Press up to edit queued messages",
].join("\n");

const scenarios: ReadonlyArray<{
  name: string;
  mode?: "verify";
  queue?: "absent" | "persistent" | "delayed";
  delivered?: boolean;
  blocked?: boolean;
  screen?: string;
  code: number;
  keys: readonly string[];
}> = [
  { name: "delivers a queued instruction during an active agy turn", code: 0, keys: ["enter", "alt+m"] },
  { name: "detects a queue appearing after the first Enter check", queue: "delayed", code: 0, keys: ["enter", "alt+m"] },
  { name: "fails without repeating immediate delivery when the queue persists", queue: "persistent", code: 1, keys: ["enter", "alt+m"] },
  { name: "leaves an already delivered instruction alone", delivered: true, code: 0, keys: ["enter"] },
  { name: "does not flush when no queue hint is visible", queue: "absent", code: 1, keys: ["enter"] },
  { name: "verify mode observes a queue without delivering it", mode: "verify", code: 1, keys: [] },
  { name: "does not flush a blocked pane", blocked: true, code: 1, keys: ["enter"] },
  { name: "does not flush a paused goal", screen: queuedScreen + "\nGoal paused", code: 1, keys: ["enter"] },
  { name: "retries Enter for unsubmitted text instead of flushing", screen: queuedScreen.replace("Auto mode: enabled", "unsent text"), code: 1, keys: ["enter", "enter"] },
];

test.each(scenarios)("$name", async (scenario) => {
  const root = mkdtempSync(join(tmpdir(), "lane-control-agy-send-"));
  tempDirs.push(root);
  const sid = "active-session";
  const logDir = join(root, "brain", sid, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  const transcript = join(logDir, "transcript.jsonl");
  writeFileSync(transcript, "");
  const marker = "[lane-send-agy-queued]";
  let payload = "";
  let queued = scenario.mode === "verify";
  let reads = 0;
  const keys: string[] = [];

  const runner: Runner = async (argv) => {
    switch (argv[2]) {
      case "get":
        return {
          code: 0,
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w1:p1", agent: "agy", agent_status: scenario.blocked ? "blocked" : "working", agent_session: { value: sid } } },
          }),
          stderr: "",
        };
      case "read": {
        reads++;
        const showQueue = queued && scenario.queue !== "absent" &&
          !(scenario.queue === "delayed" && reads === 2);
        return { code: 0, stdout: showQueue ? (scenario.screen ?? queuedScreen) : emptyScreen, stderr: "" };
      }
      case "send-text":
        payload = argv[4] ?? "";
        return { code: 0, stdout: "", stderr: "" };
      case "send-keys":
        keys.push(argv[4] ?? "");
        if (argv[4] === "enter") queued = true;
        if ((argv[4] === "alt+m" && queued && scenario.queue !== "persistent") ||
            (argv[4] === "enter" && scenario.delivered)) {
          writeFileSync(transcript, JSON.stringify({ type: "USER_INPUT", content: payload }) + "\n");
          if (!scenario.delivered) queued = false;
        }
        return { code: 0, stdout: "", stderr: "" };
      default:
        throw new Error(`unexpected command: ${argv.join(" ")}`);
    }
  };

  const out: string[] = [];
  const code = await runSend({
    mode: scenario.mode ?? "send",
    pane: "w1:p1",
    text: "echo delivered",
    marker,
    timeoutSec: 0,
    runner,
    env: { HOME: root, ANTIGRAVITY_CLI_CONFIG_DIR: root, LANE_HOST: "local" },
    sleep: async () => {},
    out: (line) => out.push(line),
  });

  expect(code).toBe(scenario.code);
  expect(keys).toEqual([...scenario.keys]);
  if (scenario.code === 0) {
    expect(readFileSync(transcript, "utf8")).toContain(marker);
    expect(out.at(-1)).toBe("LANE_SEND_OK");
  } else {
    expect(readFileSync(transcript, "utf8")).toBe("");
    expect(out.at(-1)).toMatch(/^LANE_SEND_FAIL /);
  }
});

test("offline queued-screen check requires a transcript receipt", async () => {
  const root = mkdtempSync(join(tmpdir(), "lane-control-agy-check-"));
  tempDirs.push(root);
  const transcript = join(root, "transcript.jsonl");
  const screenFile = join(root, "screen.txt");
  writeFileSync(transcript, "");
  writeFileSync(screenFile, queuedScreen);
  const out: string[] = [];

  const code = await runSend({
    mode: "check",
    harness: "agy",
    sessionPath: transcript,
    screenFile,
    marker: "[lane-send-offline-queued]",
    out: (line) => out.push(line),
  });

  expect(code).toBe(1);
  expect(readFileSync(transcript, "utf8")).toBe("");
  expect(out[0]).toMatch(/^LANE_SEND_FAIL /);
});
