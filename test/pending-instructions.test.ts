import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { reconcilePendingInstructions } from "../src/ops/pending-instructions.ts";
import { runSend } from "../src/ops/send.ts";
import type { Runner } from "../src/types.ts";

const roots: string[] = [];
function makeTempDir(): string {
  const root = mkdtempSync(join(tmpdir(), "lane-pending-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function queueFixture() {
  const root = makeTempDir();
  const state = join(root, ".dori/state");
  const key = "queued-lane";
  const cwd = join(root, "work");
  const laneDir = join(state, "lanes");
  mkdirSync(laneDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(laneDir, `${key}.json`), JSON.stringify({
    key,
    status: "working",
    cwd,
    pane: "w1:p1",
    sessionRef: { runtime: "herdr", id: "w1:p1" },
    done: `file ${join(cwd, "done.json")} json:.done=true`,
  }));
  const sessionDir = join(root, ".omo/agent/sessions", `--${cwd.replace(/^\/+|\/+$/g, "").replace(/\//g, "-")}--`);
  mkdirSync(sessionDir, { recursive: true });
  const instructionFile = join(root, "instruction.md");
  writeFileSync(instructionFile, "GAP: pending guard\nCONFLICT: none\nOWNER: lead\nDo the queued work\n");
  const marker = "[lane-send-queued-fixture]";
  const env = {
    HOME: root, LANE_HOST: "local",
    DORI_SCRIPTS_DIR: process.env.DORI_SCRIPTS_DIR ??
      join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src"),
  };
  const queuedRunner = (): Runner => {
    let submitted = false;
    return async (argv) => {
      if (argv[2] === "get") {
        return {
          code: 0,
          stderr: "",
          stdout: JSON.stringify({
            result: { pane: { pane_id: "w1:p1", cwd, agent: "omo", agent_status: "working" } },
          }),
        };
      }
      if (argv[2] === "send-keys") {
        submitted = true;
        return { code: 0, stdout: "", stderr: "" };
      }
      if (argv[2] === "read") {
        return {
          code: 0,
          stderr: "",
          stdout: submitted ? `${marker}\n↳ up to edit all queued messages\n❯\n───\nworking` : "❯\n───\nworking",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
  };
  return { root, state, key, cwd, sessionDir, instructionFile, marker, env, queuedRunner };
}

test("queued send records the marker, queue time and instruction file under lane state", async () => {
  const f = queueFixture();
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSend({
    mode: "send",
    pane: "w1:p1",
    instructionFile: f.instructionFile,
    marker: f.marker,
    runner: f.queuedRunner(),
    env: f.env,
    timeoutSec: 0,
    waitDeliverySec: 0,
    pollIntervalMs: 0,
    enterRetryDelayMs: 0,
    sleep: async () => {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });

  expect(code).toBe(3);
  expect(out.at(-1)).toBe("LANE_SEND_QUEUED accepted; do not resend");
  expect(err).toEqual([]);
  const pendingPath = join(f.state, "lanes", f.key, "pending-instructions.json");
  const records = JSON.parse(readFileSync(pendingPath, "utf8")) as Array<Record<string, unknown>>;
  expect(records).toHaveLength(1);
  expect(records[0]?.marker).toBe(f.marker);
  expect(records[0]?.instructionFile).toBe(f.instructionFile);
  expect(Number.isFinite(Date.parse(String(records[0]?.queuedAt)))).toBe(true);
  expect(records[0]?.status).toBe("pending");
  expect(records[0]?.pane).toBe("w1:p1");
  expect(existsSync(join(f.state, "lanes", f.key, "reports.jsonl"))).toBe(false);
});

test("delivery verification marks the queued record delivered and appends instruction_delivered", async () => {
  const f = queueFixture();
  const queuedOut: string[] = [];
  const queuedCode = await runSend({
    mode: "send",
    pane: "w1:p1",
    instructionFile: f.instructionFile,
    marker: f.marker,
    runner: f.queuedRunner(),
    env: f.env,
    timeoutSec: 0,
    waitDeliverySec: 0,
    pollIntervalMs: 0,
    enterRetryDelayMs: 0,
    sleep: async () => {},
    out: (line) => queuedOut.push(line),
    err: () => {},
  });
  expect(queuedCode).toBe(3);

  writeFileSync(
    join(f.sessionDir, "current.jsonl"),
    JSON.stringify({ type: "message", message: { role: "user", content: `${f.marker}\nqueued work` } }) + "\n",
  );
  const runner: Runner = async (argv) => {
    if (argv[2] === "get") {
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          result: { pane: { pane_id: "w1:p1", cwd: f.cwd, agent: "omo", agent_status: "idle" } },
        }),
      };
    }
    if (argv[2] === "read") return { code: 0, stdout: "❯\n───\nidle", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSend({
    mode: "verify",
    pane: "w1:p1",
    marker: f.marker,
    runner,
    env: f.env,
    timeoutSec: 1,
    pollIntervalMs: 0,
    sleep: async () => {},
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });

  expect(code).toBe(0);
  expect(out.at(-1)).toBe("LANE_SEND_OK");
  expect(err).toEqual([]);
  const pendingPath = join(f.state, "lanes", f.key, "pending-instructions.json");
  const records = JSON.parse(readFileSync(pendingPath, "utf8")) as Array<Record<string, unknown>>;
  expect(records[0]?.status).toBe("delivered");
  expect(Number.isFinite(Date.parse(String(records[0]?.deliveredAt)))).toBe(true);
  expect(String(records[0]?.deliveredLog)).toContain("current.jsonl");
  const reportLines = readFileSync(join(f.state, "lanes", f.key, "reports.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(reportLines.filter((line) => line.kind === "instruction_delivered")).toHaveLength(1);
  expect(String(reportLines[0]?.text)).toContain(f.marker);
});

function pendingFixture() {
  const f = queueFixture();
  const dir = join(f.state, "lanes", f.key);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pending-instructions.json"), JSON.stringify([{
    marker: f.marker, queuedAt: "2026-12-25T00:00:00.000Z", instructionFile: null, pane: "w1:p1",
    cwd: f.cwd, agentSessionId: null, harness: "omo", status: "pending",
  }]));
  const deliver = () => writeFileSync(join(f.sessionDir, "current.jsonl"),
    `${JSON.stringify({ type: "message", message: { role: "user", content: `${f.marker}\nwork` } })}\n`);
  const kinds = () => readFileSync(join(dir, "reports.jsonl"), "utf8").trim().split("\n")
    .map((line) => (JSON.parse(line) as { kind: string }).kind);
  return { ...f, deliver, kinds };
}

test("reconcile reports an overdue instruction late once and its later delivery once", async () => {
  const f = pendingFixture();
  const opts = { lateAfterMs: 600_000, now: Date.parse("2026-12-25T01:00:00.000Z") };
  expect((await reconcilePendingInstructions(f.key, f.env, opts)).late).toBe(1);
  expect((await reconcilePendingInstructions(f.key, f.env, opts)).late).toBe(0);
  f.deliver();
  expect((await reconcilePendingInstructions(f.key, f.env, opts)).delivered).toBe(1);
  expect((await reconcilePendingInstructions(f.key, f.env, opts)).delivered).toBe(0);
  expect(f.kinds()).toEqual(["instruction_late", "instruction_delivered"]);
});

test("concurrent reconciles of one lane report a delivery once", async () => {
  const f = pendingFixture();
  f.deliver();
  const passes = await Promise.all([1, 2, 3].map(() => reconcilePendingInstructions(f.key, f.env)));
  expect(passes.reduce((sum, pass) => sum + pass.delivered, 0)).toBe(1);
  expect(f.kinds()).toEqual(["instruction_delivered"]);
});
