import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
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
  readonly claim?: unknown;
  readonly objection?: unknown;
  readonly history?: readonly { readonly at: string; readonly status: string; readonly note: string }[];
};
type Check = { readonly signal: string; readonly ok: boolean; readonly detail: string };
type Registry = {
  readonly read: (key: string) => Promise<Lane | null>;
  readonly list: () => Promise<readonly Lane[]>;
  readonly write: (lane: Lane) => Promise<void>;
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

export const CLOSED_SEND = "LANE_SEND_FAIL lane closed; launch a new lane (레인이 닫힘, 새로 띄울 것)";

export interface LaneSendTransaction {
  readonly rollback: () => Promise<void>;
  readonly isOpen: () => Promise<boolean>;
}

/** A send transaction uses the installed Registry writer; never writes lane JSON itself. */
export async function prepareLaneSend(
  key: string,
  env: Readonly<Record<string, string | undefined>>,
  runner: Runner,
  out: (line: string) => void,
): Promise<LaneSendTransaction> {
  const dori = await loadDori(env);
  const original = await dori.lanes.read(key);
  if (!original || dori.statusOf(original) === "closed") throw new DoriError(CLOSED_SEND);
  const moved: { path: string; archive: string }[] = [];
  let reopened: Lane | undefined;
  const rollback = async () => {
    // Never replace a newer Done file or resurrect a lane closed by an in-flight watch.
    let conflict = false;
    for (const { path, archive } of moved) {
      if (existsSync(path)) {
        conflict = true;
        out(`LANE_SEND_WARN newer Done preserved: ${path}; previous Done kept: ${archive}`);
      } else {
        renameSync(archive, path);
      }
    }
    if (reopened && !conflict) {
      const current = await dori.lanes.read(key);
      if (JSON.stringify(current) === JSON.stringify(reopened)) await dori.lanes.write(original);
    }
  };
  try {
    const paths = new Set<string>();
    for (const part of dori.splitDone(original.done)) {
      const parsed = dori.parseSignal(part);
      if (parsed.kind !== "file" || !parsed.path) continue;
      const checks = await dori.checkDone(part, async (argv, opts) => {
        const result = await runner(argv, { ...opts, env });
        return { code: result.code, out: result.stdout, err: result.stderr };
      }, { cwd: original.cwd ?? dori.settings.defaultCwd, home: dori.home });
      if (checks.every((check) => check.ok)) {
        paths.add(resolve(original.cwd ?? dori.settings.defaultCwd, dori.expandHome(parsed.path, dori.home)));
      }
    }
    // Re-read after asynchronous signal checks rather than overwriting a close or a newer claim.
    const current = await dori.lanes.read(key);
    if (!current || dori.statusOf(current) === "closed") throw new DoriError(CLOSED_SEND);
    if (JSON.stringify(current) !== JSON.stringify(original))
      throw new DoriError("LANE_SEND_FAIL lane changed while preparing send; inspect before retrying");
    for (const path of paths) {
      const archive = `${path}.previous-${randomUUID()}`;
      renameSync(path, archive);
      moved.push({ path, archive });
    }
    if (moved.length || ["done-claimed", "verified-done"].includes(dori.statusOf(original))) {
      const next: Lane = {
        ...original, status: "working", claim: undefined, objection: undefined,
        history: [...(original.history ?? []), {
          at: new Date().toISOString(), status: "working", note: "new instruction; previous completion invalidated",
        }],
      };
      await dori.lanes.write(next);
      reopened = next;
      const written = await dori.lanes.read(key);
      if (!written || dori.statusOf(written) === "closed") throw new DoriError(CLOSED_SEND);
      out(`LANE_REOPENED ${key} working; archived Done: ${moved.map(({ archive }) => archive).join(", ") || "none"}`);
    }
    return {
      rollback,
      isOpen: async () => {
        const lane = await dori.lanes.read(key);
        return lane !== null && dori.statusOf(lane) !== "closed";
      },
    };
  } catch (error) {
    await rollback();
    throw error;
  }
}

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
