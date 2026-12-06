export interface ScreenPromptState {
  /** Text currently typed in the input box, "" if empty, or null if no prompt box is visible. */
  readonly typed: string | null;
  /** Status lines displayed below the prompt box (or last few screen lines). */
  readonly status: string;
}

export interface PromptParseOptions {
  /** Prompt prefix characters (e.g. ["❯"] for omo, [">"] for agy, ["›"] for codex). */
  readonly prefixes: readonly string[];
  /** Optional rule line prefix that closes a boxed input area (e.g. "─"). */
  readonly borderPrefix?: string;
  /** Placeholder patterns treated as an empty input box. */
  readonly placeholders?: readonly RegExp[];
}

export function stripAnsi(text: string): string {
  return Bun.stripANSI(text);
}

export function parsePromptScreen(rawText: string, opts: PromptParseOptions): ScreenPromptState {
  const clean = stripAnsi(rawText);
  const lines = clean.split(/\r?\n/).map((line) => line.trimEnd());
  const promptIndexes: number[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trimStart();
    if (opts.prefixes.some((prefix) => trimmed.startsWith(prefix))) {
      promptIndexes.push(i);
    }
  }

  if (promptIndexes.length === 0) {
    return {
      typed: null,
      status: lines.slice(-6).join("\n"),
    };
  }

  const start = promptIndexes[promptIndexes.length - 1]!;
  let end = start + 1;
  if (opts.borderPrefix) {
    while (end < lines.length && !(lines[end] ?? "").trimStart().startsWith(opts.borderPrefix)) {
      end++;
    }
  } else {
    // Unboxed TUI (such as codex): input continues until a blank line or status footer.
    while (end < lines.length) {
      const line = (lines[end] ?? "").trim();
      if (line === "" || /\bContext\s+\d+%\s+used\b/i.test(line) || /for shortcuts$/i.test(line)) {
        break;
      }
      end++;
    }
  }

  const firstTrimmed = (lines[start] ?? "").trimStart();
  const matchedPrefix = opts.prefixes.find((prefix) => firstTrimmed.startsWith(prefix)) ?? "";
  const firstBody = firstTrimmed.slice(matchedPrefix.length);
  const rest = lines.slice(start + 1, end);
  let typed = [firstBody, ...rest]
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .join(" ")
    .trim();

  if (opts.placeholders?.some((re) => re.test(typed))) {
    typed = "";
  }

  const statusStart = opts.borderPrefix && end < lines.length ? end + 1 : end;
  return {
    typed,
    status: lines.slice(statusStart).join("\n"),
  };
}

export type TrustDialogVerdict =
  | { readonly kind: "none" }
  | { readonly kind: "approve" }
  | { readonly kind: "refuse"; readonly reason: string };

const TRUST_QUESTIONS = [
  "Do you trust the contents of this project?",
  "Do you trust the contents of this directory?",
];

/**
 * Evaluates a visible terminal screen for a project/directory trust prompt.
 * Only returns `approve` when:
 *   1. A recognized trust question is on screen,
 *   2. Exactly one absolute path is displayed and it equals `expectedCwd`,
 *   3. No unrelated question mark appears in the prompt options below it,
 *   4. Exactly one affirmative "Yes" option is actively selected (❯ / › / >).
 */
export function evaluateTrustDialog(rawScreen: string, expectedCwd: string): TrustDialogVerdict {
  const rows = stripAnsi(rawScreen)
    .split(/\r?\n/)
    .map((row) => row.trim().replace(/^[│┃]\s*/, "").replace(/\s*[│┃]$/, ""));

  let questionIdx = -1;
  for (const question of TRUST_QUESTIONS) {
    const idx = rows.lastIndexOf(question);
    if (idx > questionIdx) questionIdx = idx;
  }
  if (questionIdx < 0) return { kind: "none" };

  const paths = rows.filter((row) => row.startsWith("/"));
  if (paths.length !== 1 || paths[0] !== expectedCwd) {
    return { kind: "refuse", reason: `displayed project differs from ${expectedCwd}` };
  }

  const prompt = rows.slice(questionIdx + 1);
  const selected = prompt.filter((row) => /^[❯›>]/.test(row));
  if (
    prompt.some((row) => row.includes("?")) ||
    selected.length !== 1 ||
    !/^[❯›>]\s*(?:1[.)]\s*)?Yes(?:,\s*(?:(?:I )?trust|continue))?\b/i.test(selected[0] ?? "")
  ) {
    return { kind: "refuse", reason: "no active affirmative project trust selection" };
  }

  return { kind: "approve" };
}
