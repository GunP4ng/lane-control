import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSend } from "../src/ops/send.ts";
import type { Runner } from "../src/types.ts";

const roots: string[] = [];
function makeTempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "lane-queue-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test.each([
  { wait: 0, persist: false, code: 3 },
  { wait: 1, persist: true, code: 0 },
  { wait: 0.001, persist: false, code: 3 },
])("omo queue is accepted once across immediate, persisted and expired waits", async ({ wait, persist, code: expected }) => {
  const root = makeTempDir();
  const session = join(root, ".omo/agent/sessions/--tmp-queued--");
  mkdirSync(session, { recursive: true });
  const marker = "[queue-fixture]";
  let submitted = false;
  let enterCount = 0;
  let sends = 0;
  let polls = 0;
  const runner: Runner = async (argv) => {
    if (argv[2] === "get") return { code: 0, stderr: "", stdout: JSON.stringify({
      result: { pane: { pane_id: "w1:p1", cwd: "/tmp/queued", agent: "omo", agent_status: "working" } },
    }) };
    if (argv[2] === "send-text") sends++;
    if (argv[2] === "send-keys") { enterCount++; submitted = true; }
    if (argv[2] === "read") {
      if (submitted) polls++;
      if (persist && polls === 2) writeFileSync(join(session, "current.jsonl"), JSON.stringify({
        type: "message", message: { role: "user", content: marker + "\nhello" },
      }) + "\n");
      return { code: 0, stderr: "", stdout: submitted && !(persist && polls >= 2)
        ? `${marker}\n↳ up to edit all queued messages\n❯\n───\nworking`
        : "❯\n───\nworking" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const out: string[] = [];
  const code = await runSend({
    mode: "send", pane: "w1:p1", text: "hello", marker, runner,
    env: { HOME: root, LANE_HOST: "local" }, timeoutSec: 0,
    waitDeliverySec: wait, pollIntervalMs: 0, enterRetryDelayMs: 0,
    sleep: async () => {}, out: (line) => out.push(line),
  });
  expect(code).toBe(expected);
  expect(out.at(-1)).toBe(persist ? "LANE_SEND_OK" : wait
    ? "LANE_SEND_QUEUED delivery not yet confirmed; do not resend"
    : "LANE_SEND_QUEUED accepted; do not resend");
  expect({ sends, enterCount }).toEqual({ sends: 1, enterCount: 1 });
});

test("offline omo queue verification returns the distinct queued exit code", async () => {
  const root = makeTempDir();
  const session = join(root, "session");
  mkdirSync(session);
  const screenFile = join(root, "screen");
  writeFileSync(screenFile, "1 queued messages\n❯\n───\nworking");
  const out: string[] = [];
  const code = await runSend({
    mode: "check", harness: "omo", sessionPath: session, marker: "[queued]",
    screenFile, out: (line) => out.push(line),
  });
  expect(code).toBe(3);
  expect(out).toEqual(["LANE_SEND_QUEUED accepted; do not resend"]);
});
