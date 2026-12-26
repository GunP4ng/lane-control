import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Subprocess } from "bun";
import { errorInfo, hcLaneMap, lastMeaningfulLine, stalledItems, stallInfo } from "../src/ops/watch-stall.ts";
import { omoSessionDirForCwd } from "../src/adapters/omo.ts";
import { namedHostsFixture } from "./fixtures/named-hosts.ts";
import { sessionPrefix } from "./fixtures/session-prefix.ts";

const CLI = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
const children: Subprocess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) {
    child.kill("SIGKILL");
    await child.exited;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function waitFor<T>(what: string, probe: () => T | undefined | false, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lane-watch-"));
  roots.push(root);
  const state = join(root, ".dori/state");
  const bin = join(root, "bin");
  mkdirSync(join(state, "lanes"), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "hc"), `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/hc-calls.log"
case "$2" in
  ls) cat "$HOME/hc-ls.json" ;;
  get) cat "$HOME/hc-get-$3.json" ;;
  read) cat "$HOME/hc-read-$3.json" ;;
  *) printf '{}\\n' ;;
esac
`);
  chmodSync(join(bin, "hc"), 0o755);
  const env = {
    ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}`, LANE_HOST: "local", LANE_IN_REMOTE: "",
    DORI_STATE_DIR: state, OMO_SESSIONS_DIR: join(root, "sessions"),
    CODEX_HOME: join(root, ".codex"), PI_CODING_AGENT_DIR: join(root, ".omp", "agent"),
    OMP_PROFILE: "", PI_PROFILE: "",
  };
  const watchState = join(root, "watch-state");
  const journal = (lane: string) => {
    mkdirSync(join(state, "lanes", lane), { recursive: true });
    return join(state, "lanes", lane, "reports.jsonl");
  };
  const report = (lane: string, text: string, kind = "milestone") =>
    appendFileSync(journal(lane), `${JSON.stringify({ type: "report", key: lane, kind, text, at: new Date().toISOString() })}\n`);
  const reportAt = (lane: string, text: string, atMs: number, kind = "milestone") =>
    appendFileSync(journal(lane), `${JSON.stringify({ type: "report", key: lane, kind, text, at: new Date(atMs).toISOString() })}\n`);
  const lane = (key: string, input: {
    readonly terminal?: string; readonly status?: string; readonly closedAt?: string;
    readonly cwd?: string; readonly harness?: string;
  } = {}) => {
    writeFileSync(join(state, "lanes", `${key}.json`), JSON.stringify({
      key,
      status: input.status ?? "working",
      cwd: input.cwd, harness: input.harness,
      ...(input.closedAt ? { closedAt: input.closedAt } : {}),
      sessionRef: { runtime: "hc", id: input.terminal ?? key },
      pane: input.terminal ?? key,
    }));
  };
  const hcList = (rows: readonly { readonly address: string; readonly status: string }[]) =>
    writeFileSync(join(root, "hc-ls.json"), JSON.stringify({ terminals: rows }));
  const hcGet = (address: string, input: {
    readonly state?: string; readonly statusMs?: number | null; readonly createdMs?: number; readonly msg?: string;
    readonly cwd?: string;
  }) =>
    writeFileSync(join(root, `hc-get-${address}.json`), JSON.stringify({
      address, cwd: input.cwd, state: "live", created_ms: input.createdMs ?? 0, status_ms: input.statusMs ?? null,
      status: { app: "omo", state: input.state ?? "idle", ...(input.msg !== undefined ? { msg: input.msg } : {}) },
    }));
  const hcRead = (address: string, text: string) =>
    writeFileSync(join(root, `hc-read-${address}.json`), JSON.stringify({ complete: true, how: "screen", text }));
  const watch = (...args: string[]) => {
    const child = Bun.spawn([process.execPath, CLI, "watch", "--state-dir", watchState, "--interval", "0.2", ...args], {
      env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    children.push(child);
    const lines: string[] = [];
    const reading = (async () => {
      let buffered = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffered.indexOf("\n")) >= 0) {
          lines.push(buffered.slice(0, newline));
          buffered = buffered.slice(newline + 1);
        }
      }
    })();
    const initialized = () => waitFor("first watch pass", () => {
      const file = join(watchState, "local.json");
      return existsSync(file) && JSON.parse(readFileSync(file, "utf8")).initialized === true;
    });
    const stop = async () => {
      child.kill("SIGTERM");
      expect(await child.exited).toBe(0);
      await reading;
    };
    return { child, lines, initialized, stop };
  };
  const hcCalls = () => existsSync(join(root, "hc-calls.log"))
    ? readFileSync(join(root, "hc-calls.log"), "utf8").split("\n").filter((line) => line.startsWith("--json ls")).length : 0;
  return { root, state, env, journal, report, reportAt, lane, hcList, hcGet, hcRead, watch, hcCalls };
}

const reports = (lines: readonly string[]) => lines.filter((line) => line.startsWith("DREPORT "));

for (const scenario of [
  { name: "working with a transcript quiet for forty minutes alerts", word: "working", recent: false, child: false, done: false, alerts: 1 },
  { name: "working with a growing transcript does not alert", word: "working", recent: true, child: false, done: false, alerts: 0 },
  { name: "an unknown compacting status quiet for forty minutes alerts", word: "compacting", recent: false, child: false, done: false, alerts: 1 },
  { name: "done with a growing child transcript does not alert", word: "done", recent: false, child: true, done: false, alerts: 0 },
  { name: "a completed lane never alerts for an old transcript", word: "done", recent: false, child: false, done: true, alerts: 0 },
]) {
  for (const harness of ["omo", "omp", "codex"] as const) {
  test(`progress: ${harness} ${scenario.name} using terminal rather than registry cwd`, async () => {
    const f = fixture();
    const now = Date.parse("2026-12-26T12:00:00Z");
    const old = now - 40 * 60_000;
    const cwd = join(f.root, "work");
    // Adopted registrations can retain a default home cwd instead of the terminal's work directory.
    f.lane("quiet", { terminal: "t1", status: scenario.done ? "done-claimed" : "working", cwd: f.root, harness });
    const dir = harness === "omo" ? omoSessionDirForCwd(cwd, f.env) :
      harness === "omp" ? join(f.env.PI_CODING_AGENT_DIR, "sessions") : join(f.env.CODEX_HOME, "sessions");
    mkdirSync(dir, { recursive: true });
    const parent = join(dir, "parent.jsonl");
    writeFileSync(parent, sessionPrefix(harness, cwd, "parent"));
    utimesSync(parent, old / 1000, (scenario.recent ? now : old) / 1000);
    if (scenario.child) {
      const child = join(dir, "child.jsonl");
      writeFileSync(child, sessionPrefix(harness, cwd, "child"));
      utimesSync(child, now / 1000, now / 1000);
    }
    f.reportAt("quiet", "last progress", old);
    const items = await stalledItems({
      env: f.env, lanes: hcLaneMap(f.env),
      rows: [{ address: "t1", status: scenario.word }],
      journalPath: f.journal, nowMs: now, stallAfterMs: 30 * 60_000,
      runner: async (argv) => ({
        code: 0, stderr: "", stdout: JSON.stringify(argv[2] === "get"
          ? { cwd, status: { app: harness, state: scenario.word }, status_ms: old, created_ms: old }
          : { text: "quiet screen" }),
      }),
    });
    expect(items).toHaveLength(scenario.alerts);
    if (scenario.alerts) expect(items[0]).toMatchObject({ lane: "quiet", minutes: 40 });
  });
  }
}

test("progress: a missing terminal cwd never falls back to a registry cwd", async () => {
  const f = fixture();
  const now = Date.parse("2026-12-26T12:00:00Z");
  const old = now - 40 * 60_000;
  const cwd = join(f.root, "work");
  const dir = omoSessionDirForCwd(cwd, f.env);
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "parent.jsonl");
  writeFileSync(log, sessionPrefix("omo", cwd));
  utimesSync(log, old / 1000, old / 1000);
  f.lane("quiet", { terminal: "t1", cwd, harness: "omo" });
  const items = await stalledItems({
    env: f.env, lanes: hcLaneMap(f.env), rows: [{ address: "t1", status: "working" }],
    journalPath: f.journal, nowMs: now, stallAfterMs: 30 * 60_000,
    runner: async (argv) => ({
      code: 0, stderr: "", stdout: JSON.stringify(argv[2] === "get"
        ? { status: { app: "omo", state: "working" }, status_ms: old }
        : { text: "quiet screen" }),
    }),
  });
  expect(items).toEqual([]);
});

test("progress: missing transcripts suppress working only, including unsupported harnesses", async () => {
  const f = fixture();
  const now = Date.parse("2026-12-26T12:00:00Z");
  const old = now - 40 * 60_000;
  f.lane("quiet", { terminal: "t1" });
  for (const app of ["omo", "omp", "codex", "antigravity", "unknown"]) {
    for (const word of ["working", "compacting", "done", "idle", "error"]) {
      const items = await stalledItems({
        env: f.env, lanes: hcLaneMap(f.env), rows: [{ address: "t1", status: word }],
        journalPath: f.journal, nowMs: now, stallAfterMs: 30 * 60_000,
        runner: async (argv) => ({
          code: 0, stderr: "", stdout: JSON.stringify(argv[2] === "get"
            ? { cwd: f.root, status: { app, state: word, msg: "failure" }, status_ms: old }
            : { text: "quiet screen" }),
        }),
      });
      expect(items).toHaveLength(word === "working" ? 0 : 1);
      if (word === "error") expect(items[0]?.key).toBe(`error:${old}`);
    }
  }
});

test("progress age can use transcripts or reports even without hc timestamps", () => {
  const now = Date.parse("2026-12-26T12:00:00Z");
  const old = now - 40 * 60_000;
  const input = { nowMs: now, stallAfterMs: 30 * 60_000, statusSinceMs: null, createdMs: null, reportMs: null };
  expect(stallInfo({ ...input, sessionMs: old })).toEqual({ key: String(old), minutes: 40 });
  expect(stallInfo({ ...input, reportMs: old })).toEqual({ key: String(old), minutes: 40 });
  expect(stallInfo(input)).toBeNull();
});

test("a reader left behind by a dropped connection cannot take reports from the receiver", async () => {
  const f = fixture();
  f.report("lane-a", "before start");
  // The old collector's failure: a second reader on the same journals writes into a dead sink.
  const orphan = Bun.spawn([process.execPath, CLI, "watch", "--emit", "--interval", "0.05"], {
    env: f.env, stdin: "pipe", stdout: Bun.file("/dev/null"), stderr: "ignore",
  });
  children.push(orphan);
  orphan.stdin.write(`${JSON.stringify({ initialized: true, cursors: {} })}\n`);
  await orphan.stdin.flush();
  const w = f.watch();
  await w.initialized();
  const expected: string[] = [];
  for (let batch = 0; batch < 4; batch++) {
    for (let i = 1; i <= 5; i++) {
      const n = batch * 5 + i;
      f.report("lane-a", `report ${n}`);
      expected.push(`DREPORT lane-a milestone report ${n}`);
    }
    await waitFor(`batch ${batch}`, () => reports(w.lines).length === expected.length);
  }
  await w.stop();
  expect(reports(w.lines)).toEqual(expected);
});

test("a receiver killed and started again continues after the last line it wrote", async () => {
  const f = fixture();
  const first = f.watch();
  await first.initialized();
  for (let n = 1; n <= 10; n++) f.report("lane-a", `report ${n}`);
  await waitFor("first ten", () => reports(first.lines).length === 10);
  await first.stop();
  for (let n = 11; n <= 20; n++) f.report("lane-a", `report ${n}`);
  const second = f.watch();
  await waitFor("last ten", () => reports(second.lines).length === 10);
  await second.stop();
  expect([...reports(first.lines), ...reports(second.lines)])
    .toEqual(Array.from({ length: 20 }, (_, i) => `DREPORT lane-a milestone report ${i + 1}`));
});

test("the first start skips history, a later lane starts at its first line, and an old cursor can be adopted", async () => {
  const f = fixture();
  f.report("old", "history 1");
  f.report("old", "history 2");
  for (const n of [1, 2, 3]) f.report("adopted", `line ${n}`);
  const adopt = join(f.root, "old-cursors");
  mkdirSync(adopt);
  const firstTwo = readFileSync(f.journal("adopted")).subarray(0, readFileSync(f.journal("adopted"), "utf8").split("\n").slice(0, 2).join("\n").length + 1);
  writeFileSync(join(adopt, "adopted"), JSON.stringify({ line: 2, digest: createHash("sha256").update(firstTwo).digest("hex") }));
  const w = f.watch("--adopt-cursor", adopt);
  await w.initialized();
  f.report("new-lane", "first of a new lane");
  f.report("old", "after start");
  await waitFor("new lines", () => reports(w.lines).length === 3);
  await w.stop();
  expect(reports(w.lines).sort()).toEqual([
    "DREPORT adopted milestone line 3",
    "DREPORT new-lane milestone first of a new lane",
    "DREPORT old milestone after start",
  ]);
});

test("a truncated or rewritten journal replays from its start without repeating the consumed lines", async () => {
  const f = fixture();
  const w = f.watch();
  await w.initialized();
  f.report("lane-a", "one");
  f.report("lane-a", "two");
  await waitFor("two lines", () => reports(w.lines).length === 2);
  writeFileSync(f.journal("lane-a"), "");
  f.report("lane-a", "new1");
  await waitFor("after truncation", () => reports(w.lines).length === 3);
  writeFileSync(f.journal("lane-a"), "");
  f.report("lane-a", "new2");
  await waitFor("same-size rewrite", () => reports(w.lines).length === 4);
  await w.stop();
  expect(reports(w.lines)).toEqual([
    "DREPORT lane-a milestone one", "DREPORT lane-a milestone two",
    "DREPORT lane-a milestone new1", "DREPORT lane-a milestone new2",
  ]);
});

test("a broken line in one lane is reported once and never holds back another lane", async () => {
  const f = fixture();
  f.report("bad", "seen before start");
  const w = f.watch();
  await w.initialized();
  appendFileSync(f.journal("bad"), "{broken\n");
  for (const n of [1, 2, 3]) {
    f.report("good", `good ${n}`);
    await waitFor(`good ${n}`, () => w.lines.includes(`DREPORT good milestone good ${n}`));
  }
  const errors = () => w.lines.filter((line) => line.startsWith("DWATCH local error bad "));
  expect(errors()).toEqual(["DWATCH local error bad invalid report at reports.jsonl:2; waiting for it to be fixed"]);
  const fixed = readFileSync(f.journal("bad"), "utf8").replace("{broken\n",
    `${JSON.stringify({ type: "report", key: "bad", kind: "milestone", text: "fixed" })}\n`);
  writeFileSync(f.journal("bad"), fixed);
  await waitFor("fixed line", () => w.lines.includes("DREPORT bad milestone fixed"));
  await w.stop();
  expect(errors()).toHaveLength(1);
});

test("an open question or permission dialog is reported once, again only after it closed", async () => {
  const f = fixture();
  writeFileSync(join(f.state, "lanes", "asker.json"), JSON.stringify({
    key: "asker", status: "working", pane: "t9", sessionRef: { runtime: "hc", id: "t9" },
  }));
  const ls = (status: string) => writeFileSync(join(f.root, "hc-ls.json"), JSON.stringify({
    terminals: [{ address: "t9", status }, { address: "t5", status: "blocked" }],
  }));
  const get = (kind: string, msg: string) => writeFileSync(join(f.root, "hc-get-t9.json"), JSON.stringify({
    address: "t9", status: { app: "omo", state: "blocked", kind, msg },
  }));
  ls("blocked");
  get("question", "lane test - pick A or B");
  const questions = (lines: readonly string[]) => lines.filter((line) => line.startsWith("DQUESTION "));
  const passes = async (n: number) => {
    const target = f.hcCalls() + n;
    await waitFor(`${n} more hc passes`, () => f.hcCalls() >= target);
  };
  const first = f.watch();
  await waitFor("question", () => questions(first.lines).length === 1);
  await passes(3);
  await first.stop();
  const second = f.watch();
  await passes(3);
  get("permission", "Allow bash: rm -rf build?");
  await waitFor("permission", () => questions(second.lines).length === 1);
  ls("working");
  await passes(2);
  ls("blocked");
  await waitFor("permission asked again", () => questions(second.lines).length === 2);
  await second.stop();
  expect(questions(first.lines)).toEqual(["DQUESTION asker question lane test - pick A or B"]);
  expect(questions(second.lines)).toEqual([
    "DQUESTION asker permission Allow bash: rm -rf build?",
    "DQUESTION asker permission Allow bash: rm -rf build?",
  ]);
});

test("an instruction missing from the session log is reported late once and its later delivery once", async () => {
  const f = fixture();
  const cwd = join(f.root, "work");
  const sessions = join(f.root, "sessions", `--${cwd.replace(/^\/+|\/+$/g, "").replace(/\//g, "-")}--`);
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(f.state, "lanes", "slow.json"), JSON.stringify({
    key: "slow", status: "working", cwd, pane: "w1:p1", sessionRef: { runtime: "herdr", id: "w1:p1" },
  }));
  const marker = "[lane-send-late-fixture]";
  mkdirSync(join(f.state, "lanes", "slow"), { recursive: true });
  writeFileSync(join(f.state, "lanes", "slow", "pending-instructions.json"), JSON.stringify([{
    marker, queuedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(), instructionFile: null,
    pane: "w1:p1", cwd, agentSessionId: null, harness: "omo", status: "pending",
  }]));
  const w = f.watch("--late-after", "1");
  const instr = () => w.lines.filter((line) => line.startsWith("DINSTR slow "));
  await waitFor("late notice", () => instr().length === 1);
  expect(instr()[0]).toStartWith(`DINSTR slow instruction_late instruction ${marker} not in the session log 120 min after queue acceptance`);
  writeFileSync(join(sessions, "s.jsonl"), `${JSON.stringify({ type: "message", message: { role: "user", content: `${marker}\nwork` } })}\n`);
  await waitFor("delivery notice", () => instr().length === 2);
  f.report("slow", "after delivery");
  await waitFor("next report", () => w.lines.includes("DREPORT slow milestone after delivery"));
  await w.stop();
  expect(instr()[1]).toStartWith(`DINSTR slow instruction_delivered instruction ${marker} delivered after queue acceptance`);
  expect(instr()).toHaveLength(2);
});

