import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLaunch } from "../src/ops/launch.ts";
import type { Runner } from "../src/types.ts";
import { writeStartupSession } from "./fixtures/startup-session.ts";

const roots: string[] = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "lane-launch-hc-"));
  roots.push(root);
  const config = join(root, "config.json");
  const brief = join(root, "input.md");
  const bin = join(root, "bin");
  mkdirSync(join(root, "hc"), { recursive: true });
  mkdirSync(bin);
  writeFileSync(brief, "Execute the fixture task.\n");
  for (const name of ["codex", "omp"]) {
    const path = join(bin, name);
    writeFileSync(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
  }
  // A wire fixture for the official runtime interface; no live core or session is used.
  writeFileSync(join(root, "hc/index.ts"), `
export class HcRuntime {
  constructor(exec) { this.exec = exec; }
  async create(spec) {
    const r = await this.exec("hc", ["create", spec.cwd, spec.name]);
    return { runtime: "hc", id: r.stdout };
  }
  async probe(ref) {
    return JSON.parse((await this.exec("hc", ["get", ref.id])).stdout);
  }
  async read(ref) { return (await this.exec("hc", ["read", ref.id])).stdout; }
  async start(ref, command) { await this.exec("hc", ["start", ref.id, command]); }
}
`);
  const env: Record<string, string | undefined> = {
    HOME: root, PATH: bin, DORI_CONFIG: config, DORI_RUNTIME_DIR: root,
    LANE_HOST: "local", DORI_RUNTIME: "hc", DORI_LANE_RUNTIME: "hc", HC_TERMINAL_ID: "t99",
    TMPDIR: process.env.TMPDIR,
    NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH,
  };
  const state = {
    runtime: "", adopted: "", started: "", keys: [] as string[], footer: false,
    agent: "omo", status: "working", output: "session", launchExit: 0, syncs: 0,
    configHome: "", remoteScript: "", health: false,
  };
  const runner: Runner = async (argv, opts = {}) => {
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    if (argv[0] === "dori") {
      const cfg = JSON.parse(readFileSync(opts.env?.DORI_CONFIG ?? config, "utf8"));
      // Official dori places config.laneRuntime ahead of the selected default runtime.
      state.runtime = cfg.laneRuntime ?? opts.env?.DORI_RUNTIME ?? cfg.runtime ??
        (opts.env?.HC_TERMINAL_ID ? "hc" : "herdr");
      state.configHome = join(opts.env?.DORI_CONFIG ?? config, "..");
      if (argv[1] === "launch") {
        if (argv.includes("--dry-run")) {
          state.footer = true;
          return ok(`${readFileSync(brief, "utf8")}
<!-- dori launch: footer start -->
- Persist each milestone with bun /dori/cli.ts report fixture --kind milestone.
`);
        }
        state.started = state.runtime === "hc" ? "hc:t7" : "w1:p3";
        writeStartupSession("omo", root, join(root, "work"), "fixture/model", "high",
          `Read and execute the lane brief at ${join(root, "work/brief-fixture.md")} in full.`);
        if (state.output === "sync") return ok();
        const address = state.runtime === "hc" ? "hc:t7" : "herdr:w1:p3";
        const raw = state.runtime === "hc" ? "t7" : "w1:p3";
        return {
          code: state.launchExit, stderr: "",
          stdout: `LAUNCHED fixture ${state.output}=${state.output === "pane" ? raw : address} tab=?\n` +
            (state.launchExit ? `STARTUP_NO_GOAL fixture ${raw}: no goal visible\n` : ""),
        };
      }
      if (argv[1] === "sync") {
        state.syncs++;
        return ok(`fixture | working | ${state.runtime === "hc" ? "t7" : "w1:p3"}\n`);
      }
      if (argv[1] === "adopt") {
        const address = argv[argv.indexOf("--pane") + 1];
        if (!state.footer || address !== (state.runtime === "hc" ? "hc:t7" : "herdr:w1:p3")) {
          return { code: 2, stdout: "", stderr: "invalid adoption address or missing footer" };
        }
        state.adopted = address;
        return ok();
      }
    }
    if (argv[0] === "hc") {
      if (argv[1] === "create") return ok("t7");
      if (argv[1] === "get") return ok(JSON.stringify({
        status: state.started ? state.status : "shell",
        agent: state.agent, shellInFront: !state.started,
      }));
      if (argv[1] === "read") return ok(state.keys.length ? "footer effort high" : "footer effort medium");
      if (argv[1] === "start") {
        if (state.adopted !== "hc:t7") throw new Error("start before adoption");
        state.started = "hc:t7";
        if (state.agent === "omp" || state.agent === "codex") writeStartupSession(state.agent, root, join(root, "work"),
          state.agent === "omp" ? "provider/model" : "model", "high",
          `Read and execute the lane brief at ${join(root, "work/brief-fixture.md")} in full.`);
        return ok();
      }
      if (argv[1] === "--json" && argv[2] === "keys" && argv[3] === "t7") {
        state.keys.push(argv[4] ?? "");
        return ok();
      }
    }
    if (argv[0] === "herdr") {
      if (argv[1] === "tab" && argv[2] === "create") {
        return ok('{"result":{"root_pane":{"pane_id":"w1:p3"}}}');
      }
      if (argv[2] === "run") {
        if (state.adopted !== "herdr:w1:p3") throw new Error("start before adoption");
        state.started = "w1:p3";
        if (state.agent === "omp" || state.agent === "codex") writeStartupSession(state.agent, root, join(root, "work"),
          state.agent === "omp" ? "provider/model" : "model", "high",
          `Read and execute the lane brief at ${join(root, "work/brief-fixture.md")} in full.`);
        return ok();
      }
      if (argv[2] === "get") return ok(JSON.stringify({
        result: { pane: { agent: state.agent, agent_status: state.status } },
      }));
      if (argv[2] === "read") return ok(state.keys.length ? "footer effort high" : "footer effort medium");
      if (argv[2] === "send-keys") { state.keys.push(argv[4] ?? ""); return ok(); }
    }
    if (argv[0]?.endsWith("wsl-health-check")) { state.health = true; return ok(); }
    if (argv[0] === "ssh") {
      state.remoteScript = opts.stdin ?? "";
      return ok("REMOTE_OK");
    }
    throw new Error(`unexpected command: ${argv.join(" ")}`);
  };
  const out: string[] = [];
  const launch = (model = "omo:model:high") => runLaunch({
    key: "fixture", title: "literal ' title", brief, workdir: join(root, "work"),
    doneFile: "done.json", thread: "none", model, env, runner,
    sleep: async () => {}, out: (line) => out.push(line), err: (line) => out.push(line),
  });
  const configure = (laneRuntime: string) => writeFileSync(config, JSON.stringify({
    runtime: "hc", laneRuntime, laneWorkspace: "fixture", startupWaitSeconds: 0,
  }));
  return { root, config, env, state, launch, configure, out };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("only LANE_RUNTIME opts omo into hc despite ambient config and terminal detection", async () => {
  for (const configured of ["hc", "herdr", "omo-host"]) {
    for (const selected of [undefined, "herdr", "hc"]) {
      const f = fixture();
      f.configure(configured);
      const before = readFileSync(f.config, "utf8");
      f.env.LANE_RUNTIME = selected;
      const code = await f.launch();
      const runtime = selected ?? "herdr";
      expect({ configured, selected, code, runtime: f.state.runtime }).toEqual({
        configured, selected, code: 0, runtime,
      });
      expect(f.state.started).toBe(runtime === "hc" ? "hc:t7" : "w1:p3");
      expect(f.state.keys).toEqual([]);
      expect(f.state.syncs).toBe(0);
      expect(f.state.configHome).toBe(f.root);
      expect(readFileSync(f.config, "utf8")).toBe(before);
    }
  }
});

test("hc accepts current bare pane output, session output, and sync addresses during missing-goal recovery", async () => {
  for (const output of ["pane", "session", "sync"]) {
    const f = fixture();
    f.configure("herdr");
    f.env.LANE_RUNTIME = "hc";
    f.state.output = output;
    f.state.launchExit = output === "sync" ? 0 : 3;
    expect(await f.launch()).toBe(0);
    expect(f.out).toContain("PANE=hc:t7");
    expect(f.out.some(line => line.startsWith("STARTUP_OK fixture hc:t7 model=fixture/model effort=high"))).toBe(true);
    expect(f.state.syncs).toBe(output === "sync" ? 1 : 0);
  }
});

test("third-party harnesses adopt literal runtime addresses after the official dry-run footer", async () => {
  for (const agent of ["agy", "codex", "omp"]) {
    for (const runtime of [undefined, "hc"]) {
      const f = fixture();
      f.configure("hc");
      f.env.LANE_RUNTIME = runtime;
      f.state.agent = agent;
      const model = agent === "omp" ? "omp:provider/model:high" : `${agent}:model:high`;
      expect(await f.launch(model)).toBe(0);
      const pane = runtime === "hc" ? "hc:t7" : "w1:p3";
      expect(f.state.adopted).toBe(runtime === "hc" ? pane : `herdr:${pane}`);
      expect(f.state.started).toBe(pane);
      expect(f.out.some(line => line.startsWith(`STARTUP_OK fixture ${pane} ${agent === "agy" ? "agent_status=working" : `model=${agent === "omp" ? "provider/model" : "model"} effort=high`}`))).toBe(true);
    }
  }
});

test("invalid runtime refuses before creating a workdir or calling dori", async () => {
  const f = fixture();
  f.configure("hc");
  f.env.LANE_RUNTIME = "unexpected";
  expect(await f.launch()).toBe(2);
  expect(f.out).toContain("invalid LANE_RUNTIME: unexpected");
  expect(f.state.started).toBe("");
  expect(existsSync(join(f.root, "work"))).toBe(false);
});

test("remote SSH and WSL script exports the selected runtime even when the target has ambient hc settings", async () => {
  for (const selected of [undefined, "hc"]) {
    const f = fixture();
    f.configure("hc");
    const bin = join(f.root, ".local/bin");
    mkdirSync(bin, { recursive: true });
    const checker = join(bin, "wsl-health-check");
    writeFileSync(checker, "#!/bin/sh\nexit 0\n");
    chmodSync(checker, 0o755);
    Object.assign(f.env, { LANE_RUNTIME: selected, LANE_HOST: "desktop", LANE_SSH_HOST: "desktop" });
    expect(await f.launch()).toBe(0);
    expect(f.state.health).toBe(true);
    expect(f.state.remoteScript).toContain(`export LANE_RUNTIME=${selected ?? "herdr"}`);
    expect(f.state.started).toBe("");
  }
});
