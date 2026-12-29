import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { omoSessionDirForCwd } from "../src/adapters/omo.ts";
import { runRecover } from "../src/ops/recover.ts";
import type { Runner } from "../src/types.ts";

const roots: string[] = [];
const session = "11111111-2222-4333-8444-555555555555";
const working = ["❯", "────────", "Working (1s)", "Pursuing goal (1s)"].join("\n");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(omp = false) {
  const root = mkdtempSync(join(tmpdir(), "recover-hc-"));
  roots.push(root);
  const stateDir = join(root, "state");
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(join(stateDir, "lanes"), { recursive: true });
  mkdirSync(join(home, ".dori"), { recursive: true });
  writeFileSync(join(home, ".dori/config.json"), "{}");
  const sessionDir = omoSessionDirForCwd(cwd, { HOME: home });
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, `2026-12-20T00-00-00Z_${session}.jsonl`),
    JSON.stringify({ type: "session", cwd, id: session }) + "\n" +
    JSON.stringify({ type: "message", message: { role: "user", content: "You are the hc-lane lane." } }) + "\n");
  mkdirSync(join(sessionDir, "extensions/goal"), { recursive: true });
  writeFileSync(join(sessionDir, `extensions/goal/${session}.json`),
    JSON.stringify({ version: 1, goal: { status: "active" } }));
  const laneFile = join(stateDir, "lanes/hc-lane.json");
  const lane = {
    key: "hc-lane", title: "Keep title", status: "working", cwd: omp ? home : cwd, session,
    pane: "t7", sessionRef: { runtime: "hc", id: "t7", group: "dori-group" },
    brief: omp ? join(cwd, "brief.md") : "/brief.md", done: "file /done.json json:.done=true",
    history: [{ at: "yesterday", status: "working", note: "Keep history" }],
    receipt: { proof: "keep" }, budget: { wallMinutes: 20 }, custom: { keep: true },
  };
  writeFileSync(laneFile, JSON.stringify(lane));
  const ompFile = join(home, ".omp/agent/sessions/work/session.jsonl");
  const ompRows = [
    { type: "title", title: "Recovery fixture" },
    { type: "session", cwd, id: session },
    { type: "model_change", model: "provider/original-model" },
    { type: "thinking_level_change", thinkingLevel: "high" },
    { type: "message", message: { role: "user", content: "You are the hc-lane lane." } },
    { type: "model_change", model: "provider/later-model" },
    { type: "thinking_level_change", thinkingLevel: "low" },
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  if (omp) {
    rmSync(sessionDir, { recursive: true });
    mkdirSync(join(home, ".omp/agent/sessions/work"), { recursive: true });
    writeFileSync(ompFile, ompRows);
    writeFileSync(join(home, ".omp/agent/sessions/work/neighbor.jsonl"),
      ompRows.replaceAll(session, "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee").replaceAll("hc-lane", "neighbor-lane"));
    const binDir = join(home, ".local/bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "omp"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(binDir, "omp"), 0o755);
    writeFileSync(laneFile, JSON.stringify({ ...lane, session: "" }));
  }
  const calls: string[][] = [];
  const lines: string[] = [];
  let live = false;
  let occupied = false;
  let started = false;
  let screen = omp ? "⠋ 1s > working\n╭────────\n╰─ " : working;
  let serverReady = true;
  let onCreate = () => {};
  let onSend = (_command: string) => {};
  const runner: Runner = async (argv) => {
    const a = [...argv];
    calls.push(a);
    const ok = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
    if (a[0] === "bun" && a[2] === "report") return { code: 0, stdout: "[REPORT] stored", stderr: "" };
    if (a[0] === "herdr") {
      if (a[1] === "status") return { code: serverReady ? 0 : 1, stdout: "status: running\n", stderr: "" };
      if (a[2] === "process-info") return ok({ result: { process_info: {
        shell_pid: 1, foreground_process_group_id: 1, foreground_processes: [{ pid: 1 }],
      } } });
      if (a[2] === "get") return ok({ result: { pane: { pane_id: "w1:p3", agent: "pi", agent_status: "working" } } });
      if (a[2] === "read") return { code: 0, stdout: working, stderr: "" };
      if (a[2] === "run") return ok({});
    }
    if (a[0] === "hc") {
      if (a.includes("get")) {
        if (!live) return { code: 3, stdout: "", stderr: JSON.stringify({ error: { kind: "not_found", message: "terminal vanished" } }) };
        return ok({
          address: a[a.indexOf("get") + 1], state: "live", pid: 1, cwd,
          foreground: { name: occupied || started ? (omp ? "omp" : "omo") : "bash", argv: occupied || started ? [omp ? "omp" : "omo"] : ["bash"], pid: occupied || started ? 2 : 1 },
          status: occupied || started ? { state: "working", app: omp ? "omp" : "omo" } : null,
        });
      }
      if (a.includes("ls")) return ok({ terminals: [] });
      if (a.includes("run")) {
        onCreate();
        live = true;
        return ok({ address: "t8" });
      }
      if (a.includes("read")) return ok({ text: screen });
      if (a.includes("send")) {
        started = true;
        onSend(a.at(-1) ?? "");
        return ok({});
      }
      if (a.includes("keys")) return ok({});
      if (a.includes("kill") || a.includes("rm")) return ok({});
    }
    return { code: 1, stdout: "", stderr: `Unexpected: ${a.join(" ")}` };
  };
  return {
    stateDir, home, cwd, laneFile, lane, calls, lines, ompFile, ompRows,
    setLive: (value: boolean) => { live = value; occupied = value; },
    setScreen: (value: string) => { screen = value; },
    setServerReady: (value: boolean) => { serverReady = value; },
    onCreate: (fn: () => void) => { onCreate = fn; },
    onSend: (fn: (command: string) => void) => { onSend = fn; },
    setGoal: (status: string) => writeFileSync(join(sessionDir, `extensions/goal/${session}.json`),
      JSON.stringify({ version: 1, goal: { status } })),
    run: () => runRecover({
      stateDir, bootId: "boot-hc", runner,
      env: {
        HOME: home, PATH: process.env.PATH, LANE_HOST: "local", LANE_IN_REMOTE: "1",
        ...(omp ? { LANE_OMP_BIN: join(home, ".local/bin/omp") } : {}),
        DORI_CONFIG: join(home, ".dori/config.json"), DORI_STATE_DIR: stateDir,
        DORI_RUNTIME_DIR: process.env.DORI_RUNTIME_DIR ??
          join(realpathSync(process.env.DORI_SCRIPTS_DIR ??
            join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src")), "../../../../src/runtime"),
      },
      out: (line) => lines.push(line), sleep: async () => {},
      pollIntervalMs: 0, maxPolls: 4, serverWaitAttempts: 1,
    }),
  };
}

test("omp-only registry discovers the lane and restores the original model and effort", async () => {
  const f = fixture(true);
  expect(await f.run()).toBe(0);
  const sends = f.calls.filter(a => a[0] === "hc" && a.includes("send"));
  expect(sends).toHaveLength(1);
  expect(sends[0]?.at(-1)).toContain(`--restore ${f.ompFile}`);
  expect(sends[0]?.at(-1)).toContain("--model provider/original-model --thinking high");
  expect(sends[0]?.at(-1)).not.toContain("--session");
  expect(sends[0]?.at(-1)).toContain(`cd ${f.cwd} &&`);
  expect(sends[0]?.at(-1)).toContain(`--cwd ${f.cwd}`);
  const create = f.calls.find(a => a[0] === "hc" && a.includes("run"));
  expect(create?.[create.indexOf("--cwd") + 1]).toBe(f.cwd);
  expect(JSON.parse(readFileSync(f.laneFile, "utf8")).cwd).toBe(f.home);
  expect(JSON.parse(readFileSync(f.laneFile, "utf8"))).toMatchObject({
    session, pane: "t8", custom: { keep: true },
  });
  expect(f.lines.some(line => line.startsWith("AGENT_RESUMED key=hc-lane "))).toBe(true);
});

test("explicit omp harness and session restore without a lane-name marker", async () => {
  const f = fixture(true);
  writeFileSync(f.laneFile, JSON.stringify({ ...f.lane, harness: "omp" }));
  writeFileSync(f.ompFile, f.ompRows.replace("You are the hc-lane lane.", "Different text"));
  expect(await f.run()).toBe(0);
  expect(f.calls.filter(a => a[0] === "hc" && a.includes("send"))).toHaveLength(1);
});

test("omp keeps old NUL backups and continues after a second reboot", async () => {
  const f = fixture(true);
  writeFileSync(f.ompFile, f.ompRows + "\0");
  writeFileSync(f.ompFile + ".nul-bak", "previous evidence");
  expect(await f.run()).toBe(0);
  expect(readFileSync(f.ompFile, "utf8")).toBe(f.ompRows);
  expect(readFileSync(f.ompFile + ".nul-bak", "utf8")).toBe("previous evidence");
  const backups = readdirSync(join(f.home, ".omp/agent/sessions/work"))
    .filter(name => name.startsWith("session.jsonl.nul-bak"));
  expect(backups).toHaveLength(2);
  const fresh = backups.find(name => name !== "session.jsonl.nul-bak")!;
  expect(readFileSync(join(f.home, ".omp/agent/sessions/work", fresh), "utf8")).toBe(f.ompRows + "\0");
  expect(f.calls.filter(a => a[0] === "hc" && a.includes("send"))).toHaveLength(1);
});

test("known omo harness ignores colliding omp records", async () => {
  const f = fixture();
  mkdirSync(join(f.home, ".omp/agent/sessions/work"), { recursive: true });
  writeFileSync(f.ompFile, f.ompRows);
  writeFileSync(f.laneFile, JSON.stringify({ ...f.lane, harness: "omo" }));
  expect(await f.run()).toBe(0);
  const sends = f.calls.filter(a => a[0] === "hc" && a.includes("send"));
  expect(sends).toHaveLength(1);
  expect(sends[0]?.at(-1)).toContain(`--session ${session}`);
  expect(sends[0]?.at(-1)).not.toContain("--restore");
});

test("omp rejects invalid UTF-8 without repairing the transcript", async () => {
  const f = fixture(true);
  const invalid = Buffer.concat([Buffer.from(f.ompRows), Buffer.from('{"type":"note","text":"'), Buffer.from([0xff]), Buffer.from('"}\\n\0')]);
  writeFileSync(f.ompFile, invalid);
  expect(await f.run()).toBe(1);
  expect(readFileSync(f.ompFile)).toEqual(invalid);
  expect(existsSync(f.ompFile + ".nul-bak")).toBe(false);
  expect(f.calls.filter(a => a[0] === "hc" && a.includes("run"))).toEqual([]);
});

test("omp does not submit a person's draft or send omo goal commands", async () => {
  const f = fixture(true);
  f.setScreen("╰─ unfinished draft");
  expect(await f.run()).toBe(1);
  expect(f.calls.filter(a => a[0] === "hc" && a.includes("send"))).toHaveLength(1);
  expect(f.calls.filter(a => a[0] === "hc" && a.includes("keys"))).toEqual([]);
});

test("omp replacement closes if the lane is closed during creation", async () => {
  const f = fixture(true);
  f.onCreate(() => writeFileSync(f.laneFile, JSON.stringify({ ...f.lane, session: "", closedAt: "now" })));
  expect(await f.run()).toBe(1);
  expect(f.calls.filter(a => a[0] === "hc" && a.includes("send"))).toEqual([]);
  expect(f.calls.filter(a => a[0] === "hc" && a.includes("kill"))).toHaveLength(1);
});

test("omp trims only trailing NULs after keeping an exact backup", async () => {
  const f = fixture(true);
  const original = f.ompRows + "\0\0\0";
  writeFileSync(f.ompFile, original);
  expect(await f.run()).toBe(0);
  expect(readFileSync(f.ompFile, "utf8")).toBe(f.ompRows);
  expect(readFileSync(f.ompFile + ".nul-bak", "utf8")).toBe(original);
});

test.each(["missing", "ambiguous", "corrupt", "model", "effort"] as const)(
  "omp %s session fails without opening a terminal or changing the transcript", async problem => {
    const f = fixture(true);
    if (problem === "missing") rmSync(f.ompFile);
    if (problem === "ambiguous") writeFileSync(f.ompFile.replace("session.jsonl", "duplicate.jsonl"), f.ompRows);
    if (problem === "corrupt") writeFileSync(f.ompFile, f.ompRows + '{"broken":\0}\n\0');
    if (problem === "model") writeFileSync(f.ompFile, f.ompRows.split("\n").filter(row => !row.includes("model_change")).join("\n"));
    if (problem === "effort") writeFileSync(f.ompFile, f.ompRows.split("\n").filter(row => !row.includes("thinking_level_change")).join("\n"));
    const before = existsSync(f.ompFile) ? readFileSync(f.ompFile) : null;
    expect(await f.run()).toBe(1);
    expect(f.calls.filter(a => a[0] === "hc" && (a.includes("run") || a.includes("send")))).toEqual([]);
    if (before) expect(readFileSync(f.ompFile)).toEqual(before);
    expect(existsSync(f.ompFile + ".nul-bak")).toBe(false);
  },
);

test.each(["live", "closed"] as const)("omp %s lanes stay untouched", async state => {
  const f = fixture(true);
  if (state === "live") f.setLive(true);
  else writeFileSync(f.laneFile, JSON.stringify({ ...f.lane, closedAt: "yesterday" }));
  expect(await f.run()).toBe(0);
  expect(f.calls.filter(a => a[0] === "hc" && ["run", "send", "keys"].some(verb => a.includes(verb)))).toEqual([]);
});

test("vanished hc terminal opens a replacement and resumes the same omo identity without herdr", async () => {
  const f = fixture();
  expect(await f.run()).toBe(0);
  expect(f.calls.some((a) => a[0] === "herdr")).toBe(false);
  const sends = f.calls.filter((a) => a[0] === "hc" && a.includes("send"));
  expect(sends).toHaveLength(1);
  expect(sends[0]?.join(" ")).toContain(`--session ${session}`);
  expect(sends[0]?.join(" ")).toContain("t8");
  expect(JSON.parse(readFileSync(f.laneFile, "utf8"))).toEqual({
    ...f.lane, pane: "t8", sessionRef: { runtime: "hc", id: "t8", group: "dori-group" },
  });
});

test("occupied hc terminal receives no input and keeps its registry identity", async () => {
  const f = fixture();
  f.setLive(true);
  expect(await f.run()).toBe(0);
  expect(f.calls.filter((a) => ["run", "send", "keys"].some((verb) => a.includes(verb)))).toEqual([]);
  expect(JSON.parse(readFileSync(f.laneFile, "utf8"))).toEqual(f.lane);
  expect(f.lines).toContain("SKIP key=hc-lane pane=hc:t7 occupied");
});

test("hc recovery preserves metadata written while the replacement is created", async () => {
  const f = fixture();
  f.onCreate(() => writeFileSync(f.laneFile, JSON.stringify({ ...f.lane, lastReplyAt: 42, receipt: { proof: "new" } })));
  expect(await f.run()).toBe(0);
  expect(JSON.parse(readFileSync(f.laneFile, "utf8"))).toMatchObject({
    pane: "t8", session, lastReplyAt: 42, receipt: { proof: "new" }, custom: { keep: true },
  });
});

test("hc replacement is closed without starting omo if the lane pauses during creation", async () => {
  const f = fixture();
  f.onCreate(() => writeFileSync(f.laneFile, JSON.stringify({ ...f.lane, status: "paused" })));
  expect(await f.run()).toBe(1);
  expect(JSON.parse(readFileSync(f.laneFile, "utf8"))).toEqual({ ...f.lane, status: "paused" });
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("send"))).toEqual([]);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("kill"))).toHaveLength(1);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("rm"))).toHaveLength(1);
});

