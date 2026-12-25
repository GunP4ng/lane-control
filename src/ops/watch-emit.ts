import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "../config.ts";
import type { Runner } from "../types.ts";
import { reconcilePendingInstructions } from "./pending-instructions.ts";
import { doriStateDir, pendingInstructionsPath } from "./pending-store.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** A receiver's position in one lane journal: complete lines consumed and the sha256 of exactly those bytes. */
export type WatchCursor = { readonly line: number; readonly digest: string };

export type WatchInit = {
  readonly initialized: boolean;
  readonly cursors: Readonly<Record<string, WatchCursor>>;
  /** Source-side directory of the old collector's cursors, taken over only on the first start. */
  readonly adopt?: string;
};

export type BlockedItem = { readonly lane: string; readonly terminal: string; readonly kind: string; readonly msg: string };

export type WatchMessage =
  | { readonly t: "base"; readonly lane: string; readonly line: number; readonly digest: string }
  | { readonly t: "reset"; readonly lane: string }
  | {
    readonly t: "record"; readonly lane: string; readonly line: number; readonly digest: string;
    readonly kind?: string; readonly text?: string; readonly activity: boolean;
  }
  | { readonly t: "blocked"; readonly items: readonly BlockedItem[] }
  | { readonly t: "error"; readonly scope: string; readonly msg: string }
  | { readonly t: "tick" };

export const EMPTY_DIGEST = createHash("sha256").digest("hex");

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseCursor(value: unknown): WatchCursor | null {
  // A bare line number is the oldest collector format; it carries no digest, so it cannot detect a rewrite.
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return { line: value, digest: "" };
  if (isRecord(value) && typeof value.line === "number" && Number.isInteger(value.line) && value.line >= 0 &&
    typeof value.digest === "string") return { line: value.line, digest: value.digest };
  return null;
}

export function parseInit(raw: string): WatchInit {
  const value: unknown = JSON.parse(raw);
  if (!isRecord(value) || typeof value.initialized !== "boolean" || !isRecord(value.cursors)) {
    throw new Error("watch --emit: first stdin line must be {initialized, cursors}");
  }
  const cursors: Record<string, WatchCursor> = {};
  for (const [lane, entry] of Object.entries(value.cursors)) {
    const cursor = parseCursor(entry);
    if (!cursor) throw new Error(`watch --emit: invalid cursor for ${lane}`);
    cursors[lane] = cursor;
  }
  if (value.adopt !== undefined && typeof value.adopt !== "string") throw new Error("watch --emit: adopt must be a path");
  return { initialized: value.initialized, cursors, ...(value.adopt !== undefined ? { adopt: value.adopt } : {}) };
}

function laneDirs(env: Env): string[] {
  const dir = join(doriStateDir(env), "lanes");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function journalPath(env: Env, lane: string): string {
  return join(doriStateDir(env), "lanes", lane, "reports.jsonl");
}

/** Complete JSONL lines only: a writer may still be appending the last one. */
function completeLines(path: string): Buffer[] {
  const data = readFileSync(path);
  const lines: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < data.length; i++) {
    if (data[i] !== 0x0a) continue;
    lines.push(data.subarray(start, i + 1));
    start = i + 1;
  }
  return lines;
}

function prefixDigest(lines: readonly Buffer[], count: number): string {
  const hash = createHash("sha256");
  for (const line of lines.slice(0, count)) hash.update(line);
  return hash.digest("hex");
}

function hcLanes(env: Env): Map<string, string> {
  const dir = join(doriStateDir(env), "lanes");
  const lanes = new Map<string, string>();
  if (!existsSync(dir)) return lanes;
  for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".json")).sort()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) continue;
      throw error;
    }
    if (!isRecord(parsed) || typeof parsed.closedAt === "string" || parsed.status === "closed") continue;
    const ref = isRecord(parsed.sessionRef) ? parsed.sessionRef : undefined;
    if (ref?.runtime !== "hc" || typeof ref.id !== "string") continue;
    lanes.set(ref.id.replace(/^hc:/, ""), typeof parsed.key === "string" ? parsed.key : name.slice(0, -".json".length));
  }
  return lanes;
}

export interface EmitterOptions {
  readonly env: Env;
  readonly runner: Runner;
  readonly write: (msg: WatchMessage) => void;
  readonly lateAfterMs: number;
  readonly now?: () => number;
}

/**
 * The stateless reader. Positions live only in memory for this connection and start from what the receiver says it
 * has; nothing here is persisted, so a reader left behind by a dropped connection can never consume a line.
 */
export class WatchEmitter {
  private readonly positions = new Map<string, WatchCursor>();

  private constructor(private readonly opts: EmitterOptions) {}

  static async start(opts: EmitterOptions, init: WatchInit): Promise<WatchEmitter> {
    const emitter = new WatchEmitter(opts);
    for (const [lane, cursor] of Object.entries(init.cursors)) emitter.positions.set(lane, cursor);
    if (!init.initialized) await emitter.baseline(init);
    return emitter;
  }

