import { detectAdapterForPane } from "../adapters/index.ts";
import { isHcPane, paneGet, paneRead, paneRun } from "../runtime.ts";
import type { Runner } from "../types.ts";
import {
  appendCommandReceipt, extractCommandFooter, footerFragment,
  type ParsedCommand, primaryFooterLine, verifyCommandFooter,
} from "./send-command.ts";
import type { SendCommandOptions } from "./send-options.ts";

export async function runCommandMode(
  opts: SendCommandOptions,
  command: ParsedCommand,
  paneId: string,
  runner: Runner,
  env: Readonly<Record<string, string | undefined>>,
  out: (line: string) => void,
  sleep: (ms: number) => Promise<void>,
): Promise<number> {
  const pane = await paneGet(runner, paneId, env);
  if (!pane) {
    out(`COMMAND_UNCONFIRMED ${paneId} ${opts.command} pane not found`);
    return 1;
  }
  const adapter = detectAdapterForPane(pane, opts.harness);
  const initialScreen = await paneRead(runner, paneId, env);
  const preCheck = await adapter.verifyDelivery({
    pane, marker: "__LANE_COMMAND_PRECHECK__", screenText: initialScreen,
    sinceMs: Date.now() + 60_000, env,
  });
  if (preCheck.typed || (isHcPane(paneId) && preCheck.typed === null)) {
    out(`COMMAND_UNCONFIRMED ${paneId} ${opts.command} input box ${preCheck.typed
      ? `already holds text: ${preCheck.typed.slice(0, 60)}` : "is not visible"}`);
    return 1;
  }
  const read = command.kind === "model" && adapter.sessionReader && pane.cwd
    ? adapter.sessionReader({ paneId: pane.paneId, cwd: pane.cwd }, env) : undefined;
  const snapshot = new Map((read?.() ?? []).map(session => [session.path, session]));
  const useRecords = snapshot.size > 0;
  try {
    await paneRun(runner, paneId, opts.command, env);
  } catch (e) {
    const receipt = `COMMAND_UNCONFIRMED ${paneId} ${opts.command} ${e instanceof Error ? e.message : String(e)}`;
    out(receipt);
    appendCommandReceipt(env, paneId, opts.command, receipt);
    return 1;
  }
  const rawTimeout = opts.timeoutSec ?? Number(env.LANE_SEND_TIMEOUT ?? 60);
  const timeoutSec = Number.isFinite(rawTimeout) ? Math.max(0, rawTimeout) : 60;
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  const deadlineMs = Date.now() + timeoutSec * 1000;
  let lastReason = useRecords ? "no new model change in the session record" : "footer did not show the command effect";
  let lastFooter = "";
  const requested = command.kind === "model"
    ? adapter.name === "codex" ? command.model : `${command.provider}/${command.model}` : undefined;
  const actualModels = new Set<string>();
  const providerErrors = new Set<string>();
  for (;;) {
    if (read && useRecords) {
      for (const session of read(snapshot)) {
        const boundary = snapshot.get(session.path)!.bytes;
        for (const event of session.events) {
          if (event.offset < boundary) continue;
          if (event.kind === "error") providerErrors.add(event.text ?? "provider error without a recorded message");
          if (event.kind === "model") actualModels.add(event.model ?? "unknown");
        }
      }
      if (requested && actualModels.has(requested)) {
        const receipt = `COMMAND_OK ${paneId} ${opts.command} model=${requested}`;
        out(receipt);
        appendCommandReceipt(env, paneId, opts.command, receipt);
        return 0;
      }
      lastReason = actualModels.size ? `requested=${requested} actual=${[...actualModels].join(",")}` : "no new model change in the session record";
      if (providerErrors.size) lastReason += `; ${[...providerErrors].join("; ")}`;
    } else {
      const screen = await paneRead(runner, paneId, env);
      lastFooter = extractCommandFooter(screen, adapter.name);
      const check = verifyCommandFooter(command, lastFooter);
      if (check.ok) {
        const receipt = `COMMAND_OK ${paneId} ${opts.command} ${check.fragment}`;
        out(receipt);
        appendCommandReceipt(env, paneId, opts.command, receipt);
        return 0;
      }
      lastReason = check.reason;
    }
    if (Date.now() >= deadlineMs) break;
    await sleep(pollIntervalMs);
  }
  const snippet = footerFragment(primaryFooterLine(lastFooter));
  const receipt = `COMMAND_UNCONFIRMED ${paneId} ${opts.command} ${lastReason}${snippet ? ` (footer: ${snippet})` : ""}`;
  out(receipt);
  appendCommandReceipt(env, paneId, opts.command, receipt);
  return 1;
}
