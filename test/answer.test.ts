import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSend } from "../src/ops/send.ts";
import type { Runner } from "../src/types.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(screen = "Ask user · 29m\n→ 1. Red\n  2. Blue\nwaiting_human · question", withLog = true) {
  const root = mkdtempSync(join(tmpdir(), "lane-answer-"));
  roots.push(root);
  const cwd = "/tmp/question-project";
  const sessionDir = join(root, ".omo/agent/sessions/--tmp-question-project--");
  mkdirSync(sessionDir, { recursive: true });
  const log = join(sessionDir, "current.jsonl");
  const call = {
    type: "message",
    message: { role: "assistant", content: [{
      type: "toolCall", name: "request_user_input", id: "question-1",
      arguments: { questions: [{ id: "color", options: [{ label: "Red" }, { label: "Blue" }] }] },
    }] },
  };
  if (withLog) writeFileSync(log, JSON.stringify(call) + "\n");
  let expanded = screen.includes("Ask user");
  let settled = false;
  let highlight = 0;
  let selected: number | undefined;
  let comment = "";
  let commenting = false;
  let inputCount = 0;
  const runner: Runner = async (argv) => {
    switch (argv[2]) {
      case "get": return { code: 0, stderr: "", stdout: JSON.stringify({
        result: { pane: { pane_id: "w1:p1", cwd, agent: "omo" } },
      }) };
      case "read": return { code: 0, stderr: "", stdout: settled ? "❯\n───\nidle" : expanded ? `Ask user · 29m\n${screen}` : screen };
      case "send-text":
        inputCount++;
        if (argv[4] === "/answer") expanded = true;
        else if (commenting) comment = argv[4] ?? "";
        break;
      case "send-keys":
        inputCount++;
        if (!expanded) break;
        switch (argv[4]) {
          case "up": highlight = Math.max(0, highlight - 1); break;
          case "down": highlight = Math.min(2, highlight + 1); break;
          case "space": selected = highlight; break;
          case "c": commenting = true; break;
          case "ctrl+enter":
            settled = true;
            if (withLog) appendFileSync(log, JSON.stringify({
              type: "message", message: {
                role: "toolResult", toolCallId: "question-1",
                details: { status: "comment-submitted", selected, comment },
              },
            }) + "\n");
            break;
        }
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const out: string[] = [];
  return {
    log, out,
    inputCount: () => inputCount,
    result: () => ({ selected, comment }),
    run: (body: string) => runSend({
      mode: "send", answer: true, pane: "w1:p1", text: body, runner,
      env: { HOME: root, LANE_HOST: "local" }, timeoutSec: 0,
      pollIntervalMs: 0, sleep: async () => {}, out: (line) => out.push(line),
    }),
  };
}

test("numbered answer selects the option and preserves the remaining lines as a comment", async () => {
  const f = fixture();
  expect(await f.run("2\nKeep this color.\nDo not change it.")).toBe(0);
  expect(f.result()).toEqual({ selected: 1, comment: "Keep this color.\nDo not change it." });
  expect(f.out).toEqual(["LANE_SEND_OK"]);
});

test("pending session ask is recognized without a particular screen label", async () => {
  const f = fixture("Choose a color", true);
  expect(await f.run("Use the default.")).toBe(0);
  expect(f.result().comment).toBe("Use the default.");
});

test.each(["Ask user · 29m\nChoose a color", "waiting_human · question", "Question pending (1 unanswered)"])(
  "question screen fallback supports %s when no session log is available", async (screen) => {
    const f = fixture(screen, false);
    expect(await f.run("Please use Blue.")).toBe(0);
    expect(f.result().comment).toBe("Please use Blue.");
  },
);

test("an ordinary idle pane is refused before sending any input", async () => {
  const f = fixture("❯\n───\nidle", false);
  expect(await f.run("2")).toBe(1);
  expect(f.inputCount()).toBe(0);
});

test("a settled session ask overrides a stale waiting_human screen", async () => {
  const f = fixture();
  appendFileSync(f.log, JSON.stringify({
    type: "message", message: { role: "toolResult", toolCallId: "question-1", details: { status: "answered" } },
  }) + "\n");
  expect(await f.run("2")).toBe(1);
  expect(f.inputCount()).toBe(0);
});

test.each(["0", "9", "10"])("out-of-range numeric answer %s does not touch the question", async (number) => {
  const f = fixture();
  expect(await f.run(number + "\ncomment")).toBe(1);
  expect(f.inputCount()).toBe(0);
  expect(readFileSync(f.log, "utf8")).not.toContain("toolResult");
});