  // First start: settle deliveries that already happened, then begin at the end (or at the adopted old cursor) so
  // neither history nor a burst of old delivery notices is replayed.
  private async baseline(init: WatchInit): Promise<void> {
    const env = this.opts.env;
    for (const lane of laneDirs(env)) {
      try {
        if (existsSync(pendingInstructionsPath(lane, env))) await reconcilePendingInstructions(lane, env);
        if (this.positions.has(lane) || !existsSync(journalPath(env, lane))) continue;
        const lines = completeLines(journalPath(env, lane));
        const adopted = init.adopt ? this.adopted(init.adopt, lane, lines) : null;
        const line = adopted ?? lines.length;
        const cursor = { line, digest: prefixDigest(lines, line) };
        this.positions.set(lane, cursor);
        this.opts.write({ t: "base", lane, ...cursor });
      } catch (error) {
        this.opts.write({ t: "error", scope: lane, msg: message(error) });
      }
    }
  }

  private adopted(dir: string, lane: string, lines: readonly Buffer[]): number | null {
    const base = dir === "~" ? homeDir(this.opts.env) : dir.startsWith("~/") ? join(homeDir(this.opts.env), dir.slice(2)) : dir;
    const path = join(base, lane);
    if (!existsSync(path)) return null;
    let cursor: WatchCursor | null;
    try {
      cursor = parseCursor(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      cursor = null;
    }
    if (!cursor || cursor.line > lines.length) return null;
    if (cursor.digest && prefixDigest(lines, cursor.line) !== cursor.digest) return null;
    return cursor.line;
  }

  async tick(): Promise<void> {
    const env = this.opts.env;
    for (const lane of laneDirs(env)) {
      try {
        if (existsSync(pendingInstructionsPath(lane, env))) {
          await reconcilePendingInstructions(lane, env, {
            lateAfterMs: this.opts.lateAfterMs, ...(this.opts.now ? { now: this.opts.now() } : {}),
          });
        }
        if (existsSync(journalPath(env, lane))) this.drain(lane);
      } catch (error) {
        this.opts.write({ t: "error", scope: lane, msg: message(error) });
      }
    }
    try {
      this.opts.write({ t: "blocked", items: await this.blocked() });
    } catch (error) {
      this.opts.write({ t: "error", scope: "hc", msg: message(error) });
    }
    this.opts.write({ t: "tick" });
  }

  private drain(lane: string): void {
    const lines = completeLines(journalPath(this.opts.env, lane));
    let cursor = this.positions.get(lane) ?? { line: 0, digest: EMPTY_DIGEST };
    if (cursor.line > lines.length || (cursor.digest && prefixDigest(lines, cursor.line) !== cursor.digest)) {
      // A shortened or rewritten journal is a new journal: replay it from its first line.
      this.opts.write({ t: "reset", lane });
      cursor = { line: 0, digest: EMPTY_DIGEST };
    }
    const hash = createHash("sha256");
    for (const line of lines.slice(0, cursor.line)) hash.update(line);
    for (let index = cursor.line; index < lines.length; index++) {
      const raw = lines[index]!;
      let record: unknown;
      try {
        record = JSON.parse(raw.toString("utf8"));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        record = undefined;
      }
      if (!isRecord(record)) {
        this.positions.set(lane, cursor);
        throw new Error(`invalid report at reports.jsonl:${index + 1}; waiting for it to be fixed`);
      }
      hash.update(raw);
      cursor = { line: index + 1, digest: hash.copy().digest("hex") };
      const kind = typeof record.kind === "string" ? record.kind : undefined;
      const text = typeof record.text === "string" ? record.text : undefined;
      this.opts.write({
        t: "record", lane, ...cursor, activity: record.type === "activity",
        ...(kind !== undefined ? { kind } : {}), ...(text !== undefined ? { text } : {}),
      });
    }
    this.positions.set(lane, cursor);
  }

  private async blocked(): Promise<BlockedItem[]> {
    const lanes = hcLanes(this.opts.env);
    if (lanes.size === 0) return [];
    const listed = await this.opts.runner(["hc", "--json", "ls"], { env: this.opts.env, timeoutMs: 15_000 });
    if (listed.code !== 0) throw new Error(`hc ls failed: ${(listed.stderr || listed.stdout).trim()}`);
    const parsed: unknown = JSON.parse(listed.stdout);
    const rows = isRecord(parsed) && Array.isArray(parsed.terminals) ? parsed.terminals : [];
    const items: BlockedItem[] = [];
    for (const row of rows) {
      if (!isRecord(row) || typeof row.address !== "string") continue;
      const lane = lanes.get(row.address);
      const word = isRecord(row.status) ? row.status.state : row.status;
      if (!lane || word !== "blocked") continue;
      // The list row carries only the word; the dialog's kind and text come from the terminal itself.
      const got = await this.opts.runner(["hc", "--json", "get", row.address], { env: this.opts.env, timeoutMs: 15_000 });
      if (got.code !== 0) throw new Error(`hc get ${row.address} failed: ${(got.stderr || got.stdout).trim()}`);
      const terminal: unknown = JSON.parse(got.stdout);
      const status = isRecord(terminal) && isRecord(terminal.status) ? terminal.status : {};
      if (status.state !== "blocked") continue;
      const kind = typeof status.kind === "string" ? status.kind : "blocked";
      const msg = typeof status.msg === "string" ? status.msg : typeof status.title === "string" ? status.title : "";
      items.push({ lane, terminal: row.address, kind, msg });
    }
    return items;
  }
}
