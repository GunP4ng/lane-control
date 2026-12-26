import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { omoSessionDirForCwd } from "../src/adapters/omo.ts";
import { shellQuote } from "../src/exec.ts";
import { runRecover, type RecoverOptions } from "../src/ops/recover.ts";
import { acquireRecoveryLock } from "../src/ops/recover-store.ts";
import { CONTINUATION_MESSAGE } from "../src/ops/recover-screen.ts";
import type { Runner } from "../src/types.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lane-control-recover-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop() ?? "", { recursive: true, force: true });
  }
});

type Env = Record<string, string | undefined>;

const SESSION_ID = "11111111-2222-4333-8444-555555555555";

interface Fixture {
  readonly root: string;
  readonly home: string;
  readonly stateDir: string;
  readonly configPath: string;
  readonly key: string;
  readonly pane: string;
  readonly cwd: string;
  readonly session: string;
  readonly sessionDir: string;
  readonly sessionFile: string;
  readonly goalFile: string;
  readonly laneFile: string;
  screen: string;
  status: string;
  processMode: "shell" | "occupied" | "missing";
  reports: Array<{ key: string; kind: string; text: string }>;
  leadPrompts: string[];
  leadPane: string;
  leadStatus: string;
  leadAgent: string | null;
  runCalls: string[];
  keyCalls: string[];
  textCalls: string[];
  allCalls: string[][];
  onRun?: (command: string) => void;
  onKey?: (key: string) => void;
  onText?: (text: string) => void;
  readonly setGoal: (status: string) => void;
  readonly setLead: (pane: string) => void;
  readonly runner: Runner;
}