test("mixed hc and herdr lanes recover through their own runtimes", async () => {
  const f = fixture();
  writeFileSync(join(f.stateDir, "lanes/herdr-lane.json"), JSON.stringify({
    ...f.lane, key: "herdr-lane", pane: "w1:p3", sessionRef: { runtime: "herdr", id: "w1:p3" },
  }));
  expect(await f.run()).toBe(0);
  expect(f.calls.filter((a) => a[0] === "herdr" && a[2] === "run")).toHaveLength(1);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("send"))).toHaveLength(1);
});

test("unavailable herdr does not prevent a mixed registry hc lane recovering", async () => {
  const f = fixture();
  f.setServerReady(false);
  writeFileSync(join(f.stateDir, "lanes/herdr-lane.json"), JSON.stringify({
    ...f.lane, key: "herdr-lane", sessionRef: { runtime: "herdr", id: "w1:p3" },
  }));
  expect(await f.run()).toBe(1);
  expect(f.lines.some((line) => line.startsWith("AGENT_RESUMED key=hc-lane "))).toBe(true);
  expect(f.calls.some((a) => a[0] === "herdr" && a[2] === "run")).toBe(false);
});

test("a person's draft after startup is never submitted or cleared", async () => {
  const f = fixture();
  f.setScreen(["Goal paused (/goal resume)", "❯ my unfinished draft", "────────"].join("\n"));
  expect(await f.run()).toBe(1);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("keys"))).toEqual([]);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("send"))).toHaveLength(1);
  expect(f.lines.some((line) => line.startsWith("FAILED reason=draft_present "))).toBe(true);
});

test("a person's draft arriving after the resume command is never retried or cleared", async () => {
  const f = fixture();
  f.setGoal("paused");
  f.setScreen(["Goal paused (/goal resume)", "────────────", "❯", "────────────"].join("\n"));
  f.onSend((command) => {
    if (command === "/goal resume")
      f.setScreen(["Goal paused (/goal resume)", "❯ my unfinished draft", "────────"].join("\n"));
  });
  expect(await f.run()).toBe(1);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("send"))).toHaveLength(2);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("keys"))).toEqual([]);
  expect(f.lines.some((line) => line.startsWith("FAILED reason=draft_present "))).toBe(true);
});

test("native omo ownership conflict is reported without waiting or taking over another process", async () => {
  const f = fixture();
  f.setScreen("This session is open in another process (pid 123).\nTake over (stop it there)? [y/N]");
  expect(await f.run()).toBe(1);
  expect(f.lines.some((line) => line.startsWith("FAILED reason=session_in_use "))).toBe(true);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("keys"))).toEqual([]);
  expect(f.calls.filter((a) => a[0] === "hc" && a.includes("send"))).toHaveLength(1);
});
