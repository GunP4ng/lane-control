#!/usr/bin/env bash
# Exercise operations policy with an isolated, argv-recording lane-control.
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
sender=$root/src/ops/instruction.sh
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
export HOME="$scratch/home" FIXTURE="$scratch" LANE_HOST=laptop
export LANE_SSH_HOST=fixture-host LANE_WSL_DISTRO=fixture-distro
mkdir -p "$HOME/.local/bin" "$HOME/.local/share/lane-control/bin"
export PATH="$HOME/.local/bin:$PATH"
unset LANE_CONTROL_BIN DORI_CONFIG DORI_STATE_DIR
cat > "$HOME/.local/share/lane-control/bin/lane-control" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\0' "$@" > "$FIXTURE/args"
printf '%s\n' "$LANE_HOST" "$LANE_SSH_HOST" "$LANE_WSL_DISTRO" > "$FIXTURE/host"
[[ $1 = send ]]
if [[ $2 != --* ]]; then
  cat -- "$3" > "$FIXTURE/body"
  printf '%s\n' "$3" > "$FIXTURE/body-path"
fi
echo "${FAKE_OUTPUT:-LANE_SEND_OK}"
exit "${FAKE_RC:-0}"
SH
cat > "$HOME/.local/bin/herdr" <<'SH'
#!/usr/bin/env bash
[[ $* = 'pane read w1:p1 --source visible --format text' ]] || exit 9
echo "${QUESTION_SCREEN:-idle}"
SH
cat > "$HOME/.local/bin/ssh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$FIXTURE/ssh-args"
bash -s
SH
chmod +x "$HOME/.local/share/lane-control/bin/lane-control" "$HOME/.local/bin/"{herdr,ssh}
mkdir -p "$HOME/.dori/state/lanes"
brief="$scratch/brief with 'quotes'.md"
printf '## 최종 목표\nKeep this goal.\n## 성공 지표\nZero rejected follow-ups.\n## 할 일\nContinue.\n' > "$brief"
cp "$brief" "$scratch/original"
python3 - "$HOME/.dori/state/lanes/fixture.json" "$brief" <<'PY'
import json, sys
with open(sys.argv[1], 'w') as f:
    json.dump({'key': 'fixture', 'sessionRef': {'runtime': 'herdr', 'id': 'w1:p1'},
               'brief': sys.argv[2], 'status': 'working'}, f)
PY
msg="$scratch/message with 'quotes'"
printf 'GAP: prove wrapper\nCONFLICT: none\nOWNER: lead\n\nliteral $(touch %s/injected)\n' "$scratch" > "$msg"
refuse() {
  local expected=$1; shift
  rm -f "$scratch/args"
  local rc=0
  bash "$sender" "$@" > "$scratch/out" 2>&1 || rc=$?
  [[ $rc = 1 && ! -e "$scratch/args" ]]
  grep -Fq -- "$expected" "$scratch/out"
}
for header in 'GAP: x' 'WRONG: goal gap' 'OWNER: leader'; do
  case "$header" in
    GAP:*|WRONG:*) printf '%s\nCONFLICT: none\nOWNER: lead\nbody\n' "$header" ;;
    OWNER:*) printf 'GAP: valid gap\nCONFLICT: none\n%s\nbody\n' "$header" ;;
    CONFLICT:*) printf 'GAP: valid gap\n%s\nOWNER: lead\nbody\n' "$header" ;;
  esac > "$scratch/bad"
  refuse LANE_SEND_FAIL w1:p1 "$scratch/bad"
done
printf 'GAP: valid gap\nCONFLICT: none\nOWNER: Sol\n  ## 성공 지표 ##\r\nChanged\n' > "$scratch/bad"
refuse '새 lane을 띄워라' w1:p1 "$scratch/bad"
cmp "$brief" "$scratch/original"
for heading in '최종 목표' '성공 지표'; do
  printf 'GAP: valid gap\nCONFLICT: none\nOWNER: Luna\n## %s\nChanged\n' "$heading" > "$scratch/bad"
  refuse '새 lane을 띄워라' w1:p1 "$scratch/bad"
  cmp "$brief" "$scratch/original"
