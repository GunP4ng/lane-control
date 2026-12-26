import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyAdapter } from "../src/adapters/agy.ts";
import { codexAdapter } from "../src/adapters/codex.ts";
import { ompAdapter } from "../src/adapters/omp.ts";
import { resolveAdapterForModel } from "../src/adapters/index.ts";
import { omoAdapter } from "../src/adapters/omo.ts";
import { isWindowsInteropPath, resolveLinuxBinary } from "../src/config.ts";
import { evaluateTrustDialog } from "../src/screen.ts";
import { ModelSpecError } from "../src/types.ts";
import { createSessionProgressReader } from "../src/adapters/session-files.ts";
import { sessionPrefix } from "./fixtures/session-prefix.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lane-control-adapters-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

for (const adapter of [codexAdapter, ompAdapter]) {
  test(`${adapter.name} progress tracks nested children and ignores other working directories`, () => {
    const root = makeTempDir();
    const cwd = join(root, "work");
    const env = { HOME: root, CODEX_HOME: join(root, ".codex"),
      PI_CODING_AGENT_DIR: join(root, ".omp", "agent"), OMP_PROFILE: "", PI_PROFILE: "" };
    const sessions = adapter.name === "codex" ? join(env.CODEX_HOME, "sessions") :
      join(env.PI_CODING_AGENT_DIR, "sessions");
    const nested = join(sessions, "nested");
    mkdirSync(nested, { recursive: true });
    const now = Date.parse("2026-12-26T12:00:00Z");
    const old = now - 40 * 60_000;
    const parent = join(sessions, "parent.jsonl");
    const unrelated = join(sessions, "other.jsonl");
    for (const [path, sessionCwd, time] of [[parent, cwd, old], [unrelated, join(root, "other"), now]] as const) {
      writeFileSync(path, sessionPrefix(adapter.name as "omp" | "codex", sessionCwd));
      utimesSync(path, time / 1000, time / 1000);
    }
    expect(adapter.sessionProgressMs!(cwd, env)).toBe(old);
    appendFileSync(parent, '{"type":"tool_result"}\n');
    utimesSync(parent, now / 1000, now / 1000);
    expect(adapter.sessionProgressMs!(cwd, env)).toBe(now);
    const child = join(nested, "child.jsonl");
    writeFileSync(child, sessionPrefix(adapter.name as "omp" | "codex", cwd, "child"));
    utimesSync(child, (now + 1000) / 1000, (now + 1000) / 1000);
    expect(adapter.sessionProgressMs!(cwd, env)).toBe(now + 1000);
    rmSync(child);
    expect(adapter.sessionProgressMs!(cwd, env)).toBe(now);
    expect(adapter.sessionProgressMs!(join(root, "missing"), env)).toBeNull();
  });
}

