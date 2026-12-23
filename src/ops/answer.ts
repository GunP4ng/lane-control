import { hasOmoQuestion, omoQuestionAnswered, readOmoQuestion } from "../adapters/omo-question.ts";
import {
  paneRead as herdrPaneRead,
  paneSendKeys as herdrPaneSendKeys,
  paneSendText as herdrPaneSendText,
  paneSubmitAnswer,
} from "../runtime.ts";
import type { PaneInfo, Runner } from "../types.ts";
import { parsePromptScreen } from "../screen.ts";

interface AnswerContext {
  readonly pane: PaneInfo;
  readonly body: string;
  readonly runner: Runner;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly timeoutSec: number;
  readonly pollIntervalMs: number;
}

export async function runAnswer(ctx: AnswerContext): Promise<number> {
  const { pane, runner, env, out } = ctx;
  const screen = await herdrPaneRead(runner, pane.paneId, env);
  const question = readOmoQuestion({ pane, screenText: screen, env, marker: "", sinceMs: 0 });
  if (question === null || (question === undefined && !hasOmoQuestion(screen))) {
    out("LANE_SEND_FAIL --answer needs a pending ask-user question; nothing sent");
    return 1;
  }
  const [first = "", ...rest] = ctx.body.trim().split(/\r?\n/);
  const numbered = /^\d+$/.test(first.trim());
  const optionCount = question?.options.length ??
    Math.max(0, ...[...screen.matchAll(/^\s*(?:[→❯>]\s*)?([1-9])\.\s/gm)].map((match) => Number(match[1])));
  if (numbered && (!Number.isSafeInteger(Number(first)) || Number(first) < 1 ||
    Number(first) > optionCount || (question && question.questionCount !== 1))) {
    out("LANE_SEND_FAIL numeric answer requires one question and an existing option; nothing sent");
    return 1;
  }
  // The question modal consumes keys, not the ordinary prompt's marker-prefixed message.
  // Space selects without the numeric shortcut's immediate submission, leaving room for a comment.
  if (!/(?:^|\n)\s*Ask user\s*·/.test(screen)) {
    const prompt = parsePromptScreen(screen, { prefixes: ["❯"], borderPrefix: "─" });
    if (prompt.typed) {
      out("LANE_SEND_FAIL nothing sent: the input box already holds text");
      return 1;
    }
    await herdrPaneSendText(runner, pane.paneId, "/answer", env);
    await herdrPaneSendKeys(runner, pane.paneId, "enter", env);
    const expanded = await herdrPaneRead(runner, pane.paneId, env);
    if (!/(?:^|\n)\s*Ask user\s*·/.test(expanded)) {
      out("LANE_SEND_FAIL pending question did not open; no answer sent");
      return 1;
    }
  }
  if (numbered) {
    // Up clamps at the first row, including when a draft left another option highlighted.
    for (let i = 0; i < (question?.options.length ?? 9); i++) {
      await herdrPaneSendKeys(runner, pane.paneId, "up", env);
    }
    for (let i = 1; i < Number(first); i++) await herdrPaneSendKeys(runner, pane.paneId, "down", env);
    await herdrPaneSendKeys(runner, pane.paneId, "space", env);
  }
  const comment = numbered ? rest.join("\n").trim() : ctx.body.trim();
  if (comment) {
    await herdrPaneSendKeys(runner, pane.paneId, "c", env);
    await paneSubmitAnswer(runner, pane.paneId, comment, env);
  } else {
    await herdrPaneSendKeys(runner, pane.paneId, "ctrl+enter", env);
  }
  const deadline = Date.now() + ctx.timeoutSec * 1000;
  do {
    await ctx.sleep(ctx.pollIntervalMs);
    const after = await herdrPaneRead(runner, pane.paneId, env);
    if (question ? omoQuestionAnswered(question) : !hasOmoQuestion(after) && /(?:^|\n)\s*❯\s*\n/.test(after)) {
      out("LANE_SEND_OK");
      return 0;
    }
  } while (Date.now() < deadline);
  out("LANE_SEND_FAIL answer submitted but question settlement was not observed; inspect before retrying");
  return 1;
}
