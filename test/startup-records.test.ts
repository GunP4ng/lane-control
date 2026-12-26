import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { omoAdapter, omoSessionDirForCwd } from "../src/adapters/omo.ts";
import { ompAdapter } from "../src/adapters/omp.ts";
import { codexAdapter } from "../src/adapters/codex.ts";
import { runSend } from "../src/ops/send.ts";
import type { HarnessAdapter, Runner } from "../src/types.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(adapter: HarnessAdapter) {
  const root = mkdtempSync(join(tmpdir(), "startup-record-"));
  roots.push(root);
  const cwd = join(root, "work");
  const env = { HOME: root, LANE_HOST: "local", OMP_PROFILE: "", PI_PROFILE: "" };
  const dir = adapter.name === "omo" ? omoSessionDirForCwd(cwd, env) :
    join(root, `.${adapter.name}`, adapter.name === "omp" ? "agent/sessions" : "sessions");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "session.jsonl");
  const timestamp = new Date().toISOString();
  const prompt = "Read and execute the lane brief at /example/brief.md in full.";
  const codex = adapter.name === "codex";
  const header = codex ? { type: "session_meta", payload: { id: "session", cwd, timestamp } } :
    { type: "session", version: 3, id: "session", cwd, timestamp };
  const user = codex ? { type: "event_msg", timestamp, payload: { type: "user_message", message: prompt } } :
    { type: "message", timestamp, message: { role: "user", content: [{ type: "text", text: prompt }] } };
  const model = codex ? "example-model" : "provider/example-model";
  const rows: unknown[] = [ ...(adapter.name === "omp" ? [{ type: "title", v: 1, title: "Example", source: "auto", pad: " " }] : []), header ];
  const write = (...extra: unknown[]) => writeFileSync(path, [...rows, ...extra].map(r => JSON.stringify(r)).join("\n") + "\n");
  const selection = (selected = model) => codex ? { type: "turn_context", timestamp, payload: { cwd, model: selected, effort: "high" } } :
    adapter.name === "omo" ? { type: "model_change", timestamp, provider: selected.split("/")[0], modelId: selected.slice(selected.indexOf("/") + 1) } :
      { type: "model_change", timestamp, model: selected, resolvedModelIsFallback: false };
  const thinking = { type: "thinking_level_change", timestamp, thinkingLevel: "high" };
  const assistant = (selected = model, errorMessage?: string) => codex ?
    { type: "response_item", timestamp, payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] } } :
    { type: "message", timestamp, message: { role: "assistant", provider: selected.split("/")[0], model: selected.slice(selected.indexOf("/") + 1), content: [{ type: "text", text: "OK" }], stopReason: errorMessage ? "error" : "stop", ...(errorMessage ? { errorMessage } : {}) }, thinkingLevel: "high" };
  const calls: string[][] = [];
  let screen = "";
  const runner: Runner = async (argv) => {
    calls.push([...argv]);
    let stdout = "";
    if (argv[2] === "get") stdout = JSON.stringify({ result: { pane: { cwd, agent: adapter.name, agent_status: "idle", agent_session: { value: "session" } } } });
    if (argv[2] === "read") stdout = screen;
    return { code: 0, stdout, stderr: "" };
  };
  const ctx = { key: "example", paneId: "w1:p1", cwd, spec: { harness: adapter.name, model, effort: "high", raw: model },
    waitSeconds: 0, autoApproveTrust: false, runner, env, sinceMs: Date.now() - 1000, initialPrompt: prompt,
    sleep: async () => {} };
  return { root, cwd, env, path, timestamp, prompt, model, rows, user, selection, thinking, assistant, write, calls, runner,
    ctx, screen: (s: string) => { screen = s; } };
}

