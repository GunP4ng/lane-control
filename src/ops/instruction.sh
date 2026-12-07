#!/usr/bin/env bash
# Registered-brief instruction policy; raw send owns transport and delivery receipts.
# Usage: lane-send [--answer] pane instruction-file
#        lane-send --verify pane marker | --check session-dir marker screen-file | --stop pane
# Instruction bodies amend the registered brief; answers alone are sent directly.
set -euo pipefail
fail() { echo "LANE_SEND_FAIL $*"; exit 1; }
CONTROL=${LANE_CONTROL_BIN:-"$HOME/.local/share/lane-control/bin/lane-control"}
[[ -x "$CONTROL" ]] || fail "lane-control not executable: $CONTROL"
export LANE_HOST=${LANE_HOST:-desktop}
case "$LANE_HOST" in local|laptop|desktop) ;; *) fail 'invalid LANE_HOST' ;; esac
# Remote destinations are supplied by the deployment environment.
export LANE_WSL_DISTRO=${LANE_WSL_DISTRO:-Ubuntu-24.04}
export HERDR_GATED=1
ANSWER=
if [[ ${1:-} = --answer ]]; then ANSWER=1; shift; fi
case "${1:-}" in
  --check|--verify|--stop)
    [[ -z "$ANSWER" ]] || fail '--answer requires a pane and instruction file'
    exec "$CONTROL" send "$@" ;;
