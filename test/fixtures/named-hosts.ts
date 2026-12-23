import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { shellQuote } from "../../src/exec.ts";

export function namedHostsFixture(remoteRepo?: string) {
  const root = mkdtempSync(join(tmpdir(), "lane-named-hosts-"));
  const local = join(root, "local");
  const bin = join(local, ".local/bin");
  mkdirSync(bin, { recursive: true });
  const repo = resolve(import.meta.dir, "../..");
  const scripts = process.env.DORI_SCRIPTS_DIR ??
    join(homedir(), ".bun/install/global/node_modules/dori-mode-scripts/src");
  const realDori = Bun.which("dori");
  if (!realDori) throw new Error("official dori is required by the existing lifecycle suite");
  const install = (path: string, script: string) => {
    writeFileSync(path, script);
    chmodSync(path, 0o700);
  };
  install(join(bin, "ssh"), `#!/bin/sh\nexec bun ${shellQuote(join(import.meta.dir, "host-ssh.ts"))} "$@"\n`);
  const targets = [
    { name: "workstation", sshHost: "user@192.0.2.10", wslDistro: "Ubuntu-24.04" },
    { name: "notebook", sshHost: "user@192.0.2.20", wslDistro: "Ubuntu-22.04" },
  ].map((target) => {
    const home = join(root, target.name);
    const targetBin = join(home, ".local/bin");
    const remoteBin = join(targetBin, "lane control's binary");
    mkdirSync(targetBin, { recursive: true });
    mkdirSync(join(home, ".dori/state/lanes"), { recursive: true });
    writeFileSync(join(home, ".dori/config.json"), JSON.stringify({
      stateDir: join(home, ".dori/state"), defaultCwd: home, laneWorkspace: "fixture",
    }));
    install(remoteBin, `#!/bin/sh\nexec bun ${shellQuote(join(remoteRepo ?? repo, "src/cli.ts"))} "$@"\n`);
    install(join(targetBin, "dori"), `#!/bin/sh\nexec bun ${shellQuote(join(import.meta.dir, "host-dori.ts"))} "$@"\n`);
    install(join(targetBin, "hc"), `#!/bin/sh
if [ "$1" = "--json" ] && { [ "$2" = "kill" ] || [ "$2" = "rm" ]; }; then
  printf '%s\\n' "$2" >> "$HOME/closed-terminal"
  printf '{}\\n'
else
  exec bun ${shellQuote(join(import.meta.dir, "hc.ts"))} "$@"
fi
`);
    const sessions = join(home, "sessions", `--${home.replace(/^\/+|\/+$/g, "").replace(/\//g, "-")}--`);
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(home, "submissions.jsonl"), "");
    symlinkSync(join(home, "submissions.jsonl"), join(sessions, "messages.jsonl"));
    return { ...target, home, remoteBin };
  });
  writeFileSync(join(root, "targets.json"), JSON.stringify(targets));
  const config = join(root, "hosts.json");
  writeFileSync(config, JSON.stringify({ hosts: Object.fromEntries(targets.map((target) => [
    target.name, { sshHost: target.sshHost, wslDistro: target.wslDistro, remoteBin: target.remoteBin },
  ])) }));
  const brief = join(root, "input.md");
  writeFileSync(brief, "## 최종 목표\n유지한다.\n## 성공 지표\n검증한다.\n## 할 일\n문자 그대로 $(false).\n");
  const env = {
    ...process.env, HOME: local, PATH: `${bin}:${process.env.PATH}`,
    LANE_HOSTS_FILE: config, LANE_HOST: "workstation", LANE_IN_REMOTE: "",
    LANE_SSH_HOST: "wrong-legacy-default", LANE_WSL_DISTRO: "Wrong-Legacy",
    LANE_REMOTE_BIN: "/wrong/legacy/bin", LANE_RUNTIME: "hc",
    DORI_SCRIPTS_DIR: scripts, HOST_FIXTURE_DORI: realDori, HOST_FIXTURE_ROOT: root,
    DORI_CONFIG: join(local, "config.json"), DORI_STATE_DIR: join(local, "state"),
  };
  return {
    root, local, repo, config, brief, env, targets,
    read: (path: string) => readFileSync(path, "utf8"),
    [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }),
  };
}
