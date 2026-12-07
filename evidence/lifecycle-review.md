# Lifecycle verification

Baseline `bun test ./test/lifecycle.test.ts --timeout 30000`: 13 failures because
status and stopped were unavailable (lifecycle-red.txt).
The first implementation passed all 13 (lifecycle-green.txt). Three additional
cases cover unfinished JSON, home-qualified files and home-expanded config.
Final `bun test --timeout 30000`: 59 pass, 0 fail (lifecycle-full.txt).

Typecheck: `bun check --no-script --typeRoots "$RUN_TMP/node_modules"`:
no errors in 22 files (lifecycle-typecheck.txt). The checkout has no type
dependencies, so bun-types@1.4.5 was installed only in the disposable run directory.
Production dependencies and deployed installations were unchanged.

Real CLI invocation on the existing registry:
`bin/lane-status lc-close --host local`, exit 0:

```text
lc-close	dori=working	done=missing	[{"signal":"file /home/gunp4ng/working/lc-close-20261207/done.json json:.done=true","ok":false,"detail":"missing: /home/gunp4ng/working/lc-close-20261207/done.json"}]
```

Lifecycle tests run the shipped CLI in separate processes with the installed
official dori modules and real official `dori close`. Isolated registries contain
no agent sessions or worktrees, so they cannot close an operational lane.
The desktop scenario drives the real SSH/WSL shell script through an isolated
transport fixture with a different HOME/config/registry. Actual deployment to
both devices is reserved for the lead.

Self-review: strict single-file predicate, no lane.cwd path inference, completed
bytes preserved, JSON reasons and shell argv kept literal, registry state separate
from live signal results. No screen inspection participates in status or close.
Existing close passthrough and launch/send suites pass. All test fixtures are
removed by afterEach. No test servers or agent sessions were started.
The tier remains HEAVY because the dori boundary and lifecycle module are new.
No ulw-plan or strict review was requested, so the self-review is the review gate.

`check-test-junk.ts test/lifecycle.test.ts`: no findings.
`check-no-excuse-rules.ts` on the four new TS files: no violations.
