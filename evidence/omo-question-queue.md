# Omo question and queue receipts

Measured on December 7, 2026 (UTC), through a real desktop Herdr pane running
omo-ai 5.1.99 with gpt-6.1-sol at medium effort. The same owned pane was used
for questions and queued delivery. Raw local captures include account and
workspace metadata and are intentionally excluded from this repository.

## Question answer

Before the fix, the visible `Ask user · 30m` modal and
`waiting_human · question` footer produced:

```text
LANE_SEND_FAIL --answer needs a pending ask-user question ...
exit=1
```

After the fix, `lane-control send --answer "$QA_PANE" "$POLICY_FILE"` with
the body below returned `LANE_SEND_OK`, exit 0:

```text
2
Keep the chosen QA shape.
```

The question offered Circle and Square. Its actual `request_user_input`
tool result recorded:

```json
{
  "status": "comment-submitted",
  "answers": {"shape": {"answers": ["Square"]}},
  "comment": "Keep the chosen QA shape.",
  "unanswered": []
}
```

The input prompt was empty afterward. An earlier color question also selected
Blue and retained its comment. Repeating `--answer` after settlement returned
`LANE_SEND_FAIL ... nothing sent`, exit 1, even though this omo version left
the old `waiting_human · question` footer visible.

## Queued instruction

While the same pane generated a 150-line list, a second raw send returned:

```text
MARKER [lanectl-qa-queued-two]
LANE_SEND_QUEUED accepted; do not resend
exit=3
```

It subsequently produced `QUEUE_TWO_DELIVERED`. Its marker appeared in exactly
one user message in the session log. No second submission was made.

Another active-turn send used `--wait-delivery 40`:

```text
MARKER [lanectl-qa-wait-three]
LANE_SEND_OK
exit=0
```

During that wait, the real pane showed `Steering: [lanectl-qa-wait-three]`,
`Alt+Q to edit all queued messages`, an empty prompt and `Working`.
Afterward, its marker also appeared in exactly one user message, and the
agent produced `WAIT_THREE_DELIVERED`.

## Regression and cleanup

- `bun test --timeout 30000`: **79 pass, 0 fail**.
- `bun check --no-script`: **no type errors in 30 files**. The fresh clone
  does not declare its existing `bun-types` requirement, so cached
  `bun-types@1.4.4` was supplied from an isolated temporary type root.
- Temporarily disabling numeric selection and queue classification caused
  **7 intended failures** in the new owner tests; both mutations were restored.
- Existing prompt-draft, Enter retry, paused-goal, agy/codex and brief-byte
  regression tests remain green. The moved remote health contract is covered
  at its new owner, including the selected host and distro.
- Original desktop ANSI snapshots were rendered in xterm for screenshots.
  The owned screenshot browser was closed; its profile and matching processes
  were absent afterward.
- The owned QA pane was closed. A live read returned `pane_not_found`;
  no QA omo process remained.
- Self-review: no blocking finding. This is HEAVY because it changes session
  and active-turn queue handling. No strict-review or ulw-plan gate applied.
