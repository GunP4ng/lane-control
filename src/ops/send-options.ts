import type { HarnessName, Runner } from "../types.ts";

export interface SendCheckOptions {
  readonly mode: "check";
  readonly harness: HarnessName;
  readonly sessionPath: string;
  readonly marker: string;
  readonly screenFile: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
}

export interface SendStopOptions {
  readonly mode: "stop";
  readonly pane: string;
  readonly pollIntervalMs?: number;
  readonly maxAttempts?: number;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SendCommandOptions {
  readonly mode: "command";
  readonly pane: string;
  readonly command: string;
  readonly harness?: HarnessName;
  readonly timeoutSec?: number;
  readonly pollIntervalMs?: number;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface SendLiveOptions {
  readonly mode: "send" | "verify";
  readonly pane: string;
  readonly harness?: HarnessName;
  readonly marker?: string;
  readonly instructionFile?: string;
  readonly text?: string;
  readonly timeoutSec?: number;
  readonly answer?: boolean;
  readonly waitDeliverySec?: number;
  readonly workflow?: "mass-ulw";
  readonly workflowTimeoutSec?: number;
  readonly pollIntervalMs?: number;
  readonly enterRetryDelayMs?: number;
  readonly sendGateCmd?: string;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type SendOptions = SendCheckOptions | SendStopOptions | SendLiveOptions | SendCommandOptions;
