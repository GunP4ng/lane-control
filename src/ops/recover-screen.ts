import { parsePromptScreen, stripAnsi } from "../screen.ts";

export const CONTINUATION_MESSAGE = "WSL 재시작 뒤 복구: 멈추기 전 단계부터 이어서 한다";

export interface RecoveryScreenState {
  readonly typed: string | null;
  readonly dialogVisible: boolean;
  readonly goalLabelVisible: boolean;
  readonly turnStartedVisible: boolean;
  readonly permissionPrompt: boolean;
  readonly sessionInUse: boolean;
}

export function evaluateRecoveryScreen(rawText: string): RecoveryScreenState {
  const clean = stripAnsi(rawText);
  const { typed } = parsePromptScreen(clean, {
    prefixes: ["❯"],
    borderPrefix: "─",
  });
  const lines = clean.split(/\r?\n/);
  const tail = lines.slice(-12).join("\n");
  return {
    typed,
    dialogVisible:
      /Resume (?:blocked|paused|active) goal\?/.test(clean) &&
      clean.includes("Resume goal") &&
      clean.includes("Leave stopped"),
    goalLabelVisible: /Goal (?:paused|blocked)/.test(clean),
    turnStartedVisible: /(?:Working|Running) \(/.test(tail),
    permissionPrompt: lines.some((line) =>
      /^\s*[^\p{L}\p{N}_]*Permission required\b/iu.test(line),
    ),
    sessionInUse: clean.includes("This session is open in another process") &&
      clean.includes("Take over (stop it there)?"),
  };
}
