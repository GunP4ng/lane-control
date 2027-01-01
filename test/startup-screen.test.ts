import { describe, expect, test } from "bun:test";
import { startupScreenError } from "../src/adapters/startup.ts";

describe("startupScreenError", () => {
  test("ignores a rotating banner tip that mentions a rate limit", () => {
    expect(startupScreenError("v19.8.9\n   Tip: Hit a Codex rate limit? `/usage reset` spends a saved reset credit\n")).toBeNull();
  });

  test("still reports a real rate limit under a tip", () => {
    expect(startupScreenError("  Tip: Hit a Codex rate limit?\n  Error: rate limit reached\n")).toBe("Error: rate limit reached");
  });
});
