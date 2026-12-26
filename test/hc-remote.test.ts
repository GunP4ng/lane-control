import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { defaultRunner, shellQuote } from "../src/exec.ts";
import { runSend } from "../src/ops/send.ts";
import type { Runner } from "../src/types.ts";
import { writeStartupSession } from "./fixtures/startup-session.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

test.each(["send", "verify", "stop", "command", "answer"] as const)(
  "SSH/WSL hc %s reaches the target CLI with a literal address", async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "hc-remote-"));
    roots.push(root);
    const bin = join(root, ".local/bin");
    mkdirSync(bin, { recursive: true });
    const source = new URL("../src/cli.ts", import.meta.url).pathname;
    const hc = new URL("./fixtures/hc.ts", import.meta.url).pathname;
    writeFileSync(join(bin, "wsl-health-check"), "#!/bin/sh\nexit 0\n");
    writeFileSync(join(bin, "hc"), `#!/bin/sh\nexec bun ${shellQuote(hc)} "$@"\n`);
    chmodSync(join(bin, "wsl-health-check"), 0o700);
    chmodSync(join(bin, "hc"), 0o700);
    const env = {
      ...process.env, HOME: root, LANE_HOST: "desktop", LANE_SSH_HOST: "fixture-target",
      LANE_WSL_DISTRO: "fixture-distro", DORI_CONFIG: join(root, "config.json"),
      DORI_STATE_DIR: join(root, "state"), OMO_SESSIONS_DIR: join(root, "unused"),
      DORI_SCRIPTS_DIR: process.env.DORI_SCRIPTS_DIR ??
        join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src"),
    };
    // The target harness proof lives under its own cwd, independent of the sending host.
    const sessions = join(root, "unused", `--${root.replace(/^\/+|\/+$/g, "").replace(/\//g, "-")}--`);
    mkdirSync(sessions, { recursive: true });
    const logFile = join(root, "submissions.jsonl");
    writeFileSync(logFile, JSON.stringify({ type: "message", message: {
      role: "user", content: "[remote-existing]\nprior delivery",
    } }) + "\n");
    const { symlinkSync } = await import("node:fs");
    if (mode !== "answer") symlinkSync(logFile, join(sessions, "messages.jsonl"));
    if (mode === "command") writeStartupSession("omo", root, root, "provider/old-model", "medium", "Example",
      undefined, env);
    if (mode === "answer") writeFileSync(join(root, "hc-state.json"), JSON.stringify({
      status: "blocked", screen: "Ask user · 1m\nChoose\n❯ 1. One\n  2. Two\n",
    }));
    const runner: Runner = async (argv, opts) => {
      if (argv[0] !== "ssh") return defaultRunner(argv, opts);
      expect(argv.at(-1)).toBe("wsl --cd ~ -d fixture-distro -- bash -s");
      return defaultRunner(["bash", "-s"], {
        env, stdin: `lane-control() { bun ${shellQuote(source)} "$@"; }\n${opts?.stdin ?? ""}`,
      });
    };
    const out: string[] = [];
    const base = { pane: "hc:t7", env, runner, out: (line: string) => out.push(line), timeoutSec: 0 };
    let code: number;
    switch (mode) {
      case "send": code = await runSend({ ...base, mode: "send", marker: "[remote-proof]", text: "literal $(false)" }); break;
      case "verify": code = await runSend({ ...base, mode: "verify", marker: "[remote-existing]" }); break;
      case "stop": code = await runSend({ ...base, mode: "stop" }); break;
      case "command": code = await runSend({ ...base, mode: "command", command: "/model provider/example" }); break;
      case "answer": code = await runSend({ ...base, mode: "send", answer: true, text: "2" }); break;
    }
    expect(code).toBe(0);
    expect(out.at(-1)).toMatch(/LANE_SEND_OK|LANE_STOP_OK idle|COMMAND_OK hc:t7/);
    const submitted = readFileSync(logFile, "utf8");
    expect(submitted.includes("literal $(false)")).toBe(mode === "send");
    expect(submitted.trim().split("\n").length).toBe(mode === "send" || mode === "command" ? 2 : 1);
  }, 20000,
);
