import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runSend } from "../src/ops/send.ts";
import { reconcilePendingInstructions } from "../src/ops/pending-instructions.ts";
import type { Runner } from "../src/types.ts";

// Installed dori is selected by the user's environment, not a bundled dependency.
const scripts = process.env.DORI_SCRIPTS_DIR ?? join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture(status = "done-claimed") {
  const root = mkdtempSync(join(import.meta.dir, ".reopen-"));
  roots.push(root);
  const state = join(root, "state");
  const config = join(root, "config.json");
  const done = join(root, "result with spaces.json");
  const bytes = '{ "done": true, "evidence": ["original"] }\n';
  writeFileSync(done, bytes);
  writeFileSync(config, JSON.stringify({ stateDir: state, defaultCwd: root }));
  const { Registry } = await import(pathToFileURL(join(scripts, "registry.ts")).href);
  const registry = new Registry(state);
  const original = {
    key: "send-fixture", title: "Send fixture", thread: "none", brief: join(root, "brief.md"),
    cwd: root, done: `file ${JSON.stringify(done)} json:.done=true`, status,
    pane: "w1:p1", sessionRef: { runtime: "herdr", id: "w1:p1" },
    openedAt: "2026-01-01T00:00:00Z",
    claim: { at: "2026-01-01T00:01:00Z", evidence: "previous work", emitted: true },
    history: [{ at: "2026-01-01T00:01:00Z", status, note: "previous work" }],
    ...(status === "closed" ? { closedAt: "2026-01-01T00:02:00Z" } : {}),
  };
  await registry.write(original);
  const session = join(root, ".omo/agent/sessions", `--${root.replace(/^\/+|\/+$/g, "").replace(/\//g, "-")}--`);
  mkdirSync(session, { recursive: true });
  const marker = "[reopen-fixture]";
  const log = join(session, "messages.jsonl");
  let payload = "";
  let submitted = false;
  let gone = false;
  let writes = 0;
  let persist = true;
  let queued = false;
  let fail = false;
  let busy = false;
  let beforeType: (() => Promise<void>) | undefined;
  let afterReceipt: (() => Promise<void>) | undefined;
  let afterQueued: (() => Promise<void>) | undefined;
  const out: string[] = [];
  const runner: Runner = async (argv) => {
    if (argv[2] === "get") return gone ? { code: 1, stdout: "", stderr: "gone" } : {
      code: 0, stderr: "", stdout: JSON.stringify({ result: { pane: {
        pane_id: "w1:p1", cwd: root, agent: "omo", agent_status: busy || submitted ? "working" : "idle",
      } } }),
    };
    if (argv[2] === "read") {
      const screen = submitted && queued ? `${marker}\n↳ up to edit all queued messages\n❯\n───\nworking` : "❯\n───\nworking";
      if (submitted && persist && afterReceipt) { const hook = afterReceipt; afterReceipt = undefined; await hook(); }
      if (submitted && queued && afterQueued) { const hook = afterQueued; afterQueued = undefined; await hook(); }
      return { code: 0, stdout: screen, stderr: "" };
    }
    if (argv[2] === "send-text") {
      await beforeType?.();
      writes++;
      if (fail) return { code: 1, stdout: "", stderr: "delivery failed" };
      payload = argv[4] ?? "";
      return { code: 0, stdout: "", stderr: "" };
    }
    if (argv[2] === "send-keys") {
      submitted = true;
      if (persist) writeFileSync(log, JSON.stringify({ type: "message", message: { role: "user", content: payload } }) + "\n");
      return { code: 0, stdout: "", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected command" };
  };
  const env = { HOME: root, LANE_HOST: "local", DORI_CONFIG: config, DORI_STATE_DIR: state, DORI_SCRIPTS_DIR: scripts };
  const options = { pane: "w1:p1", marker, text: "new work", env, runner, timeoutSec: 0, pollIntervalMs: 0,
    enterRetryDelayMs: 0, sleep: async () => {}, out: (line: string) => out.push(line) };
  return { root, state, done, bytes, registry, original, out, env, runner, options,
    run: () => runSend({ ...options, mode: "send" }),
    archives: () => readdirSync(root).filter((name) => name.startsWith("result with spaces.json.")),
    deliver: () => writeFileSync(log, JSON.stringify({ type: "message", message: { role: "user", content: payload } }) + "\n"),
    get writes() { return writes; },
    set persist(value: boolean) { persist = value; }, set queued(value: boolean) { queued = value; },
    set fail(value: boolean) { fail = value; }, set gone(value: boolean) { gone = value; },
    set busy(value: boolean) { busy = value; },
    set afterQueued(hook: () => Promise<void>) { afterQueued = hook; },
    set beforeType(hook: () => Promise<void>) { beforeType = hook; },
    set afterReceipt(hook: () => Promise<void>) { afterReceipt = hook; },
  };
}

for (const status of ["done-claimed", "verified-done", "working"]) {
  test(`archives live registered Done and resets ${status} before typing`, async () => {
    const f = await fixture(status);
    f.beforeType = async () => {
      expect(existsSync(f.done)).toBe(false);
      const lane = await f.registry.read(f.original.key);
      expect(lane.status).toBe("working");
      expect(lane.claim).toBeUndefined();
    };
    expect(await f.run()).toBe(0);
    expect(f.archives()).toHaveLength(1);
    expect(readFileSync(join(f.root, f.archives()[0]!), "utf8")).toBe(f.bytes);
    expect(f.out.some((line) => line.startsWith("LANE_REOPENED "))).toBe(true);
    expect(f.out.at(-1)).toBe("LANE_SEND_OK");
    expect((await f.registry.read(f.original.key)).status).toBe("working");
  });
}

for (const failure of ["delivery", "unconfirmed"]) {
  test(`restores original Done bytes and claim on ${failure}`, async () => {
    const f = await fixture();
    f.fail = failure === "delivery";
    f.persist = failure === "delivery";
    f.beforeType = async () => { expect(existsSync(f.done)).toBe(false); };
    expect(await f.run()).toBe(1);
    expect(readFileSync(f.done, "utf8")).toBe(f.bytes);
    expect(await f.registry.read(f.original.key)).toEqual(f.original);
    expect(f.archives()).toEqual([]);
    expect(f.out).not.toContain("LANE_SEND_OK");
  });
}

test("queued instruction keeps a busy completed lane reopened and uses existing late/delivery alerts", async () => {
  const f = await fixture();
  f.busy = true;
  f.persist = false;
  f.queued = true;
  expect(await f.run()).toBe(3);
  expect(f.out.at(-1)).toBe("LANE_SEND_QUEUED accepted; do not resend");
  expect(existsSync(f.done)).toBe(false);
  expect(f.archives()).toHaveLength(1);
  expect(readFileSync(join(f.root, f.archives()[0]!), "utf8")).toBe(f.bytes);
  expect((await f.registry.read(f.original.key)).status).toBe("working");
  expect((await f.registry.read(f.original.key)).claim).toBeUndefined();
  const pendingPath = join(f.state, "lanes", f.original.key, "pending-instructions.json");
  const [pending] = JSON.parse(readFileSync(pendingPath, "utf8"));
  expect(pending.status).toBe("pending");
  const late = { lateAfterMs: 600_000, now: Date.parse(pending.queuedAt) + 600_000 };
  expect((await reconcilePendingInstructions(f.original.key, f.env, late)).late).toBe(1);
  expect((await reconcilePendingInstructions(f.original.key, f.env, late)).late).toBe(0);
  f.deliver();
  expect((await reconcilePendingInstructions(f.original.key, f.env, late)).delivered).toBe(1);
  const reports = readFileSync(join(f.state, "lanes", f.original.key, "reports.jsonl"), "utf8")
    .trim().split("\n").map((line) => JSON.parse(line).kind);
  expect(reports).toEqual(["instruction_late", "instruction_delivered"]);
});

for (const closure of ["registry", "terminal"]) {
  test(`queued acceptance rechecks ${closure} and does not report acceptance on closed lane`, async () => {
    const f = await fixture();
    f.busy = true;
    f.persist = false;
    f.queued = true;
    f.afterQueued = async () => {
      if (closure === "terminal") f.gone = true;
      else await f.registry.write({ ...f.original, status: "closed", closedAt: new Date().toISOString() });
    };
    expect(await f.run()).toBe(1);
    expect(f.out.some((line) => line.startsWith("LANE_SEND_QUEUED"))).toBe(false);
    expect(f.out.at(-1)).toContain("lane closed; launch a new lane");
    if (closure === "registry") expect((await f.registry.read(f.original.key)).status).toBe("closed");
  });
}

test("queue acceptance survives an interrupted delivery wait and remains eligible for late alerts", async () => {
  const f = await fixture();
  f.busy = true;
  f.persist = false;
  f.queued = true;
  let sleeps = 0;
  expect(await runSend({ ...f.options, mode: "send", waitDeliverySec: 60,
    sleep: async () => { if (++sleeps > 1) throw new Error("delivery wait interrupted"); },
  })).toBe(1);
  expect((await f.registry.read(f.original.key)).status).toBe("working");
  expect(existsSync(f.done)).toBe(false);
  const records = JSON.parse(readFileSync(join(f.state, "lanes", f.original.key, "pending-instructions.json"), "utf8"));
  expect(records[0].status).toBe("pending");
  expect((await reconcilePendingInstructions(f.original.key, f.env, {
    lateAfterMs: 600_000, now: Date.parse(records[0].queuedAt) + 600_000,
  })).late).toBe(1);
});

test("refuses an already closed registered lane without typing", async () => {
  const f = await fixture("closed");
  expect(await f.run()).not.toBe(0);
  expect(f.writes).toBe(0);
  expect(readFileSync(f.done, "utf8")).toBe(f.bytes);
  expect(await f.registry.read(f.original.key)).toEqual(f.original);
  expect(f.out.join("\n")).toContain("lane closed; launch a new lane");
});

test("fails instead of reporting success when terminal disappears after its delivery receipt", async () => {
  const f = await fixture();
  f.afterReceipt = async () => { f.gone = true; };
  expect(await f.run()).not.toBe(0);
  expect(f.out).not.toContain("LANE_SEND_OK");
  expect(f.out.join("\n")).toContain("lane closed; launch a new lane");
});

test("fails when registry closes after delivery even if its terminal still responds", async () => {
  const f = await fixture();
  f.afterReceipt = async () => {
    await f.registry.write({ ...f.original, status: "closed", closedAt: new Date().toISOString() });
  };
  expect(await f.run()).toBe(1);
  expect(f.out).not.toContain("LANE_SEND_OK");
  expect(f.out.join("\n")).toContain("lane closed; launch a new lane");
  expect((await f.registry.read(f.original.key)).status).toBe("closed");
});

test("watch already past its final signal check closes during send: no false success or resurrection", async () => {
  const f = await fixture();
  const { watchTick } = await import(pathToFileURL(join(scripts, "done-flow.ts")).href);
  const { defaultConfig } = await import(pathToFileURL(join(scripts, "config.ts")).href);
  const { promise: barrier, resolve: reached } = Promise.withResolvers<void>();
  const { promise: resume, resolve: release } = Promise.withResolvers<void>();
  const rts = { for: () => ({
    probe: async () => { reached(); await resume; return {}; },
    close: async () => { f.gone = true; },
  }) };
  const tick = watchTick({ registry: f.registry, config: { ...defaultConfig(f.root), stateDir: f.state, defaultCwd: f.root },
    run: async () => ({ code: 1, out: "", err: "not a git checkout" }), rts,
    clock: { now: () => Date.parse("2026-01-01T01:00:00Z"), sleep: async () => {} },
  });
  await barrier;
  f.afterReceipt = async () => { release(); await tick; };
  try {
    expect(await f.run()).not.toBe(0);
    expect(f.out).not.toContain("LANE_SEND_OK");
    expect(f.out.join("\n")).toContain("lane closed; launch a new lane");
    expect((await f.registry.read(f.original.key)).status).toBe("closed");
  } finally { release(); await tick; }
});

test("reopens an expired claim even when its registered Done file is already missing", async () => {
  const f = await fixture();
  unlinkSync(f.done);
  expect(await f.run()).toBe(0);
  expect((await f.registry.read(f.original.key)).status).toBe("working");
  expect((await f.registry.read(f.original.key)).claim).toBeUndefined();
  expect(f.archives()).toEqual([]);
});

test("working lane with an incomplete Done file is not rewritten", async () => {
  const f = await fixture("working");
  writeFileSync(f.done, '{"done":false}\n');
  expect(await f.run()).toBe(0);
  expect(await f.registry.read(f.original.key)).toEqual(f.original);
  expect(readFileSync(f.done, "utf8")).toBe('{"done":false}\n');
  expect(f.out.some((line) => line.startsWith("LANE_REOPENED "))).toBe(false);
});

test("failed delivery never overwrites a new Done file or newer completion claim", async () => {
  const f = await fixture();
  f.persist = false;
  f.beforeType = async () => {
    writeFileSync(f.done, '{"done":true,"evidence":"new work"}\n');
    await f.registry.write({ ...f.original, claim: { ...f.original.claim, evidence: "new work" } });
  };
  expect(await f.run()).toBe(1);
  expect(readFileSync(f.done, "utf8")).toContain("new work");
  expect((await f.registry.read(f.original.key)).claim.evidence).toBe("new work");
  expect(f.archives()).toHaveLength(1);
  expect(readFileSync(join(f.root, f.archives()[0]!), "utf8")).toBe(f.bytes);
});

test("resolves registered relative and home-expanded Done paths rather than guessing done.json", async () => {
  for (const registered of ['file "result with spaces.json" json:.done=true', 'file "~/result with spaces.json" json:.done=true']) {
    const f = await fixture();
    await f.registry.write({ ...f.original, done: registered });
    f.beforeType = async () => { expect(existsSync(f.done)).toBe(false); };
    expect(await f.run()).toBe(0);
    expect(f.archives()).toHaveLength(1);
    expect(existsSync(join(f.root, "done.json"))).toBe(false);
  }
});

for (const mode of ["command", "verify", "stop", "check"] as const) {
  test(`${mode} leaves completion untouched`, async () => {
    const f = await fixture();
    const common = { ...f.options, mode };
    if (mode === "command") await runSend({ ...common, mode, command: "/model provider/example" });
    if (mode === "verify") await runSend({ ...common, mode });
    if (mode === "stop") await runSend({ ...common, mode, maxAttempts: 1 });
    if (mode === "check") {
      const screenFile = join(f.root, "screen.txt");
      writeFileSync(screenFile, "❯\n───\nworking");
      await runSend({ mode, harness: "omo", sessionPath: f.root, screenFile, marker: "[existing]", env: f.env, out: () => {} });
    }
    expect(readFileSync(f.done, "utf8")).toBe(f.bytes);
    expect(await f.registry.read(f.original.key)).toEqual(f.original);
    expect(f.archives()).toEqual([]);
  });
}
