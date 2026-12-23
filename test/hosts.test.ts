import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRemoteHost, runRemoteBash } from "../src/exec.ts";
import { resolveHostEnvironment } from "../src/hosts.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(config: unknown = { hosts: {} }) {
  const home = mkdtempSync(join(tmpdir(), "lane-host-config-"));
  roots.push(home);
  const file = join(home, "hosts.json");
  writeFileSync(file, JSON.stringify(config));
  return { home, file, env: { HOME: home, LANE_HOSTS_FILE: file } };
}

test("named hosts select independent destinations instead of inherited desktop overrides", () => {
  const f = fixture({ hosts: {
    workstation: { sshHost: "user@192.0.2.10", wslDistro: "Ubuntu-24.04" },
    notebook: { sshHost: "user@192.0.2.20", wslDistro: "Ubuntu-22.04", remoteBin: "/opt/lane control/bin/lane-control" },
  } });
  for (const [name, sshHost, distro, binary] of [
    ["workstation", "user@192.0.2.10", "Ubuntu-24.04", "lane-control"],
    ["notebook", "user@192.0.2.20", "Ubuntu-22.04", "/opt/lane control/bin/lane-control"],
  ]) {
    const env = resolveHostEnvironment({ ...f.env, LANE_HOST: name,
      LANE_SSH_HOST: "old-desktop", LANE_WSL_DISTRO: "old-distro", LANE_REMOTE_BIN: "old-bin" });
    expect([env.LANE_SSH_HOST, env.LANE_WSL_DISTRO, env.LANE_REMOTE_BIN]).toEqual([sshHost, distro, binary]);
    expect(isRemoteHost(env)).toBe(true);
    expect(isRemoteHost({ ...env, LANE_IN_REMOTE: "1" })).toBe(false);
  }
});

test("host file discovery respects HOME, XDG_CONFIG_HOME, and explicit path precedence", () => {
  const f = fixture({ hosts: { custom: { sshHost: "explicit", wslDistro: "Explicit" } } });
  for (const [base, sshHost] of [[join(f.home, ".config"), "home"], [join(f.home, "xdg"), "xdg"]]) {
    if (!base || !sshHost) throw new Error("missing fixture row");
    mkdirSync(join(base, "lane-control"), { recursive: true });
    writeFileSync(join(base, "lane-control/hosts.json"), JSON.stringify({
      hosts: { custom: { sshHost, wslDistro: "Ubuntu" } },
    }));
  }
  const env = { HOME: f.home, LANE_HOST: "custom" };
  expect(resolveHostEnvironment(env).LANE_SSH_HOST).toBe("home");
  expect(resolveHostEnvironment({ ...env, XDG_CONFIG_HOME: join(f.home, "xdg") }).LANE_SSH_HOST).toBe("xdg");
  expect(resolveHostEnvironment({ ...env, XDG_CONFIG_HOME: join(f.home, "xdg"), LANE_HOSTS_FILE: f.file }).LANE_SSH_HOST).toBe("explicit");
});

test.each([undefined, "desktop", "local", "laptop"])("legacy host %s ignores named config and retains checker selection", (host) => {
  const f = fixture(null);
  const env = { ...f.env, LANE_HOST: host, LANE_SSH_HOST: "legacy", LANE_WSL_DISTRO: "legacy-distro" };
  expect(resolveHostEnvironment(env)).toEqual(env);
  expect(isRemoteHost(env)).toBe(false);
  const checker = join(f.home, ".local/bin/wsl-health-check");
  mkdirSync(join(f.home, ".local/bin"), { recursive: true });
  writeFileSync(checker, "#!/bin/sh\nexit 0\n");
  chmodSync(checker, 0o700);
  expect(isRemoteHost(env)).toBe(host === undefined || host === "desktop");
  expect(isRemoteHost({ ...env, LANE_IN_REMOTE: "1" })).toBe(false);
});

test.each(["", "-option", "../desktop", "with space", "host.name", "x\nlocal", "a".repeat(65)])(
  "invalid host name %j refuses before file lookup", (name) => {
    expect(() => resolveHostEnvironment({ LANE_HOST: name, LANE_HOSTS_FILE: "/not-present" })).toThrow("invalid LANE_HOST");
  },
);

test.each([
  null, [], {}, { hosts: [] }, { hosts: {}, typo: true },
  { hosts: { local: { sshHost: "a", wslDistro: "Ubuntu" } } },
  { hosts: { "../bad": { sshHost: "a", wslDistro: "Ubuntu" } } },
  { hosts: { custom: null } },
  { hosts: { custom: { sshHost: "a" } } },
  { hosts: { custom: { sshHost: 4, wslDistro: "Ubuntu" } } },
  { hosts: { custom: { sshHost: "-bad-option", wslDistro: "Ubuntu" } } },
  { hosts: { custom: { sshHost: "a b", wslDistro: "Ubuntu" } } },
  { hosts: { custom: { sshHost: "a", wslDistro: "Ubuntu;echo nope" } } },
  { hosts: { custom: { sshHost: "a", wslDistro: "Ubuntu", remoteBin: "../relative" } } },
  { hosts: { custom: { sshHost: "a", wslDistro: "Ubuntu", remoteBin: "/bin/a\nb" } } },
  { hosts: { custom: { sshHost: "a", wslDistro: "Ubuntu", unknown: true } } },
].map((config) => ({ config })))("malformed host configuration %j fails closed", ({ config }) => {
  const f = fixture(config);
  expect(() => resolveHostEnvironment({ ...f.env, LANE_HOST: "custom" })).toThrow();
});

test("missing, invalid JSON, and unknown host configurations never become local execution", () => {
  const f = fixture();
  expect(() => resolveHostEnvironment({ ...f.env, LANE_HOST: "unlisted" })).toThrow("unknown LANE_HOST");
  writeFileSync(f.file, "{broken");
  expect(() => resolveHostEnvironment({ ...f.env, LANE_HOST: "custom" })).toThrow("cannot read host config");
  rmSync(f.file);
  expect(() => resolveHostEnvironment({ ...f.env, LANE_HOST: "custom" })).toThrow("cannot read host config");
  // Object prototype keys are not configured hosts.
  writeFileSync(f.file, '{"hosts":{}}');
  expect(() => resolveHostEnvironment({ ...f.env, LANE_HOST: "constructor" })).toThrow("unknown LANE_HOST");
});

test.each([
  { LANE_SSH_HOST: "-option", LANE_WSL_DISTRO: "Ubuntu" },
  { LANE_SSH_HOST: "host", LANE_WSL_DISTRO: "Ubuntu & other" },
])("legacy remote environment %j rejects unsafe tokens before executing SSH", async (env) => {
  let executed = false;
  await expect(runRemoteBash(async () => {
    executed = true;
    return { code: 0, stdout: "", stderr: "" };
  }, "true\n", env)).rejects.toThrow("invalid LANE_");
  expect(executed).toBe(false);
});
