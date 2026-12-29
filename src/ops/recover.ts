import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "../config.ts";
import { defaultRunner } from "../exec.ts";
import { paneRun } from "../runtime.ts";
import type { Runner } from "../types.ts";
import { recoverLane, type LaneRecoveryOutcome } from "./recover-lane.ts";
import { notifyLead, readLeadPane, reportToDori } from "./recover-report.ts";
import { createOmpSessionDiscovery, prepareLane, readLaneRecords } from "./recover-session.ts";
import {
  acquireRecoveryLock,
  bootFailureCount,
  clearBootFailure,
  ensureRecoverStateDir,
  recordBootFailure,
  recoveryDonePath,
  recoveryLogPath,
  resolveRecoverBootId,
  resolveRecoverStateDir,
  writeRecoveryDone,
} from "./recover-store.ts";

const MAX_FAILURES_PER_BOOT = 3;

export interface RecoverOptions {
  readonly stateDir?: string;
  readonly bootId?: string;
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly serverWaitAttempts?: number;
  readonly sendTimeoutSec?: number;
  readonly maxFailuresPerBoot?: number;
  readonly runner?: Runner;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly out?: (line: string) => void;
  readonly err?: (line: string) => void;
  readonly sleep?: (ms: number) => Promise<void>;
}

async function waitForHerdrServer(
  runner: Runner,
  env: Readonly<Record<string, string | undefined>>,
  sleep: (ms: number) => Promise<void>,
  attempts: number,
): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const res = await runner(["herdr", "status", "server"], { env, timeoutMs: 15_000 });
    if (res.code === 0 && res.stdout.split(/\r?\n/).some((line) => line.startsWith("status: running"))) {
      return true;
    }
    if (attempt < attempts - 1) await sleep(1000);
  }
  return false;
}