for (const adapter of [omoAdapter, ompAdapter, codexAdapter]) {
  test(`${adapter.name} confirms the initial instruction and actual answer without a footer`, async () => {
    const f = fixture(adapter);
    f.write(f.selection(), f.thinking, f.user, f.assistant());
    // Coarse filesystem times must not hide a freshly timestamped user row.
    const coarse = (f.ctx.sinceMs - 1000) / 1000;
    utimesSync(f.path, coarse, coarse);
    const result = await adapter.waitReady(f.ctx);
    expect(result.ok).toBe(true);
    expect(result.message).toContain(`model=${f.model}`);
    expect(f.calls.some(c => c[2] === "send-keys")).toBe(false);
  });
  test(`${adapter.name} refuses idle UI without the initial user record and an answer`, async () => {
    const f = fixture(adapter);
    f.screen("footer effort high");
    for (const extra of [[f.selection(), f.thinking, f.assistant()], [f.selection(), f.thinking, f.user]]) {
      f.write(...extra);
      expect((await adapter.waitReady(f.ctx)).ok).toBe(false);
    }
  });
  test(`${adapter.name} reports the actual wrong model instead of accepting requested footer`, async () => {
    const f = fixture(adapter);
    f.screen(`footer ${f.model}:high effort high`);
    const wrong = adapter.name === "codex" ? "other-model" : "other/wrong-model";
    f.write(f.selection(wrong), f.thinking, f.user, f.assistant(wrong));
    const result = await adapter.waitReady(f.ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toContain(`actual=${wrong}`);
  });
  test(`${adapter.name} waits for completed JSONL rows, not a fixed delay`, async () => {
    const f = fixture(adapter);
    f.write(f.selection(), f.thinking, f.user);
    const line = JSON.stringify(f.assistant());
    appendFileSync(f.path, line.slice(0, -2));
    let polls = 0;
    const result = await adapter.waitReady({ ...f.ctx, waitSeconds: 1, sleep: async () => {
      if (++polls === 1) appendFileSync(f.path, line.slice(-2) + "\n");
    } });
    expect(result.ok).toBe(true);
    expect(polls).toBe(1);
  });
  test(`${adapter.name} rejects stale, wrong-cwd and assistant-quoted instructions`, async () => {
    const f = fixture(adapter);
    f.write(f.selection(), f.thinking, f.user, f.assistant());
    expect((await adapter.waitReady({ ...f.ctx, sinceMs: Date.now() + 60_000 })).ok).toBe(false);
    expect((await adapter.waitReady({ ...f.ctx, cwd: join(f.root, "other") })).ok).toBe(false);
    f.write(f.selection(), f.thinking, { type: "message", message: { role: "assistant", content: f.prompt } }, f.assistant());
    expect((await adapter.waitReady(f.ctx)).ok).toBe(false);
  });
}

for (const adapter of [omoAdapter, ompAdapter]) {
  test(`${adapter.name} returns the exact provider error before considering an assistant row successful`, async () => {
    const f = fixture(adapter);
    const error = "Provider quota exceeded: sign in again (request example-42).";
    f.write(f.selection(), f.thinking, f.user, f.assistant(f.model, error));
    const result = await adapter.waitReady(f.ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toContain(error);
  });
}
for (const adapter of [omoAdapter, ompAdapter, codexAdapter]) {
  test(`${adapter.name} retains trust refusal and exact pre-log provider failures`, async () => {
    const f = fixture(adapter);
    f.screen(`Do you trust the contents of this project?\n${f.cwd}\n❯ 1. Yes, I trust this folder`);
    expect((await adapter.waitReady(f.ctx)).message).toContain("TRUST_BLOCKED");
    expect(f.calls.some(c => c[2] === "send-keys")).toBe(false);
    const error = "No API key found for example-provider. Sign in with /login.";
    f.screen(error);
    const result = await adapter.waitReady(f.ctx);
    expect(result.ok).toBe(false);
    expect(result.message).toContain(error);
  });
}
test("omp reports no-model startup failure after a header but before accepting the initial instruction", async () => {
  const f = fixture(ompAdapter);
  f.write(f.thinking);
  f.screen("Error: No model selected.\n\nUse /login, set an API key environment variable.\n╰─ pending initial instruction");
  const result = await ompAdapter.waitReady(f.ctx);
  expect(result.ok).toBe(false);
  expect(result.message).toContain("Error: No model selected.");
});
test("an off level without a capability clamp is a real effort mismatch", async () => {
  const f = fixture(omoAdapter);
  f.write(f.selection(), { ...f.thinking, thinkingLevel: "off" }, f.user,
    { ...f.assistant(), thinkingLevel: "off" });
  const result = await omoAdapter.waitReady(f.ctx);
  expect(result.exitCode).toBe(5);
  expect(result.message).toContain("actual=off");
});
test("omo non-reasoning clamp is informational, not an effort failure or UI cycle", async () => {
  const f = fixture(omoAdapter);
  f.write(f.selection(), { ...f.thinking, thinkingLevel: "off", thinkingSelection: { level: "off", source: "explicit", requested: "high", clampReason: "model-not-reasoning" } }, f.user, f.assistant());
  const result = await omoAdapter.waitReady(f.ctx);
  expect(result.ok).toBe(true);
  expect(result.message).toContain("EFFORT_UNSUPPORTED");
  expect(result.message).not.toContain("EFFORT_FAIL");
  expect(f.calls.some(c => c[2] === "send-keys")).toBe(false);
});

for (const adapter of [omoAdapter, ompAdapter, codexAdapter]) {
  test(`${adapter.name} /model aggregates two existing sessions and prefers a requested model over other new values`, async () => {
    const f = fixture(adapter);
    const target = adapter.name === "codex" ? "target-model" : "provider/target-model";
    const wrong = adapter.name === "codex" ? "other-model" : "other/other-model";
    f.write(f.selection());
    const other = join(dirname(f.path), "other.jsonl");
    const header = adapter.name === "codex"
      ? { type: "session_meta", payload: { id: "other-session", cwd: f.cwd, timestamp: f.timestamp } }
      : { type: "session", version: 3, id: "other-session", cwd: f.cwd, timestamp: f.timestamp };
    writeFileSync(other, JSON.stringify(header) + "\n" + JSON.stringify(f.selection()) + "\n");
    f.screen(adapter.name === "omp" ? "╰─" : adapter.name === "codex" ? "› Ask Codex\nold footer" : "❯\n────────\nold footer");
    const out: string[] = [];
    const runner: Runner = async (argv, opts) => {
      if (argv[2] === "run") {
        appendFileSync(other, JSON.stringify(f.selection(target)) + "\n");
        appendFileSync(f.path, JSON.stringify(f.selection(wrong)) + "\n");
        const now = Date.now() / 1000;
        utimesSync(f.path, now, now);
        utimesSync(other, now - 1, now - 1);
      }
      return f.runner(argv, opts);
    };
    const command = `/model ${adapter.name === "codex" ? "openai/" : ""}${target}`;
    const code = await runSend({ mode: "command", pane: "w1:p1", command, timeoutSec: 0,
      runner, env: f.env, out: line => out.push(line) });
    expect({ code, out }).toEqual({ code: 0, out: [`COMMAND_OK w1:p1 ${command} model=${target}`] });
    expect(f.calls.filter(c => c[2] === "run")).toHaveLength(1);
  });

  test(`${adapter.name} /model reports all observed values when neither existing session matches`, async () => {
    const f = fixture(adapter);
    const target = adapter.name === "codex" ? "target-model" : "provider/target-model";
    const wrong = adapter.name === "codex" ? "wrong-model" : "other/wrong-model";
    f.write(f.selection());
    const other = join(dirname(f.path), "other.jsonl");
    const header = adapter.name === "codex"
      ? { type: "session_meta", payload: { id: "other-session", cwd: f.cwd, timestamp: f.timestamp } }
      : { type: "session", version: 3, id: "other-session", cwd: f.cwd, timestamp: f.timestamp };
    writeFileSync(other, JSON.stringify(header) + "\n");
    f.screen(adapter.name === "omp" ? "╰─" : adapter.name === "codex" ? "› Ask Codex\nold footer" : "❯\n────────\nold footer");
    const out: string[] = [];
    const runner: Runner = async (argv, opts) => {
      if (argv[2] === "run") {
        appendFileSync(other, JSON.stringify(f.selection(wrong)) + "\n");
        appendFileSync(f.path, JSON.stringify(f.selection(f.model)) + "\n");
      }
      return f.runner(argv, opts);
    };
    const code = await runSend({ mode: "command", pane: "w1:p1",
      command: `/model ${adapter.name === "codex" ? "openai/" : ""}${target}`, timeoutSec: 0,
      runner, env: f.env, out: line => out.push(line) });
    expect(code).toBe(1);
    expect(out.at(-1)).toContain(`requested=${target}`);
    expect(out.at(-1)).toContain(wrong);
    expect(out.at(-1)).toContain(f.model);
  });

  test(`${adapter.name} /model never opens a new child transcript created after submission`, async () => {
    const f = fixture(adapter);
    const target = adapter.name === "codex" ? "target-model" : "provider/target-model";
    f.write(f.selection());
    const child = join(dirname(f.path), "child", "child.jsonl");
    f.screen(adapter.name === "omp" ? "╰─" : adapter.name === "codex" ? "› Ask Codex\nold footer" : "❯\n────────\nold footer");
    const runner: Runner = async (argv, opts) => {
      if (argv[2] === "run") {
        mkdirSync(dirname(child));
        const header = adapter.name === "codex"
          ? { type: "session_meta", payload: { id: "child-session", cwd: f.cwd, timestamp: f.timestamp } }
          : { type: "session", version: 3, id: "child-session", cwd: f.cwd, timestamp: f.timestamp };
        writeFileSync(child, JSON.stringify(header) + "\n" + JSON.stringify(f.selection(target)) + "\n");
      }
      return f.runner(argv, opts);
    };
    const opens = spyOn(fs, "openSync");
    try {
      const code = await runSend({ mode: "command", pane: "w1:p1",
        command: `/model ${adapter.name === "codex" ? "openai/" : ""}${target}`, timeoutSec: 0,
        runner, env: f.env, out: () => {} });
      expect(code).toBe(1);
      expect(opens.mock.calls.some(([path]) => path === child)).toBe(false);
    } finally { opens.mockRestore(); }
  });

  test(`${adapter.name} /model falls back to the footer only when there were no session records before submission`, async () => {
    const f = fixture(adapter);
    const target = adapter.name === "codex" ? "target-model" : "provider/target-model";
    f.screen(adapter.name === "omp" ? "old-model\n╰─" : adapter.name === "codex" ? "› Ask Codex\nold-model low · /example · Context 2% used" : "❯\n────────\nold-model:high");
    const runner: Runner = async (argv, opts) => {
      if (argv[2] === "run") f.screen(adapter.name === "omp" ? `${target}\n╰─` :
        adapter.name === "codex" ? `› Ask Codex\n${target} low · /example · Context 2% used` : `❯\n────────\n${target}:high`);
      return f.runner(argv, opts);
    };
    const out: string[] = [];
    const code = await runSend({ mode: "command", pane: "w1:p1",
      command: `/model ${adapter.name === "codex" ? "openai/" : ""}${target}`, timeoutSec: 0,
      runner, env: f.env, out: line => out.push(line) });
    expect(code).toBe(0);
    expect(out.at(-1)).toContain(`COMMAND_OK w1:p1 /model`);
    expect(out.at(-1)).toContain(target);
    expect(f.calls.filter(c => c[2] === "run")).toHaveLength(1);
  });
}

for (const adapter of [omoAdapter, ompAdapter, codexAdapter]) {
  test(`${adapter.name} /model uses a new session event, not a stale or misleading footer`, async () => {
    const f = fixture(adapter);
    const target = adapter.name === "codex" ? "openai/target-model" : "provider/target-model";
    const selected = adapter.name === "codex" ? "target-model" : target;
    f.write(f.selection(selected), f.user);
    f.screen(adapter.name === "omp" ? "╰─" : adapter.name === "codex" ? "› Ask Codex\nold footer" : "❯\n────────\nold footer");
    let append = false;
    const runner: Runner = async (argv, opts) => {
      if (argv[2] === "run" && append) appendFileSync(f.path, JSON.stringify(f.selection(selected)) + "\n");
      return f.runner(argv, opts);
    };
    const send = () => runSend({ mode: "command", pane: "w1:p1", command: `/model ${target}`, timeoutSec: 0, runner, env: f.env, out: () => {} });
    expect(await send()).toBe(1);
    append = true;
    expect(await send()).toBe(0);
  });
}
