#!/usr/bin/env bun
// Launch-only fixture: records the target launch. Close delegates to installed official dori.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeStartupSession } from "./startup-session.ts";

const [action, key, ...args] = Bun.argv.slice(2);
const home = process.env.HOME;
if (!home || !key) throw new Error("missing launch fixture context");
if (action !== "launch") {
  const real = process.env.HOST_FIXTURE_DORI;
  if (!real) throw new Error("missing official dori path");
  const child = Bun.spawn([real, action ?? "", key, ...args], {
    env: process.env, stdin: "ignore", stdout: "inherit", stderr: "inherit", timeout: 20_000,
  });
  process.exit(await child.exited);
}
function option(name: string): string {
  const value = args[args.indexOf(name) + 1];
  if (!args.includes(name) || !value) throw new Error(`missing ${name}`);
  return value;
}
const state = join(home, ".dori/state/lanes");
mkdirSync(state, { recursive: true });
writeFileSync(join(state, `${key}.json`), JSON.stringify({
  key, title: option("--title"), brief: option("--brief"), done: option("--done"),
  cwd: option("--cwd"), thread: option("--thread"), status: "working",
  openedAt: new Date().toISOString(),
  sessionRef: { runtime: "hc", id: "t7" }, pane: "hc:t7",
}));
writeStartupSession("omo", home, option("--cwd"), `fixture/${option("--model")}`, "medium",
  `Read and execute the lane brief at ${option("--brief")} in full.`, undefined, process.env);
writeFileSync(join(home, "launch-runtime"), process.env.DORI_RUNTIME ?? "");
console.log(`LAUNCHED ${key} session=hc:t7`);
