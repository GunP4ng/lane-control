import type { SessionReader } from "./adapters/session-records.ts";
export type HarnessName = "omo" | "agy" | "codex" | "omp";

export interface ParsedModel {
  readonly harness: HarnessName;
  readonly model: string;
  readonly effort?: string;
  readonly raw: string;
}

export class ModelSpecError extends Error {
  readonly exitCode = 2;
  constructor(message: string) {
    super(message);
    this.name = "ModelSpecError";
  }
}

export interface ExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
}

export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type Runner = (argv: readonly string[], opts?: ExecOptions) => Promise<ExecResult>;

export interface PaneInfo {
  readonly paneId: string;
  readonly cwd?: string;
  readonly agent?: string | null;
  readonly agentStatus?: string | null;
  readonly agentSessionId?: string | null;
}

export interface LaunchBuildContext {
  readonly key: string;
  readonly title: string;
  readonly briefPath: string;
  readonly doneSignal: string;
  readonly thread: string;
  readonly cwd: string;
  readonly spec: ParsedModel;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface LaunchPlan {
  readonly mode: "dori-launch" | "herdr-adopt";
  readonly doriModel?: string;
  readonly argv?: readonly string[];
  readonly prependPath?: readonly string[];
  readonly startupHint?: string;
}

export interface ReadyContext {
  readonly sinceMs: number;
  readonly initialPrompt: string;
  readonly key: string;
  readonly paneId: string;
  readonly cwd: string;
  readonly spec: ParsedModel;
  readonly waitSeconds: number;
  readonly autoApproveTrust: boolean;
  readonly pollIntervalMs?: number;
  readonly runner: Runner;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface ReadyResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly message: string;
  readonly approvedTrust?: boolean;
}

export interface DeliveryContext {
  readonly pane?: PaneInfo;
  readonly sessionPath?: string;
  readonly marker: string;
  readonly screenText: string;
  readonly sinceMs: number;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface DeliveryResult {
  readonly ok: boolean;
  readonly logPath: string | null;
  readonly typed: string | null;
  readonly reason: string | null;
  /** Harness key that submits a queued message during an active turn. */
  readonly deliveryKey?: string;
  /** Accepted by the harness queue; never resend the instruction. */
  readonly queued?: boolean;
}

export interface HarnessAdapter {
  readonly name: HarnessName;
  readonly launchMode: "dori-launch" | "herdr-adopt";
  readonly herdrAgents: readonly string[];

  /** Latest transcript mtime for this cwd, including child sessions; null means no evidence available. */
  sessionProgressMs?(cwd: string, env: Readonly<Record<string, string | undefined>>): number | null;

  parseModel(spec: string): ParsedModel | null;

  /** 1. Launch command / plan */
  buildLaunch(ctx: LaunchBuildContext): Promise<LaunchPlan>;

  /** Read transcript evidence using the adapter's existing session location. */
  sessionReader?(pane: PaneInfo, env: Readonly<Record<string, string | undefined>>, sinceMs?: number): SessionReader;

  /** 2. Initial instruction and actual response; screen only for pre-log errors and trust. */
  waitReady(ctx: ReadyContext): Promise<ReadyResult>;

  /** 3. Instruction delivery verification (session log + screen state) */
  verifyDelivery(ctx: DeliveryContext): Promise<DeliveryResult>;
}
