import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { homeDir } from "./config.ts";
import {
  herdrPaneGet, herdrPaneRead, herdrPaneRun, herdrPaneSendKeys,
  herdrPaneSendText, herdrTabCreate, isHerdrPaneId, normalizePaneId,
  type HerdrPaneReadOptions,
} from "./exec.ts";
import type { PaneInfo, Runner } from "./types.ts";

export type LaneRuntime = "herdr" | "hc";
type Env = Readonly<Record<string, string | undefined>>;
type Ref = { readonly runtime: "hc"; readonly id: string };
type Probe = {
  readonly status: string;
  readonly agent?: string;
  readonly cwd?: string;
  readonly shellInFront: boolean;
};
type Delivery =
  | { readonly kind: "delivered" }
  | { readonly kind: "no-agent" }
  | { readonly kind: "not-ready"; readonly status: string }
  | { readonly kind: "ambiguous"; readonly detail: string };
interface HcAdapter {
  probe(ref: Ref): Promise<Probe>;
  read(ref: Ref, lines: number, opts?: { readonly unwrapped: boolean }): Promise<string>;
  start(ref: Ref, command: string): Promise<void>;
  deliver(ref: Ref, text: string, opts: { readonly when: "idle" | "working" | "any"; readonly force?: boolean }): Promise<Delivery>;
  create(spec: {
    readonly name: string; readonly cwd: string; readonly env: Readonly<Record<string, string>>;
    readonly role: "lane"; readonly container: "tab"; readonly group: string;
  }): Promise<Ref>;
  close(ref: Ref): Promise<void>;
}

export class RuntimeError extends Error {}

export function newLaneRuntime(env: Env): LaneRuntime {
  switch (env.LANE_RUNTIME) {
    case undefined: case "herdr": return "herdr";
    case "hc": return "hc";
    default: throw new RuntimeError(`invalid LANE_RUNTIME: ${env.LANE_RUNTIME}`);
  }
}

export function isHcPane(paneId: string): boolean {
  return /^hc:t[0-9a-z]+$/.test(paneId);
}

export function isPaneId(paneId: string): boolean {
  return isHcPane(paneId) || isHerdrPaneId(normalizePaneId(paneId));
}

export function storedPaneAddress(
  ref: { readonly runtime?: string; readonly id?: string } | undefined,
  pane = "",
): string {
  const id = ref?.id ?? pane;
  return ref?.runtime === "hc" ? (id.startsWith("hc:") ? id : `hc:${id}`) : normalizePaneId(id);
}

/** Use the official installed dori adapter; its own Exec still runs through our host/env-aware runner. */
async function hcAdapter(runner: Runner, env: Env): Promise<HcAdapter> {
  const scripts = env.DORI_SCRIPTS_DIR ??
    join(homeDir(env), ".bun/install/global/node_modules/dori-mode-scripts/src");
  const source = env.DORI_RUNTIME_DIR ?? join(realpathSync(scripts), "../../../../src/runtime");
  const loaded: {
    readonly HcRuntime: new (
      exec: (cmd: string, argv: readonly string[]) => Promise<{ code: number; stdout: string; stderr: string }>,
      opts: { readonly env: Env },
    ) => HcAdapter;
  } = await import(pathToFileURL(join(source, "hc/index.ts")).href);
  return new loaded.HcRuntime(async (cmd, argv) => runner([cmd, ...argv], { env, timeoutMs: 30_000 }), { env });
}

function hcRef(paneId: string): Ref {
  if (!isHcPane(paneId)) throw new RuntimeError(`invalid hc address: ${paneId}`);
  return { runtime: "hc", id: paneId.slice(3) };
}

export async function paneProbe(runner: Runner, paneId: string, env: Env): Promise<Probe> {
  return (await hcAdapter(runner, env)).probe(hcRef(paneId));
}

export async function terminalClose(runner: Runner, paneId: string, env: Env): Promise<void> {
  if (!isHcPane(paneId)) throw new RuntimeError("terminalClose is only used for owned hc terminals");
  return (await hcAdapter(runner, env)).close(hcRef(paneId));
}

export async function paneGet(runner: Runner, paneId: string, env: Env): Promise<PaneInfo | null> {
  if (!isHcPane(paneId)) return herdrPaneGet(runner, normalizePaneId(paneId), env);
  const probe = await (await hcAdapter(runner, env)).probe(hcRef(paneId));
  if (probe.status === "gone") return null;
  return {
    paneId, cwd: probe.cwd, agent: probe.agent,
    agentStatus: probe.shellInFront ? "shell" : probe.status,
  };
}

export async function paneRead(
  runner: Runner, paneId: string, env: Env, opts: HerdrPaneReadOptions = {},
): Promise<string> {
  if (!isHcPane(paneId)) return herdrPaneRead(runner, normalizePaneId(paneId), env, opts);
  return (await hcAdapter(runner, env)).read(hcRef(paneId), opts.lines ?? 100, {
    unwrapped: opts.source === "recent-unwrapped",
  });
}