for (const format of ["omp", "codex"] as const) {
  test(`${format} progress retries a prefix completed after its first observation`, () => {
    const root = makeTempDir();
    const path = join(root, "session.jsonl");
    const prefix = sessionPrefix(format, root);
    const split = format === "omp" ? prefix.indexOf("\n") + 1 : 20;
    const reader = createSessionProgressReader(format);
    writeFileSync(path, prefix.slice(0, split));
    expect(reader(root, root)).toBeNull();
    expect(reader(root, root)).toBeNull();
    appendFileSync(path, prefix.slice(split));
    const time = Date.parse("2026-01-01T12:00:00Z");
    utimesSync(path, time / 1000, time / 1000);
    expect(reader(root, root)).toBe(time);
  });

  test(`${format} progress excludes changes journals even while they grow`, () => {
    const root = makeTempDir();
    const reader = createSessionProgressReader(format);
    const changes = join(root, "changes.jsonl");
    writeFileSync(changes, '{"type":"change","path":"fixture.ts"}\n');
    expect(reader(root, root)).toBeNull();
    // Session-shaped data in a change journal must not be treated as a transcript.
    appendFileSync(changes, sessionPrefix(format, root));
    expect(reader(root, root)).toBeNull();
  });

  test(`${format} progress does not reread unchanged pending prefixes or change journals`, () => {
    const root = makeTempDir();
    const path = join(root, "session.jsonl");
    const changes = join(root, "changes.jsonl");
    const reader = createSessionProgressReader(format);
    writeFileSync(path, '{"type":"title","v":1,"title":"Fixture"}\n');
    writeFileSync(changes, '{"type":"change"}\n');
    const reads = spyOn(fs, "readSync");
    try {
      expect(reader(root, root)).toBeNull();
      expect(reader(root, root)).toBeNull();
      appendFileSync(changes, '{"type":"change"}\n');
      expect(reader(root, root)).toBeNull();
      expect(reads).toHaveBeenCalledTimes(1);
      appendFileSync(path, sessionPrefix(format, root));
      const time = Date.parse("2026-01-01T12:00:00Z");
      utimesSync(path, time / 1000, time / 1000);
      expect(reader(root, root)).toBe(time);
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      reads.mockRestore();
    }
  });

  test(`${format} progress stays within 64KB and caches a full negative prefix`, () => {
    const root = makeTempDir();
    const path = join(root, "session.jsonl");
    const reader = createSessionProgressReader(format);
    writeFileSync(path, JSON.stringify({ type: "title", pad: " ".repeat(64 * 1024) }) +
      "\n" + sessionPrefix(format, root));
    const reads = spyOn(fs, "readSync");
    try {
      expect(reader(root, root)).toBeNull();
      appendFileSync(path, '{"type":"message"}\n');
      expect(reader(root, root)).toBeNull();
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }
  });

  test(`${format} progress finds metadata after an unrelated complete prefix row`, () => {
    const root = makeTempDir();
    const path = join(root, "session.jsonl");
    writeFileSync(path, '{"type":"future_header","v":1}\n' + sessionPrefix(format, root));
    const time = Date.parse("2026-01-01T12:00:00Z");
    utimesSync(path, time / 1000, time / 1000);
    expect(createSessionProgressReader(format)(root, root)).toBe(time);
  });
}

describe("model specification parsing", () => {
  test("parses valid omo, agy, codex, and omp specs", () => {
    expect(resolveAdapterForModel("anthropic/model").parsed).toEqual({
      harness: "omo",
      model: "anthropic/model",
      raw: "anthropic/model",
    });
    expect(resolveAdapterForModel("chatgpt-subscription/gpt-6-sol:high").parsed).toEqual({
      harness: "omo",
      model: "chatgpt-subscription/gpt-6-sol",
      effort: "high",
      raw: "chatgpt-subscription/gpt-6-sol:high",
    });
    expect(resolveAdapterForModel("omo:openai/gpt-6:xhigh").parsed).toEqual({
      harness: "omo",
      model: "openai/gpt-6",
      effort: "xhigh",
      raw: "omo:openai/gpt-6:xhigh",
    });
    expect(resolveAdapterForModel("agy:gemini-4-neon-high:high").parsed).toEqual({
      harness: "agy",
      model: "gemini-4-neon-high",
      effort: "high",
      raw: "agy:gemini-4-neon-high:high",
    });
    expect(resolveAdapterForModel("codex:gpt-6-sol").parsed).toEqual({
      harness: "codex",
      model: "gpt-6-sol",
      raw: "codex:gpt-6-sol",
    });
    expect(resolveAdapterForModel("codex:gpt-6.2-sol:ultra").parsed).toEqual({
      harness: "codex",
      model: "gpt-6.2-sol",
      effort: "ultra",
      raw: "codex:gpt-6.2-sol:ultra",
    });
    expect(resolveAdapterForModel("omp:opencode-go/deepseek-v4.1-flash").parsed).toEqual({
      harness: "omp",
      model: "opencode-go/deepseek-v4.1-flash",
      raw: "omp:opencode-go/deepseek-v4.1-flash",
    });
    expect(resolveAdapterForModel("omp:opencode-go/deepseek-v4.1-flash:low").parsed).toEqual({
      harness: "omp",
      model: "opencode-go/deepseek-v4.1-flash",
      effort: "low",
      raw: "omp:opencode-go/deepseek-v4.1-flash:low",
    });
  });

  test("rejects malformed specs for every harness", () => {
    const invalid = [
      "agy:missing-effort",
      "agy::high",
      "agy:model:unknown",
      "agy:model:extra:high",
      "codex:",
      "codex::high",
      "codex:model:bogus",
      "codex:model:extra:high",
      "omp:",
      "omp::low",
      "omp:model",
      "omp:/model",
      "omp:provider/",
      "omp:provider/model:",
      "omp:provider/model:bogus",
      "omp:provider/model:extra:high",
      "omo:",
      "anthropic/model:bogus",
    ];
    for (const spec of invalid) {
      expect(() => resolveAdapterForModel(spec)).toThrow(ModelSpecError);
    }
  });
});