esac
[[ $# = 2 ]] || fail 'usage: lane-send [--answer] <pane> <instruction-file>'
PANE=$1; MSG=$2
[[ $PANE =~ ^w[A-Za-z0-9]+:p[A-Za-z0-9]+$ ]] || fail "not a herdr pane id: $PANE"
[[ -s "$MSG" ]] || fail "empty or missing instruction file: $MSG"
{
  IFS= read -r GAP
  IFS= read -r CONFLICT
  IFS= read -r OWNER
} < "$MSG" || fail 'instruction file needs three policy lines and a body'
[[ $GAP =~ ^GAP:\ .{4,}$ && $CONFLICT =~ ^CONFLICT:\ .{2,}$ && $OWNER =~ ^OWNER:\ (Sol|Luna|lead)([[:space:]].*)?$ ]] \
  || fail "first three lines must be 'GAP: <goal gap>', 'CONFLICT: <none|what it replaces>', 'OWNER: Sol|Luna|lead ...'"
LOG="$HOME/.local/state/lane-send.log"
if [[ -n "$ANSWER" ]]; then
  # This is the operations answer policy, not a harness readiness/delivery check.
  if [[ $LANE_HOST = desktop && -x "$HOME/.local/bin/wsl-health-check" ]]; then
    WSL_HEALTH_HOST="$LANE_SSH_HOST" WSL_HEALTH_DISTRO="$LANE_WSL_DISTRO" \
      "$HOME/.local/bin/wsl-health-check" >/dev/null || { echo 'LANE_SEND_FAIL desktop WSL unhealthy'; exit 4; }
    SCREEN=$(printf 'export PATH="$HOME/.local/bin:$PATH"\nherdr pane read %q --source visible --format text\n' "$PANE" \
      | ssh -o ConnectTimeout=10 "$LANE_SSH_HOST" "wsl --cd ~ -d $LANE_WSL_DISTRO -- bash -s") \
      || fail "could not read pending question on $PANE"
  else
    SCREEN=$(herdr pane read "$PANE" --source visible --format text) \
      || fail "could not read pending question on $PANE"
  fi
  [[ $SCREEN = *'Question pending'* ]] \
    || fail "--answer needs a pending ask-user question on $PANE's screen; send a normal instruction instead"
fi
BODY=$(mktemp)
AMEND=
trap 'rm -f -- "$BODY"; if [[ -n "$AMEND" ]]; then rm -f -- "$AMEND"; fi' EXIT
tail -n +4 -- "$MSG" | sed '/./,$!d' > "$BODY"
[[ -s "$BODY" ]] || fail 'no instruction text after the three check lines'
if [[ -z "$ANSWER" ]]; then
  AMEND=$(mktemp)
  # Encode bytes as an argv value; never interpolate instruction text into shell code.
  {
    printf "python3 - %q %q <<'LANE_AMEND_PY'\n" "$PANE" "$(base64 -w0 -- "$BODY")"
    cat <<'PY'
import base64
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import sys

pane, encoded = sys.argv[1:]
body = base64.b64decode(encoded)
protected = re.compile(r"^ {0,3}##[ \t]+(?:최종 목표|성공 지표)[ \t]*(?:#+[ \t]*)?\r?$".encode(), re.M)
if protected.search(body):
    sys.exit("LANE_SEND_FAIL 최종 목표·성공 지표 변경: 새 lane을 띄워라")

config = Path(os.environ.get("DORI_CONFIG", str(Path.home() / ".dori/config.json")))
settings = json.loads(config.read_bytes()) if config.exists() else {}
state = Path(os.environ.get("DORI_STATE_DIR", settings.get("stateDir", str(Path.home() / ".dori/state")))).expanduser()
lanes = []
for record in (state / "lanes").glob("*.json"):
    lane = json.loads(record.read_bytes())
    ref = lane.get("sessionRef", {})
    if (ref.get("id", lane.get("pane")) == pane
            and not lane.get("closedAt") and lane.get("status") != "closed"):
        lanes.append(lane)
if len(lanes) != 1:
    sys.exit(f"LANE_SEND_FAIL expected one registered lane for {pane}, found {len(lanes)}")
brief = Path(lanes[0]["brief"])

def sections(text: bytes) -> list[bytes]:
    result = []
    for heading in protected.finditer(text):
        following = re.search(rb"^ {0,3}#{1,2}[ \t]+", text[heading.end():], re.M)
        end = heading.end() + following.start() if following else len(text)
        result.append(text[heading.start():end])
    return result

# Lock the brief inode while allocating a number and writing; concurrent sends cannot
# reuse a step number or overwrite each other's bytes.
with brief.open("r+b") as stream:
    fcntl.flock(stream, fcntl.LOCK_EX)
    before = stream.read()
    numbers = re.findall(r"^## 추가 단계 ([0-9]+) \(".encode(), before, re.M)
    number = max((int(n) for n in numbers), default=0) + 1
    stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
    separator = b"" if before.endswith(b"\n") else b"\n"
    after = before + separator + f"## 추가 단계 {number} ({stamp})\n".encode() + body
    if sections(before) != sections(after):
        sys.exit("LANE_SEND_FAIL 최종 목표·성공 지표 바이트 변경: 새 lane을 띄워라")
    stream.seek(0)
    stream.write(after)
    stream.flush()
    os.fsync(stream.fileno())
print(f"{brief}의 추가 단계 {number}을 읽고 이어서 하라")
LANE_AMEND_PY
PY
  } > "$AMEND"
  if [[ $LANE_HOST = desktop ]]; then
    NOTICE=$(ssh -o ConnectTimeout=10 "$LANE_SSH_HOST" "wsl --cd ~ -d $LANE_WSL_DISTRO -- bash -s" < "$AMEND") \
      || fail 'could not amend registered lane brief on remote host'
  else
    NOTICE=$(bash "$AMEND") || fail 'could not amend registered lane brief'
  fi
  printf '%s\n' "$NOTICE" > "$BODY"
fi
mkdir -p -- "${LOG%/*}"
{ printf '%s %s%s\n' "$(date -u +%FT%TZ)" "$PANE" "${ANSWER:+ answer}"
  printf '%s\n' "$GAP" "$CONFLICT" "$OWNER"
} >> "$LOG"
# Do not exec: the EXIT trap owns the stripped temporary body until send returns.
"$CONTROL" send "$PANE" "$BODY"
