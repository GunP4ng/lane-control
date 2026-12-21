#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const home = process.env.HOME;
if (!home) throw new Error("fixture HOME missing");
const state = join(home, "submission");
const args = Bun.argv.slice(2);
switch (args[1]) {
  case "get":
    console.log(JSON.stringify({ result: { pane: {
      pane_id: "w1:p1", cwd: "/tmp/remote-qa", agent: "pi", agent_status: "working",
    } } }));
    break;
  case "read":
    console.log("❯\n───\nworking");
    break;
  case "send-text":
    appendFileSync(join(home, "submissions"), "sent\n");
    writeFileSync(state, args[3] ?? "");
    break;
  case "send-keys": {
    const dir = join(home, ".omo/agent/sessions/--tmp-remote-qa--");
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "fixture.jsonl");
    writeFileSync(log, JSON.stringify({ type: "message", timestamp: new Date().toISOString(),
      message: { role: "user", content: readFileSync(state, "utf8") } }) + "\n");
    if (existsSync(join(home, "native"))) appendFileSync(log, JSON.stringify({
      type: "message", timestamp: new Date().toISOString(), message: {
        role: "toolResult", toolName: "workflow",
        details: { kind: "started", reused: false, run_id: "dag_1234-abcd" },
      },
    }) + "\n");
    break;
  }
  default:
    throw new Error(`unexpected fixture command: ${args.join(" ")}`);
}
