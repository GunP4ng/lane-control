#!/usr/bin/env bash
# Registered-brief instruction policy; raw send owns transport and delivery receipts.
# Usage: lane-send [--answer] pane instruction-file
#        lane-send --verify pane marker | --check session-dir marker screen-file | --stop pane
#        lane-send --force-amend pane instruction-file
# Instruction bodies amend the registered brief; answers alone are sent directly.
# Preserve exit 3 / LANE_SEND_QUEUED: accepted instructions must not be resent.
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
FORCE_AMEND=
while [[ $# -gt 0 ]]; do
  case "${1:-}" in
    --answer) ANSWER=1; shift ;;
    --force-amend) FORCE_AMEND=1; shift ;;
    *) break ;;
  esac
done
case "${1:-}" in
  --check|--verify|--stop)
    [[ -z "$ANSWER" ]] || fail '--answer requires a pane and instruction file'
    exec "$CONTROL" send "$@" ;;
esac
[[ -z "$FORCE_AMEND" || -z "$ANSWER" ]] || fail '--force-amend requires an amendment'
[[ $# = 2 ]] || fail 'usage: lane-send [--answer] <pane> <instruction-file>'
PANE=$1; MSG=$2
PANE=${PANE#herdr:}
[[ $PANE =~ ^w[A-Za-z0-9]+:p[A-Za-z0-9]+$ || $PANE =~ ^hc:t[0-9a-z]+$ ]] || fail "not a herdr pane id or hc address: $PANE"
[[ -s "$MSG" ]] || fail "empty or missing instruction file: $MSG"
{
  IFS= read -r GAP
  IFS= read -r CONFLICT
  IFS= read -r OWNER
} < "$MSG" || fail 'instruction file needs three policy lines and a body'
[[ $GAP =~ ^GAP:\ .{4,}$ && $CONFLICT =~ ^CONFLICT:\ .{2,}$ && $OWNER =~ ^OWNER:\ (Sol|Luna|lead)([[:space:]].*)?$ ]] \
  || fail "first three lines must be 'GAP: <goal gap>', 'CONFLICT: <none|what it replaces>', 'OWNER: Sol|Luna|lead ...'"
LOG="$HOME/.local/state/lane-send.log"
BODY=$(mktemp)
AMEND=
trap 'rm -f -- "$BODY"; if [[ -n "$AMEND" ]]; then rm -f -- "$AMEND"; fi' EXIT
tail -n +4 -- "$MSG" | sed '/./,$!d' > "$BODY"
[[ -s "$BODY" ]] || fail 'no instruction text after the three check lines'
if [[ -z "$ANSWER" ]]; then
  AMEND=$(mktemp)
  # Encode bytes as an argv value; never interpolate instruction text into shell code.
  {
    printf "python3 - %q %q %q <<'LANE_AMEND_PY'\n" "$PANE" "$(base64 -w0 -- "$BODY")" "$FORCE_AMEND"
    cat <<'PY'
import base64
import datetime
import fcntl
import json
import os
from pathlib import Path
import re
import sys

MAX_ADDED_STEPS = 5
REFUSE_EXIT = 75

pane, encoded = sys.argv[1:3]
force_amend = len(sys.argv) > 3 and sys.argv[3] == "1"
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
    address = ref.get("id", lane.get("pane", ""))
    if ref.get("runtime") == "hc" and not address.startswith("hc:"):
        address = "hc:" + address
    if (address == pane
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

def main() -> int:
    with brief.open("r+b") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        before = stream.read()
        headers = list(re.finditer(r"^## 추가 단계 ([0-9]+) \([^\r\n]*\)\r?\n".encode(), before, re.M))
        if headers:
            last = headers[-1]
            if body == before[last.end():]:
                print(f"{brief}의 추가 단계 {int(last.group(1))}을 읽고 그 단계의 지시대로 하라")
                return 0
        if len(headers) >= MAX_ADDED_STEPS and not force_amend:
            print("AMEND_REFUSED limit=5: launch a new lane for changed judgement criteria")
            return REFUSE_EXIT
        numbers = [int(match.group(1)) for match in headers]
        number = max(numbers, default=0) + 1
        stamp = datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")
        separator = b"" if before.endswith(b"\n") else b"\n"
        after = before + separator + f"## 추가 단계 {number} ({stamp})\n".encode() + body
        if sections(before) != sections(after):
            sys.exit("LANE_SEND_FAIL 최종 목표·성공 지표 바이트 변경: 새 lane을 띄워라")
        stream.seek(0)
        stream.write(after)
        stream.flush()
        os.fsync(stream.fileno())
        print(f"{brief}의 추가 단계 {number}을 읽고 그 단계의 지시대로 하라")
        return 0

sys.exit(main())
LANE_AMEND_PY
PY
  } > "$AMEND"
  RCFG=0
  if [[ $LANE_HOST = desktop ]]; then
    NOTICE=$(ssh -o ConnectTimeout=10 "$LANE_SSH_HOST" "wsl --cd ~ -d $LANE_WSL_DISTRO -- bash -s" < "$AMEND") || RCFG=$?
  else
    NOTICE=$(bash "$AMEND") || RCFG=$?
  fi
  if [[ $RCFG = 75 ]]; then
    printf '%s\n' "$NOTICE"
    exit 1
  elif [[ $RCFG != 0 ]]; then
    if [[ $LANE_HOST = desktop ]]; then fail 'could not amend registered lane brief on remote host'; fi
    fail 'could not amend registered lane brief'
  fi
  printf '%s\n' "$NOTICE" > "$BODY"
fi
mkdir -p -- "${LOG%/*}"
{ printf '%s %s%s\n' "$(date -u +%FT%TZ)" "$PANE" "${ANSWER:+ answer}"
  printf '%s\n' "$GAP" "$CONFLICT" "$OWNER"
} >> "$LOG"
# Do not exec: the EXIT trap owns the stripped temporary body until send returns.
if [[ -n "$ANSWER" ]]; then
  "$CONTROL" send --respond "$PANE" "$BODY"
else
  "$CONTROL" send "$PANE" "$BODY"
fi
