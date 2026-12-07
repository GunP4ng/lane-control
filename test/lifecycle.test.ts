import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const roots: string[] = [];
const repo = resolve(import.meta.dir, "..");
const scripts = process.env.DORI_SCRIPTS_DIR ??
  join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lane-lifecycle-"));
  roots.push(root);
  const state = join(root, "registry");
  const config = join(root, "config.json");
  mkdirSync(join(state, "lanes"), { recursive: true });
  mkdirSync(join(root, ".local/bin"), { recursive: true });
  writeFileSync(config, JSON.stringify({ stateDir: state, defaultCwd: root }));
  const env = {
    ...process.env, HOME: root, DORI_CONFIG: config, DORI_STATE_DIR: state,
    DORI_SCRIPTS_DIR: scripts, LANE_HOST: "local", LANE_IN_REMOTE: "",
  };
  const lane = (key: string, done: string, status = "working") => {
    const path = join(state, "lanes", `${key}.json`);
    writeFileSync(path, JSON.stringify({
      key, done, status, cwd: root, brief: join(root, "brief.md"),
      title: key, thread: "none", openedAt: "2026-12-07T00:00:00Z",
    }));
    return path;
  };
  return { root, state, config, env, lane };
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
  expect(res.stdout).toMatch(/^claimed\tdori=done-claimed\tdone=live\t/m);
  expect(res.stdout).toMatch(/^busy\tdori=working\tdone=missing\t/m);
  expect(res.stdout).toMatch(/^paused\tdori=paused\tdone=live\t/m);
  expect([live, missing, paused, target].map((p) => readFileSync(p, "utf8"))).toEqual(before);
  const one = await cli(["status", "busy"], f.env);
  expect(one.code).toBe(0);
  expect(one.stdout.trim().split("\n")).toHaveLength(1);
  expect(one.stdout).toContain("busy\tdori=working\tdone=missing");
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
  expect(res.stdout).toMatch(/^healthy\tdori=done-claimed\tdone=live\t/m);
  expect(res.stdout).toMatch(/^broken\tdori=working\tdone=error\t/m);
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
  expect(res.stdout).toContain("configured\tdori=paused\tdone=live");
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
  expect(before.stdout).toContain("remote\tdori=paused\tdone=missing");
  const close = await cli(["close", "remote", "--stopped", "remote stop"], env);
  expect(close.code).toBe(0);
  expect(JSON.parse(readFileSync(record, "utf8")).status).toBe("closed");
  expect(JSON.parse(readFileSync(target, "utf8")).note).toBe("remote stop");
  expect(existsSync(join(local.root, "done.json"))).toBe(false);
  const after = await cli(["status", "remote"], env);
  expect(after.stdout).toContain("remote\tdori=closed\tdone=live");
});