done
printf 'GAP: valid gap\nCONFLICT: none\nOWNER: Sol\n\n' > "$scratch/bad"
refuse 'no instruction text' w1:p1 "$scratch/bad"
refuse 'not a herdr pane' 'w1:p1;touch evil' "$msg"
echo 'PASS malformed headers, protected goal/metric changes, empty bodies and invalid panes refuse before delegation'
for n in 1 2 3 4; do
  printf 'GAP: prove wrapper\nCONFLICT: continues previous step\nOWNER: lead\n\nliteral $(touch %s/injected) step %s\n' "$scratch" "$n" > "$msg"
  bash "$sender" w1:p1 "$msg" > "$scratch/out"
  grep -qx LANE_SEND_OK "$scratch/out"
  printf '%s의 추가 단계 %s을 읽고 이어서 하라\n' "$brief" "$n" > "$scratch/expected"
  cmp "$scratch/expected" "$scratch/body"
  grep -Fq "literal \$(touch $scratch/injected) step $n" "$brief"
  grep -q "^## 추가 단계 $n (" "$brief"
  [[ ! -e "$scratch/injected" && ! -e "$(<"$scratch/body-path")" ]]
  python3 - "$scratch/args" <<'PY'
import sys
args = open(sys.argv[1], 'rb').read().decode().split('\0')[:-1]
assert args[:2] == ['send', 'w1:p1'] and len(args) == 3, args
PY
done
grep -Fq 'GAP: prove wrapper' "$HOME/.local/state/lane-send.log"
[[ $(grep -cE '^[^ ]+ w1:p1$' "$HOME/.local/state/lane-send.log") = 4 ]]
python3 - "$brief" "$scratch/original" <<'PY'
import sys
assert open(sys.argv[1], 'rb').read().startswith(open(sys.argv[2], 'rb').read())
PY
cp "$brief" "$scratch/before-answer"
echo 'PASS four literal amendments, brief/step notifications, policy audit log and temporary body cleanup'
refuse 'needs a pending ask-user question' --answer w1:p1 "$msg"
QUESTION_SCREEN='Question pending' bash "$sender" --answer w1:p1 "$msg" > "$scratch/out"
grep -qx LANE_SEND_OK "$scratch/out"
tail -n +5 "$msg" > "$scratch/expected"
cmp "$scratch/expected" "$scratch/body"
cmp "$brief" "$scratch/before-answer"
[[ $(grep -cE '^[^ ]+ w1:p1$' "$HOME/.local/state/lane-send.log") = 4 ]]
grep -qE '^[^ ]+ w1:p1 answer$' "$HOME/.local/state/lane-send.log"
refuse '--answer requires' --answer --stop w1:p1
echo 'PASS answer requires a pending question and sends directly without changing brief'
# Remote question policy uses the selected host; delivery still belongs to lane-control.
cat > "$HOME/.local/bin/wsl-health-check" <<'SH'
#!/usr/bin/env bash
[[ ${WSL_HEALTH_HOST:-} = "$LANE_SSH_HOST" && ${WSL_HEALTH_DISTRO:-} = "$LANE_WSL_DISTRO" ]] || {
  echo 'health target differs from selected lane target' >&2
  exit 7
}
exit "${HEALTH_RC:-0}"
SH
chmod +x "$HOME/.local/bin/wsl-health-check"
QUESTION_SCREEN='Question pending' LANE_HOST=desktop LANE_SSH_HOST=custom-host LANE_WSL_DISTRO=custom-distro \
  bash "$sender" --answer w1:p1 "$msg" > "$scratch/out"
grep -qx custom-host "$scratch/ssh-args"
grep -Fq 'wsl --cd ~ -d custom-distro -- bash -s' "$scratch/ssh-args"
[[ $(<"$scratch/host") = $'desktop\ncustom-host\ncustom-distro' ]]
rc=0; HEALTH_RC=1 LANE_HOST=desktop QUESTION_SCREEN='Question pending' \
  bash "$sender" --answer w1:p1 "$msg" > "$scratch/out" || rc=$?
[[ $rc = 4 ]]
grep -q '^LANE_SEND_FAIL desktop WSL unhealthy' "$scratch/out"
echo 'PASS remote answer policy checks selected host and unhealthy WSL returns 4'
# The remote shell sees a different HOME/config; its registry owns the brief path.
remote="$scratch/remote"
mkdir -p "$remote/state/lanes"
printf '{"stateDir":"%s/state"}\n' "$remote" > "$remote/config.json"
cp "$scratch/original" "$remote/brief.md"
printf '{"pane":"w3:p3","brief":"%s/brief.md","status":"working"}\n' "$remote" > "$remote/state/lanes/remote.json"
cat > "$HOME/.local/bin/ssh" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$@" > "$FIXTURE/ssh-args"
HOME="$FIXTURE/remote" DORI_CONFIG="$FIXTURE/remote/config.json" bash -s
SH
LANE_HOST=desktop LANE_SSH_HOST=custom-host LANE_WSL_DISTRO=custom-distro \
  bash "$sender" w3:p3 "$msg" > "$scratch/out"