describe("Linux binary resolution for codex", () => {
  test("detects Windows WSL interop paths", () => {
    expect(isWindowsInteropPath("/mnt/c/Users/alice/AppData/Roaming/npm/codex")).toBe(true);
    expect(isWindowsInteropPath("/mnt/d/tools/codex.cmd")).toBe(true);
    expect(isWindowsInteropPath("/home/user/.nvm/versions/node/v24.14.0/bin/codex")).toBe(false);
  });

  test("prefers Linux nvm binary over Windows interop PATH entries", () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const nvmOld = join(home, ".nvm", "versions", "node", "v20.11.0", "bin");
    const nvmNew = join(home, ".nvm", "versions", "node", "v24.14.0", "bin");
    mkdirSync(nvmOld, { recursive: true });
    mkdirSync(nvmNew, { recursive: true });
    const oldBin = join(nvmOld, "codex");
    const newBin = join(nvmNew, "codex");
    writeFileSync(oldBin, "#!/bin/sh\necho old\n");
    writeFileSync(newBin, "#!/bin/sh\necho new\n");
    chmodSync(oldBin, 0o755);
    chmodSync(newBin, 0o755);

    const resolved = resolveLinuxBinary("codex", {
      HOME: home,
      PATH: "/mnt/c/Users/alice/AppData/Roaming/npm:/nonexistent",
    });
    expect(resolved).toEqual({ path: newBin, binDir: nvmNew });

    const refusedOverride = resolveLinuxBinary(
      "codex",
      { HOME: home, PATH: "" },
      "/mnt/c/Users/alice/AppData/Roaming/npm/codex",
    );
    expect(refusedOverride).toBeNull();
  });
});

describe("Linux binary resolution for omp", () => {
  test("prefers Linux omp over Windows interop PATH entries and refuses /mnt override", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const binDir = join(home, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    const linuxOmp = join(binDir, "omp");
    writeFileSync(linuxOmp, "#!/bin/sh\necho omp\n");
    chmodSync(linuxOmp, 0o755);

    const env = { HOME: home, PATH: "/mnt/c/Users/alice/AppData/Roaming/npm:/nonexistent" };
    const ctx = {
      key: "fixture",
      title: "omp",
      briefPath: join(root, "brief.md"),
      doneSignal: "file x json:.done=true",
      thread: "none",
      cwd: root,
      spec: {
        harness: "omp" as const,
        model: "opencode-go/deepseek-v4.1-flash",
        effort: "low",
        raw: "omp:opencode-go/deepseek-v4.1-flash:low",
      },
      env,
    };
    const plan = await ompAdapter.buildLaunch(ctx);
    expect(plan.mode).toBe("herdr-adopt");
    expect(plan.argv?.[0]).toBe(linuxOmp);
    expect(plan.prependPath).toEqual([binDir]);

    await expect(
      ompAdapter.buildLaunch({ ...ctx, env: { ...env, LANE_OMP_BIN: "/mnt/c/Users/alice/npm/omp" } }),
    ).rejects.toThrow(/Linux omp CLI not found/);
  });
});

