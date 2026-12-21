import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSend } from "../src/ops/send.ts";
import type { Runner } from "../src/types.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const dag = "dag_c2a3e284-53b7-43cc-8309-3d9c3449836c";
// Reduced from an actual OmO eval toolResult (2026-12-21); prompts/identifiers sanitized.
const fixture = readFileSync(join(import.meta.dir, "fixtures/omo-workflow.jsonl"), "utf8")
  .trim().split("\n").map((line) => JSON.parse(line));

async function sendReceipt(receipt: unknown, options: {
  readonly delayed?: boolean;
  readonly stale?: boolean;
  readonly otherSession?: boolean;
  readonly plain?: boolean;
  readonly queued?: boolean;
} = {}) {
  const home = mkdtempSync(join(tmpdir(), "lane-workflow-"));
  dirs.push(home);
  const sessionDir = join(home, ".omo/agent/sessions/--tmp-workflow-qa--");
  mkdirSync(sessionDir, { recursive: true });
  const log = join(sessionDir, "2026-12-21T17-49-18-000Z_receipt-session.jsonl");
  const marker = "[workflow-fixture]";
  const out: string[] = [];
  let submissions = 0;
  let enters = 0;
  let delivered = false;
  let sleeps = 0;
  let receiptPending = options.delayed ?? false;
  const appendReceipt = () => {
    appendFileSync(log, JSON.stringify({
      type: "message", timestamp: new Date(Date.now() - (options.stale ? 60_000 : 0)).toISOString(),
      message: receipt,
    }) + "\n");
    const coarseMtime = new Date(Date.now() - 1000);
    utimesSync(log, coarseMtime, coarseMtime);
  };
  let payload = "";
  const deliver = () => {
    writeFileSync(log, JSON.stringify({ ...fixture[0], timestamp: new Date().toISOString(),
      message: { role: "user", content: [{ type: "text", text: payload }] } }) + "\n");
    if (!receiptPending) appendReceipt();
    if (options.otherSession) {
      writeFileSync(log.replace("receipt-session", "other-session"), readFileSync(log));
      writeFileSync(log, JSON.stringify({ ...fixture[0], timestamp: new Date().toISOString() }) + "\n");
    }
    delivered = true;
  };
  const runner: Runner = async (argv) => {
    if (argv[2] === "get") return { code: 0, stderr: "", stdout: JSON.stringify({ result: { pane: {
      pane_id: "w1:p1", cwd: "/tmp/workflow-qa", agent: "pi", agent_status: "working",
      agent_session: { value: "receipt-session" },
    } } }) };
    if (argv[2] === "read") return { code: 0, stderr: "",
      stdout: `❯\n───\nworking\n${submissions && !delivered ? "1 queued messages" : ""}` };
    if (argv[2] === "send-text") { submissions++; payload = argv[4] ?? ""; }
    if (argv[2] === "send-keys") { enters++; if (!options.queued) deliver(); }
    return { code: 0, stdout: "", stderr: "" };
  };
  const code = await runSend({
    mode: "send", pane: "w1:p1", text: "Return receipt QA.", marker,
    workflow: options.plain ? undefined : "mass-ulw", workflowTimeoutSec: options.delayed || options.queued ? 1 : 0,
    pollIntervalMs: 1, enterRetryDelayMs: 0, timeoutSec: 0,
    runner, env: { HOME: home, LANE_HOST: "local" }, out: (line) => out.push(line),
    sleep: async () => {
      sleeps++;
      if (options.queued && submissions && !delivered && sleeps > 1) deliver();
      else if (receiptPending && delivered) { appendReceipt(); receiptPending = false; }
    },
  });
  return { code, out, submissions, enters, payload };
}

test("workflow send accepts the recorded native eval start, including a later receipt", async () => {
  const result = await sendReceipt(fixture[1].message, { delayed: true });
  expect(result.out).toEqual(["MARKER [workflow-fixture]", `WORKFLOW_OK w1:p1 mass-ulw ${dag}`]);
  expect(result.code).toBe(0);
  expect(result.out.at(-1)).toBe(`WORKFLOW_OK w1:p1 mass-ulw ${dag}`);
  expect(result.payload).toContain("\nmass-ulw\n");
  expect(result.submissions).toBe(1);
  expect(result.enters).toBe(1);
});

test("workflow send accepts direct native workflow started details after queue delivery", async () => {
  const result = await sendReceipt({ role: "toolResult", toolName: "workflow", isError: false,
    details: { kind: "started", reused: false, run_id: dag } }, { queued: true });
  expect(result.code).toBe(0);
  expect(result.out.at(-1)).toBe(`WORKFLOW_OK w1:p1 mass-ulw ${dag}`);
  expect(result.submissions).toBe(1);
  expect(result.enters).toBe(1);
});

test.each([
  ["assistant prose", { role: "assistant", content: [{ type: "text", text: `Started ${dag}` }] }],
  ["user prompt", { role: "user", content: dag }],
  ["printed eval JSON", { role: "toolResult", toolName: "eval", details: { jsonOutputs: [{ run_id: dag }] } }],
  ["todo state", { role: "toolResult", toolName: "todo", details: { run_id: dag } }],
  ["manual local run", { role: "toolResult", toolName: "workflow",
    details: { kind: "started", reused: false, run_id: "hvb-p2-local-1" } }],
  ["reused native run", { role: "toolResult", toolName: "workflow",
    details: { kind: "started", reused: true, run_id: dag } }],
  ["failed workflow tool", { ...fixture[1].message, isError: true }],
  ["failed nested tool", { role: "toolResult", toolName: "eval", details: { toolCalls: [
    { ...fixture[1].message.details.toolCalls[0], ok: false },
  ] } }],
  ["snapshot instead of start", { role: "toolResult", toolName: "eval", details: { toolCalls: [
    { ...fixture[1].message.details.toolCalls[0], args: { action: "snapshot" } },
  ] } }],
])("workflow send rejects %s without resending on timeout", async (_name, receipt) => {
  const result = await sendReceipt(receipt);
  expect(result.code).toBe(1);
  expect(result.out.at(-1)).toMatch(/^WORKFLOW_UNCONFIRMED /);
  expect(result.out).not.toContain("LANE_SEND_OK");
  expect(result.submissions).toBe(1);
  expect(result.enters).toBe(1);
});

test.each([{ stale: true }, { otherSession: true }])("workflow send rejects an unrelated receipt %j", async (options) => {
  const result = await sendReceipt(fixture[1].message, options);
  expect(result.code).toBe(1);
  expect(result.out.at(-1)).toMatch(/^WORKFLOW_UNCONFIRMED /);
});

test("ordinary send still succeeds without a workflow receipt", async () => {
  const result = await sendReceipt({ role: "assistant", content: "Done." }, { plain: true });
  expect(result.code).toBe(0);
  expect(result.out.at(-1)).toBe("LANE_SEND_OK");
  expect(result.submissions).toBe(1);
});
