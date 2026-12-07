import { expect, test } from "bun:test";
import { join } from "node:path";

test("operations instructions preserve policy, brief bytes and delivery results", async () => {
  const child = Bun.spawn(["bash", join(import.meta.dir, "instruction.test.sh")], {
    env: process.env, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect({ code, stderr, stdout }).toMatchObject({ code: 0, stderr: "" });
}, 30000);
