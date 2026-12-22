import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lane-control-cli-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const repoRoot = resolve(import.meta.dir, "..");

async function runBin(binName: string, args: string[], env?: Record<string, string>) {
  const child = Bun.spawn([join(repoRoot, "bin", binName), ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout, stderr };
}

describe("CLI bin entrypoints", () => {
  test("lane-control --help exits 0 and documents launch, send, and close", async () => {
    const res = await runBin("lane-control", ["--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("lane-control launch");
    expect(res.stdout).toContain("lane-control send");
    expect(res.stdout).toContain("--command");
    expect(res.stdout).toContain("--force-amend");
    expect(res.stdout).toContain("lane-control close");
  });

  test("lane-launch rejects wrong arg count with exit 2", async () => {
    const res = await runBin("lane-launch", ["only-one-arg"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("usage: lane-launch");
  });

  test("lane-send --check works via bin wrapper for agy and omp", async () => {
    const root = makeTempDir();
    const agyDir = join(root, "agy");
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(
      join(agyDir, "transcript.jsonl"),
      JSON.stringify({ type: "USER_INPUT", content: "[m1] hi" }) + "\n",
    );
    const screen = join(root, "screen.txt");
    writeFileSync(screen, "───\n> Auto mode: edits & safe commands auto-approved\n───\n");

    const res = await runBin("lane-send", ["--check", "--harness", "agy", agyDir, "[m1]", screen]);
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("LANE_SEND_OK");

    const ompSessions = join(root, "omp-agent", "sessions", "-tmp-x");
    mkdirSync(ompSessions, { recursive: true });
    writeFileSync(
      join(ompSessions, "session.jsonl"),
      [
        JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/tmp/x" }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: [{ type: "text", text: "[m2] hi" }] },
        }),
      ].join("\n") + "\n",
    );
    const ompScreen = join(root, "omp-screen.txt");
    writeFileSync(ompScreen, " π > ◔ model\n╰─\n");
    const ompRes = await runBin(
      "lane-send",
      ["--check", "--harness", "omp", join(root, "omp-agent", "sessions"), "[m2]", ompScreen],
      { PI_CODING_AGENT_DIR: join(root, "omp-agent") },
    );
    expect(ompRes.code).toBe(0);
    expect(ompRes.stdout.trim()).toBe("LANE_SEND_OK");
  });

  test("lane-control send --command rejects non-allowlisted input before touching a pane", async () => {
    const refused = await runBin("lane-control", ["send", "--command", "w1:p1", "/stop"], { LANE_HOST: "local" });
    expect(refused.code).toBe(2);
    expect(refused.stdout).toMatch(/^COMMAND_REFUSED /);
    expect(refused.stderr).toBe("");
    const usage = await runBin("lane-control", ["send", "--command", "w1:p1"], { LANE_HOST: "local" });
    expect(usage.code).toBe(2);
    expect(usage.stdout).toContain("COMMAND_REFUSED usage");
  });

  test("lane-close rejects missing key with exit 2", async () => {
    const res = await runBin("lane-close", []);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("usage: lane-close");
  });

  test.each([
    ["--workflow", "unknown"],
    ["--workflow", "mass-ulw", "--workflow-timeout", "-1"],
    ["--workflow-timeout", "1"],
    ["--workflow", "mass-ulw", "--command"],
    ["--workflow", "mass-ulw", "--harness", "codex"],
  ].map((args) => ({ args })))("lane-send rejects invalid workflow options before touching a pane: %j", async ({ args }) => {
    const res = await runBin("lane-send", [...args, "w1:p1", "missing-instruction"], { LANE_HOST: "local" });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("workflow");
    expect(res.stdout).toBe("");
  });

  test("amend preserves check delivery receipts and answer mode refusals", async () => {
    const root = makeTempDir();
    const session = join(root, "session");
    mkdirSync(session);
    writeFileSync(join(session, "transcript.jsonl"),
      JSON.stringify({ type: "USER_INPUT", content: "[policy-check] accepted" }) + "\n");
    const screen = join(root, "screen");
    writeFileSync(screen, "───\n> Auto mode: edits & safe commands auto-approved\n───\n");
    const checked = await runBin("lane-control",
      ["send", "--amend", "--check", "--harness", "agy", session, "[policy-check]", screen],
      { LANE_HOST: "local" });
    expect(checked).toEqual({ code: 0, stdout: "LANE_SEND_OK\n", stderr: "" });
    for (const flag of ["--answer", "--amend"]) {
      const args = flag === "--answer" ? ["--answer", "--stop", "w1:p1"]
        : ["--amend", "--answer", "--stop", "w1:p1"];
      const refused = await runBin("lane-control", ["send", ...args], { LANE_HOST: "local" });
      expect(refused.code).toBe(1);
      expect(refused.stdout).toContain("LANE_SEND_FAIL --answer requires");
    }
  });
});
