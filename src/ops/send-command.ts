import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { homeDir } from "../config.ts";
import { type PromptParseOptions, parsePromptScreen, stripAnsi } from "../screen.ts";
import type { HarnessName } from "../types.ts";

export type CommandKind = "model" | "account" | "fast";

export interface ParsedCommand {
  readonly kind: CommandKind;
  readonly raw: string;
  readonly provider?: string;
  readonly model?: string;
  readonly name?: string;
  readonly fastOn?: boolean;
}

export type CommandParseResult =
  | { readonly ok: true; readonly command: ParsedCommand }
  | { readonly ok: false; readonly reason: string };

const PROVIDER = "[A-Za-z0-9][A-Za-z0-9._-]*";
const MODEL_SEGMENT = "[A-Za-z0-9][A-Za-z0-9._:-]*";
const MODEL_COMMAND = new RegExp(`^\\/model (${PROVIDER})((?:\\/${MODEL_SEGMENT})+)$`);
const ACCOUNT_COMMAND = new RegExp(
  `^\\/account (${PROVIDER}) pin ([A-Za-z0-9][A-Za-z0-9_-]{0,63})$`,
);
const FAST_COMMAND = /^\/fast (on|off)$/;
const ALLOWLIST_HINT = "/model <provider/model>, /account <provider> pin <name>, /fast on|off";

export function parseAllowedCommand(raw: string): CommandParseResult {
  if (/[\r\n]/.test(raw)) {
    return { ok: false, reason: "command must be a single line" };
  }
  const modelMatch = MODEL_COMMAND.exec(raw);
  if (modelMatch) {
    return {
      ok: true,
      command: {
        kind: "model",
        raw,
        provider: modelMatch[1]!,
        model: modelMatch[2]!.slice(1),
      },
    };
  }
  const accountMatch = ACCOUNT_COMMAND.exec(raw);
  if (accountMatch) {
    return {
      ok: true,
      command: {
        kind: "account",
        raw,
        provider: accountMatch[1]!,
        name: accountMatch[2]!,
      },
    };
  }
  const fastMatch = FAST_COMMAND.exec(raw);
  if (fastMatch) {
    return { ok: true, command: { kind: "fast", raw, fastOn: fastMatch[1] === "on" } };
  }
  return { ok: false, reason: `command is not in the allowlist (${ALLOWLIST_HINT})` };
}

function promptOptions(harness: HarnessName): PromptParseOptions {
  if (harness === "omo") {
    return { prefixes: ["❯"], borderPrefix: "─" };
  }
  if (harness === "agy") {
    return {
      prefixes: [">", "❯"],
      borderPrefix: "─",
      placeholders: [/^Auto mode:/i, /^Ask anything/i, /^Type a message/i],
    };
  }
  if (harness === "omp") {
    return {
      prefixes: ["╰─", "╰"],
      placeholders: [/^[─━╭╮╰╯│]+$/, /^Ask anything/i, /^Type a message/i],
    };
  }
  return {
    prefixes: ["›", "❯"],
    placeholders: [/^Ask Codex\b/i, /^Explain this codebase/i, /^Use \/skills/i],
  };
}

export function extractCommandFooter(screenText: string, harness: HarnessName): string {
  const opts = promptOptions(harness);
  const parsed = parsePromptScreen(screenText, opts);
  if (parsed.status.trim()) return parsed.status;
  const lines = stripAnsi(screenText)
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0)
    .filter((line) => {
      const trimmed = line.trimStart();
      if (opts.prefixes.some((prefix) => trimmed.startsWith(prefix))) return false;
      return !/^[─━-]{3,}$/.test(trimmed);
    });
  return lines.slice(-6).join("\n");
}

export function footerFragment(footer: string, max = 120): string {
  const compact = footer.replace(/\s+/g, " ").trim();
  return compact.length > max ? `${compact.slice(0, max - 1)}…` : compact;
}

export function primaryFooterLine(footer: string): string {
  return (
    footer
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ""
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchModelToken(footer: string, token: string): string | null {
  const pattern = new RegExp(`(?<![A-Za-z0-9._-])${escapeRegExp(token)}(?![A-Za-z0-9._-])`, "i");
  const match = pattern.exec(footer);
  return match ? match[0] : null;
}

function matchAccountFooter(footer: string, name: string): string | null {
  const esc = escapeRegExp(name);
  const exact = new RegExp(`@${esc}(?![A-Za-z0-9_-])`).exec(footer);
  if (exact) return exact[0];
  const display = new RegExp(`@[^\\n]*?\\(${esc}\\)`).exec(footer);
  return display ? display[0] : null;
}

export type FooterMatch =
  | { readonly ok: true; readonly fragment: string }
  | { readonly ok: false; readonly reason: string };

export function verifyCommandFooter(command: ParsedCommand, footer: string): FooterMatch {
  const line = primaryFooterLine(footer);
  if (command.kind === "model") {
    // Only agy lacks model records. Record-capable adapters never use this footer fallback.
    const full = `${command.provider}/${command.model}`;
    const matched = matchModelToken(line, full) ?? matchModelToken(line, command.model!);
    if (matched) return { ok: true, fragment: matched };
    return { ok: false, reason: `footer does not show model ${command.model}` };
  }
  if (command.kind === "account") {
    const matched = matchAccountFooter(line, command.name!);
    if (matched) return { ok: true, fragment: matched };
    return { ok: false, reason: `footer does not show @${command.name}` };
  }
  if (command.fastOn) {
    if (line.includes("⚡")) return { ok: true, fragment: "⚡" };
    return { ok: false, reason: "footer does not show the fast marker ⚡" };
  }
  if (line.includes("⚡")) {
    return { ok: false, reason: "footer still shows the fast marker ⚡" };
  }
  return { ok: true, fragment: footerFragment(line) || "no ⚡ in footer" };
}

export function appendCommandReceipt(
  env: Readonly<Record<string, string | undefined>>,
  pane: string,
  command: string,
  receipt: string,
): string {
  const logPath = join(homeDir(env), ".local", "state", "lane-send.log");
  mkdirSync(dirname(logPath), { recursive: true });
  const timestamp = new Date().toISOString().replace(/\.\d+Z$/, "Z");
  appendFileSync(logPath, `${timestamp} ${pane} command\n${command}\n${receipt}\n`, "utf8");
  return logPath;
}