function createFixture(opts: {
  readonly key?: string;
  readonly pane?: string;
  readonly cwd?: string;
  readonly session?: string;
  readonly screen: string;
  readonly status?: string;
  readonly goalStatus?: string;
  readonly laneOverrides?: Record<string, unknown>;
}): Fixture {
  const root = makeTempDir();
  const home = join(root, "home");
  const stateDir = join(root, "state");
  const configPath = join(home, ".dori", "config.json");
  mkdirSync(join(stateDir, "lanes"), { recursive: true });
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, "{}\n");

  const key = opts.key ?? "lane-a";
  const pane = opts.pane ?? "w5T:pT";
  const cwd = opts.cwd ?? `/tmp/${key}`;
  const session = opts.session ?? SESSION_ID;
  const sessionDir = omoSessionDirForCwd(cwd, { HOME: home });
  mkdirSync(sessionDir, { recursive: true });
  const sessionFile = join(sessionDir, `2026-12-20T00-00-00Z_${session}.jsonl`);
  writeFileSync(
    sessionFile,
    [
      JSON.stringify({ type: "session", cwd, id: session }),
      JSON.stringify({
        type: "message",
        message: {
          role: "user",
          content: [{ type: "text", text: `Read the brief. You are the ${key} lane.` }],
        },
      }),
    ].join("\n") + "\n",
  );
  const goalDir = join(sessionDir, "extensions", "goal");
  mkdirSync(goalDir, { recursive: true });
  const goalFile = join(goalDir, `${session}.json`);
  writeFileSync(goalFile, JSON.stringify({ version: 1, goal: { status: opts.goalStatus ?? "active" } }));

  const laneFile = join(stateDir, "lanes", `${key}.json`);
  const laneRecord = {
    key,
    title: key,
    status: "working",
    cwd,
    thread: "none",
    done: `file ${join(root, "done.json")} json:.done=true`,
    sessionRef: { runtime: "herdr", id: pane },
    ...(opts.laneOverrides ?? {}),
  };
  writeFileSync(laneFile, JSON.stringify(laneRecord));

  const fixture: Fixture = {
    root,
    home,
    stateDir,
    configPath,
    key,
    pane,
    cwd,
    session,
    sessionDir,
    sessionFile,
    goalFile,
    laneFile,
    screen: opts.screen,
    status: opts.status ?? "idle",
    processMode: "shell",
    reports: [],
    leadPrompts: [],
    leadPane: "",
    leadStatus: "idle",
    leadAgent: "pi",
    runCalls: [],
    keyCalls: [],
    textCalls: [],
    allCalls: [],
    setGoal: (goalStatus: string) => {
      writeFileSync(goalFile, JSON.stringify({ version: 1, goal: { status: goalStatus } }));
    },
    setLead: (leadPane: string) => {
      fixture.leadPane = leadPane;
      writeFileSync(configPath, JSON.stringify({ leadPane }));
    },
    runner: async (argv) => {
      const args = [...argv];
      fixture.allCalls.push(args);
      if (args[0] === "bun" && args[2] === "report") {
        const keyArg = args[3] ?? "";
        const kindIndex = args.indexOf("--kind");
        const textIndex = args.indexOf("--text");
        const kind = kindIndex >= 0 ? args[kindIndex + 1] ?? "" : "";
        const text = textIndex >= 0 ? args[textIndex + 1] ?? "" : "";
        fixture.reports.push({ key: keyArg, kind, text });
        return {
          code: 0,
          stdout: `[REPORT] ${keyArg} | ${kind} | ${text}\n`,
          stderr: "",
        };
      }
      if (args[0] !== "herdr") {
        return { code: 1, stdout: "", stderr: `unexpected argv: ${args.join(" ")}` };
      }
      if (args[1] === "status" && args[2] === "server") {
        return { code: 0, stdout: "status: running\n", stderr: "" };
      }
      if (args[1] === "pane" && args[2] === "process-info") {
        if (fixture.processMode === "missing") {
          return { code: 1, stdout: "", stderr: "missing pane" };
        }
        const pids = fixture.processMode === "occupied" ? [2] : [1];
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              process_info: {
                shell_pid: 1,
                foreground_process_group_id: 1,
                foreground_processes: pids.map((pid) => ({ pid })),
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[1] === "pane" && args[2] === "get") {
        const target = args[3] ?? "";
        if (fixture.leadPane && target === fixture.leadPane) {
          return {
            code: 0,
            stdout: JSON.stringify({
              result: {
                pane: { pane_id: target, agent: fixture.leadAgent, agent_status: fixture.leadStatus },
              },
            }),
            stderr: "",
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            result: {
              pane: {
                pane_id: fixture.pane,
                cwd: fixture.cwd,
                agent: "pi",
                agent_status: fixture.status,
              },
            },
          }),
          stderr: "",
        };
      }
      if (args[1] === "pane" && args[2] === "read") {
        return { code: 0, stdout: fixture.screen, stderr: "" };
      }
      if (args[1] === "pane" && args[2] === "run") {
        const command = args[4] ?? "";
        fixture.runCalls.push(command);
        fixture.onRun?.(command);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[1] === "pane" && args[2] === "send-keys") {
        const keyName = args[4] ?? "";
        fixture.keyCalls.push(keyName);
        fixture.onKey?.(keyName);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[1] === "pane" && args[2] === "send-text") {
        const text = args[4] ?? "";
        fixture.textCalls.push(text);
        fixture.onText?.(text);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[1] === "agent" && args[2] === "prompt") {
        fixture.leadPrompts.push(args[4] ?? "");
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected argv: ${args.join(" ")}` };
    },
  };
  return fixture;
}

function envFor(fixture: Fixture): Env {
  return {
    HOME: fixture.home,
    DORI_CONFIG: fixture.configPath,
    DORI_STATE_DIR: fixture.stateDir,
    DORI_SCRIPTS_DIR: process.env.DORI_SCRIPTS_DIR ??
      join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src"),
    LANE_HOST: "local",
    LANE_IN_REMOTE: "1",
    PATH: process.env.PATH,
  };
}

async function runFixtureRecover(
  fixture: Fixture,
  overrides: Partial<RecoverOptions> = {},
): Promise<{ code: number; lines: string[]; errs: string[] }> {
  const lines: string[] = [];
  const errs: string[] = [];
  const code = await runRecover({
    stateDir: fixture.stateDir,
    bootId: "boot-a",
    pollIntervalMs: 0,
    maxPolls: 20,
    serverWaitAttempts: 2,
    sendTimeoutSec: 0,
    runner: fixture.runner,
    env: envFor(fixture),
    out: (line) => lines.push(line),
    err: (line) => errs.push(line),
    sleep: async () => {},
    ...overrides,
  });
  return { code, lines, errs };
}

const workingScreen = ["❯", "────────", "Working (1s)", "Pursuing goal (1s)"].join("\n");
const emptyPromptScreen = ["❯", "────────"].join("\n");
const permissionScreen = [
  "Permission required: bash",
  "",
  "Allow once",
  "Allow always",
  "Deny",
  "Deny with feedback",
].join("\n");

describe("lane-control recover resume flows", () => {
  test("Resume goal dialog selection verifies prompt empty, turn start, report and lead notify", async () => {
    const fixture = createFixture({
      key: "dialog-lane",
      goalStatus: "blocked",
      status: "idle",
      screen: [
        "Resume blocked goal?",
        "Goal: finish lane recovery",
        "❯ Resume goal",
        "  Leave stopped",
      ].join("\n"),
    });
    fixture.setLead("w1D:p1");
    fixture.onKey = (key) => {
      if (key !== "enter") return;
      fixture.setGoal("active");
      fixture.status = "working";
      fixture.screen = workingScreen;
    };

    const result = await runFixtureRecover(fixture);

    expect(result.code).toBe(0);
    expect(fixture.keyCalls).toEqual(["enter"]);
    expect(fixture.runCalls).toEqual([
      `cd ${shellQuote(fixture.cwd)} && ${shellQuote(join(fixture.home, ".bun/bin/omo"))} --session ${shellQuote(fixture.session)}`,
    ]);
    expect(result.lines).toContain("RESUME key=dialog-lane");
    expect(result.lines.some((line) => line.startsWith("AGENT_RESUMED key=dialog-lane pane=w5T:pT session="))).toBe(true);
    expect(fixture.reports).toHaveLength(1);
    expect(fixture.reports[0]?.kind).toBe("milestone");
    expect(fixture.reports[0]?.text).toContain("AGENT_RESUMED key=dialog-lane");
    expect(fixture.leadPrompts).toHaveLength(1);
    expect(fixture.leadPrompts[0]).toContain("[REPORT] dialog-lane | milestone |");
    expect(existsSync(join(fixture.stateDir, "recovery-boot-a.done"))).toBe(true);
  });

  test("resume command prefers the native omo binary when it is installed", async () => {
    const fixture = createFixture({
      key: "native-lane",
      goalStatus: "blocked",
      status: "idle",
      screen: [
        "Resume blocked goal?",
        "Goal: finish lane recovery",
        "❯ Resume goal",
        "  Leave stopped",
      ].join("\n"),
    });
    const nativeOmo = join(fixture.home, ".local", "bin", "omo");
    mkdirSync(dirname(nativeOmo), { recursive: true });
    writeFileSync(nativeOmo, "#!/bin/sh\n");
    chmodSync(nativeOmo, 0o755);
    fixture.setLead("w1D:p1");
    fixture.onKey = (key) => {
      if (key !== "enter") return;
      fixture.setGoal("active");
      fixture.status = "working";
      fixture.screen = workingScreen;
    };

    const result = await runFixtureRecover(fixture);

    expect(result.code).toBe(0);
    expect(fixture.runCalls).toEqual([
      `cd ${shellQuote(fixture.cwd)} && ${shellQuote(nativeOmo)} --session ${shellQuote(fixture.session)}`,
    ]);
  });

  test("leftover /goal resume text is resubmitted with Enter and resumes", async () => {
    const fixture = createFixture({
      key: "leftover-lane",
      goalStatus: "paused",
      status: "idle",
      screen: ["Goal paused (/goal resume)", "❯", "────────"].join("\n"),
    });
    fixture.onRun = (command) => {
      if (command !== "/goal resume") return;
      fixture.setGoal("active");
      fixture.screen = ["Goal paused (/goal resume)", "❯ /goal resume", "────────"].join("\n");
      fixture.status = "idle";
    };
    fixture.onKey = (key) => {
      if (key !== "enter") return;
      fixture.status = "working";
      fixture.screen = ["❯", "────────", "Running (2s)", "Pursuing goal (2s)"].join("\n");
    };

    const result = await runFixtureRecover(fixture);

    expect(result.code).toBe(0);
    expect(fixture.runCalls.slice(1)).toEqual(["/goal resume"]);
    expect(fixture.keyCalls).toEqual(["enter"]);
    expect(result.lines).toContain("RESUME_COMMAND key=leftover-lane");
    expect(result.lines.some((line) => line.startsWith("RESUME_RETRY key=leftover-lane attempt=2 action=enter"))).toBe(true);
    expect(result.lines.some((line) => line.startsWith("AGENT_RESUMED key=leftover-lane"))).toBe(true);
    expect(fixture.reports).toHaveLength(1);
    expect(fixture.reports[0]?.kind).toBe("milestone");
  });

  test("stuck prompt is cleared with ctrl+u and re-entered before resuming", async () => {
    const fixture = createFixture({
      key: "clear-lane",
      goalStatus: "paused",
      status: "idle",
      screen: ["Goal paused (/goal resume)", "❯", "────────"].join("\n"),
    });
    let goalResumeRuns = 0;
    fixture.onRun = (command) => {
      if (command !== "/goal resume") return;
      goalResumeRuns++;
      fixture.setGoal("active");
      if (goalResumeRuns === 1) {
        fixture.screen = ["Goal paused (/goal resume)", "❯ /goal resume", "────────"].join("\n");
        fixture.status = "idle";
      } else {
        fixture.status = "working";
        fixture.screen = workingScreen;
      }
    };
    fixture.onKey = (key) => {
      if (key === "ctrl+u") {
        fixture.screen = ["Goal paused (/goal resume)", "❯", "────────"].join("\n");
      }
    };

    const result = await runFixtureRecover(fixture, { maxPolls: 12 });

    expect(result.code).toBe(0);
    expect(fixture.keyCalls).toEqual(["enter", "ctrl+u"]);
    expect(fixture.runCalls.slice(1)).toEqual(["/goal resume", "/goal resume"]);
    expect(result.lines.some((line) => line.startsWith("RESUME_RETRY key=clear-lane attempt=3 action=clear-reenter"))).toBe(true);
    expect(result.lines.some((line) => line.startsWith("AGENT_RESUMED key=clear-lane"))).toBe(true);
  });

  test("persistent prompt text fails after bounded retries with prompt_not_cleared", async () => {
    const fixture = createFixture({
      key: "stuck-lane",
      goalStatus: "paused",
      status: "idle",
      screen: ["Goal paused (/goal resume)", "❯", "────────"].join("\n"),
    });
    fixture.onRun = (command) => {
      if (command !== "/goal resume") return;
      fixture.setGoal("active");
      fixture.screen = ["Goal paused (/goal resume)", "❯ /goal resume", "────────"].join("\n");
    };

    const result = await runFixtureRecover(fixture, { maxPolls: 12 });

    expect(result.code).toBe(1);
    expect(result.lines.some((line) => line.startsWith("FAILED reason=prompt_not_cleared key=stuck-lane "))).toBe(true);
    expect(fixture.keyCalls).toEqual(["enter", "ctrl+u"]);
    expect(fixture.runCalls.slice(1)).toEqual(["/goal resume", "/goal resume"]);
    expect(fixture.reports).toHaveLength(1);
    expect(fixture.reports[0]?.kind).toBe("blocker");
    expect(existsSync(join(fixture.stateDir, "recovery-boot-a.done"))).toBe(false);
  });

  test.each(["idle", "blocked"] as const)(
    "goal active %s session receives continuation via send delivery path and resumes",
    async (initialStatus) => {
      const fixture = createFixture({
        key: `active-${initialStatus}`,
        goalStatus: "active",
        status: initialStatus,
        screen: ["❯", "────────", "idle"].join("\n"),
      });
      let sentPayload = "";
      fixture.onText = (text) => {
        sentPayload = text;
      };
      fixture.onKey = (key) => {
        if (key !== "enter") return;
        appendFileSync(
          fixture.sessionFile,
          JSON.stringify({
            type: "message",
            message: { role: "user", content: sentPayload },
          }) + "\n",
        );
        fixture.status = "working";
        fixture.screen = workingScreen;
      };

      const result = await runFixtureRecover(fixture, { maxPolls: 15 });

      expect(result.code).toBe(0);
      expect(sentPayload).toContain(CONTINUATION_MESSAGE);
      expect(sentPayload).toMatch(/^\[lane-send-\d{8}T\d{6}Z-/);
      expect(fixture.runCalls).toHaveLength(1);
      expect(fixture.keyCalls).toEqual(["enter"]);
      expect(fixture.textCalls).toHaveLength(1);
      expect(readFileSync(fixture.sessionFile, "utf8")).toContain(CONTINUATION_MESSAGE);
      expect(fixture.reports).toHaveLength(1);
      expect(fixture.reports[0]?.kind).toBe("milestone");
      expect(result.lines.some((line) => line.startsWith(`AGENT_RESUMED key=active-${initialStatus}`))).toBe(true);
    },
  );

  test("paused goal fallback that becomes active idle is continued via send delivery path", async () => {
    const fixture = createFixture({
      key: "paused-idle-lane",
      goalStatus: "paused",
      status: "idle",
      screen: ["Goal paused (/goal resume)", "❯", "────────"].join("\n"),
    });
    let sentPayload = "";
    fixture.onText = (text) => {
      sentPayload = text;
    };
    fixture.onRun = (command) => {
      if (command !== "/goal resume") return;
      fixture.setGoal("active");
      fixture.screen = ["Goal active", "❯", "────────"].join("\n");
      fixture.status = "idle";
    };
    fixture.onKey = (key) => {
      if (key !== "enter") return;
      appendFileSync(
        fixture.sessionFile,
        JSON.stringify({ type: "message", message: { role: "user", content: sentPayload } }) + "\n",
      );
      fixture.status = "working";
      fixture.screen = workingScreen;
    };

    const result = await runFixtureRecover(fixture, { maxPolls: 15 });

    expect(result.code).toBe(0);
    expect(fixture.runCalls.slice(1)).toEqual(["/goal resume"]);
    expect(fixture.textCalls).toHaveLength(1);
    expect(sentPayload).toContain(CONTINUATION_MESSAGE);
    expect(result.lines).toContain("RESUME_COMMAND key=paused-idle-lane");
    expect(result.lines).toContain("CONTINUATION key=paused-idle-lane pane=w5T:pT result=ok");
    expect(result.lines.some((line) => line.startsWith("AGENT_RESUMED key=paused-idle-lane"))).toBe(true);
  });

  test("goal active idle fails when continuation delivery is not confirmed", async () => {
    const fixture = createFixture({
      key: "undelivered-lane",
      goalStatus: "active",
      status: "idle",
      screen: ["❯", "────────", "idle"].join("\n"),
    });

    const result = await runFixtureRecover(fixture, { maxPolls: 10, sendTimeoutSec: 0 });

    expect(result.code).toBe(1);
    expect(result.lines.some((line) => line.startsWith("FAILED reason=continuation_send_failed key=undelivered-lane "))).toBe(true);
    expect(result.lines.some((line) => line.startsWith("CONTINUATION key=undelivered-lane"))).toBe(true);
    expect(fixture.textCalls).toHaveLength(1);
    expect(fixture.reports).toHaveLength(1);
    expect(fixture.reports[0]?.kind).toBe("blocker");
  });

  test("goal active idle fails turn_not_started when delivery confirms but no turn starts", async () => {
    const fixture = createFixture({
      key: "no-turn-lane",
      goalStatus: "active",
      status: "idle",
      screen: ["❯", "────────", "idle"].join("\n"),
    });
    let sentPayload = "";
    fixture.onText = (text) => {
      sentPayload = text;
    };
    fixture.onKey = (key) => {
      if (key !== "enter") return;
      appendFileSync(
        fixture.sessionFile,
        JSON.stringify({ type: "message", message: { role: "user", content: sentPayload } }) + "\n",
      );
    };

    const result = await runFixtureRecover(fixture, { maxPolls: 6 });

    expect(result.code).toBe(1);
    expect(result.lines.some((line) => line.startsWith("FAILED reason=turn_not_started key=no-turn-lane "))).toBe(true);
    expect(result.lines).toContain("CONTINUATION key=no-turn-lane pane=w5T:pT result=ok");
    expect(readFileSync(fixture.sessionFile, "utf8")).toContain(CONTINUATION_MESSAGE);
    expect(fixture.reports).toHaveLength(1);
    expect(fixture.reports[0]?.kind).toBe("blocker");
  });
});

describe("lane-control recover safety and ported checks", () => {
  test("Permission required prompt fails with permission_prompt without sending any keys", async () => {
    const fixture = createFixture({
      key: "perm-lane",
      goalStatus: "active",
      status: "blocked",
      screen: permissionScreen,
    });

    const result = await runFixtureRecover(fixture, { maxPolls: 5 });

    expect(result.code).toBe(1);
    expect(result.lines.some((line) => line.startsWith("FAILED reason=permission_prompt key=perm-lane "))).toBe(true);
    expect(fixture.runCalls).toHaveLength(1);
    expect(fixture.keyCalls).toEqual([]);
    expect(fixture.textCalls).toEqual([]);
    expect(fixture.reports).toHaveLength(1);
    expect(fixture.reports[0]?.kind).toBe("blocker");
    expect(fixture.reports[0]?.text).toContain("reason=permission_prompt");
    expect(existsSync(join(fixture.stateDir, "recovery-boot-a.done"))).toBe(false);
  });

  test("same boot stops after three failures and a new boot retries", async () => {
    const fixture = createFixture({
      key: "cap-lane",
      goalStatus: "active",
      status: "blocked",
      screen: permissionScreen,
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const result = await runFixtureRecover(fixture, { bootId: "boot-cap", maxPolls: 4 });
      expect(result.code).toBe(1);
      expect(result.lines.some((line) => line.startsWith("FAILED reason=permission_prompt key=cap-lane "))).toBe(true);
    }
    expect(fixture.reports).toHaveLength(3);
    const failurePath = join(fixture.stateDir, "recovery-boot-cap.failures.json");
    expect(JSON.parse(readFileSync(failurePath, "utf8")).lanes["cap-lane"]).toMatchObject({
      count: 3,
      lastReason: "permission_prompt",
    });
    const processCalls = fixture.allCalls.filter((args) => args[2] === "process-info").length;

    const fourth = await runFixtureRecover(fixture, { bootId: "boot-cap", maxPolls: 4 });

    expect(fourth.code).toBe(1);
    expect(fourth.lines).toContain("SKIP key=cap-lane failures=3/3 reason=failure-limit");
    expect(fourth.lines.some((line) => line.startsWith("FAILED"))).toBe(false);
    expect(fixture.reports).toHaveLength(3);
    expect(fixture.allCalls.filter((args) => args[2] === "process-info").length).toBe(processCalls);

    const otherBoot = await runFixtureRecover(fixture, { bootId: "boot-other", maxPolls: 4 });
    expect(otherBoot.code).toBe(1);
    expect(otherBoot.lines.some((line) => line.startsWith("FAILED reason=permission_prompt key=cap-lane "))).toBe(true);
    expect(fixture.reports).toHaveLength(4);
  });

  test("occupied pane, closed lane and unsupported runtime are skipped without input", async () => {
    const occupied = createFixture({
      key: "occupied-lane",
      screen: permissionScreen,
    });
    occupied.processMode = "occupied";
    const occupiedResult = await runFixtureRecover(occupied);
    expect(occupiedResult.code).toBe(0);
    expect(occupiedResult.lines).toContain("SKIP key=occupied-lane pane=w5T:pT occupied");
    expect(occupied.runCalls).toEqual([]);
    expect(occupied.keyCalls).toEqual([]);
    expect(occupied.textCalls).toEqual([]);
    expect(occupied.reports).toEqual([]);

    const inactive = createFixture({
      key: "closed-lane",
      screen: emptyPromptScreen,
      laneOverrides: { status: "closed" },
    });
    writeFileSync(
      join(inactive.stateDir, "lanes", "host-lane.json"),
      JSON.stringify({
        key: "host-lane",
        status: "working",
        cwd: "/tmp/host-lane",
        sessionRef: { runtime: "omo-host", id: SESSION_ID },
      }),
    );
    const inactiveResult = await runFixtureRecover(inactive);
    expect(inactiveResult.code).toBe(0);
    expect(inactiveResult.lines).toContain("SKIP key=closed-lane status=closed");
    expect(inactiveResult.lines).toContain("SKIP key=host-lane runtime=omo-host");
    expect(inactive.allCalls.some((args) => args[2] === "process-info")).toBe(false);
  });

  test("missing, ambiguous and mismatched sessions fail before starting omo", async () => {
    const missing = createFixture({ key: "missing-lane", screen: emptyPromptScreen });
    rmSync(missing.sessionFile);
    const missingResult = await runFixtureRecover(missing);
    expect(missingResult.code).toBe(1);
    expect(missingResult.lines).toContain("FAILED key=missing-lane missing-session");
    expect(missing.runCalls).toEqual([]);

    const ambiguous = createFixture({ key: "ambiguous-lane", screen: emptyPromptScreen });
    const secondId = "aaaa1111-bbbb-4ccc-8ddd-eeee22223333";
    writeFileSync(
      join(ambiguous.sessionDir, `2026-12-20T00-00-01Z_${secondId}.jsonl`),
      [
        JSON.stringify({ type: "session", cwd: ambiguous.cwd, id: secondId }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "You are the ambiguous-lane lane." },
        }),
      ].join("\n") + "\n",
    );
    const ambiguousResult = await runFixtureRecover(ambiguous);
    expect(ambiguousResult.code).toBe(1);
    expect(ambiguousResult.lines).toContain("FAILED key=ambiguous-lane ambiguous-session candidates=2 workload=unverified");
    expect(ambiguous.runCalls).toEqual([]);

    const mismatch = createFixture({
      key: "mismatch-lane",
      screen: emptyPromptScreen,
      laneOverrides: { session: SESSION_ID },
    });
    const wrongHeader = JSON.stringify({ type: "session", cwd: "/tmp/other", id: SESSION_ID });
    const existing = readFileSync(mismatch.sessionFile, "utf8").split("\n");
    existing[0] = wrongHeader;
    writeFileSync(mismatch.sessionFile, existing.join("\n"));
    const mismatchResult = await runFixtureRecover(mismatch);
    expect(mismatchResult.code).toBe(1);
    expect(mismatchResult.lines).toContain(
      `FAILED key=mismatch-lane session-mismatch session=${SESSION_ID} workload=unverified`,
    );
    expect(mismatch.runCalls).toEqual([]);
  });
});

describe("lane-control recover CLI", () => {
  const repoRoot = resolve(import.meta.dir, "..");

  async function runBin(args: readonly string[], env?: Record<string, string>) {
    const child = Bun.spawn([join(repoRoot, "bin", "lane-control"), ...args], {
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      timeout: 20_000,
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr };
  }

  test("help documents recover and invalid recover arguments exit 2", async () => {
    const help = await runBin(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("lane-control recover");
    expect(help.stdout).toContain("--state-dir DIR");
    expect(help.stdout).toContain("--boot-id ID");

    const unknown = await runBin(["recover", "--unknown"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("unknown option: --unknown");

    const positional = await runBin(["recover", "extra"]);
    expect(positional.code).toBe(2);
    expect(positional.stderr).toContain("positional");
  });

  test("bin/lane-control recover resumes a fixture lane through real CLI spawning herdr and dori", async () => {
    const root = makeTempDir();
    const home = join(root, "home");
    const state = join(root, "state");
    const binDir = join(root, "bin");
    const herdrDir = join(root, "herdr");
    const cwd = join(root, "work");
    const session = SESSION_ID;
    mkdirSync(join(state, "lanes"), { recursive: true });
    mkdirSync(join(home, ".dori", "src", "skills", "dori-mode", "scripts", "src"), { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(herdrDir, { recursive: true });
    const configPath = join(home, ".dori", "config.json");
    writeFileSync(configPath, "{}\n");

    const sessionDir = omoSessionDirForCwd(cwd, { HOME: home });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, `2026-12-20T00-00-00Z_${session}.jsonl`),
      [
        JSON.stringify({ type: "session", cwd, id: session }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "You are the cli-lane lane." },
        }),
      ].join("\n") + "\n",
    );
    const goalDir = join(sessionDir, "extensions", "goal");
    mkdirSync(goalDir, { recursive: true });
    const goalFile = join(goalDir, `${session}.json`);
    writeFileSync(goalFile, JSON.stringify({ version: 1, goal: { status: "blocked" } }));
    writeFileSync(
      join(state, "lanes", "cli-lane.json"),
      JSON.stringify({
        key: "cli-lane",
        title: "cli-lane",
        status: "working",
        cwd,
        thread: "none",
        done: `file ${join(root, "done.json")} json:.done=true`,
        sessionRef: { runtime: "herdr", id: "w1:p1" },
      }),
    );
    writeFileSync(
      join(herdrDir, "screen"),
      ["Resume blocked goal?", "Goal: cli", "❯ Resume goal", "  Leave stopped"].join("\n"),
    );
    writeFileSync(join(herdrDir, "status"), "idle\n");
    const herdrLog = join(root, "herdr.log");
    const doriLog = join(root, "dori.log");
    const herdrScript = [
      "#!/usr/bin/env bun",
      "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const dir = process.env.FAKE_HERDR_DIR;",
      "appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify(args) + '\\n');",
      "if (args[0] === 'status' && args[1] === 'server') { console.log('status: running'); process.exit(0); }",
      "if (args[0] === 'pane' && args[1] === 'process-info') { console.log(JSON.stringify({ result: { process_info: { shell_pid: 1, foreground_process_group_id: 1, foreground_processes: [{ pid: 1 }] } } })); process.exit(0); }",
      "if (args[0] === 'pane' && args[1] === 'get') { const status = readFileSync(dir + '/status', 'utf8').trim(); console.log(JSON.stringify({ result: { pane: { pane_id: args[2], cwd: process.env.FAKE_CWD, agent: 'pi', agent_status: status } } })); process.exit(0); }",
      "if (args[0] === 'pane' && args[1] === 'read') { console.log(readFileSync(dir + '/screen', 'utf8')); process.exit(0); }",
      "if (args[0] === 'pane' && args[1] === 'send-keys') { if (args[3] === 'enter') { writeFileSync(dir + '/screen', ['❯', '────────', 'Working (1s)', 'Pursuing goal (1s)'].join('\\n') + '\\n'); writeFileSync(dir + '/status', 'working\\n'); writeFileSync(process.env.FAKE_GOAL_FILE, JSON.stringify({ version: 1, goal: { status: 'active' } }) + '\\n'); } process.exit(0); }",
      "if (args[0] === 'pane' && args[1] === 'run') { process.exit(0); }",
      "if (args[0] === 'pane' && args[1] === 'send-text') { process.exit(0); }",
      "if (args[0] === 'agent' && args[1] === 'prompt') { process.exit(0); }",
      "process.exit(1);",
    ].join("\n") + "\n";
    const doriScript = [
      "import { appendFileSync } from 'node:fs';",
      "const args = process.argv.slice(2);",
      "const kind = args[args.indexOf('--kind') + 1] ?? '';",
      "const text = args[args.indexOf('--text') + 1] ?? '';",
      "appendFileSync(process.env.FAKE_DORI_LOG, JSON.stringify({ key: args[1] ?? '', kind, text }) + '\\n');",
      "console.log('[REPORT] ' + (args[1] ?? '') + ' | ' + kind + ' | ' + text);",
    ].join("\n") + "\n";
    writeFileSync(join(binDir, "herdr"), herdrScript);
    chmodSync(join(binDir, "herdr"), 0o755);
    writeFileSync(
      join(home, ".dori", "src", "skills", "dori-mode", "scripts", "src", "cli.ts"),
      doriScript,
    );

    const env: Record<string, string> = {
      ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      HOME: home,
      DORI_CONFIG: configPath,
      DORI_STATE_DIR: state,
      LANE_HOST: "local",
      LANE_IN_REMOTE: "1",
      PATH: `${binDir}:${process.env.PATH ?? ""}`,
      FAKE_HERDR_DIR: herdrDir,
      FAKE_HERDR_LOG: herdrLog,
      FAKE_CWD: cwd,
      FAKE_GOAL_FILE: goalFile,
      FAKE_DORI_LOG: doriLog,
    };
    const child = Bun.spawn(
      [join(repoRoot, "bin", "lane-control"), "recover", "--state-dir", state, "--boot-id", "cli-boot"],
      { env, stdout: "pipe", stderr: "pipe", stdin: "ignore", timeout: 20_000 },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);

    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain(`START key=cli-lane pane=w1:p1 session=${session}`);
    expect(stdout).toContain("RESUME key=cli-lane");
    expect(stdout).toContain(
      `AGENT_RESUMED key=cli-lane pane=w1:p1 session=${session} status=working goal=active`,
    );
    expect(stdout).toContain("LEAD_UNCONFIGURED report-persisted");
    expect(readFileSync(doriLog, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ key: "cli-lane", kind: "milestone" }),
    ]);
    expect(readFileSync(join(state, "recovery-cli-boot.done"), "utf8").trim().startsWith(state)).toBe(true);
    const herdrCalls = readFileSync(herdrLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(herdrCalls).toContainEqual([
      "pane",
      "run",
      "w1:p1",
      `cd ${shellQuote(cwd)} && ${shellQuote(join(home, ".bun/bin/omo"))} --session ${shellQuote(session)}`,
    ]);
    expect(herdrCalls).toContainEqual(["pane", "send-keys", "w1:p1", "enter"]);
  });
});

describe("recovery lock", () => {
  test("replaces a legacy plain lock file left by the shell recovery", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "recovery-boot.lock");
    writeFileSync(lockPath, "");
    const release = acquireRecoveryLock(lockPath);
    expect(release).not.toBeNull();
    expect(readFileSync(join(lockPath, "pid"), "utf8").trim()).toBe(String(process.pid));
    release?.();
    expect(existsSync(lockPath)).toBe(false);
  });

  test("still refuses a lock directory held by a live process", () => {
    const dir = makeTempDir();
    const lockPath = join(dir, "recovery-boot.lock");
    mkdirSync(lockPath);
    writeFileSync(join(lockPath, "pid"), `${process.pid}\n`);
    expect(acquireRecoveryLock(lockPath)).toBeNull();
  });
});
