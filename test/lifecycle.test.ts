import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { omoSessionDirForCwd } from "../src/adapters/omo.ts";
import { recordQueuedInstruction } from "../src/ops/pending-instructions.ts";

const roots: string[] = [];
const repo = resolve(import.meta.dir, "..");
const scripts = process.env.DORI_SCRIPTS_DIR ??
  join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(opts?: { readonly herdrAgent?: string }) {
  const root = mkdtempSync(join(tmpdir(), "lane-lifecycle-"));
  roots.push(root);
  const state = join(root, "registry");
  const config = join(root, "config.json");
  mkdirSync(join(state, "lanes"), { recursive: true });
  mkdirSync(join(root, ".local/bin"), { recursive: true });
  writeFileSync(config, JSON.stringify({ stateDir: state, defaultCwd: root }));
  const paneStates = join(root, "pane-states.txt");
  writeFileSync(paneStates, "");
  const herdr = join(root, ".local/bin/herdr");
  writeFileSync(herdr, `#!/usr/bin/env bash
set -euo pipefail
state() {
  awk -F= -v p="$1" '$1 == p { print $2; exit }' "$FAKE_HERDR_STATES"
}
agent="\${FAKE_HERDR_AGENT:-pi}"
if [[ "\${1:-} \${2:-}" = "pane read" ]]; then
  if [[ -f "\${FAKE_HERDR_SCREEN_FILE:-}" ]]; then cat -- "$FAKE_HERDR_SCREEN_FILE"; exit 0; fi
  exit 1
fi
if [[ "\${1:-} \${2:-}" = "pane process-info" ]]; then
  s=$(state "\${4:-}")
  case "$s" in
    shell) echo '{"result":{"process_info":{"shell_pid":1,"foreground_process_group_id":1,"foreground_processes":[{"pid":1}]}}}' ;;
    working|idle|blocked|done) echo '{"result":{"process_info":{"shell_pid":1,"foreground_process_group_id":2,"foreground_processes":[{"pid":2}]}}}' ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if [[ "\${1:-} \${2:-}" = "pane get" ]]; then
  s=$(state "\${3:-}")
  case "$s" in
    working|idle|blocked|done) printf '{"result":{"pane":{"pane_id":"%s","cwd":"%s","agent":"%s","agent_status":"%s"}}}\n' "\${3:-}" "$FAKE_HERDR_CWD" "$agent" "$s" ;;
    *) exit 1 ;;
  esac
  exit 0
fi
exit 1
`);
  chmodSync(herdr, 0o755);
  const env = {
    ...process.env, HOME: root, DORI_CONFIG: config, DORI_STATE_DIR: state,
    DORI_SCRIPTS_DIR: scripts, LANE_HOST: "local", LANE_IN_REMOTE: "",
    PATH: `${join(root, ".local/bin")}:${process.env.PATH ?? ""}`,
    FAKE_HERDR_STATES: paneStates, FAKE_HERDR_CWD: root,
    FAKE_HERDR_AGENT: opts?.herdrAgent ?? "pi",
    FAKE_HERDR_SCREEN_FILE: join(root, "pane-screen.txt"),
  };
  const lane = (key: string, done: string, status = "working") => {
    const path = join(state, "lanes", `${key}.json`);
    writeFileSync(path, JSON.stringify({
      key, done, status, cwd: root, brief: join(root, "brief.md"),
      title: key, thread: "none", openedAt: "2026-12-07T00:00:00Z",
    }));
    return path;
  };
  return { root, state, config, env, lane, paneStates };
}

function attachPane(recordPath: string, pane: string): void {
  const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
  writeFileSync(recordPath, JSON.stringify({ ...record, pane, sessionRef: { runtime: "herdr", id: pane } }));
}

