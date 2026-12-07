# Instruction policy migration

Validated on December 7, 2026, Bun 1.4.4.

- RED: transplanted operations suite before implementation: 0 pass, 1 fail.
  The policy entrypoint did not exist; the original operations suite passed.
- GREEN: `bun test --timeout 30000`: 63 pass, 0 fail, 306 expectations.
- Diagnostics: `bun check --no-script --typeRoots <installed-dori>/node_modules`:
  no type errors in 23 files. Existing Dori bun-types were reused.
- `bash -n src/ops/instruction.sh test/instruction.test.sh` and
  `git diff --check`: exit 0.
- Operations wrapper: `LANE_CONTROL_SOURCE=<this-checkout> bash
  ops/laptop/lane-send.test.sh` in the operations repository: all nine
  original scenario groups passed, without removing any assertion.

The transplanted suite exercises actual files and processes: malformed
headers; protected goal/metric bytes; empty body; invalid pane; four literal
numbered amendments; policy audit; temporary file cleanup; pending-question
answers; selected remote host and unhealthy exit 4; remote registry;
home-expanded config and state override; final newline edge; concurrent
number allocation; and check/verify/stop verdict passthrough.

CLI tests also execute the shipped `send --amend --check` entrypoint with
a real transcript, and refuse invalid answer/stop combinations through
both policy entry forms. Existing raw send tests still cover session
receipts, unsent input, paused sessions and Enter retry.

Self-review: preserve the existing Bash/Python flock algorithm rather than
rewrite byte-sensitive behavior; raw transport remains unchanged. Personal
remote destinations stay in deployment environment settings. The CLI is
238 nonblank, noncomment lines. New policy is 115, shell suite 205.
HEAVY tier held because this moves concurrent brief writes and session
answer policy. No plan or strict review was requested; self-review applies.

Every sandbox is removed by its EXIT trap or existing test teardown.
The live installed self-pane proof is recorded separately after merge.