grep -qx LANE_SEND_OK "$scratch/out"
grep -Fq "$remote/brief.md의 추가 단계 1" "$scratch/body"
grep -Fq 'step 4' "$remote/brief.md"
cmp "$brief" "$scratch/before-answer"
for heading in '최종 목표' '성공 지표'; do
  cp "$remote/brief.md" "$scratch/remote-before"
  printf 'GAP: valid gap\nCONFLICT: none\nOWNER: Sol\n## %s\nChanged\n' "$heading" > "$scratch/bad"
  LANE_HOST=desktop refuse '새 lane을 띄워라' w3:p3 "$scratch/bad"
  cmp "$remote/brief.md" "$scratch/remote-before"
done
echo 'PASS remote registry/brief selection and protected heading refusal'
mkdir -p "$HOME/configured-state/lanes" "$scratch/override-state/lanes"
printf '{"stateDir":"~/configured-state"}\n' > "$HOME/.dori/config.json"
cp "$scratch/original" "$scratch/configured-brief"
cp "$scratch/original" "$scratch/override-brief"
printf '{"pane":"w4:p4","brief":"%s/configured-brief"}\n' "$scratch" > "$HOME/configured-state/lanes/configured.json"
printf '{"pane":"w5:p5","brief":"%s/override-brief"}\n' "$scratch" > "$scratch/override-state/lanes/override.json"
bash "$sender" w4:p4 "$msg" > "$scratch/out"
grep -Fq "$scratch/configured-brief의 추가 단계 1" "$scratch/body"
DORI_STATE_DIR="$scratch/override-state" bash "$sender" w5:p5 "$msg" > "$scratch/out"
grep -Fq "$scratch/override-brief의 추가 단계 1" "$scratch/body"
rm "$HOME/.dori/config.json"
echo 'PASS home-expanded config and DORI_STATE_DIR select the registered brief'
# Appending a heading would extend a final protected section's bytes: refuse before write.
cp "$brief" "$scratch/before-final-section"
printf '## 최종 목표\nGoal\n## 성공 지표\nNo final newline' > "$brief"
cp "$brief" "$scratch/final-section"
refuse '새 lane을 띄워라' w1:p1 "$msg"
cmp "$brief" "$scratch/final-section"
printf '\n' >> "$brief"
cp "$brief" "$scratch/final-section"
bash "$sender" w1:p1 "$msg" > "$scratch/out"
python3 - "$brief" "$scratch/final-section" <<'PY'
import sys
assert open(sys.argv[1], 'rb').read().startswith(open(sys.argv[2], 'rb').read())
PY
cp "$scratch/before-final-section" "$brief"
echo 'PASS protected final-section bytes remain unchanged, with and without a final newline'
python3 - "$sender" "$msg" "$brief" <<'PY'
import re, subprocess, sys
sender, msg, brief = sys.argv[1:]
runs = [subprocess.Popen(['bash', sender, 'w1:p1', msg], stdout=subprocess.PIPE) for _ in range(2)]
for run in runs:
    output, _ = run.communicate()
    assert run.returncode == 0, output
numbers = re.findall(
    r'^## 추가 단계 ([0-9]+) \('.encode(), open(brief, 'rb').read(), re.M)
assert numbers == [str(n).encode() for n in range(1, 7)], numbers
PY
echo 'PASS concurrent amendments allocate distinct sequential steps without losing bytes'
for mode in check verify stop; do
  case "$mode" in
    check) args=(--check "$scratch/session dir" '[literal marker]' "$scratch/screen file") ;;
    verify) args=(--verify w1:p1 '[literal marker]') ;;
    stop) args=(--stop w1:p1) ;;
  esac
  for rc in 0 1 4; do
    got=0
    FAKE_RC=$rc FAKE_OUTPUT="verdict $mode $rc" bash "$sender" "${args[@]}" > "$scratch/out" || got=$?
    [[ $got = "$rc" && $(<"$scratch/out") = "verdict $mode $rc" ]]
    python3 - "$scratch/args" "${args[@]}" <<'PY'
import sys
assert open(sys.argv[1], 'rb').read().decode().split('\0')[:-1] == ['send', *sys.argv[2:]]
PY
  done
done
refuse 'registered lane' w2:p2 "$msg"
for reason in unsent missing-log paused; do
  rc=0
  FAKE_RC=1 FAKE_OUTPUT="LANE_SEND_FAIL $reason" bash "$sender" w1:p1 "$msg" > "$scratch/out" || rc=$?
  [[ $rc = 1 && $(<"$scratch/out") = "LANE_SEND_FAIL $reason" && ! -e "$(<"$scratch/body-path")" ]]
done
echo 'PASS check/verify/stop argv and verdicts, failed delivery exits and body cleanup pass through'
