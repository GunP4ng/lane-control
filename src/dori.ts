import { mkdirSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { homeDir } from "./config.ts";
import { defaultRunner } from "./exec.ts";
import { inspectPaneState, paneMismatch } from "./ops/pane-state.ts";
import { reconcilePendingInstructions } from "./ops/pending-instructions.ts";
import type { Runner } from "./types.ts";
import { storedPaneAddress } from "./runtime.ts";

type Lane = {
  readonly key: string;
  readonly done: string;
  readonly cwd?: string;
  readonly status?: string;
  readonly closedAt?: string;
  readonly pane?: string;
  readonly sessionRef?: { readonly runtime?: string; readonly id?: string };
};
type Check = { readonly signal: string; readonly ok: boolean; readonly detail: string };
type Registry = {
  readonly read: (key: string) => Promise<Lane | null>;
  readonly list: () => Promise<readonly Lane[]>;
};
type DoriConfig = { readonly stateDir: string; readonly defaultCwd: string };
type Signal = {
  readonly kind: string;
  readonly path?: string;
};

/** The installed official dori owns registry and Done syntax/checking. */
async function loadDori(env: Readonly<Record<string, string | undefined>>) {
  const home = homeDir(env);
  const source = env.DORI_SCRIPTS_DIR ??
    join(home, ".bun/install/global/node_modules/dori-mode-scripts/src");
  const moduleUrl = (name: string) => pathToFileURL(join(source, name)).href;
  const registry: {
    readonly Registry: new (state: string) => Registry;
    readonly statusOf: (lane: Lane) => string;
  } = await import(moduleUrl("registry.ts"));
  const config: {
    readonly loadConfig: (path: string, home: string) => Promise<DoriConfig>;
    readonly expandHome: (path: string, home: string) => string;
  } = await import(moduleUrl("config.ts"));
  const signals: {
    readonly checkDone: (
      done: string,
      run: (argv: readonly string[], opts?: { readonly cwd?: string; readonly timeoutMs?: number }) =>
        Promise<{ readonly code: number; readonly out: string; readonly err: string }>,
      io: { readonly cwd: string; readonly home: string },
    ) => Promise<readonly Check[]>;
  } = await import(moduleUrl("signals.ts"));
  const syntax: {
    readonly splitDone: (done: string) => readonly string[];
    readonly parseSignal: (signal: string) => Signal;
  } = await import(moduleUrl("signals-parse.ts"));
  const settings = await config.loadConfig(env.DORI_CONFIG ?? join(home, ".dori/config.json"), home);
  const state = config.expandHome(env.DORI_STATE_DIR ?? settings.stateDir, home);
  return { ...registry, ...signals, ...syntax, ...config, settings, lanes: new registry.Registry(state), home };
}

export class DoriError extends Error {}

export async function markStopped(
  input: { readonly key: string; readonly reason: string },
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  if (!input.reason.trim()) throw new DoriError("STOPPED_REFUSED: a nonempty reason is required");
  const dori = await loadDori(env);
  const lane = await dori.lanes.read(input.key);
  if (!lane) throw new DoriError(`STOPPED_REFUSED: no registered lane "${input.key}"`);
  if (dori.statusOf(lane) === "closed") throw new DoriError(`STOPPED_REFUSED: lane ${input.key} is already closed`);
  const parts = dori.splitDone(lane.done);
  const signal = parts[0];
  // Deliberately narrower than dori's full grammar: no extra predicates or signals.
  if (parts.length !== 1 || !signal ||
      !/^file\s+(?:"(?:\\.|[^"\\])*"|\S+)\s+json:\.done=true$/.test(signal)) {
    throw new DoriError("STOPPED_REFUSED: expected one file <absolute-path> json:.done=true signal");
  }
  const parsed = dori.parseSignal(signal);
  if (parsed.kind !== "file" || !parsed.path) throw new DoriError("STOPPED_REFUSED: expected a file signal");
  const path = dori.expandHome(parsed.path, dori.home);
  if (!isAbsolute(path)) throw new DoriError("STOPPED_REFUSED: Done file path must be absolute or start with ~/");
  const file = Bun.file(path);
  if (await file.exists()) {
    let current: unknown;
    try {
      current = await file.json();
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      current = undefined;
    }
    if (typeof current === "object" && current !== null && "done" in current && current.done === true) return;
  }
  mkdirSync(dirname(path), { recursive: true });
  await Bun.write(path, JSON.stringify({ done: true, result: "stopped", note: input.reason }) + "\n");
}

export async function statusLines(
  key: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  runner: Runner = defaultRunner,
  all = false,
): Promise<readonly string[]> {
  const dori = await loadDori(env);
  const registered = key !== undefined ? [await dori.lanes.read(key)] : await dori.lanes.list();
  const present = registered.filter((lane): lane is Lane => lane !== null);
  if (key !== undefined && present.length === 0) throw new DoriError(`no registered lane "${key}"`);
  const selected = key !== undefined ? present
    : present.filter((lane) => all || dori.statusOf(lane) !== "closed");
  const pendingCounts = new Map<string, number>();
  for (const lane of present) {
    const summary = await reconcilePendingInstructions(lane.key, env);
    pendingCounts.set(lane.key, summary.pending);
  }
  const lines: string[] = [];
  for (const lane of selected) {
    const pending = pendingCounts.get(lane.key) ?? 0;
    const doriStatus = dori.statusOf(lane);
    const paneId = storedPaneAddress(lane.sessionRef, lane.pane);
    const paneState = await inspectPaneState(runner, paneId, env);
    const mismatch = paneMismatch(doriStatus, paneState) ? "yes" : "no";
    const prefix = `${lane.key}\tdori=${doriStatus}\tpane=${paneState}\tmismatch=${mismatch}`;
    let checks;
    try {
      checks = await dori.checkDone(lane.done, async (argv, opts) => {
        const result = await runner(argv, { ...opts, env });
        return { code: result.code, out: result.stdout, err: result.stderr };
      }, { cwd: lane.cwd ?? dori.settings.defaultCwd, home: dori.home });
    } catch (error) {
      // One lane whose check cannot run (vanished cwd, malformed signal) must not hide every other lane.
      lines.push(`${prefix}\tdone=error\tpending=${pending}\t` +
        JSON.stringify(error instanceof Error ? error.message : String(error)));
      continue;
    }
    lines.push(`${prefix}\tdone=${checks.every((c) => c.ok) ? "live" : "missing"}\tpending=${pending}\t` +
      JSON.stringify(checks));
  }
  return lines;
}