describe("trust dialog evaluation", () => {
  const cwd = "/home/tester/work/demo";

  test("approves only when exact cwd and active affirmative selection match", () => {
    const agyScreen = [
      "╭──────────────────────────────────────────╮",
      "│ Do you trust the contents of this project? │",
      `│ ${cwd} │`,
      "│ ❯ 1. Yes, I trust this folder            │",
      "│   2. No, exit                            │",
      "╰──────────────────────────────────────────╯",
    ].join("\n");
    expect(evaluateTrustDialog(agyScreen, cwd)).toEqual({ kind: "approve" });

    const codexScreen = [
      "Do you trust the contents of this directory?",
      cwd,
      "› 1. Yes, continue",
      "  2. No, quit",
    ].join("\n");
    expect(evaluateTrustDialog(codexScreen, cwd)).toEqual({ kind: "approve" });
  });

  test("refuses mismatched path, non-affirmative selection, or unrelated question", () => {
    const wrongPath = [
      "Do you trust the contents of this project?",
      "/home/tester/other",
      "❯ 1. Yes, I trust this folder",
    ].join("\n");
    expect(evaluateTrustDialog(wrongPath, cwd).kind).toBe("refuse");

    const noSelected = [
      "Do you trust the contents of this project?",
      cwd,
      "  1. Yes, I trust this folder",
      "❯ 2. No, exit",
    ].join("\n");
    expect(evaluateTrustDialog(noSelected, cwd).kind).toBe("refuse");

    const extraQuestion = [
      "Do you trust the contents of this project?",
      cwd,
      "Allow network access?",
      "❯ 1. Yes, I trust this folder",
    ].join("\n");
    expect(evaluateTrustDialog(extraQuestion, cwd).kind).toBe("refuse");

    expect(evaluateTrustDialog("normal working screen\n❯\n", cwd)).toEqual({ kind: "none" });
  });
});

