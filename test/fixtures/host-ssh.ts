#!/usr/bin/env bun
// Wire fixture only: distinct Windows SSH/WSL destinations execute real target Bash and lane-control.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [option, timeout, destination, command] = Bun.argv.slice(2);
const root = process.env.HOST_FIXTURE_ROOT;
if (!root) throw new Error("missing HOST_FIXTURE_ROOT");
const targets: unknown = JSON.parse(readFileSync(join(root, "targets.json"), "utf8"));
if (!Array.isArray(targets)) throw new Error("invalid fixture targets");
type Target = { readonly sshHost: string; readonly wslDistro: string; readonly home: string };
function isTarget(value: unknown): value is Target {
  return typeof value === "object" && value !== null &&
    "sshHost" in value && typeof value.sshHost === "string" &&
    "wslDistro" in value && typeof value.wslDistro === "string" &&
    "home" in value && typeof value.home === "string";
}
const target = targets.filter(isTarget).find((entry) => entry.sshHost === destination);
if (!target || option !== "-o" || timeout !== "ConnectTimeout=10" ||
  command !== `wsl --cd ~ -d ${target.wslDistro} -- bash -s`) {
  throw new Error("unexpected SSH/WSL target");
}
appendFileSync(join(root, "routes.jsonl"), JSON.stringify({ destination, command }) + "\n");
const child = Bun.spawn(["bash", "-s"], {
  env: {
    ...process.env, HOME: target.home,
    PATH: `${target.home}/.local/bin:${process.env.PATH}`,
    DORI_CONFIG: join(target.home, ".dori/config.json"),
    DORI_STATE_DIR: join(target.home, ".dori/state"),
    OMO_SESSIONS_DIR: join(target.home, "sessions"),
    LANE_HOST: "invalid-target-ambient-host",
    LANE_HOSTS_FILE: join(root, "must-not-load-target-config"),
  },
  stdin: Bun.stdin, stdout: "inherit", stderr: "inherit", timeout: 20_000,
});
process.exit(await child.exited);
