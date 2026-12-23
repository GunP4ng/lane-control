import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homeDir } from "./config.ts";

type Env = Readonly<Record<string, string | undefined>>;
type Host = {
  readonly sshHost: string;
  readonly wslDistro: string;
  readonly remoteBin: string;
};

export class HostConfigError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hostName(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value)) {
    throw new HostConfigError(`invalid LANE_HOST: ${value}`);
  }
  return value;
}

export function isBuiltinHost(name: string): boolean {
  return name === "local" || name === "laptop" || name === "desktop";
}

/** These tokens also cross the Windows SSH command parser, not just Bash. */
export function validateRemoteDestination(sshHost: string, distro: string): void {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.@:[\]-]*$/.test(sshHost)) {
    throw new HostConfigError("invalid LANE_SSH_HOST: expected an SSH alias or user@host");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(distro)) {
    throw new HostConfigError("invalid LANE_WSL_DISTRO: expected a single WSL distribution name");
  }
}

function parseHosts(value: unknown): ReadonlyMap<string, Host> {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "hosts") || !isRecord(value.hosts)) {
    throw new HostConfigError('host config must be an object containing only a "hosts" map');
  }
  const hosts = new Map<string, Host>();
  for (const [name, entry] of Object.entries(value.hosts)) {
    hostName(name);
    if (isBuiltinHost(name)) throw new HostConfigError(`reserved host name in config: ${name}`);
    if (!isRecord(entry) || Object.keys(entry).some((key) =>
      !["sshHost", "wslDistro", "remoteBin"].includes(key))) {
      throw new HostConfigError(`invalid host settings: ${name}`);
    }
    const { sshHost, wslDistro, remoteBin = "lane-control" } = entry;
    if (typeof sshHost !== "string" || typeof wslDistro !== "string") {
      throw new HostConfigError(`host ${name} requires sshHost and wslDistro strings`);
    }
    validateRemoteDestination(sshHost, wslDistro);
    if (typeof remoteBin !== "string" || !remoteBin.trim() ||
      /\p{Cc}/u.test(remoteBin) ||
      !(remoteBin.startsWith("/") || /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(remoteBin))) {
      throw new HostConfigError(`host ${name} remoteBin must be an absolute Linux path or command name`);
    }
    hosts.set(name, { sshHost, wslDistro, remoteBin });
  }
  return hosts;
}

/** Built-ins deliberately do not read the file: their defaults and env overrides stay unchanged. */
export function resolveHostEnvironment(env: Env): Env {
  const name = hostName(env.LANE_HOST ?? "desktop");
  if (isBuiltinHost(name)) return env;
  const file = env.LANE_HOSTS_FILE ??
    join(env.XDG_CONFIG_HOME || join(homeDir(env), ".config"), "lane-control", "hosts.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new HostConfigError(`cannot read host config ${file}: ${error.message}`);
  }
  const host = parseHosts(parsed).get(name);
  if (!host) throw new HostConfigError(`unknown LANE_HOST: ${name} (not configured in ${file})`);
  // A wrapper's legacy desktop defaults must never redirect a named destination.
  return {
    ...env, LANE_HOST: name, LANE_SSH_HOST: host.sshHost,
    LANE_WSL_DISTRO: host.wslDistro, LANE_REMOTE_BIN: host.remoteBin,
  };
}
