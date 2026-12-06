import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClose } from "../src/ops/close.ts";
import type { Runner } from "../src/types.ts";

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lane-control-close-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("lane-control close", () => {
  test("delegates directly to official dori close and forwards options and exit code", async () => {
    const calls: string[][] = [];
    const runner: Runner = async (argv) => {
      calls.push([...argv]);
      return {
        code: 0,
        stdout: 'SIGNAL OK  file /tmp/done.json json:.done=true -> matched\nCLOSED demo {}\n',
        stderr: "",
      };
    };

    const out: string[] = [];
    const code = await runClose({
      key: "demo",
      note: "verified",
      lesson: "always check",
      evidence: "/tmp/done.json",
      host: "local",
      runner,
      env: { HOME: makeTempDir() },
      out: (l) => out.push(l),
      err: (l) => out.push(l),
    });

    expect(code).toBe(0);
    expect(calls).toEqual([
      ["dori", "close", "demo", "--note", "verified", "--lesson", "always check", "--evidence", "/tmp/done.json"],
    ]);
    expect(out.join("\n")).toContain("CLOSED demo");
  });

  test("preserves exit 2 when official dori close refuses because Done signal is not live", async () => {
    const runner: Runner = async () => ({
      code: 2,
      stdout: "SIGNAL NOT file /tmp/done.json json:.done=true -> missing\nREFUSED demo: a Done signal is not live\n",
      stderr: "",
    });

    const out: string[] = [];
    const code = await runClose({
      key: "demo",
      host: "local",
      runner,
      env: { HOME: makeTempDir() },
      out: (l) => out.push(l),
    });

    expect(code).toBe(2);
    expect(out.join("\n")).toContain("REFUSED demo");
  });

  test("refuses remote close with exit 4 when wsl-health-check fails", async () => {
    const home = makeTempDir();
    const binDir = join(home, ".local", "bin");
    mkdirSync(binDir, { recursive: true });
    const checker = join(binDir, "wsl-health-check");
    writeFileSync(checker, "#!/bin/sh\nexit 1\n");
    chmodSync(checker, 0o755);

    const out: string[] = [];
    const code = await runClose({
      key: "demo",
      host: "desktop",
      env: { HOME: home },
      out: (l) => out.push(l),
    });

    expect(code).toBe(4);
    expect(out[0]).toContain("desktop WSL unhealthy");
  });
});
