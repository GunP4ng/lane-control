import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { homeDir } from "../config.ts";
import { checkRemoteHealth, defaultRunner, isRemoteHost, shellQuote } from "../exec.ts";
import { resolveHostEnvironment, validateRemoteDestination } from "../hosts.ts";
import type { Runner } from "../types.ts";
import {
  EMPTY_DIGEST, parseCursor, parseInit, WatchEmitter, type WatchCursor, type WatchInit, type WatchMessage,
} from "./watch-emit.ts";

type Env = Readonly<Record<string, string | undefined>>;

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const TEXT_LIMIT = 280;

type WatchState = {
  initialized: boolean;
  cursors: Record<string, WatchCursor>;
  questions: string[];
  stalls: Record<string, string>;
};

export interface WatchOptions {
  readonly sources: readonly string[];
  readonly stateDir: string;
  readonly adopt?: string;
  readonly intervalSec: number;
  readonly lateAfterSec: number;
  readonly stallAfterSec: number;
  readonly env: Env;
  readonly runner?: Runner;
  /** Must throw when the line could not be written: the cursor moves only after it returns. */
  readonly out: (line: string) => void;
  readonly err?: (line: string) => void;
  readonly reconnectDelayMs?: number;
  readonly signal?: AbortSignal;
}

export function defaultWatchStateDir(env: Env): string {
  return join(env.XDG_STATE_HOME || join(homeDir(env), ".local", "state"), "lane-control", "watch");
}

function oneLine(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(" ");
}

function loadState(path: string): WatchState {
  if (!existsSync(path)) return { initialized: false, cursors: {}, questions: [], stalls: {} };
  const value: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (typeof value !== "object" || value === null || !("cursors" in value) || typeof value.cursors !== "object" ||
    value.cursors === null || !("initialized" in value) || typeof value.initialized !== "boolean") {
    throw new Error(`invalid watch state: ${path}`);
  }
  const cursors: Record<string, WatchCursor> = {};
  for (const [lane, entry] of Object.entries(value.cursors)) {
    const cursor = parseCursor(entry);
    if (!cursor) throw new Error(`invalid watch cursor for ${lane}: ${path}`);
    cursors[lane] = cursor;
  }
  const questions = "questions" in value && Array.isArray(value.questions)
    ? value.questions.filter((entry): entry is string => typeof entry === "string") : [];
  const stalls: Record<string, string> = {};
  if ("stalls" in value && value.stalls !== undefined) {
    if (typeof value.stalls !== "object" || value.stalls === null || Array.isArray(value.stalls)) {
      throw new Error(`invalid watch stalls: ${path}`);
    }
    for (const [lane, key] of Object.entries(value.stalls)) {
      if (typeof key !== "string") throw new Error(`invalid watch stall for ${lane}: ${path}`);
      stalls[lane] = key;
    }
  }
  return { initialized: value.initialized, cursors, questions, stalls };
}