/** Start in a shell, or submit a harness command to an already probed agent. */
export async function paneRun(runner: Runner, paneId: string, command: string, env: Env): Promise<void> {
  if (!isHcPane(paneId)) return herdrPaneRun(runner, normalizePaneId(paneId), command, env);
  const rt = await hcAdapter(runner, env);
  const ref = hcRef(paneId);
  const probe = await rt.probe(ref);
  if (probe.status === "shell") return rt.start(ref, command);
  await paneDeliver(runner, paneId, command, env);
}

/** hc owns compare-and-send and submits once; a receipt still requires the harness session log. */
export async function paneDeliver(runner: Runner, paneId: string, text: string, env: Env): Promise<void> {
  if (!isHcPane(paneId)) {
    await herdrPaneSendText(runner, paneId, text, env);
    return herdrPaneSendKeys(runner, paneId, "enter", env);
  }
  const rt = await hcAdapter(runner, env);
  const ref = hcRef(paneId);
  const before = await rt.probe(ref);
  // A failed turn (such as a 429 after retries) stays "error" until the next message arrives, and dori types into it
  // only with force. An errored agent has no open question and cannot open one without a new turn, so force is safe.
  const opts = before.status === "error"
    ? { when: "any", force: true } as const
    : { when: before.status === "working" ? "working" : "idle" } as const;
  const result = await rt.deliver(ref, text, opts);
  switch (result.kind) {
    case "delivered": return;
    case "no-agent": throw new RuntimeError("hc delivery refused: no foreground agent");
    case "not-ready": throw new RuntimeError(`hc delivery refused: ${result.status}`);
    case "ambiguous": throw new RuntimeError(`hc delivery unconfirmed; do not resend: ${result.detail}`);
  }
}

/** Modal answers need literal typing without submission, which dori's send intentionally does not expose. */
export async function paneSendText(runner: Runner, paneId: string, text: string, env: Env): Promise<void> {
  if (!isHcPane(paneId)) return herdrPaneSendText(runner, normalizePaneId(paneId), text, env);
  const keys = [...text].map((c) => c === "\n" ? "shift+enter" : c === " " ? "space" : c);
  if (keys.length === 0) return;
  const result = await runner(["hc", "--json", "keys", hcRef(paneId).id, ...keys], { env, timeoutMs: 15_000 });
  if (result.code !== 0) throw new RuntimeError(`hc typing failed: ${result.stderr || result.stdout}`);
}

/** Fill the open question's text field and submit it. hc keys accept key names only, so text such as Hangul must be pasted. */
export async function paneSubmitAnswer(runner: Runner, paneId: string, text: string, env: Env): Promise<void> {
  if (!isHcPane(paneId)) {
    await herdrPaneSendText(runner, normalizePaneId(paneId), text, env);
    return herdrPaneSendKeys(runner, normalizePaneId(paneId), "ctrl+enter", env);
  }
  const result = await runner(["hc", "--json", "send", "--force", hcRef(paneId).id, text], { env, timeoutMs: 15_000 });
  if (result.code !== 0) throw new RuntimeError(`hc answer failed: ${result.stderr || result.stdout}`);
}

export async function paneSendKeys(runner: Runner, paneId: string, keys: string, env: Env): Promise<void> {
  if (!isHcPane(paneId)) return herdrPaneSendKeys(runner, normalizePaneId(paneId), keys, env);
  const result = await runner(["hc", "--json", "keys", hcRef(paneId).id, keys === "escape" ? "esc" : keys], {
    env, timeoutMs: 15_000,
  });
  if (result.code !== 0) throw new RuntimeError(`hc keys failed: ${result.stderr || result.stdout}`);
}

export async function terminalCreate(
  runner: Runner,
  spec: { readonly runtime: LaneRuntime; readonly workspace: string; readonly cwd: string; readonly label: string },
  env: Env,
): Promise<{ readonly paneId: string; readonly tabId?: string }> {
  switch (spec.runtime) {
    case "herdr": return herdrTabCreate(runner, spec.workspace, spec.cwd, spec.label, env);
    case "hc": {
      const childEnv: Record<string, string> = {};
      for (const key of ["TMPDIR", "NODE_COMPILE_CACHE", "BUN_RUNTIME_TRANSPILER_CACHE_PATH"]) {
        const value = env[key];
        if (value !== undefined) childEnv[key] = value;
      }
      const ref = await (await hcAdapter(runner, env)).create({
        name: spec.label, cwd: spec.cwd, env: childEnv, role: "lane", container: "tab", group: spec.workspace,
      });
      return { paneId: `hc:${ref.id}` };
    }
  }
}
