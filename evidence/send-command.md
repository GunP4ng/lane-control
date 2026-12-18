# send --command

Scope: brief item 2 only. No live pane input, lane launches, or merges.

Validated on December 18, 2026, Bun 1.4.4.

## Commands and results

- `bun test --timeout 30000`: exit 0, 97 pass, 0 fail, 443 expect() calls, 12 files.
- `bunx tsc --noEmit --typeRoots <installed-dori>/node_modules`: exit 0.
- `git diff --check`: exit 0.
- CLI fixture with a fake `herdr` executable and isolated `HOME` (no real panes):

```text
MODEL: {"code":0,"stdout":"COMMAND_OK w5Q:p12 /model chatgpt-subscription/gpt-6.1-sol gpt-6.1-sol\n","stderr":""}
HERDR_GATED: "1"
PANE_RUN_ARGV_COMMAND: "/model chatgpt-subscription/gpt-6.1-sol"
CALLS: ["pane get w5Q:p12","pane read w5Q:p12 --source visible --format text","pane run w5Q:p12 /model chatgpt-subscription/gpt-6.1-sol","pane read w5Q:p12 --source visible --format text"]
LOG_AFTER_MODEL:
2026-12-18T16:51:09Z w5Q:p12 command
/model chatgpt-subscription/gpt-6.1-sol
COMMAND_OK w5Q:p12 /model chatgpt-subscription/gpt-6.1-sol gpt-6.1-sol
INVALID: {"code":2,"stdout":"COMMAND_REFUSED command is not in the allowlist (/model <provider/model>, /account <provider> pin <name>, /fast on|off)\n","stderr":""} callsDelta=0
UNCONFIRMED: {"code":1,"stdout":"COMMAND_UNCONFIRMED w5Q:p12 /fast off footer still shows the fast marker ⚡ (footer: ~/work • 10K/200K (5%) • (chatgpt-subscription) ⚡ gpt-6-sol:low • effort low)\n","stderr":""}
```

The invalid command used zero pane calls. Both sent commands appear in the local
`~/.local/state/lane-send.log` with the same three-line receipt shape.

## Self-review

- Allowlist is exact and single-line; invalid commands return exit 2 before any
  runner call or log write.
- Raw delivery uses the existing `herdrPaneRun` helper (`herdr pane run` with
  `HERDR_GATED=1`), not the instruction marker wrapper.
- Footer matching uses the primary footer line below the prompt box, so echoed
  command text in the prompt or fallback/extension status lines cannot satisfy
  model or `⚡` checks. Verified read-only against a live omo screen layout
  including a model id containing `/`.
- `--timeout` is bounded; `/fast off` requires marker absence; unconfirmed paths
  return exit 1 and record their receipt.
- Desktop transport forwards `--command` and records the returned receipt in the
  local log. No plan or strict review was requested; LIGHT tier held because the
  change extends the existing send path without new layers, schema, or
  concurrency behavior.
- Tests use fixture pane output only; fixture directories are removed by
  `afterEach`.
