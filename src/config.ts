import { accessSync, constants, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface DoriConfig {
  readonly laneWorkspace: string;
  readonly startupWaitSeconds: number;
}

export function homeDir(env: Readonly<Record<string, string | undefined>>): string {
  return env.HOME && env.HOME.length > 0 ? env.HOME : homedir();
}

export function readDoriConfig(env: Readonly<Record<string, string | undefined>>): DoriConfig {
  const configPath = env.DORI_CONFIG || join(homeDir(env), ".dori", "config.json");
  if (!existsSync(configPath)) {
    throw new Error(`dori config not found at ${configPath}`);
  }
  const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
    laneWorkspace?: unknown;
    startupWaitSeconds?: unknown;
  };
  if (typeof parsed.laneWorkspace !== "string" || !parsed.laneWorkspace.trim()) {
    throw new Error(`laneWorkspace missing in ${configPath}`);
  }
  const wait =
    typeof parsed.startupWaitSeconds === "number" && Number.isFinite(parsed.startupWaitSeconds)
      ? Math.max(0, parsed.startupWaitSeconds)
      : 180;
  return {
    laneWorkspace: parsed.laneWorkspace,
    startupWaitSeconds: wait,
  };
}

export function isWindowsInteropPath(filePath: string): boolean {
  return /^\/mnt\/[a-z]\//i.test(filePath) || /\.(?:cmd|bat|exe)$/i.test(filePath);
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, "").split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

export function listNvmNodeBins(env: Readonly<Record<string, string | undefined>>): string[] {
  const nvmDir = join(homeDir(env), ".nvm", "versions", "node");
  if (!existsSync(nvmDir)) return [];
  try {
    return readdirSync(nvmDir)
      .sort(compareSemverDesc)
      .map((ver) => join(nvmDir, ver, "bin"))
      .filter((dir) => existsSync(dir));
  } catch {
    return [];
  }
}

export interface ResolvedBinary {
  readonly path: string;
  readonly binDir: string;
}

/**
 * Resolves a Linux executable, explicitly ignoring WSL Windows interop paths (/mnt/<drive>/...).
 */
export function resolveLinuxBinary(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  explicitOverride?: string,
): ResolvedBinary | null {
  if (explicitOverride && explicitOverride.trim()) {
    const p = explicitOverride.trim();
    if (isWindowsInteropPath(p)) return null;
    if (isExecutableFile(p)) return { path: p, binDir: dirname(p) };
    return null;
  }

  const home = homeDir(env);
  const pathDirs = (env.PATH ?? "").split(":").filter((d) => d.length > 0 && !isWindowsInteropPath(d));
  const candidateDirs = [
    ...pathDirs,
    ...listNvmNodeBins(env),
    join(home, ".local", "bin"),
    join(home, ".npm-global", "bin"),
    "/usr/local/bin",
    "/usr/bin",
  ];

  const seen = new Set<string>();
  for (const dir of candidateDirs) {
    if (seen.has(dir) || isWindowsInteropPath(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, name);
    if (!isWindowsInteropPath(candidate) && isExecutableFile(candidate)) {
      return { path: candidate, binDir: dir };
    }
  }
  return null;
}

export function extractDoriCliFromBrief(briefContent: string, key: string): string {
  const marker = "<!-- dori launch: footer start -->";
  const idx = briefContent.lastIndexOf(marker);
  if (idx < 0) {
    throw new Error("dori launch footer not found in brief");
  }
  const footer = briefContent.slice(idx + marker.length);
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`with (.+?) report ${escapedKey} --kind`).exec(footer);
  if (!match?.[1]) {
    throw new Error(`dori report CLI command not found in footer for key ${key}`);
  }
  return match[1];
}

export function defaultLanePrompt(key: string, briefPath: string): string {
  return `Read and execute the lane brief at ${briefPath} in full. You are the ${key} lane; report as the brief footer says. Persist questions with dori report --kind question. When the Done signals are live, run the footer claim-done command and stay idle.`;
}
