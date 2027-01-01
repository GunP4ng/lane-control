import { paneRead, paneSendKeys } from "../runtime.ts";
import { evaluateTrustDialog, stripAnsi } from "../screen.ts";
import type { ReadyContext, ReadyResult } from "../types.ts";
import type { SessionReader } from "./session-records.ts";

/** Only pre-transcript failures need the screen; preserve the provider's actual sentence. Harness banners rotate "Tip:" lines that name these same failures. */
export function startupScreenError(raw: string): string | null {
  const lines = stripAnsi(raw).split(/\r?\n/);
  return lines.find(line => !/^\s*Tip:/.test(line) && /Setup step \d+ of \d+|exit setup|No models available|No model selected|Sign in with \/login|Sign in with ChatGPT|Please log in|codex login|Add an API key|No API key|Set [A-Z0-9_]+ to sign in|Daybreak support for model .+ could not be confirmed|(?:model|provider).*(?:not found|unknown|not supported|does not exist)|(?:unknown|invalid|unsupported) model|rate.limit|quota exceeded|usage limit/i.test(line))?.trim() ?? null;
}

export async function waitForStartup(ctx: ReadyContext, read: SessionReader): Promise<ReadyResult> {
  const sleep = ctx.sleep ?? ((ms: number) => Bun.sleep(ms));
  const deadline = Date.now() + ctx.waitSeconds * 1000;
  let approved = false;
  let trustRetries = 0;
  let reason = "initial user instruction and assistant response not recorded";
  for (;;) {
    const sessions = read();
    let receivedInstruction = false;
    for (const session of sessions) {
      let received = false;
      let model: string | undefined;
      let effort: string | undefined;
      let unsupported = false;
      for (const event of session.events) {
        if (event.kind === "model") { model = event.model; effort = undefined; unsupported = false; }
        if (event.kind === "effort") { effort = event.effort; unsupported = event.unsupportedEffort ?? false; }
        if (event.kind === "user" && event.at >= ctx.sinceMs && event.text?.includes(ctx.initialPrompt)) {
          received = true;
          receivedInstruction = true;
        }
        if (!received) continue;
        if (event.kind === "error") return { ok: false, exitCode: 3, message: `STARTUP_BLOCKED ${ctx.key} ${ctx.paneId}: ${event.text ?? "provider error without a recorded message"}` };
        if (event.kind !== "answer") continue;
        const actual = ctx.spec.harness === "codex" ? model : event.model;
        if (!actual) { reason = "assistant response has no recorded model"; continue; }
        const matchesModel = actual === ctx.spec.model ||
          (ctx.spec.harness === "omo" && !ctx.spec.model.includes("/") && actual.slice(actual.indexOf("/") + 1) === ctx.spec.model);
        if (!matchesModel) return { ok: false, exitCode: 3,
          message: `MODEL_FAIL ${ctx.key} requested=${ctx.spec.model} actual=${actual}` };
        const actualEffort = unsupported ? effort : event.effort ?? effort;
        if (ctx.spec.effort && ctx.spec.effort !== "auto" && !unsupported && actualEffort !== ctx.spec.effort) {
          if (!actualEffort) { reason = "assistant response has no recorded thinking level"; continue; }
          return { ok: false, exitCode: 5, message: `EFFORT_FAIL ${ctx.key} requested=${ctx.spec.effort} actual=${actualEffort}` };
        }
        return { ok: true, exitCode: 0, approvedTrust: approved,
          message: `STARTUP_OK ${ctx.key} ${ctx.paneId} model=${actual}${actualEffort ? ` effort=${actualEffort}` : ""} log=${session.path}` +
            (unsupported ? `\nEFFORT_UNSUPPORTED ${ctx.key} ${actual}: model does not support selecting a thinking level` : "") };
      }
    }

    let screen = "";
    try { screen = await paneRead(ctx.runner, ctx.paneId, ctx.env); } catch { /* Records remain authoritative when the screen is unavailable. */ }
    const trust = evaluateTrustDialog(screen, ctx.cwd);
    if (trust.kind !== "none") {
      if (!ctx.autoApproveTrust || trust.kind === "refuse") return { ok: false, exitCode: 3,
        message: `TRUST_BLOCKED ${ctx.key} ${ctx.paneId}: ${trust.kind === "refuse" ? trust.reason : "project trust dialog requires manual approval"}` };
      if (!approved) {
        await paneSendKeys(ctx.runner, ctx.paneId, "enter", ctx.env);
        approved = true;
      } else if (++trustRetries >= 5) return { ok: false, exitCode: 3,
        message: `TRUST_BLOCKED ${ctx.key} ${ctx.paneId}: trust dialog remained after Enter` };
    } else if (!receivedInstruction) {
      const error = startupScreenError(screen);
      if (error) return { ok: false, exitCode: 3, message: `STARTUP_BLOCKED ${ctx.key} ${ctx.paneId}: ${error}` };
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(ctx.pollIntervalMs ?? 2000, Math.max(0, deadline - Date.now())));
  }
  return { ok: false, exitCode: 3, message: `STARTUP_UNCONFIRMED ${ctx.key} ${ctx.paneId}: ${reason}` };
}