async function cli(args: readonly string[], env: Record<string, string | undefined>) {
  const child = Bun.spawn(["bun", join(repo, "src/cli.ts"), ...args], {
    env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 20_000,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

test("stopped closes through official dori using only the registered file and literal reason", async () => {
  const f = fixture();
  const target = join(f.root, "result with 'quotes'.json");
  const record = f.lane("stopped", `file ${JSON.stringify(target)} json:.done=true`, "paused");
  const reason = `owner stopped 'it'; $(touch ${f.root}/injected)`;
  const res = await cli(["close", "stopped", "--stopped", reason], f.env);
  expect(res.code).toBe(0);
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ done: true, result: "stopped", note: reason });
  expect(JSON.parse(readFileSync(record, "utf8")).status).toBe("closed");
  expect(res.stdout).toContain("SIGNAL OK");
  expect(res.stdout).toContain("CLOSED stopped");
  expect(existsSync(join(f.root, "done.json"))).toBe(false);
  expect(existsSync(join(f.root, "injected"))).toBe(false);
});

test("stopped preserves a completed file byte for byte", async () => {
  const f = fixture();
  const target = join(f.root, "done.json");
  const bytes = '{ "done": true, "result": "original", "evidence": [1, 2] }\n';
  writeFileSync(target, bytes);
  f.lane("complete", `file ${target} json:.done=true`, "done-claimed");
  const res = await cli(["close", "--stopped", "stop", "complete"], f.env);
  expect(res.code).toBe(0);
  expect(readFileSync(target, "utf8")).toBe(bytes);
});

test.each(['{"done":false}', "unfinished JSON"])("stopped replaces unfinished home-qualified signal %s", async (bytes) => {
  const f = fixture();
  const target = join(f.root, "result.json");
  writeFileSync(target, bytes);
  f.lane("unfinished", "file ~/result.json json:.done=true");
  const res = await cli(["close", "unfinished", "--stopped", "owner stopped"], f.env);
  expect(res.code).toBe(0);
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({
    done: true, result: "stopped", note: "owner stopped",
  });
});

test.each([
  'command ["true"]',
  "url https://example.invalid",
  "file guessed.json json:.done=true",
  "file /tmp/unwanted.json",
  "file /tmp/unwanted.json json:.done=false",
  "file /tmp/unwanted.json json:.done=true; command [\"true\"]",
  "file /tmp/unwanted.json json:.done=true sha256=" + "0".repeat(64),
  "file /tmp/unwanted.json json:.done=true json:.other=true",
])("stopped refuses unsupported signal %s without writing or closing", async (done) => {
  const f = fixture();
  const record = f.lane("refuse", done);
  const before = readFileSync(record, "utf8");
  const res = await cli(["close", "refuse", "--stopped", "stop"], f.env);
  expect(res.code).toBe(2);
  expect(res.stderr).toContain("STOPPED_REFUSED");
  expect(readFileSync(record, "utf8")).toBe(before);
  expect(existsSync(join(f.root, "done.json"))).toBe(false);
  expect(existsSync(join(f.root, "guessed.json"))).toBe(false);
});

test("status reports registry states and actual Done checks without writes or screen reads", async () => {
  const f = fixture();
  const target = join(f.root, "live.json");
  writeFileSync(target, '{"done":true}');
  const live = f.lane("claimed", `file ${target} json:.done=true`, "done-claimed");
  const missing = f.lane("busy", `file ${f.root}/missing.json json:.done=true`);
  const paused = f.lane("paused", 'command ["true"]', "paused");
  const before = [live, missing, paused, target].map((p) => readFileSync(p, "utf8"));
  const res = await cli(["status"], f.env);
  expect(res.code).toBe(0);
  expect(res.stdout).toMatch(/^claimed\tdori=done-claimed\tpane=missing\tmismatch=no\tdone=live\t/m);
  expect(res.stdout).toMatch(/^busy\tdori=working\tpane=missing\tmismatch=yes\tdone=missing\t/m);
  expect(res.stdout).toMatch(/^paused\tdori=paused\tpane=missing\tmismatch=yes\tdone=live\t/m);
  expect([live, missing, paused, target].map((p) => readFileSync(p, "utf8"))).toEqual(before);
  const one = await cli(["status", "busy"], f.env);
  expect(one.code).toBe(0);
  expect(one.stdout.trim().split("\n")).toHaveLength(1);
  expect(one.stdout).toContain("busy\tdori=working\tpane=missing\tmismatch=yes\tdone=missing");
});

test("status lists every lane even when one lane's Done check cannot run", async () => {
  const f = fixture();
  const target = join(f.root, "live.json");
  writeFileSync(target, '{"done":true}');
  f.lane("healthy", `file ${target} json:.done=true`, "done-claimed");
  const broken = f.lane("broken", 'command ["test", "-f", "x"]');
  const record = JSON.parse(readFileSync(broken, "utf8"));
  writeFileSync(broken, JSON.stringify({ ...record, cwd: join(f.root, "vanished") }));
  const res = await cli(["status"], f.env);
  expect(res.code).toBe(0);
  expect(res.stdout).toMatch(/^healthy\tdori=done-claimed\tpane=missing\tmismatch=no\tdone=live\t/m);
  expect(res.stdout).toMatch(/^broken\tdori=working\tpane=missing\tmismatch=yes\tdone=error\t/m);
});

test("status lists open lanes by default and closed ones only with --all or by key", async () => {
  const f = fixture();
  const target = join(f.root, "live.json");
  writeFileSync(target, '{"done":true}');
  f.lane("open", `file ${target} json:.done=true`);
  f.lane("old", `file ${target} json:.done=true`, "closed");
  const open = await cli(["status"], f.env);
  expect(open.code).toBe(0);
  expect(open.stdout).toMatch(/^open\t/m);
  expect(open.stdout).not.toMatch(/^old\t/m);
  const all = await cli(["status", "--all"], f.env);
  expect(all.stdout).toMatch(/^open\t/m);
  expect(all.stdout).toMatch(/^old\tdori=closed\t/m);
  const one = await cli(["status", "old"], f.env);
  expect(one.stdout).toMatch(/^old\tdori=closed\t/m);
});

test("status honors a home-expanded configured registry when no state override is set", async () => {
  const f = fixture();
  writeFileSync(f.config, JSON.stringify({ stateDir: "~/registry", defaultCwd: f.root }));
  f.lane("configured", 'command ["true"]', "paused");
  const res = await cli(["status", "configured"], { ...f.env, DORI_STATE_DIR: undefined });
  expect(res.code).toBe(0);
  expect(res.stdout).toContain("configured\tdori=paused\tpane=missing\tmismatch=yes\tdone=live");
});

test("status reconciles a delivered queued instruction and reports it", async () => {
  const f = fixture();
  const target = join(f.root, "live.json");
  writeFileSync(target, '{"done":true}');
  const record = f.lane("queued-delivered", `file ${target} json:.done=true`, "working");
  attachPane(record, "w1:p1");
  const marker = "[status-delivered]";
  recordQueuedInstruction({
    pane: { paneId: "w1:p1", cwd: f.root },
    paneId: "w1:p1",
    marker,
    queuedAt: new Date().toISOString(),
    instructionFile: join(f.root, "instruction.md"),
    harness: "omo",
    env: f.env,
  });
  const sessionDir = omoSessionDirForCwd(f.root, f.env);
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(
    join(sessionDir, "current.jsonl"),
    JSON.stringify({ type: "message", message: { role: "user", content: `${marker}\nwork` } }) + "\n",
  );

  const res = await cli(["status", "queued-delivered"], f.env);
  expect(res.code).toBe(0);
  expect(res.stdout).toContain("queued-delivered\tdori=working\tpane=missing\tmismatch=yes\tdone=live\tpending=0\t");
  const reports = readFileSync(join(f.state, "lanes", "queued-delivered", "reports.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(reports.filter((line) => line.kind === "instruction_delivered")).toHaveLength(1);
  expect(String(reports[0]?.text)).toContain(marker);
});

test("status reports an undelivered queued instruction once when a done lane has no delivery", async () => {
  const f = fixture();
  const target = join(f.root, "live.json");
  writeFileSync(target, '{"done":true}');
  const record = f.lane("queued-lost", `file ${target} json:.done=true`, "done-claimed");
  attachPane(record, "w1:p1");
  const marker = "[status-lost]";
  recordQueuedInstruction({
    pane: { paneId: "w1:p1", cwd: f.root },
    paneId: "w1:p1",
    marker,
    queuedAt: new Date().toISOString(),
    instructionFile: join(f.root, "instruction.md"),
    harness: "omo",
    env: f.env,
  });

  const first = await cli(["status", "queued-lost"], f.env);
  expect(first.code).toBe(0);
  expect(first.stdout).toContain("queued-lost\tdori=done-claimed\tpane=missing\tmismatch=no\tdone=live\tpending=1\t");
  await cli(["status", "queued-lost"], f.env);
  const reports = readFileSync(join(f.state, "lanes", "queued-lost", "reports.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const lost = reports.filter((line) => line.kind === "instruction_lost_on_done");
  expect(lost).toHaveLength(1);
  expect(String(lost[0]?.text)).toContain(marker);
});

test("close refuses pending queued instructions and --force delegates to official dori close", async () => {
  const f = fixture();
  const target = join(f.root, "done.json");
  writeFileSync(target, '{"done":true}');
  const record = f.lane("guarded", `file ${target} json:.done=true`, "working");
  attachPane(record, "w1:p1");
  recordQueuedInstruction({
    pane: { paneId: "w1:p1", cwd: f.root },
    paneId: "w1:p1",
    marker: "[close-guard]",
    queuedAt: new Date().toISOString(),
    instructionFile: join(f.root, "instruction.md"),
    harness: "omo",
    env: f.env,
  });

  const blocked = await cli(["close", "guarded"], f.env);
  expect(blocked.code).toBe(2);
  expect(blocked.stdout).toContain("LANE_CLOSE_BLOCKED pending_instructions=1");
  expect(JSON.parse(readFileSync(record, "utf8")).status).toBe("working");

  const forced = await cli(["close", "guarded", "--force"], f.env);
  expect(forced.code).toBe(0);
  expect(forced.stdout).toContain("CLOSED guarded");
  expect(JSON.parse(readFileSync(record, "utf8")).status).toBe("closed");
});

test("status refuses an unknown key and stopped requires a nonempty reason", async () => {
  const f = fixture();
  const missing = await cli(["status", "absent"], f.env);
  expect(missing.code).toBe(2);
  expect(missing.stderr).toContain("no registered lane");
  const blank = await cli(["close", "absent", "--stopped", "  "], f.env);
  expect(blank.code).toBe(2);
  expect(blank.stderr).toContain("reason");
});

test("desktop status and stopped operate on the remote registry, not local cwd", async () => {
  const local = fixture();
  const remote = fixture();
  const target = join(remote.root, "remote result.json");
  const record = remote.lane("remote", `file ${JSON.stringify(target)} json:.done=true`, "paused");
  const checker = join(local.root, ".local/bin/wsl-health-check");
  writeFileSync(checker, "#!/bin/sh\nexit 0\n");
  chmodSync(checker, 0o755);
  const ssh = join(local.root, ".local/bin/ssh");
  writeFileSync(ssh, `#!/usr/bin/env bash
set -euo pipefail
[[ $* = *'selected-host'* && $* = *'selected-distro'* ]]
export HOME="$REMOTE_HOME" DORI_CONFIG="$REMOTE_CONFIG" DORI_STATE_DIR="$REMOTE_STATE"
exec bash -s
`);
  chmodSync(ssh, 0o755);
  const env = {
    ...local.env, PATH: `${local.root}/.local/bin:${process.env.PATH}`,
    LANE_HOST: "desktop", LANE_SSH_HOST: "selected-host", LANE_WSL_DISTRO: "selected-distro",
    LANE_REMOTE_BIN: join(repo, "bin/lane-control"),
    REMOTE_HOME: remote.root, REMOTE_CONFIG: remote.config, REMOTE_STATE: remote.state,
  };
  const before = await cli(["status", "remote"], env);
  expect(before.code).toBe(0);
  expect(before.stdout).toContain("remote\tdori=paused\tpane=missing\tmismatch=yes\tdone=missing");
  const close = await cli(["close", "remote", "--stopped", "remote stop"], env);
  expect(close.code).toBe(0);
  expect(JSON.parse(readFileSync(record, "utf8")).status).toBe("closed");
  expect(JSON.parse(readFileSync(target, "utf8")).note).toBe("remote stop");
  expect(existsSync(join(local.root, "done.json"))).toBe(false);
  const after = await cli(["status", "remote"], env);
  expect(after.stdout).toContain("remote\tdori=closed\tpane=missing\tmismatch=no\tdone=live");
});

test("status reads an omp screen spinner when herdr says idle and keeps spinner-free idle as idle", async () => {
  const f = fixture({ herdrAgent: "omp" });
  const record = f.lane("omp-busy", 'command ["true"]', "working");
  attachPane(record, "w1:p1");
  writeFileSync(f.paneStates, "w1:p1=idle\n");
  const screenFile = join(f.root, "pane-screen.txt");

  writeFileSync(
    screenFile,
    [
      "  ⎋ Inspecting PE info and seed branch disassembly                             📋 SEED: Execute hvb-seed-omp2 lane brief",
      " ⠸ 29s > ◒ DeepSeek V4.1 Flash 1214 > 📁 ~/working/hvb-seed-omp2-20261222 > $0.01 ▶──7%────────────┃──────────1M─",
      "╰─",
    ].join("\n"),
  );
  const busy = await cli(["status", "omp-busy"], f.env);
  expect(busy.code).toBe(0);
  expect(busy.stdout).toContain(
    "omp-busy\tdori=working\tpane=working\tmismatch=no\tdone=live",
  );

  writeFileSync(
    screenFile,
    [
      " π > ◔ DeepSeek V4.1 Flash 1214 > 📁 ~/working/hvb-seed-omp2-20261222 > $0.01 ▶──7%────────────┃──────────1M─",
      "╰─",
    ].join("\n"),
  );
  const idle = await cli(["status", "omp-busy"], f.env);
  expect(idle.code).toBe(0);
  expect(idle.stdout).toContain(
    "omp-busy\tdori=working\tpane=idle\tmismatch=no\tdone=live",
  );
});

test("status prints actual pane state beside dori status and marks mismatches", async () => {
  const f = fixture();
  const states: readonly (readonly [string, string, string])[] = [
    ["pane-working", "working", "working"],
    ["pane-idle", "working", "idle"],
    ["pane-shell", "working", "shell"],
    ["pane-missing", "working", "missing"],
    ["pane-paused-working", "paused", "working"],
    ["pane-paused-idle", "paused", "idle"],
    ["pane-closed-idle", "closed", "idle"],
  ] as const;
  writeFileSync(
    f.paneStates,
    states
      .map(([, , pane], index) => pane === "missing" ? "" : `w9:p${index + 1}=${pane}\n`)
      .join(""),
  );
  const expected = new Map<string, string>();
  states.forEach(([key, dori, pane], index) => {
    const record = f.lane(key, 'command ["true"]', dori);
    if (pane !== "missing") attachPane(record, `w9:p${index + 1}`);
    const mismatch =
      (dori === "working" && ["missing", "shell", "unknown"].includes(pane)) ||
      (dori === "paused" && ["missing", "shell", "unknown", "working"].includes(pane)) ||
      (dori !== "working" && dori !== "paused" && pane === "working");
    expected.set(key, `${key}\tdori=${dori}\tpane=${pane}\tmismatch=${mismatch ? "yes" : "no"}\tdone=live`);
  });
  const res = await cli(["status", "--all"], f.env);
  expect(res.code).toBe(0);
  for (const line of expected.values()) expect(res.stdout).toContain(line);
});