export async function runRecover(opts: RecoverOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const out = opts.out ?? ((line: string) => console.log(line));
  const err = opts.err ?? ((line: string) => console.error(line));
  const runner = opts.runner ?? defaultRunner;
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleep(ms));

  let bootId: string;
  let stateDir: string;
  try {
    bootId = resolveRecoverBootId(opts.bootId);
    stateDir = resolveRecoverStateDir(opts.stateDir, env);
    ensureRecoverStateDir(stateDir);
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    return 2;
  }

  const lockPath = join(stateDir, `recovery-${bootId}.lock`);
  const release = acquireRecoveryLock(lockPath);
  if (!release) {
    out("RECOVERY_IN_PROGRESS");
    return 0;
  }

  try {
    const donePath = recoveryDonePath(stateDir, bootId);
    if (existsSync(donePath)) {
      out(`ALREADY_RECOVERED ${bootId}`);
      return 0;
    }

    const logPath = recoveryLogPath(stateDir);
    const emit = (line: string) => {
      appendFileSync(logPath, `${line}\n`, { encoding: "utf8", mode: 0o600 });
      out(line);
    };
    emit(`BEGIN boot=${bootId} log=${logPath}`);

    const gatedEnv: Record<string, string | undefined> = { ...env, HERDR_GATED: "1" };
    let herdrReady: boolean | undefined;
    const ompSessions = createOmpSessionDiscovery(gatedEnv);

    const leadPane = readLeadPane(env);
    const doriCli = join(
      homeDir(env),
      ".dori",
      "src",
      "skills",
      "dori-mode",
      "scripts",
      "src",
      "cli.ts",
    );
    const maxFailures = opts.maxFailuresPerBoot ?? MAX_FAILURES_PER_BOOT;
    const pollIntervalMs = opts.pollIntervalMs ?? 1000;
    const maxPolls = opts.maxPolls ?? 90;
    const sendTimeoutSec = opts.sendTimeoutSec ?? 30;
    let failures = 0;

    for (const record of readLaneRecords(stateDir)) {
      const { key } = record;
      if (record.status !== "working") {
        emit(`SKIP key=${key} status=${record.status}`);
        continue;
      }
      if (record.runtime !== "herdr" && record.runtime !== "hc") {
        emit(`SKIP key=${key} runtime=${record.runtime}`);
        continue;
      }
      if (record.runtime === "herdr") {
        herdrReady ??= await waitForHerdrServer(
          runner, gatedEnv, sleep, opts.serverWaitAttempts ?? 60,
        );
        if (!herdrReady) {
          emit(`SERVER_NOT_READY runtime=herdr key=${key}`);
          failures++;
          continue;
        }
      }
      const previousFailures = bootFailureCount(stateDir, bootId, key);
      if (previousFailures >= maxFailures) {
        emit(`SKIP key=${key} failures=${previousFailures}/${maxFailures} reason=failure-limit`);
        failures++;
        continue;
      }

      let prepared;
      try {
        prepared = await prepareLane(record, { runner, env: gatedEnv, ompSessions });
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        prepared = { kind: "failed", line: `FAILED key=${key} terminal-not-ready`, reason: "terminal-not-ready" } as const;
      }
      if (prepared.kind === "skip") {
        emit(prepared.line);
        continue;
      }
      if (prepared.kind === "failed") {
        emit(prepared.line);
        const count = recordBootFailure(stateDir, bootId, key, prepared.reason);
        if (count >= maxFailures) {
          emit(`RETRY_LIMIT key=${key} boot=${bootId} failures=${count}/${maxFailures}`);
        }
        failures++;
        continue;
      }

      emit(`START key=${key} pane=${prepared.paneId} session=${prepared.session}`);
      let outcome: LaneRecoveryOutcome | undefined;
      try {
        await paneRun(runner, prepared.paneId, prepared.startCommand, gatedEnv);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        outcome = { ok: false, reason: "start_failed", status: "unknown" };
      }
      if (!outcome) {
        try {
          outcome = await recoverLane({
            key,
            paneId: prepared.paneId,
            goalFile: prepared.goalFile,
            harness: prepared.harness,
            runner,
            env: gatedEnv,
            sleep,
            pollIntervalMs,
            maxPolls,
            sendTimeoutSec,
            emit,
          });
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          outcome = { ok: false, reason: "recovery_error", status: "unknown" };
        }
      }

      let result: string;
      let failureCount: number | undefined;
      if (outcome.ok) {
        clearBootFailure(stateDir, bootId, key);
        result = `AGENT_RESUMED key=${key} pane=${prepared.paneId} session=${prepared.session} status=working goal=${outcome.goal} workload=unverified log=${logPath}`;
      } else {
        failures++;
        failureCount = recordBootFailure(stateDir, bootId, key, outcome.reason);
        result = `FAILED reason=${outcome.reason} key=${key} pane=${prepared.paneId} session=${prepared.session} status=${outcome.status} log=${logPath}`;
      }

      emit(result);
      if (failureCount !== undefined && failureCount >= maxFailures) {
        emit(`RETRY_LIMIT key=${key} boot=${bootId} failures=${failureCount}/${maxFailures}`);
      }
      const kind: "milestone" | "blocker" = outcome.ok ? "milestone" : "blocker";
      const report = await reportToDori({
        runner,
        doriCli,
        stateDir,
        env: gatedEnv,
        key,
        kind,
        text: result,
      });
      if (report === null) {
        emit(`REPORT_FAILED key=${key}`);
        failures++;
      } else {
        if (report) emit(report);
        await notifyLead({ runner, leadPane, env: gatedEnv, reportText: report, emit });
      }
    }

    emit(`END failures=${failures} log=${logPath}`);
    if (failures === 0) {
      writeRecoveryDone(donePath, logPath);
      return 0;
    }
    return 1;
  } finally {
    release();
  }
}

export async function runRecoverCli(args: readonly string[]): Promise<number> {
  let stateDir: string | undefined;
  let bootId: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined) break;
    if (arg === "--state-dir" || arg === "--boot-id") {
      const value = args[index + 1];
      if (value === undefined) {
        console.error(`missing value for ${arg}`);
        return 2;
      }
      if (arg === "--state-dir") stateDir = value;
      else bootId = value;
      index++;
    } else if (arg.startsWith("--")) {
      console.error(`unknown option: ${arg}`);
      return 2;
    } else {
      console.error(`recover takes no positional arguments: ${arg}`);
      return 2;
    }
  }
  return await runRecover({ stateDir, bootId });
}
