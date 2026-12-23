import { readFileSync } from "node:fs";
import { defaultRunner, runRemoteBash } from "../exec.ts";
import { resolveHostEnvironment } from "../hosts.ts";

// The policy shell also runs standalone. Keep its destination parser in TypeScript.
try {
  const env = resolveHostEnvironment(process.env);
  const script = Bun.argv[2];
  if (script !== undefined) {
    const name = env.LANE_HOST ?? "desktop";
    // Legacy amendments always use SSH for desktop, even without the health-check executable.
    const remote = name !== "local" && name !== "laptop" && env.LANE_IN_REMOTE !== "1";
    const result = remote
      ? await runRemoteBash(defaultRunner, readFileSync(script, "utf8"), env)
      : await defaultRunner(["bash", script], { env });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exit(result.code);
  }
} catch (error) {
  if (!(error instanceof Error)) throw error;
  console.error(`LANE_SEND_FAIL ${error.message}`);
  process.exit(1);
}