describe("adapter session delivery verification", () => {
  test("codex matches nested rollout JSONL by cwd and treats placeholder prompt as empty", async () => {
    const root = makeTempDir();
    const sessionsDir = join(root, ".codex", "sessions", "2026", "12", "06");
    mkdirSync(sessionsDir, { recursive: true });
    const marker = "[lane-send-codex-1]";

    // Unrelated cwd session with same marker must be ignored when live pane cwd differs.
    writeFileSync(
      join(sessionsDir, "rollout-other.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { cwd: "/tmp/other", id: "s-other" } }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "message", role: "user", content: [{ type: "input_text", text: marker }] },
        }),
      ].join("\n") + "\n",
    );

    const screenIdle = [
      "• DONE",
      "› Ask Codex to do anything",
      "  GPT-6-Sol low · /tmp/target · Context 2% used · Standard",
    ].join("\n");

    const wrongCwd = await codexAdapter.verifyDelivery({
      pane: { paneId: "w5Q:p9", cwd: "/tmp/target", agent: "codex", agentStatus: "idle" },
      marker,
      screenText: screenIdle,
      sinceMs: 0,
      env: { CODEX_HOME: join(root, ".codex") },
    });
    expect(wrongCwd.ok).toBe(false);

    // Matching cwd rollout passes.
    writeFileSync(
      join(sessionsDir, "rollout-target.jsonl"),
      [
        JSON.stringify({ type: "session_meta", payload: { cwd: "/tmp/target", id: "s-target" } }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: `${marker}\necho hi` }],
          },
        }),
      ].join("\n") + "\n",
    );

    const matched = await codexAdapter.verifyDelivery({
      pane: { paneId: "w5Q:p9", cwd: "/tmp/target", agent: "codex", agentStatus: "idle" },
      marker,
      screenText: screenIdle,
      sinceMs: 0,
      env: { CODEX_HOME: join(root, ".codex") },
    });
    expect(matched.ok).toBe(true);
    expect(matched.logPath).toContain("rollout-target.jsonl");

    // Unsent text remaining in codex prompt box fails.
    const stuck = await codexAdapter.verifyDelivery({
      pane: { paneId: "w5Q:p9", cwd: "/tmp/target", agent: "codex", agentStatus: "idle" },
      marker,
      screenText: "› still typed unsent\n  GPT-6-Sol low · /tmp/target · Context 2% used",
      sinceMs: 0,
      env: { CODEX_HOME: join(root, ".codex") },
    });
    expect(stuck.ok).toBe(false);
    expect(stuck.reason).toContain("input box still holds text");
  });

  test("agy matches transcript USER_INPUT by agentSessionId and ignores Auto mode placeholder", async () => {
    const root = makeTempDir();
    const sid = "11111111-2222-3333-4444-555555555555";
    const logDir = join(root, "agy-cfg", "brain", sid, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const marker = "[lane-send-agy-1]";
    writeFileSync(
      join(logDir, "transcript.jsonl"),
      JSON.stringify({ type: "USER_INPUT", content: `${marker}\nhello` }) + "\n",
    );

    const screen = [
      "────────────────────────────────────────",
      "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
      "────────────────────────────────────────",
      "esc to cancel  auto · Gemini 4 Neon · high",
    ].join("\n");

    const ok = await agyAdapter.verifyDelivery({
      pane: { paneId: "w5Q:p52", agent: "agy", agentStatus: "working", agentSessionId: sid },
      marker,
      screenText: screen,
      sinceMs: 0,
      env: { ANTIGRAVITY_CLI_CONFIG_DIR: join(root, "agy-cfg") },
    });
    expect(ok.ok).toBe(true);
    expect(ok.logPath).toContain("transcript.jsonl");
  });

  test("omo verifyDelivery matches ~/.omo/agent/sessions/--cwd--", async () => {
    const root = makeTempDir();
    const cwd = "/tmp/omo-demo";
    const sessDir = join(root, ".omo", "agent", "sessions", "--tmp-omo-demo--");
    mkdirSync(sessDir, { recursive: true });
    const marker = "[lane-send-omo-1]";
    writeFileSync(
      join(sessDir, "session.jsonl"),
      JSON.stringify({ type: "message", message: { role: "user", content: `${marker}\nrun` } }) + "\n",
    );

    const ok = await omoAdapter.verifyDelivery({
      pane: { paneId: "w5Q:p1", cwd, agent: "pi", agentStatus: "working" },
      marker,
      screenText: "❯\n───\nworking\n",
      sinceMs: 0,
      env: { HOME: root },
    });
    expect(ok.ok).toBe(true);
  });

  test("omp matches session JSONL by cwd and treats the band prompt as empty", async () => {
    const root = makeTempDir();
    const agentDir = join(root, "omp-agent");
    const sessionsDir = join(agentDir, "sessions", "-working-target");
    mkdirSync(sessionsDir, { recursive: true });
    const marker = "[lane-send-omp-1]";

    writeFileSync(
      join(sessionsDir, "wrong-cwd.jsonl"),
      [
        JSON.stringify({ type: "session", version: 3, id: "s-wrong", cwd: "/tmp/other" }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: [{ type: "text", text: `${marker}\nhello` }] },
        }),
      ].join("\n") + "\n",
    );
    const screenIdle = [
      " π > ◔ DeepSeek V4.1 Flash > 📁 /tmp/target > $0.00 ▶─1%──",
      "╰─",
    ].join("\n");
    const baseCtx = {
      pane: { paneId: "w5Q:p9", cwd: "/tmp/target", agent: "omp", agentStatus: "idle" },
      marker,
      screenText: screenIdle,
      sinceMs: 0,
      env: { HOME: root, PI_CODING_AGENT_DIR: agentDir },
    };
    const wrongCwd = await ompAdapter.verifyDelivery(baseCtx);
    expect(wrongCwd.ok).toBe(false);

    writeFileSync(
      join(sessionsDir, "target.jsonl"),
      [
        JSON.stringify({ type: "session", version: 3, id: "s-target", cwd: "/tmp/target" }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: [{ type: "text", text: `${marker}\necho hi` }] },
        }),
      ].join("\n") + "\n",
    );
    const matched = await ompAdapter.verifyDelivery(baseCtx);
    expect(matched.ok).toBe(true);
    expect(matched.logPath).toContain("target.jsonl");

    const stuck = await ompAdapter.verifyDelivery({
      ...baseCtx,
      screenText: " π > ◔ DeepSeek V4.1 Flash\n╰─ still typed unsent",
    });
    expect(stuck.ok).toBe(false);
    expect(stuck.reason).toContain("input box still holds text");

    // omp right-aligns a subagent hint on the bottom border while subagents run; it is not typed text.
    const subagentHint = await ompAdapter.verifyDelivery({
      ...baseCtx,
      screenText: " π > ◒ GPT-6 Sol > 📁 /tmp/target ▶─45%──◀ 👥 2\n╰─                                   ←← to see 2 running agents",
    });
    expect(subagentHint.typed).toBe("");
    expect(subagentHint.ok).toBe(true);

    const typedWithHint = await ompAdapter.verifyDelivery({
      ...baseCtx,
      screenText: " π > ◒ GPT-6 Sol\n╰─ still typed unsent          ←← to see 1 running agent",
    });
    expect(typedWithHint.ok).toBe(false);
    expect(typedWithHint.typed).toBe("still typed unsent");
  });
});
