#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.HOME ?? "";
const [command, id, ...args] = process.argv.slice(2).filter((arg) => arg !== "--json");
const state = join(home, "hc-state.json");
const initial = { status: "working", screen: "────────────\n❯\n────────────\nidle\n" };
const current = existsSync(state) ? JSON.parse(readFileSync(state, "utf8")) : initial;
let result: unknown = {};
switch (command) {
  case "get":
    result = {
      address: id, state: "live", pid: 101, cwd: home,
      status: { state: current.status, app: "omo" },
      foreground: { name: "omo", argv: ["omo"], pid: 102 },
    };
    break;
  case "read": result = { text: current.screen }; break;
  case "send": {
    const payload = args.at(-1) ?? "";
    appendFileSync(join(home, "submissions.jsonl"), JSON.stringify({ type: "message", message: {
      role: "user", content: payload,
    } }) + "\n");
    if (payload.startsWith("/model ")) current.screen = `────────────\n❯\n────────────\n${payload.slice(7)}:high\n`;
    break;
  }
  case "keys":
    if (args.includes("esc")) current.status = "idle";
    if (args.includes("ctrl+enter")) current.screen = initial.screen;
    break;
  default: throw new Error(`unsupported hc fixture operation ${command}`);
}
writeFileSync(state, JSON.stringify(current));
console.log(JSON.stringify(result));
