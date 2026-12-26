import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultRunner } from "../src/exec.ts";
import { namedHostsFixture } from "./fixtures/named-hosts.ts";

test.each(["workstation", "notebook"])(
  "real CLI routes launch, Korean send, amendment, status, and official close only to %s", async (name) => {
    using f = namedHostsFixture();
    const target = f.targets.find((entry) => entry.name === name);
    if (!target) throw new Error("missing target");
    const env = { ...f.env, LANE_HOST: name };
    const cli = (args: readonly string[]) => defaultRunner([join(f.repo, "bin/lane-control"), ...args], { env });
    const launched = await defaultRunner([join(f.repo, "bin/lane-control"),
      "launch", "--host", name, "route-proof", "이름 있는 장비",
      f.brief, target.home, "done.json", "none", "omo:fixture-model"],
    { env: { ...env, LANE_HOST: "unconfigured" } });
    expect(launched.code).toBe(0);
    expect(launched.stderr).toBe("");
    expect(launched.stdout).toContain("LAUNCHED route-proof session=hc:t7\nPANE=hc:t7\nSTARTUP_OK route-proof hc:t7 model=fixture/fixture-model");
    expect(f.read(join(target.home, "brief-route-proof.md"))).toBe(f.read(f.brief));
    expect(f.read(join(target.home, "launch-runtime"))).toBe("hc");

    const body = "한글 지시: '인용'과 $(false)를 문자 그대로 처리한다.";
    const sent = await cli(["send", "--timeout", "0", "--marker", "[named-host-proof]", "--text", body, "hc:t7"]);
    expect(sent.code).toBe(0);
    expect(sent.stdout).toContain("LANE_SEND_OK");
    const submitted: unknown = JSON.parse(f.read(join(target.home, "submissions.jsonl")).trim());
    expect(submitted).toEqual({ type: "message", message: { role: "user", content: `[named-host-proof]\n${body}` } });
    const verified = await cli(["send", "--verify", "--timeout", "0", "hc:t7", "[named-host-proof]"]);
    expect(verified.code).toBe(0);
    expect(verified.stdout).toContain("LANE_SEND_OK");
    const command = await cli(["send", "--command", "--timeout", "0", "hc:t7", "/model provider/example"]);
    expect(command.code).toBe(0);
    expect(command.stdout).toContain("COMMAND_OK hc:t7");
    const stopped = await cli(["send", "--stop", "hc:t7"]);
    expect(stopped.code).toBe(0);
    expect(stopped.stdout).toContain("LANE_STOP_OK idle");

    const instruction = join(f.root, "amend.md");
    writeFileSync(instruction, "GAP: routing proof\nCONFLICT: none\nOWNER: lead\n한글 추가 단계.\n");
    const amended = await cli(["send", "--amend", "hc:t7", instruction]);
    expect(amended.code).toBe(0);
    expect(amended.stdout).toContain("LANE_SEND_OK");
    expect(f.read(join(target.home, "brief-route-proof.md"))).toContain("한글 추가 단계.");
    expect(f.read(join(target.home, "submissions.jsonl"))).toContain("추가 단계 1을 읽고");

    const before = await cli(["status", "--host", name, "route-proof"]);
    expect(before.code).toBe(0);
    expect(before.stdout).toContain("route-proof\tdori=working\tpane=idle\tmismatch=no\tdone=missing");
    const closed = await cli(["close", "--host", name, "route-proof", "--stopped", "시험 완료"]);
    expect(closed.code).toBe(0);
    expect(closed.stdout).toContain("CLOSED route-proof");
    expect(JSON.parse(f.read(join(target.home, "done.json")))).toEqual({ done: true, result: "stopped", note: "시험 완료" });
    expect(JSON.parse(f.read(join(target.home, ".dori/state/lanes/route-proof.json"))).status).toBe("closed");
    expect(f.read(join(target.home, "closed-terminal"))).toBe("kill\nrm\n");
    for (const other of f.targets.filter((entry) => entry.name !== name)) {
      expect(f.read(join(other.home, "submissions.jsonl"))).toBe("");
      expect(existsSync(join(other.home, ".dori/state/lanes/route-proof.json"))).toBe(false);
    }
    expect(existsSync(join(f.local, "state/lanes/route-proof.json"))).toBe(false);
    expect(existsSync(join(f.local, "done.json"))).toBe(false);
  }, 30000,
);

test.each(["launch", "send", "status", "close", "amend"])(
  "unknown named host refuses %s before SSH or local mutations", async (action) => {
    using f = namedHostsFixture();
    const env = { ...f.env, LANE_HOST: "unconfigured" };
    const args = action === "launch"
      ? ["launch", "no", "no", f.brief, join(f.local, "work"), "done.json", "none", "omo:model"]
      : action === "send" ? ["send", "--text", "hello", "hc:t7"]
      : action === "amend" ? ["send", "--amend", "hc:t7", f.brief]
      : [action, "absent"];
    const result = await defaultRunner([join(f.repo, "bin/lane-control"), ...args], { env });
    expect(result.code).toBe(action === "amend" ? 1 : 2);
    expect(result.stdout + result.stderr).toContain("unknown LANE_HOST");
    expect(existsSync(join(f.root, "routes.jsonl"))).toBe(false);
    expect(existsSync(join(f.local, "work"))).toBe(false);
    expect(existsSync(join(f.local, ".local/state/lane-send.log"))).toBe(false);
  },
);

test("explicit empty --host is rejected instead of falling back to LANE_HOST", async () => {
  using f = namedHostsFixture();
  const result = await defaultRunner([join(f.repo, "bin/lane-control"), "status", "--host", ""], { env: f.env });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("invalid LANE_HOST");
  expect(existsSync(join(f.root, "routes.jsonl"))).toBe(false);
});

test("failed named-host SSH launch never falls back to a local lane", async () => {
  using f = namedHostsFixture();
  writeFileSync(f.config, JSON.stringify({ hosts: {
    workstation: { sshHost: "unreachable-fixture", wslDistro: "Ubuntu-24.04" },
  } }));
  const result = await defaultRunner([join(f.repo, "bin/lane-control"), "launch",
    "no-fallback", "no fallback", f.brief, join(f.local, "work"), "done.json", "none", "omo:model"],
  { env: f.env });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("unexpected SSH/WSL target");
  expect(existsSync(join(f.local, "work"))).toBe(false);
  expect(existsSync(join(f.local, "state/lanes/no-fallback.json"))).toBe(false);
});