function saveState(path: string, state: WatchState): void {
  const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

export function reportLine(lane: string, msg: Extract<WatchMessage, { t: "record" }>): string | null {
  if (msg.kind === undefined || msg.text === undefined) return null;
  const prefix = msg.kind.startsWith("instruction_") ? "DINSTR" : "DREPORT";
  return `${prefix} ${lane} ${oneLine(msg.kind)} ${oneLine(msg.text).slice(0, TEXT_LIMIT)}`;
}

type SourceCommand = { readonly argv: readonly string[]; readonly env: Env; readonly preamble: string };

async function sourceCommand(source: string, opts: WatchOptions, runner: Runner): Promise<SourceCommand> {
  const emitArgs = [
    "watch", "--emit", "--interval", String(opts.intervalSec), "--late-after", String(opts.lateAfterSec),
    "--stall-after", String(opts.stallAfterSec),
  ];
  const env = resolveHostEnvironment({ ...opts.env, LANE_HOST: source });
  if (!isRemoteHost(env)) return { argv: [process.execPath, CLI, ...emitArgs], env: { ...env, LANE_HOST: "local" }, preamble: "" };
  if (!await checkRemoteHealth(runner, { ...env, WSL_HEALTH_HOST: env.LANE_SSH_HOST, WSL_HEALTH_DISTRO: env.LANE_WSL_DISTRO ?? "Ubuntu-24.04" })) {
    throw new Error("remote WSL unhealthy");
  }
  const sshHost = env.LANE_SSH_HOST;
  if (!sshHost) throw new Error("LANE_SSH_HOST is not set (user@host of the remote WSL machine)");
  const distro = env.LANE_WSL_DISTRO || "Ubuntu-24.04";
  validateRemoteDestination(sshHost, distro);
  const args = emitArgs.map(shellQuote).join(" ");
  // bash -s reads its script one byte at a time, so the line after it stays on stdin for the emitter.
  const preamble = [
    ...(env.LANE_REMOTE_BIN ? [`export LANE_REMOTE_BIN=${shellQuote(env.LANE_REMOTE_BIN)}`] : []),
    'export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH" LANE_IN_REMOTE=1 LANE_HOST=local',
    `if [ -n "\${LANE_REMOTE_BIN:-}" ]; then exec "$LANE_REMOTE_BIN" ${args}; ` +
      `elif command -v lane-control >/dev/null 2>&1; then exec lane-control ${args}; ` +
      `else exec bun ${shellQuote(CLI)} ${args}; fi`,
  ].join("\n") + "\n";
  return { argv: ["ssh", "-o", "ConnectTimeout=10", sshHost, `wsl --cd ~ -d ${distro} -- bash -s`], env, preamble };
}

class ProtocolGap extends Error {}

/**
 * One source: the receiver owns every position. A line counts as received only once this process wrote it, so a
 * reader left over from a dropped connection may print into nowhere but can never advance what is consumed.
 */
async function watchSource(source: string, opts: WatchOptions): Promise<void> {
  const runner = opts.runner ?? defaultRunner;
  const err = opts.err ?? ((line: string) => console.error(line));
  mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
  chmodSync(opts.stateDir, 0o700);
  const path = join(opts.stateDir, `${source}.json`);
  const state = loadState(path);
  const tickTimeoutMs = Math.max(60_000, opts.intervalSec * 3_000 + 30_000);
  const reconnectDelayMs = opts.reconnectDelayMs ?? Math.min(5_000, opts.intervalSec * 2_000);
  let lastNotice: string | undefined;
  const notice = (text: string) => {
    if (text === lastNotice) return;
    lastNotice = text;
    opts.out(`DWATCH ${source} ${oneLine(text).slice(0, TEXT_LIMIT)}`);
  };
  const errors = new Map<string, string>();
  let tickErrors = new Set<string>();

  const handle = (msg: WatchMessage): void => {
    switch (msg.t) {
      case "base":
        if (!state.cursors[msg.lane]) {
          state.cursors[msg.lane] = { line: msg.line, digest: msg.digest };
          saveState(path, state);
        }
        return;
      case "reset":
        state.cursors[msg.lane] = { line: 0, digest: EMPTY_DIGEST };
        saveState(path, state);
        return;
      case "record": {
        const at = state.cursors[msg.lane]?.line ?? 0;
        if (msg.line <= at) return;
        if (msg.line !== at + 1) throw new ProtocolGap(`${msg.lane} jumped from line ${at} to ${msg.line}`);
        const line = reportLine(msg.lane, msg);
        if (line !== null) opts.out(line);
        state.cursors[msg.lane] = { line: msg.line, digest: msg.digest };
        saveState(path, state);
        return;
      }
      case "blocked": {
        const current = msg.items.map((item) => [item.lane, item.terminal, item.kind, oneLine(item.msg)].join("\u0000"));
        for (const [index, key] of current.entries()) {
          if (state.questions.includes(key)) continue;
          const item = msg.items[index]!;
          opts.out(`DQUESTION ${item.lane} ${oneLine(item.kind)} ${oneLine(item.msg).slice(0, TEXT_LIMIT)}`);
          state.questions.push(key);
          saveState(path, state);
        }
        // A dialog that closed and opens again later is a new question.
        const kept = state.questions.filter((key) => current.includes(key));
        if (kept.length !== state.questions.length) {
          state.questions = kept;
          saveState(path, state);
        }
        return;
      }
      case "stalled": {
        for (const item of msg.items) {
          if (state.stalls[item.lane] === item.key) continue;
          const detail = item.error !== undefined
            ? ` error: ${oneLine(item.error).slice(0, TEXT_LIMIT)}`.trimEnd()
            : item.line ? ` ${oneLine(item.line).slice(0, TEXT_LIMIT)}` : "";
          opts.out(`DSTALL ${item.lane} ${item.minutes}${detail}`);
          state.stalls[item.lane] = item.key;
          saveState(path, state);
        }
        return;
      }
      case "error":
        tickErrors.add(msg.scope);
        if (errors.get(msg.scope) === msg.msg) return;
        errors.set(msg.scope, msg.msg);
        opts.out(`DWATCH ${source} error ${msg.scope} ${oneLine(msg.msg).slice(0, TEXT_LIMIT)}`);
        return;
      case "tick":
        for (const scope of errors.keys()) if (!tickErrors.has(scope)) errors.delete(scope);
        tickErrors = new Set();
        lastNotice = undefined;
        if (!state.initialized) {
          state.initialized = true;
          saveState(path, state);
        }
        return;
    }
  };

  while (!opts.signal?.aborted) {
    let command: SourceCommand;
    try {
      command = await sourceCommand(source, opts, runner);
    } catch (error) {
      notice(`unavailable ${error instanceof Error ? error.message : String(error)}`);
      await pause(reconnectDelayMs, opts.signal);
      continue;
    }
    const init: WatchInit = {
      initialized: state.initialized, cursors: state.cursors, ...(opts.adopt ? { adopt: opts.adopt } : {}),
    };
    const child = Bun.spawn([...command.argv], {
      env: command.env as Record<string, string | undefined>, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    child.stdin.write(command.preamble + JSON.stringify(init) + "\n");
    await child.stdin.flush();
    const stop = () => child.kill();
    opts.signal?.addEventListener("abort", stop, { once: true });
    let lastSeen = Date.now();
    const watchdog = setInterval(() => {
      if (Date.now() - lastSeen > tickTimeoutMs) child.kill();
    }, Math.min(tickTimeoutMs, 5_000));
    const stderr = new Response(child.stderr).text();
    let reason: string | undefined;
    try {
      let buffered = "";
      const decoder = new TextDecoder();
      for await (const chunk of child.stdout) {
        buffered += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffered.indexOf("\n")) >= 0) {
          const raw = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          if (!raw.trim()) continue;
          let msg: WatchMessage;
          try {
            msg = JSON.parse(raw) as WatchMessage;
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            throw new ProtocolGap(`unreadable source output: ${raw.slice(0, 120)}`);
          }
          lastSeen = Date.now();
          handle(msg);
        }
      }
    } catch (error) {
      if (!(error instanceof ProtocolGap)) throw error;
      reason = error.message;
      child.kill();
    } finally {
      clearInterval(watchdog);
      opts.signal?.removeEventListener("abort", stop);
    }
    const code = await child.exited;
    if (opts.signal?.aborted) return;
    const tail = oneLine((await stderr).split("\n").slice(-3).join(" "));
    notice(`disconnected ${reason ?? `exit ${code}`}${tail ? `: ${tail}` : ""}`);
    if (tail) err(`watch ${source}: ${tail}`);
    await pause(reconnectDelayMs, opts.signal);
  }
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

export async function runWatch(opts: WatchOptions): Promise<void> {
  await Promise.all(opts.sources.map((source) => watchSource(source, opts)));
}

export async function runWatchEmit(args: {
  readonly intervalSec: number;
  readonly lateAfterSec: number;
  readonly stallAfterSec: number;
}): Promise<number> {
  const reader = Bun.stdin.stream().getReader();
  const decoder = new TextDecoder();
  let first = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return 0;
    first += decoder.decode(value, { stream: true });
    if (first.includes("\n")) break;
  }
  const init = parseInit(first.slice(0, first.indexOf("\n")));
  let closed = false;
  const eof = (async () => {
    while (!(await reader.read()).done) continue;
    closed = true;
  })();
  const write = (msg: WatchMessage) => {
    writeSync(1, `${JSON.stringify(msg)}\n`);
  };
  const emitter = await WatchEmitter.start({
    env: process.env,
    runner: defaultRunner,
    write,
    lateAfterMs: args.lateAfterSec * 1000,
    stallAfterMs: args.stallAfterSec * 1000,
  }, init);
  while (!closed) {
    await emitter.tick();
    await Promise.race([Bun.sleep(args.intervalSec * 1000), eof]);
  }
  return 0;
}

export async function runWatchCli(argv: readonly string[]): Promise<number> {
  const sources: string[] = [];
  let emit = false;
  let stateDir: string | undefined;
  let adopt: string | undefined;
  let intervalSec = 15;
  let lateAfterSec = 600;
  let stallAfterSec = 1800;
  const seconds = (flag: string, value: string | undefined): number => {
    const parsed = Number(value);
    if (value === undefined || !Number.isFinite(parsed) || parsed <= 0) throw new Error(`${flag} needs a positive number of seconds`);
    return parsed;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const value = argv[i + 1];
    if (arg === "--emit") emit = true;
    else if (arg === "--host") { if (!value) throw new Error("missing value for --host"); sources.push(value); i++; }
    else if (arg === "--state-dir") { if (!value) throw new Error("missing value for --state-dir"); stateDir = value; i++; }
    else if (arg === "--adopt-cursor") { if (!value) throw new Error("missing value for --adopt-cursor"); adopt = value; i++; }
    else if (arg === "--interval") { intervalSec = seconds(arg, value); i++; }
    else if (arg === "--late-after") { lateAfterSec = seconds(arg, value); i++; }
    else if (arg === "--stall-after") { stallAfterSec = seconds(arg, value); i++; }
    else throw new Error(`unknown watch option: ${arg}`);
  }
  if (emit) return runWatchEmit({ intervalSec, lateAfterSec, stallAfterSec });
  const controller = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.once(signal, () => controller.abort());
  await runWatch({
    sources: sources.length ? [...new Set(sources)] : ["local"],
    stateDir: stateDir ?? defaultWatchStateDir(process.env),
    ...(adopt ? { adopt } : {}),
    intervalSec,
    lateAfterSec,
    stallAfterSec,
    env: process.env,
    out: (line) => {
      writeSync(1, `${line}\n`);
    },
    signal: controller.signal,
  });
  return 0;
}
