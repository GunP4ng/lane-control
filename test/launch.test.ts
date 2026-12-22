import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLaunch } from "../src/ops/launch.ts";

const tempDirs: string[] = [];

interface FixtureEnv {
  readonly root: string;
  readonly home: string;
  readonly binDir: string;
  readonly brief: string;
  readonly workdir: string;
  readonly env: Record<string, string>;
}

function createFixture(opts?: {
  herdrAgent?: string;
  herdrStatus?: string;
  herdrScreenScript?: string;
}): FixtureEnv {
  const root = mkdtempSync(join(tmpdir(), "lane-control-launch-"));
  tempDirs.push(root);
  const home = join(root, "home");
  const binDir = join(home, ".local", "bin");
  const doriDir = join(home, ".dori");
  const agyDir = join(home, ".gemini", "antigravity-cli");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(doriDir, { recursive: true });
  mkdirSync(agyDir, { recursive: true });

  const settingsJson =
    '{"permissions":{"allow":["command(git status)"],"ask":["command(git push)"],"deny":["command(rm)"]}}\n';
  writeFileSync(join(agyDir, "settings.json"), settingsJson);
  writeFileSync(join(root, "settings-before.json"), settingsJson);
  writeFileSync(join(doriDir, "config.json"), '{"laneWorkspace":"fixture-ws","startupWaitSeconds":0}\n');

  const writeBin = (name: string, body: string): void => {
    const p = join(binDir, name);
    writeFileSync(p, body);
    chmodSync(p, 0o755);
  };

  writeBin(
    "brief-gate",
    `#!/usr/bin/env bash
[[ "$1" != *refuse* ]] || exit 1
echo GATE_PASS
`,
  );

  writeBin(
    "dori",
    `#!/usr/bin/env bash
set -euo pipefail
action=$1; shift
key=\${1:-}; shift || true
declare -A opts
while (($#)); do
  case "$1" in --dry-run) opts[dry]=yes; shift ;; *) opts[\${1#--}]=$2; shift 2 ;; esac
done
case "$action" in
  launch)
    printf '%s\\n' "\${DORI_GATED:-}" > "$FIXTURE/dori-gated"
    [[ \${DORI_GATED:-} = 1 ]] || { echo 'LAUNCH_REFUSED: DORI_GATED=1 required' >&2; exit 3; }
    if [[ \${opts[dry]:-} = yes ]]; then
      cat -- "\${opts[brief]}"
      printf '\\n<!-- dori launch: footer start -->\\n'
      printf -- '- Persist each milestone with bun /installed/dori/cli.ts report %s --kind milestone|question.\\n' "$key"
    else
      printf '%s\\n' "\${opts[model]}" > "$FIXTURE/omo-model"
      if [[ -n "\${FIXTURE_STARTUP:-}" ]]; then
        printf 'LAUNCHED %s pane=herdr:w5Q:p1 tab=fixture\\n' "$key"
        printf '%s %s herdr:w5Q:p1: fixture startup after 190 s\\n' "$FIXTURE_STARTUP" "$key"
        exit "\${FIXTURE_LAUNCH_EXIT:-3}"
      fi
    fi ;;
  adopt)
    [[ \${opts[pane]} = herdr:w5Q:p1 ]]
    printf '%s\\n' "\${opts[title]}" "\${opts[done]}" "\${opts[thread]}" > "$FIXTURE/adopted" ;;
  sync) printf 'fixture | working | w5Q:p1\\n' ;;
esac
`,
  );

  const agent = opts?.herdrAgent ?? "agy";
  const status = opts?.herdrStatus ?? "working";
  const screenCase =
    opts?.herdrScreenScript ??
    `  'pane read')
    printf '%s\\n' "\${FIXTURE_SCREEN:-}" ;;`;

  writeBin(
    "herdr",
    `#!/usr/bin/env bash
set -euo pipefail
case "$1 $2" in
  'tab create')
    printf 'created\\n' > "$FIXTURE/tab"
    printf '{"result":{"root_pane":{"pane_id":"w5Q:p1"}}}\\n' ;;
  'pane run')
    [[ -f "$FIXTURE/adopted" ]]
    bash -c "$4" ;;
  'pane get')
    ST="\${FIXTURE_STATUS:-${status}}"
    if [[ -f "$FIXTURE/status-override" ]]; then ST=$(<"$FIXTURE/status-override"); fi
    printf '{"result":{"pane":{"pane_id":"w5Q:p1","agent":"%s","agent_status":"%s"}}}\\n' "\${FIXTURE_AGENT:-${agent}}" "$ST" ;;
${screenCase}
  'pane send-keys')
    printf '%s\\n' "$4" >> "$FIXTURE/keys-sent"
    if [[ "$4" == enter && -f "$FIXTURE/approve-switches-working" ]]; then
      printf 'working\\n' > "$FIXTURE/status-override"
      printf 'ready screen\\n' > "$FIXTURE/screen-override"
    fi ;;
esac
`,
  );

  writeBin(
    "agy",
    `#!/usr/bin/env bash
set -euo pipefail
[[ $1 = --model && $3 = --effort && $5 = --settings && $7 = --dangerously-skip-permissions && $8 = -i && $# = 9 ]]
printf '%s\\n' "$2" "$4" > "$FIXTURE/agy-settings"
printf '%s\\n' "$6" > "$FIXTURE/session-permissions.json"
`,
  );

  writeBin(
    "codex",
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$@" > "$FIXTURE/codex-argv"
printf '%s\\n' "$PATH" > "$FIXTURE/codex-path"
`,
  );

  writeBin(
    "omp",
    `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$@" > "$FIXTURE/omp-argv"
printf '%s\\n' "$PATH" > "$FIXTURE/omp-path"
`,
  );

  const brief = join(root, "input.md");
  writeFileSync(brief, `LANE_BRIEF_EOF\n$(touch ${root}/injected)\n`);
  const workdir = join(root, "work with 'quotes'");

  const env: Record<string, string> = {
    HOME: home,
    FIXTURE: root,
    PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    LANE_HOST: "laptop",
    ANTIGRAVITY_CLI_CONFIG_DIR: agyDir,
    TMPDIR: process.env.TMPDIR ?? tmpdir(),
    NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? "",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? "",
  };

  return { root, home, binDir, brief, workdir, env };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("lane-control launch", () => {
  test("concurrent working omo lanes without a goal still set and verify effort through the CLI", async () => {
    const results = await Promise.all(["pi", "omo"].map(async (agent) => {
      const f = createFixture({
        herdrAgent: agent,
        herdrScreenScript: `  'pane read')
    if [[ -f "$FIXTURE/keys-sent" ]]; then
      printf 'working\\nfooter effort high\\n'
    else
      printf 'working\\nfooter effort medium\\n'
    fi ;;`,
      });
      const child = Bun.spawn([
        join(import.meta.dir, "../bin/lane-launch"),
        `fixture-${agent}`, "working", f.brief, f.workdir, "STATUS.json", "none",
        "chatgpt-subscription/gpt-6-sol:high",
      ], {
        env: { ...process.env, ...f.env, FIXTURE_STARTUP: "STARTUP_NO_GOAL" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [code, stdout, stderr] = await Promise.all([
        child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
      ]);
      return { f, agent, code, stdout, stderr };
    }));
    for (const { f, agent, code, stdout, stderr } of results) {
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(stdout).toContain(`EFFORT_OK fixture-${agent} high`);
      expect(readFileSync(join(f.root, "keys-sent"), "utf8")).toBe("shift+tab\n");
    }
  }, 30000);

  test("missing-goal recovery rejects nonworking, foreign agents, trust prompts, and other launch failures", async () => {
    for (const scenario of [
      { agent: "pi", status: "blocked" },
      { agent: "pi", status: "idle" },
      { agent: "pi", status: "done" },
      { agent: "pi", status: "null" },
      { agent: "shell", status: "working" },
      { agent: "agy", status: "working" },
      { agent: "pi", status: "working", screen: "Do you trust the contents of this project?\n/other\n❯ 1. Yes, I trust this folder" },
      { agent: "pi", status: "working", startup: "STARTUP_ERROR" },
      { agent: "pi", status: "working", startup: "STARTUP_UNCONFIRMED" },
    ]) {
      const f = createFixture({ herdrAgent: scenario.agent, herdrStatus: scenario.status });
      const code = await runLaunch({
        key: "fixture", title: "refuse", brief: f.brief, workdir: f.workdir,
        doneFile: "STATUS.json", thread: "none", model: "omo:model:high",
        env: {
          ...f.env, FIXTURE_STARTUP: scenario.startup ?? "STARTUP_NO_GOAL",
          FIXTURE_SCREEN: scenario.screen ?? "footer effort high",
        },
        sleep: async () => {}, out: () => {}, err: () => {},
      });
      expect({ scenario, code }).toEqual({ scenario, code: 3 });
      expect(existsSync(join(f.root, "keys-sent"))).toBe(false);
    }
  });

  test("working missing-goal lane fails when requested effort cannot be verified", async () => {
    const f = createFixture({ herdrAgent: "pi" });
    const out: string[] = [];
    const code = await runLaunch({
      key: "fixture", title: "effort fail", brief: f.brief, workdir: f.workdir,
      doneFile: "STATUS.json", thread: "none", model: "omo:model:xhigh",
      env: { ...f.env, FIXTURE_STARTUP: "STARTUP_NO_GOAL", FIXTURE_SCREEN: "footer effort medium" },
      sleep: async () => {}, out: (line) => out.push(line), err: (line) => out.push(line),
    });
    expect(code).toBe(5);
    expect(out).toContain("EFFORT_FAIL fixture footer never showed effort xhigh");
    expect(readFileSync(join(f.root, "keys-sent"), "utf8").trim().split("\n")).toEqual(
      Array(6).fill("shift+tab"),
    );
  });

  test("omo routing preserves literal brief without shell injection or extra state files", async () => {
    const f = createFixture();
    const title = `Lane's $(touch ${f.root}/title-injected)`;
    const out: string[] = [];
    const code = await runLaunch({
      key: "fixture",
      title,
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "thread-fixture",
      model: "anthropic/model",
      env: f.env,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(0);
    expect(readFileSync(join(f.root, "dori-gated"), "utf8").trim()).toBe("1");
    expect(readFileSync(join(f.root, "omo-model"), "utf8").trim()).toBe("anthropic/model");
    expect(readFileSync(join(f.workdir, "brief-fixture.md"), "utf8")).toBe(readFileSync(f.brief, "utf8"));
    expect(existsSync(join(f.root, "injected"))).toBe(false);
    expect(existsSync(join(f.root, "title-injected"))).toBe(false);
    expect(existsSync(join(f.workdir, "STATE.md"))).toBe(false);
    expect(existsSync(join(f.workdir, "tried.md"))).toBe(false);
  });

  test("two lanes with different keys in one workdir keep separate sanitized brief files", async () => {
    const f = createFixture();
    const secondBrief = join(f.root, "second-input.md");
    writeFileSync(secondBrief, "second lane brief\n");
    const launch = (key: string, brief: string) => runLaunch({
      key,
      title: key,
      brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "none",
      model: "anthropic/model",
      env: f.env,
      out: () => {},
      err: () => {},
    });

    expect(await launch("hvb/aawbridge", f.brief)).toBe(0);
    expect(await launch("hvb/lab4", secondBrief)).toBe(0);

    expect(readFileSync(join(f.workdir, "brief-hvb_aawbridge.md"), "utf8")).toBe(
      readFileSync(f.brief, "utf8"),
    );
    expect(readFileSync(join(f.workdir, "brief-hvb_lab4.md"), "utf8")).toBe("second lane brief\n");
    expect(existsSync(join(f.workdir, "brief.md"))).toBe(false);
  });

  test("omo effort stepping sends shift+tab until footer shows effort or exits 5", async () => {
    const f = createFixture({
      herdrScreenScript: `  'pane read')
    CNT=0
    if [[ -f "$FIXTURE/keys-sent" ]]; then CNT=$(wc -l < "$FIXTURE/keys-sent"); fi
    if (( CNT >= 2 )); then
      printf 'footer effort high\\n'
    else
      printf 'footer effort medium\\n'
    fi ;;`,
    });
    const out: string[] = [];
    const code = await runLaunch({
      key: "fixture",
      title: "effort test",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "chatgpt-subscription/gpt-6-sol:high",
      env: f.env,
      pollIntervalMs: 1,
      sleep: async () => {},
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(out).toContain("EFFORT_OK fixture high");

    const failOut: string[] = [];
    const failCode = await runLaunch({
      key: "fixture",
      title: "effort fail",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "chatgpt-subscription/gpt-6-sol:xhigh",
      env: f.env,
      pollIntervalMs: 1,
      sleep: async () => {},
      out: (l) => failOut.push(l),
      err: (l) => failOut.push(l),
    });
    expect(failCode).toBe(5);
    expect(failOut.some((l) => l.startsWith("EFFORT_FAIL fixture"))).toBe(true);
  });

  test("agy adoption grants full access with literal args without mutating settings.json", async () => {
    const f = createFixture({ herdrAgent: "agy", herdrStatus: "working" });
    const title = `Lane's $(touch ${f.root}/title-injected)`;
    const out: string[] = [];
    const code = await runLaunch({
      key: "fixture",
      title,
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "/tmp/fixture-done.json",
      thread: "thread-fixture",
      model: "agy:gemini-4-neon-high:high",
      env: f.env,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(0);
    expect(readFileSync(join(f.root, "agy-settings"), "utf8")).toBe("gemini-4-neon-high\nhigh\n");
    expect(readFileSync(join(f.root, "adopted"), "utf8")).toBe(
      `${title}\nfile /tmp/fixture-done.json json:.done=true\nthread-fixture\n`,
    );
    expect(out).toContain("STARTUP_OK fixture w5Q:p1 agent_status=working");
    expect(existsSync(join(f.root, "title-injected"))).toBe(false);

    const sessionPermissions = JSON.parse(
      readFileSync(join(f.root, "session-permissions.json"), "utf8"),
    ) as { permissions: { allow: string[]; ask: string[]; deny: string[] } };
    expect(Object.keys(sessionPermissions)).toEqual(["permissions"]);
    expect(sessionPermissions.permissions.deny).toEqual(["command(rm)"]);
    expect(sessionPermissions.permissions.ask).toEqual(["command(git push)"]);
    expect(new Set(sessionPermissions.permissions.allow)).toEqual(
      new Set([
        "command(git status)",
        "command(bun /installed/dori/cli.ts report fixture)",
        "command(bun /installed/dori/cli.ts checkpoint fixture)",
        "command(bun /installed/dori/cli.ts checkpoints fixture)",
        "command(bun /installed/dori/cli.ts claim-done fixture)",
      ]),
    );
    expect(readFileSync(join(f.home, ".gemini/antigravity-cli/settings.json"), "utf8")).toBe(
      readFileSync(join(f.root, "settings-before.json"), "utf8"),
    );
  });

  test("agy blocked startup exits 3 and resolves relative done path once", async () => {
    const f = createFixture({ herdrAgent: "agy", herdrStatus: "blocked" });
    const out: string[] = [];
    const code = await runLaunch({
      key: "fixture",
      title: "blocked",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "thread-fixture",
      model: "agy:model:high",
      env: f.env,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(3);
    expect(out.some((l) => l.startsWith("STARTUP_BLOCKED "))).toBe(true);
    expect(readFileSync(join(f.root, "adopted"), "utf8")).toContain(
      `file ${f.workdir}/STATUS.json json:.done=true`,
    );
  });

  test("agy auto-approves exact-cwd trust prompt once and refuses mismatched cwd", async () => {
    const f = createFixture({
      herdrAgent: "agy",
      herdrStatus: "blocked",
      herdrScreenScript: `  'pane read')
    if [[ -f "$FIXTURE/screen-override" ]]; then
      cat "$FIXTURE/screen-override"
    else
      cat "$FIXTURE/trust-screen"
    fi ;;`,
    });
    writeFileSync(join(f.root, "approve-switches-working"), "1");
    writeFileSync(
      join(f.root, "trust-screen"),
      [
        "Do you trust the contents of this project?",
        f.workdir,
        "❯ 1. Yes, I trust this folder",
        "  2. No, exit",
      ].join("\n"),
    );

    const out: string[] = [];
    const okCode = await runLaunch({
      key: "fixture",
      title: "trust-ok",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "agy:model:high",
      env: f.env,
      pollIntervalMs: 1,
      sleep: async () => {},
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });
    expect(okCode).toBe(0);
    expect(readFileSync(join(f.root, "keys-sent"), "utf8").trim()).toBe("enter");
    expect(out).toContain("STARTUP_OK fixture w5Q:p1 agent_status=working");

    // Mismatched path must refuse with exit 3 and send NO enter key.
    const f2 = createFixture({
      herdrAgent: "agy",
      herdrStatus: "blocked",
      herdrScreenScript: `  'pane read') cat "$FIXTURE/trust-screen" ;;`,
    });
    writeFileSync(
      join(f2.root, "trust-screen"),
      [
        "Do you trust the contents of this project?",
        "/tmp/different-folder",
        "❯ 1. Yes, I trust this folder",
      ].join("\n"),
    );
    const failOut: string[] = [];
    const failCode = await runLaunch({
      key: "fixture",
      title: "trust-bad",
      brief: f2.brief,
      workdir: f2.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "agy:model:high",
      env: f2.env,
      pollIntervalMs: 1,
      sleep: async () => {},
      out: (l) => failOut.push(l),
      err: (l) => failOut.push(l),
    });
    expect(failCode).toBe(3);
    expect(failOut.some((l) => l.startsWith("TRUST_BLOCKED "))).toBe(true);
    expect(existsSync(join(f2.root, "keys-sent"))).toBe(false);
  });

  test("codex launches Linux binary with full access, model, reasoning effort, and cwd via dori adopt", async () => {
    const f = createFixture({ herdrAgent: "codex", herdrStatus: "working" });
    const out: string[] = [];
    const code = await runLaunch({
      key: "fixture",
      title: "codex-lane",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "done.json",
      thread: "thread-codex",
      model: "codex:gpt-6-sol:low",
      env: f.env,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(0);
    expect(out).toContain("STARTUP_OK fixture w5Q:p1 agent_status=working");
    const argv = readFileSync(join(f.root, "codex-argv"), "utf8").trim().split("\n");
    expect(argv[0]).toBe("--model");
    expect(argv[1]).toBe("gpt-6-sol");
    expect(argv[2]).toBe("-c");
    expect(argv[3]).toBe('model_reasoning_effort="low"');
    expect(argv[4]).toBe("-C");
    expect(argv[5]).toBe(f.workdir);
    expect(argv[6]).toBe("--dangerously-bypass-approvals-and-sandbox");
    expect(argv[7]).toContain(join(f.workdir, "brief-fixture.md"));
    expect(readFileSync(join(f.root, "codex-path"), "utf8").startsWith(`${f.binDir}:`)).toBe(true);
  });

  test("omp launches Linux binary with model, thinking, cwd, yolo approval, and brief prompt via dori adopt", async () => {
    const f = createFixture({ herdrAgent: "omp", herdrStatus: "working" });
    const out: string[] = [];
    const code = await runLaunch({
      key: "fixture",
      title: "omp-lane",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "done.json",
      thread: "thread-omp",
      model: "omp:opencode-go/deepseek-v4.1-flash:low",
      env: f.env,
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(0);
    expect(out).toContain("STARTUP_OK fixture w5Q:p1 agent_status=working");
    const argv = readFileSync(join(f.root, "omp-argv"), "utf8").trimEnd().split("\n");
    expect(argv.slice(0, 8)).toEqual([
      "--model",
      "opencode-go/deepseek-v4.1-flash",
      "--thinking",
      "low",
      "--cwd",
      f.workdir,
      "--approval-mode",
      "yolo",
    ]);
    expect(argv).toHaveLength(9);
    expect(argv[8]).toContain(join(f.workdir, "brief-fixture.md"));
    expect(readFileSync(join(f.root, "omp-path"), "utf8").startsWith(`${f.binDir}:`)).toBe(true);
  });

  test("omp setup, API-key, login-required, and blocked screens exit 3 without sending keys", async () => {
    for (const scenario of [
      {
        screen: "Setup step 1 of 2\nChoose composer shape\nUp/Down select · Enter confirm · Esc skip · Ctrl+C exit setup",
        status: "idle",
      },
      { screen: "No models available. Set API keys in environment variables.", status: "idle" },
      {
        screen: [
          " Error: No API key found for opencode-go.",
          "",
          " Use /login, set an API key environment variable, or create /home/gunp4ng/.omp/agent/agent.db",
        ].join("\n"),
        status: "idle",
      },
      { screen: "No API key for anthropic.", status: "idle" },
      { screen: "No API key available for provider.", status: "idle" },
      { screen: " π > ◔ model\n╰─", status: "blocked" },
    ]) {
      const f = createFixture({ herdrAgent: "omp", herdrStatus: scenario.status });
      const out: string[] = [];
      const code = await runLaunch({
        key: "fixture",
        title: "omp blocked",
        brief: f.brief,
        workdir: f.workdir,
        doneFile: "done.json",
        thread: "t1",
        model: "omp:opencode-go/deepseek-v4.1-flash:low",
        env: { ...f.env, FIXTURE_SCREEN: scenario.screen },
        pollIntervalMs: 1,
        sleep: async () => {},
        out: (l) => out.push(l),
        err: (l) => out.push(l),
      });
      expect({ screen: scenario.screen, code }).toEqual({ screen: scenario.screen, code: 3 });
      expect(out.some((l) => l.startsWith("STARTUP_BLOCKED"))).toBe(true);
      expect(existsSync(join(f.root, "keys-sent"))).toBe(false);
    }
  });

  test("omp readiness infers working from the screen spinner while idle without a spinner stays idle", async () => {
    const scenarios = [
      {
        name: "working spinner",
        screen: [
          "  ⎋ Inspecting PE info and seed branch disassembly                             📋 SEED: Execute hvb-seed-omp2 lane brief",
          " ⠸ 29s > ◒ DeepSeek V4.1 Flash 1214 > 📁 ~/working/hvb-seed-omp2-20261222 > $0.01 ▶──7%────────────┃──────────1M─",
          "╰─",
        ].join("\n"),
        expected: "agent_status=working",
      },
      {
        name: "spinner-free idle",
        screen: [
          " π > ◔ DeepSeek V4.1 Flash 1214 > 📁 ~/working/hvb-seed-omp2-20261222 > $0.01 ▶──7%────────────┃──────────1M─",
          "╰─",
        ].join("\n"),
        expected: "agent_status=idle",
      },
    ] as const;

    for (const scenario of scenarios) {
      const f = createFixture({ herdrAgent: "omp", herdrStatus: "idle" });
      const out: string[] = [];
      const code = await runLaunch({
        key: "fixture",
        title: "omp readiness",
        brief: f.brief,
        workdir: f.workdir,
        doneFile: "done.json",
        thread: "t1",
        model: "omp:opencode-go/deepseek-v4.1-flash:low",
        env: { ...f.env, FIXTURE_SCREEN: scenario.screen },
        sleep: async () => {},
        out: (l) => out.push(l),
        err: (l) => out.push(l),
      });
      expect({ scenario: scenario.name, code }).toEqual({ scenario: scenario.name, code: 0 });
      expect(out).toContain(`STARTUP_OK fixture w5Q:p1 ${scenario.expected}`);
    }
  });

  test("invalid agy, codex, and omp model specifications create no pane", async () => {
    const f = createFixture();
    for (const model of [
      "agy:missing-effort",
      "agy::high",
      "agy:model:unknown",
      "agy:model:extra:high",
      "codex:",
      "codex:model:invalid",
      "omp:",
      "omp:model",
      "omp:opencode-go/model:bogus",
      "omp:opencode-go/model:extra:high",
    ]) {
      const code = await runLaunch({
        key: "fixture",
        title: "bad",
        brief: f.brief,
        workdir: f.workdir,
        doneFile: "STATUS.json",
        thread: "t1",
        model,
        env: f.env,
        out: () => {},
        err: () => {},
      });
      expect(code).toBe(2);
      expect(existsSync(join(f.root, "tab"))).toBe(false);
    }
  });

  test("brief-gate is an optional hook; when configured only explicit 0 opts out", async () => {
    const f = createFixture();
    const refuseBrief = join(f.root, "refuse.md");
    writeFileSync(refuseBrief, "refused content\n");

    // Without gate configured, launch proceeds (optional hook).
    const defaultCode = await runLaunch({
      key: "fixture",
      title: "no-gate",
      brief: refuseBrief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "anthropic/model",
      env: f.env,
      out: () => {},
      err: () => {},
    });
    expect(defaultCode).toBe(0);

    // With LANE_BRIEF_GATE_CMD configured, gate refuses with exit 3 and creates no pane.
    for (const gateFlag of ["1", "", "false"]) {
      const out: string[] = [];
      const code = await runLaunch({
        key: "fixture",
        title: "gated",
        brief: refuseBrief,
        workdir: f.workdir,
        doneFile: "STATUS.json",
        thread: "t1",
        model: "agy:model:high",
        env: { ...f.env, LANE_BRIEF_GATE_CMD: join(f.binDir, "brief-gate"), LANE_BRIEF_GATE: gateFlag },
        out: (l) => out.push(l),
        err: (l) => out.push(l),
      });
      expect(code).toBe(3);
      expect(out.some((l) => l.includes("brief-gate failed"))).toBe(true);
      expect(existsSync(join(f.root, "tab"))).toBe(false);
    }

    // Explicit LANE_BRIEF_GATE=0 bypasses configured hook.
    const bypassCode = await runLaunch({
      key: "fixture",
      title: "bypass",
      brief: refuseBrief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "anthropic/model",
      env: { ...f.env, LANE_BRIEF_GATE_CMD: join(f.binDir, "brief-gate"), LANE_BRIEF_GATE: "0" },
      out: () => {},
      err: () => {},
    });
    expect(bypassCode).toBe(0);
  });

  test("desktop remote routing uses wsl-health-check and ssh only when health checker exists", async () => {
    const f = createFixture();
    const sshBin = join(f.binDir, "ssh");
    writeFileSync(
      sshBin,
      `#!/usr/bin/env bash
set -euo pipefail
echo ssh >> "$FIXTURE/remote-route"
bash -s
`,
    );
    chmodSync(sshBin, 0o755);

    // Desktop without wsl-health-check launches locally.
    const localCode = await runLaunch({
      key: "fixture",
      title: "local",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "anthropic/local",
      env: { ...f.env, LANE_HOST: "desktop" },
      out: () => {},
      err: () => {},
    });
    expect(localCode).toBe(0);
    expect(readFileSync(join(f.root, "omo-model"), "utf8").trim()).toBe("anthropic/local");
    expect(existsSync(join(f.root, "remote-route"))).toBe(false);

    // Install wsl-health-check -> desktop target uses health check + ssh.
    const healthBin = join(f.binDir, "wsl-health-check");
    writeFileSync(
      healthBin,
      `#!/usr/bin/env bash
echo health >> "$FIXTURE/health-route"
exit "\${HEALTH_EXIT:-0}"
`,
    );
    chmodSync(healthBin, 0o755);

    const remoteCode = await runLaunch({
      key: "fixture",
      title: "remote",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "anthropic/remote",
      env: { ...f.env, LANE_HOST: "desktop", LANE_SSH_HOST: "user@desktop.example" },
      out: () => {},
      err: () => {},
    });
    expect(remoteCode).toBe(0);
    expect(readFileSync(join(f.root, "omo-model"), "utf8").trim()).toBe("anthropic/remote");
    expect(readFileSync(join(f.root, "health-route"), "utf8").trim()).toBe("health");
    expect(readFileSync(join(f.root, "remote-route"), "utf8").trim()).toBe("ssh");

    // Unhealthy desktop refuses with exit 4 before ssh or dori.
    rmSync(join(f.root, "remote-route"));
    rmSync(join(f.root, "dori-gated"));
    const unhealthyOut: string[] = [];
    const unhealthyCode = await runLaunch({
      key: "fixture",
      title: "unhealthy",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "anthropic/remote",
      env: { ...f.env, LANE_HOST: "desktop", HEALTH_EXIT: "1" },
      out: (l) => unhealthyOut.push(l),
      err: (l) => unhealthyOut.push(l),
    });
    expect(unhealthyCode).toBe(4);
    expect(unhealthyOut.some((l) => l.includes("desktop WSL unhealthy"))).toBe(true);
    expect(existsSync(join(f.root, "remote-route"))).toBe(false);
    expect(existsSync(join(f.root, "dori-gated"))).toBe(false);

    // Laptop target stays local even with wsl-health-check installed.
    const laptopCode = await runLaunch({
      key: "fixture",
      title: "laptop",
      brief: f.brief,
      workdir: f.workdir,
      doneFile: "STATUS.json",
      thread: "t1",
      model: "anthropic/laptop",
      env: { ...f.env, LANE_HOST: "laptop" },
      out: () => {},
      err: () => {},
    });
    expect(laptopCode).toBe(0);
    expect(readFileSync(join(f.root, "omo-model"), "utf8").trim()).toBe("anthropic/laptop");
    expect(existsSync(join(f.root, "remote-route"))).toBe(false);
  });
});