test("the receiver reconnects when its source process dies and loses nothing", async () => {
  const f = fixture();
  const w = f.watch();
  await w.initialized();
  f.report("lane-a", "before");
  await waitFor("before", () => reports(w.lines).length === 1);
  const ps = Bun.spawnSync(["ps", "-o", "pid=", "--ppid", String(w.child.pid)]);
  const source = Number(ps.stdout.toString().trim().split(/\s+/)[0]);
  expect(source).toBeGreaterThan(0);
  process.kill(source, "SIGKILL");
  f.report("lane-a", "after");
  await waitFor("after", () => reports(w.lines).length === 2);
  await w.stop();
  expect(reports(w.lines)).toEqual(["DREPORT lane-a milestone before", "DREPORT lane-a milestone after"]);
  expect(w.lines.filter((line) => line.startsWith("DWATCH local disconnected"))).toHaveLength(1);
});

test("a configured remote host is read over its SSH/WSL route with the receiver holding the cursor", async () => {
  using f = namedHostsFixture();
  const target = f.targets.find((entry) => entry.name === "workstation")!;
  const journal = join(target.home, ".dori/state/lanes/remote-lane/reports.jsonl");
  mkdirSync(join(target.home, ".dori/state/lanes/remote-lane"), { recursive: true });
  appendFileSync(journal, `${JSON.stringify({ type: "report", kind: "milestone", text: "old" })}\n`);
  const stateDir = join(f.root, "watch-state");
  const child = Bun.spawn([process.execPath, CLI, "watch", "--host", "workstation", "--state-dir", stateDir, "--interval", "0.2"], {
    env: f.env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  children.push(child);
  const lines: string[] = [];
  const reading = (async () => {
    let buffered = "";
    for await (const chunk of child.stdout) {
      buffered += new TextDecoder().decode(chunk);
      const parts = buffered.split("\n");
      buffered = parts.pop() ?? "";
      lines.push(...parts);
    }
  })();
  await waitFor("remote first pass", () => existsSync(join(stateDir, "workstation.json")) &&
    JSON.parse(readFileSync(join(stateDir, "workstation.json"), "utf8")).initialized === true);
  appendFileSync(journal, `${JSON.stringify({ type: "report", kind: "done", text: "원격 완료" })}\n`);
  await waitFor("remote report", () => lines.includes("DREPORT remote-lane done 원격 완료"));
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  await reading;
  expect(lines.filter((line) => line.startsWith("DREPORT "))).toEqual(["DREPORT remote-lane done 원격 완료"]);
  expect(JSON.parse(readFileSync(join(stateDir, "workstation.json"), "utf8")).cursors["remote-lane"].line).toBe(2);
});

test("a working transcript stall reaches DSTALL once and a growing child suppresses it after restart", async () => {
  const f = fixture();
  const now = Date.now();
  const old = now - 40 * 60_000;
  const cwd = join(f.root, "work");
  const sessions = omoSessionDirForCwd(cwd, f.env);
  mkdirSync(sessions, { recursive: true });
  const parent = join(sessions, "parent.jsonl");
  writeFileSync(parent, "{}\n");
  utimesSync(parent, old / 1000, old / 1000);
  f.lane("quiet", { terminal: "t1", cwd: f.root, harness: "unknown" });
  f.hcList([{ address: "t1", status: "working" }]);
  f.hcGet("t1", { state: "working", statusMs: old, createdMs: old, cwd });
  f.hcRead("t1", "quiet screen");
  const first = f.watch();
  await waitFor("working DSTALL", () => first.lines.includes("DSTALL quiet 40 quiet screen"));
  const pass = f.hcCalls();
  await waitFor("repeat ticks", () => f.hcCalls() >= pass + 2);
  await first.stop();
  expect(first.lines.filter((line) => line.startsWith("DSTALL "))).toEqual(["DSTALL quiet 40 quiet screen"]);
  const child = join(sessions, "child.jsonl");
  writeFileSync(child, "{}\n");
  const second = f.watch();
  await second.initialized();
  const resumed = f.hcCalls();
  await waitFor("child activity ticks", () => f.hcCalls() >= resumed + 2);
  await second.stop();
  expect(second.lines.filter((line) => line.startsWith("DSTALL "))).toEqual([]);
});

test("an hc lane idle past the limit since its last report and screen activity is reported once", async () => {
  const f = fixture();
  const start = Date.now();
  const minute = 60_000;
  f.lane("quiet", { terminal: "t1" });
  f.reportAt("quiet", "last progress", start - 41 * minute);
  f.hcList([{ address: "t1", status: "idle" }]);
  f.hcGet("t1", { state: "idle", statusMs: start - 50 * minute, createdMs: start - 90 * minute });
  f.hcRead("t1", "\n  previous line\n\n────\n❯\n────\nthe last meaningful line\n\n");
  const stalls = (lines: readonly string[]) => lines.filter((line) => line.startsWith("DSTALL "));
  const first = f.watch("--stall-after", "1800");
  await waitFor("first stall", () => stalls(first.lines).length === 1);
  const firstPass = f.hcCalls();
  await waitFor("three ticks", () => f.hcCalls() >= firstPass + 3);
  await first.stop();
  expect(stalls(first.lines)).toEqual(["DSTALL quiet 41 the last meaningful line"]);
  const second = f.watch("--stall-after", "1800");
  const secondPass = f.hcCalls();
  await waitFor("restart ticks", () => f.hcCalls() >= secondPass + 3);
  await second.stop();
  expect(stalls(second.lines)).toEqual([]);
});

test("a lane reporting while it waits on background work and one with recent screen activity are not reported", async () => {
  const f = fixture();
  const start = Date.now();
  const minute = 60_000;
  f.lane("waiting", { terminal: "t1" });
  f.reportAt("waiting", "tests still running", start - 2 * minute);
  f.hcGet("t1", { state: "idle", statusMs: start - 50 * minute, createdMs: start - 90 * minute });
  f.hcRead("t1", "waiting for background tests\n❯\n");
  f.lane("active-screen", { terminal: "t2" });
  f.reportAt("active-screen", "last report", start - 50 * minute);
  f.hcGet("t2", { state: "idle", statusMs: start - 2 * minute, createdMs: start - 90 * minute });
  f.hcRead("t2", "screen changed recently\n❯\n");
  f.hcList([{ address: "t1", status: "idle" }, { address: "t2", status: "idle" }]);
  const w = f.watch();
  const firstPass = f.hcCalls();
  await waitFor("three ticks", () => f.hcCalls() >= firstPass + 3);
  await w.stop();
  expect(w.lines.filter((line) => line.startsWith("DSTALL "))).toEqual([]);
});

test("a lane that works again and stops again is reported a second time", async () => {
  const f = fixture();
  const start = Date.now();
  const minute = 60_000;
  f.lane("quiet", { terminal: "t1" });
  f.reportAt("quiet", "last progress", start - 50 * minute);
  f.hcList([{ address: "t1", status: "idle" }]);
  f.hcGet("t1", { state: "idle", statusMs: start - 60 * minute, createdMs: start - 90 * minute });
  f.hcRead("t1", "first stall line\n❯\n");
  const w = f.watch();
  const stalls = () => w.lines.filter((line) => line.startsWith("DSTALL "));
  await waitFor("first stall", () => stalls().length === 1);
  f.hcList([{ address: "t1", status: "working" }]);
  f.hcGet("t1", { state: "working", statusMs: start - 30 * minute, createdMs: start - 90 * minute });
  const resumed = f.hcCalls();
  await waitFor("working seen", () => f.hcCalls() >= resumed + 2);
  f.hcList([{ address: "t1", status: "idle" }]);
  f.hcGet("t1", { state: "idle", statusMs: start - 35 * minute, createdMs: start - 90 * minute });
  f.hcRead("t1", "second stall line\n❯\n");
  await waitFor("second stall", () => stalls().length === 2);
  await w.stop();
  expect(stalls()).toEqual(["DSTALL quiet 50 first stall line", "DSTALL quiet 35 second stall line"]);
});

test("a working lane that hc shows as done counts as quiet, a done-claimed one does not", async () => {
  const f = fixture();
  const start = Date.now();
  const minute = 60_000;
  // omp has no idle word: hc shows done whenever its turn ends, finished or not.
  f.lane("paused-midway", { terminal: "t1" });
  f.reportAt("paused-midway", "84 of 307", start - 45 * minute);
  f.lane("claimed", { terminal: "t2", status: "done-claimed" });
  for (const address of ["t1", "t2"]) {
    f.hcGet(address, { state: "done", statusMs: start - 40 * minute, createdMs: start - 90 * minute });
    f.hcRead(address, "last line\n");
  }
  f.hcList([{ address: "t1", status: "done" }, { address: "t2", status: "done" }]);
  const w = f.watch("--stall-after", "1800");
  const stalls = () => w.lines.filter((line) => line.startsWith("DSTALL "));
  await waitFor("done stall", () => stalls().length > 0);
  const pass = f.hcCalls();
  await waitFor("two ticks", () => f.hcCalls() >= pass + 2);
  await w.stop();
  expect(stalls()).toEqual(["DSTALL paused-midway 40 last line"]);
});

test("paused, closed and done-claimed lanes are not reported as stalled", async () => {
  const f = fixture();
  const start = Date.now();
  const old = start - 60 * 60_000;
  f.lane("paused", { terminal: "t1", status: "paused" });
  f.lane("closed", { terminal: "t2", status: "working", closedAt: new Date(old).toISOString() });
  f.lane("claimed", { terminal: "t3", status: "done-claimed" });
  f.lane("verified", { terminal: "t4", status: "verified-done" });
  for (const address of ["t1", "t2", "t3", "t4"]) {
    f.hcGet(address, { state: "idle", statusMs: old, createdMs: old });
    f.hcRead(address, "old screen\n");
  }
  f.hcList(["t1", "t2", "t3", "t4"].map((address) => ({ address, status: "idle" })));
  const w = f.watch();
  const firstPass = f.hcCalls();
  await waitFor("three ticks", () => f.hcCalls() >= firstPass + 3);
  await w.stop();
  expect(w.lines.filter((line) => line.startsWith("DSTALL "))).toEqual([]);
});

test("stall age uses the newer of the status transition and last kind report with an injected clock", () => {
  const now = Date.parse("2026-12-26T00:00:00.000Z");
  const limit = 30 * 60_000;
  const hour = 60 * 60_000;
  expect(stallInfo({ nowMs: now, stallAfterMs: limit, statusSinceMs: now - 40 * 60_000, reportMs: now - 31 * 60_000, createdMs: now - hour }))
    .toEqual({ key: String(now - 31 * 60_000), minutes: 31 });
  expect(stallInfo({ nowMs: now, stallAfterMs: limit, statusSinceMs: now - 40 * 60_000, reportMs: now - 29 * 60_000, createdMs: now - hour })).toBeNull();
  expect(stallInfo({ nowMs: now, stallAfterMs: limit, statusSinceMs: now - 29 * 60_000, reportMs: now - 40 * 60_000, createdMs: now - hour })).toBeNull();
  expect(stallInfo({ nowMs: now, stallAfterMs: limit, statusSinceMs: now - limit, reportMs: null, createdMs: now - hour }))
    .toEqual({ key: String(now - limit), minutes: 30 });
  expect(stallInfo({ nowMs: now, stallAfterMs: limit, statusSinceMs: null, reportMs: null, createdMs: now - 45 * 60_000 }))
    .toEqual({ key: String(now - 45 * 60_000), minutes: 45 });
});

test("an hc lane stuck in error past two minutes is reported once with its one-line message", async () => {
  const f = fixture();
  const start = Date.now();
  const minute = 60_000;
  f.lane("errored", { terminal: "t1" });
  f.hcList([{ address: "t1", status: "error" }]);
  f.hcGet("t1", {
    state: "error", statusMs: start - 3 * minute, createdMs: start - 90 * minute, msg: "429 Too Many\nRequests",
  });
  const stalls = (lines: readonly string[]) => lines.filter((line) => line.startsWith("DSTALL "));
  const first = f.watch("--stall-after", "3600");
  await waitFor("first error stall", () => stalls(first.lines).length === 1);
  const firstPass = f.hcCalls();
  await waitFor("three ticks", () => f.hcCalls() >= firstPass + 3);
  await first.stop();
  expect(stalls(first.lines)).toEqual(["DSTALL errored 3 error: 429 Too Many Requests"]);
  const second = f.watch("--stall-after", "3600");
  const secondPass = f.hcCalls();
  await waitFor("restart ticks", () => f.hcCalls() >= secondPass + 3);
  await second.stop();
  expect(stalls(second.lines)).toEqual([]);
});

test("an hc error that comes back within two minutes is not reported", async () => {
  const f = fixture();
  const start = Date.now();
  const minute = 60_000;
  f.lane("flaky", { terminal: "t1" });
  f.hcList([{ address: "t1", status: "error" }]);
  f.hcGet("t1", { state: "error", statusMs: start - minute, createdMs: start - 90 * minute, msg: "temporary failure" });
  const w = f.watch();
  const firstPass = f.hcCalls();
  await waitFor("three error ticks", () => f.hcCalls() >= firstPass + 3);
  f.hcList([{ address: "t1", status: "working" }]);
  f.hcGet("t1", { state: "working", statusMs: start - 30_000, createdMs: start - 90 * minute });
  const resumed = f.hcCalls();
  await waitFor("working seen", () => f.hcCalls() >= resumed + 2);
  await w.stop();
  expect(w.lines.filter((line) => line.startsWith("DSTALL "))).toEqual([]);
});

test("the same error is reported once and a later error after working is reported again", async () => {
  const f = fixture();
  const start = Date.now();
  const minute = 60_000;
  f.lane("twice", { terminal: "t1" });
  f.hcList([{ address: "t1", status: "error" }]);
  f.hcGet("t1", { state: "error", statusMs: start - 10 * minute, createdMs: start - 90 * minute, msg: "first failure" });
  const w = f.watch();
  const stalls = () => w.lines.filter((line) => line.startsWith("DSTALL "));
  await waitFor("first error", () => stalls().length === 1);
  const firstPass = f.hcCalls();
  await waitFor("three error ticks", () => f.hcCalls() >= firstPass + 3);
  expect(stalls()).toHaveLength(1);
  f.hcList([{ address: "t1", status: "working" }]);
  f.hcGet("t1", { state: "working", statusMs: start - 5 * minute, createdMs: start - 90 * minute });
  const resumed = f.hcCalls();
  await waitFor("working seen", () => f.hcCalls() >= resumed + 2);
  f.hcList([{ address: "t1", status: "error" }]);
  f.hcGet("t1", { state: "error", statusMs: start - 4 * minute, createdMs: start - 90 * minute, msg: "second failure" });
  await waitFor("second error", () => stalls().length === 2);
  await w.stop();
  expect(stalls()).toEqual(["DSTALL twice 10 error: first failure", "DSTALL twice 4 error: second failure"]);
});

test("paused, closed and done lanes are not reported for error", async () => {
  const f = fixture();
  const start = Date.now();
  const old = start - 10 * 60_000;
  f.lane("paused", { terminal: "t1", status: "paused" });
  f.lane("closed", { terminal: "t2", status: "working", closedAt: new Date(old).toISOString() });
  f.lane("claimed", { terminal: "t3", status: "done-claimed" });
  f.lane("verified", { terminal: "t4", status: "verified-done" });
  for (const address of ["t1", "t2", "t3", "t4"]) {
    f.hcGet(address, { state: "error", statusMs: old, createdMs: old, msg: "stuck" });
  }
  f.hcList(["t1", "t2", "t3", "t4"].map((address) => ({ address, status: "error" })));
  const w = f.watch("--stall-after", "3600");
  const firstPass = f.hcCalls();
  await waitFor("three ticks", () => f.hcCalls() >= firstPass + 3);
  await w.stop();
  expect(w.lines.filter((line) => line.startsWith("DSTALL "))).toEqual([]);
});

test("error age uses the injected clock and a fixed two-minute grace", () => {
  const now = Date.parse("2026-12-26T00:00:00.000Z");
  const minute = 60_000;
  expect(errorInfo({ nowMs: now, errorSinceMs: now - minute })).toBeNull();
  expect(errorInfo({ nowMs: now, errorSinceMs: now - 2 * minute + 1 })).toBeNull();
  expect(errorInfo({ nowMs: now, errorSinceMs: now - 2 * minute })).toEqual({ key: `error:${now - 2 * minute}`, minutes: 2 });
  expect(errorInfo({ nowMs: now, errorSinceMs: now - 330_000 })).toEqual({ key: `error:${now - 330_000}`, minutes: 5 });
  expect(errorInfo({ nowMs: now, errorSinceMs: null })).toBeNull();
});

test("the last meaningful screen line skips blank lines, borders and an empty prompt", () => {
  expect(lastMeaningfulLine("\n  progress line  \n\n────\n❯\n────\n\n last footer   line \n\n")).toBe("last footer line");
  expect(lastMeaningfulLine("────\n❯\n────\n")).toBe("");
});
