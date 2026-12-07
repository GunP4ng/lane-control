# Working lane effort regression

Scope: brief item 2 only. No live agent launches or security target runs.

Diagnosis: the omo launch path returns any nonzero dori result before resolving
the pane or invoking adapter readiness. Dori reports STARTUP_NO_GOAL with exit 3
even for a running agent when its goal marker is invisible. The existing omo
adapter already cycles and verifies effort, but never receives these lanes.

Hypotheses checked:
- Early return before readiness: reproduced by the launch fixture returning
  STARTUP_NO_GOAL after a simulated 190-second wait.
- Effort footer matching: existing successful stepping and failure tests retained.
- Pane state/trust failure: negative fixture cases must retain exit 3 without keys.

Artifacts: fixture directories and child scripts are owned by the existing
afterEach cleanup. Evidence output stays here; no new agent lanes are created.

New tests protect concurrent CLI delivery for both omo agent identifiers,
rejection of nonworking/foreign/trust/error states, and unverified effort failure.
The old code must fail the success and effort-failure cases before the fix.

## Commands and results

All commands and fixture children use:

```sh
export TMPDIR=/tmp/tmp.gRG8L7PYOx
export NODE_COMPILE_CACHE=/tmp/tmp.gRG8L7PYOx/node-compile-cache
export BUN_RUNTIME_TRANSPILER_CACHE_PATH=/tmp/tmp.gRG8L7PYOx/bun-transpiler
```

From the checkout root:

| Command | Evidence | Result |
| --- | --- | --- |
| `bun test --timeout 30000 ./test/launch.test.ts -t 'concurrent working omo\|missing-goal'` before fix | `red.txt` | exit 1; 1 pass, 2 fail (received 3 instead of 0 and 5) |
| Same command after fix | `green.txt` | exit 0; 3 pass, 0 fail |
| `bun test --timeout 30000` | `full-test.txt` | exit 0; 43 pass, 0 fail, 217 assertions, 6 files |
| `bun run typecheck` | `typecheck.txt` | exit 0, no diagnostics |

Initial type checking lacked `bun-types` (`check-baseline.txt`). Local,
uncommitted verification dependencies were installed with
`bun add --dev --no-save typescript bun-types` (`typecheck-setup.txt`).
No manifest, lockfile, installed application, or global configuration changed.
Output paths are redacted to `<repo>` and `<qa-tmp>`.

## Self-review and limits

- Root cause: `src/ops/launch.ts:228` previously returned the dori failure before
  invoking `omoAdapter.waitReady` (`src/adapters/omo.ts:118`).
- The recovery accepts only exit 3 with the exact lane key and launched pane in
  the STARTUP_NO_GOAL line, then reads current agent identity/status and screen.
- Existing effort stepping and footer verification remain the single owner of
  requested effort. A failed footer check still returns 5.
- The concurrent test invokes two real bin/lane-launch processes, each using
  isolated fake dori/herdr executables. It checks EFFORT_OK and actual key writes.
  The simulated dori result matches its observed CLI contract; no real 190-second
  wait or paid agent session is run.
- All original tests remain intact. The existing large launch and test files
  stay in place to honor the requested smallest scope; no unrelated split.
- Fixtures use the existing afterEach cleanup. No persistent fixture processes
  are started; each CLI child is awaited before its directory is removed.
