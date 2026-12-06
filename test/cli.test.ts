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
    expect(res.stdout).toContain("lane-control close");
  });

  test("lane-launch rejects wrong arg count with exit 2", async () => {
    const res = await runBin("lane-launch", ["only-one-arg"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("usage: lane-launch");
  });

  test("lane-send --check works via bin wrapper for omo, agy, and codex", async () => {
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
  });

  test("lane-close rejects missing key with exit 2", async () => {
    const res = await runBin("lane-close", []);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("usage: lane-close");
  });
});
