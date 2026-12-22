# lane-control

하네스 중립 `herdr` lane 제어 도구입니다. `omo`, `agy`, `codex`, `omp` CLI를 하나의 인터페이스(`launch` / `send` / `status` / `close`)로 제어합니다.

## 원칙

- **하네스 중립 어댑터**: 각 하네스는 "띄우기 명령(`buildLaunch`), 준비 확인(`waitReady`), 지시 전달 확인(`verifyDelivery`)" 세 가지만 구현합니다.
- **공식 `dori` CLI 위임**: lane 등록(`dori launch` / `dori adopt`)과 완료 신호 검증·종료(`dori close`)는 공식 `dori` CLI를 그대로 호출하며 사설 사본을 두지 않습니다.
- **정책 분리**: 디스코드·바운티 규칙은 포함하지 않으며, `brief-gate`는 선택 훅(`--brief-gate` 또는 `LANE_BRIEF_GATE_CMD`)으로만 연결합니다.
- **언어 선택 (Bun TypeScript)**: 하네스 제어는 Bun 표준 API로 구현합니다. 등록 브리프 정책은 기존 Bash/Python 구현을 재사용해 파일 잠금과 바이트 보존 동작을 유지합니다.

## 구조

```text
bin/
  lane-control          # 통합 진입점 (launch | send | status | close | recover)
  lane-launch           # launch 래퍼
  lane-send             # send 래퍼
  lane-close            # close 래퍼
  lane-status           # status 래퍼
src/
  ops/launch.ts         # 선택적 brief-gate, 원격 SSH/WSL 전달, dori launch/adopt, 준비 확인
  ops/send.ts           # 입력창 사전 점검, 마커 전송 + Enter 1회 재시도, 어댑터 전달 확인, --stop
  ops/send-command.ts   # --command 허용목록 검사, 푸터 효과 확인, lane-send.log 영수증 기록
  ops/instruction.sh    # GAP/CONFLICT/OWNER 기록, 브리프 추가 단계, 질문 답변 정책
  ops/close.ts          # 공식 `dori close` 호출, 미전달 대기 지시 보호
  ops/status.ts         # 공식 dori 레지스트리와 Done 실측, pending 지시 재확인
  ops/recover.ts        # 재시작 뒤 working herdr lane 복구 오케스트레이션
  ops/recover-session.ts # pane 점유 확인, 세션 대조, omo --session 재기동 명령
  ops/recover-lane.ts   # 재개 제출·턴 시작 확인, active idle 이어가기, 권한 창 처리
  ops/recover-screen.ts # 재개/권한/턴 시작 화면 판정
  ops/recover-store.ts  # 부팅별 실패 횟수, 락, 완료 표시, 로그
  ops/recover-report.ts # dori report 호출과 리드 pane 알림
  ops/pending-instructions.ts # QUEUED 지시 기록과 전달/유실 보고
  dori.ts               # 설치된 공식 dori 모듈 연동
  adapters/
    omo.ts              # omo 어댑터
    agy.ts              # agy 어댑터
    codex.ts            # codex 어댑터
    omp.ts              # omp 어댑터
```

### 어댑터 표

| 하네스 | 모델 표기 | 1. 띄우기 명령 (`buildLaunch`) | 2. 준비 확인 (`waitReady`) | 3. 지시 전달 확인 (`verifyDelivery`) |
| --- | --- | --- | --- | --- |
| `omo` | `<provider>/<model>[:<effort>]` 또는 `omo:<model>[:<effort>]` (`low\|medium\|high\|xhigh`) | 공식 `DORI_GATED=1 dori launch --model <model>` 직접 호출 | effort 접미사가 있으면 `shift+tab`으로 최대 6회 순환해 하단 푸터 확인 (실패 시 exit 5) | `~/.omo/agent/sessions/--<cwd>--/*.jsonl`의 `role:"user"` 마커 + `❯` 입력창 비어 있음 + `Goal paused` 아님 |
| `agy` | `agy:<model>:<effort>` (`low\|medium\|high\|xhigh\|max`) | `dori launch --dry-run` → `herdr tab create` → `dori adopt` → `agy --model ... --effort ... --settings <세션 전용 권한> --dangerously-skip-permissions -i <프롬프트>` (항상 전체 권한, 기존 `settings.json` 미수정) | `herdr pane get` 폴링 (`working\|idle\|done`); 화면에 `Do you trust the contents of this project?`가 뜨면 경로가 `cwd`와 정확히 같고 `Yes`가 선택된 경우에만 Enter 1회 후 재확인, 그 외 `blocked`는 exit 3 | `$ANTIGRAVITY_CLI_CONFIG_DIR/brain/<agent_session>/.system_generated/logs/transcript.jsonl`의 `USER_INPUT` 마커 + 입력창 비어 있음(`Auto mode:` 플레이스홀더 허용) |
| `codex` | `codex:<model>[:<effort>]` (`low\|medium\|high\|xhigh\|max\|ultra`) | WSL Linux용 `codex` 바이너리 탐색(`/mnt/<drive>/...` Windows 사본 거부) → `dori launch --dry-run` → `herdr tab create` → `dori adopt` → `codex --model <model> [-c model_reasoning_effort="<effort>"] -C <cwd> --dangerously-bypass-approvals-and-sandbox <프롬프트>` (항상 YOLO 모드) | `herdr pane get` 폴링 (`codex:working\|idle\|done`); 정확한 `cwd` 신뢰 창만 1회 승인, 로그인 필요/Daybreak 불일치/`blocked` 시 exit 3 | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` 중 해당 `cwd` 세션의 `response_item`/`UserMessage` 마커 + `›` 입력창 비어 있음(`Ask Codex...` 플레이스홀더 허용) |
| `omp` | `omp:<provider>/<model>[:<effort>]` (`off\|minimal\|low\|medium\|high\|xhigh\|max\|persistent\|auto`) | WSL Linux용 `omp` 바이너리 탐색(`/mnt/<drive>/...` Windows 사본 거부, `LANE_OMP_BIN` 재정의) → `dori launch --dry-run` → `herdr tab create` → `dori adopt` → 절대 경로 `omp --model <provider/model> [--thinking <effort>] --cwd <cwd> --approval-mode yolo <프롬프트>` (항상 YOLO 모드) | `herdr pane get` 폴링 (`omp:working\|idle\|done`); `agent_status=idle`이어도 화면 아래 점자 스피너+경과 시간(`⠸ 29s >`)이 보이면 `working`; 첫 실행 설정(`Setup step N of M`), 로그인/API 키 필요, 신뢰 창, `blocked` 시 exit 3 | `$PI_CODING_AGENT_DIR/sessions` 또는 `~/.omp/agent/sessions`의 세션 JSONL에서 해당 `cwd` `session` 헤더의 `type:"message"` 사용자 마커 + `╰─` 입력창 비어 있음(`Ask anything...` 플레이스홀더 허용) |

`omo` 시작이 `STARTUP_NO_GOAL`(exit 3)로 끝나도, 출력에 나온 같은 pane이 현재 `pi`/`omo`의 `working` 상태이고 신뢰 창이 없으면 effort 설정·검증을 계속합니다. 목표 표시만으로 정상 작업을 거부하지 않습니다. 다른 시작 실패나 `blocked`/비작업 상태는 기존 실패로 남고, 요청한 effort를 푸터에서 확인하지 못하면 exit 5로 끝납니다.

### omp 자격 증명 준비

omp는 API 키 없이 시작하면 `No API key found for ...` 화면에서 `STARTUP_BLOCKED`(exit 3)로 멈춥니다. API 키는 `omp auth import <파일>`로 등록합니다. 파일은 다음 JSON 형식이어야 합니다.

```json
{"version":1,"credentials":[{"provider":"<이름>","credential":{"type":"api_key","key":"<키>"}}]}
```

가져오기 파일은 먼저 `chmod 600 <파일>`로 소유자만 읽게 하고, `omp auth import <파일>` 뒤에는 삭제하세요. 실제 키 값은 이 문서·브리프·저장소에 남기지 않습니다.

OAuth 로그인은 다른 프로그램과 공유하지 마세요. 같은 갱신 토큰을 두 곳에서 쓰면 서로 무효화됩니다.

## 설치

필수 도구: `bun` (>= 1.1), `herdr`, 공식 `dori` CLI.
`send --amend`와 `send --answer`는 Bash, Python 3 및 Linux 표준 도구를 사용합니다.

`status`와 `close --stopped`는 설치된 공식 `dori-mode-scripts`의
`Registry`, `statusOf`, `parseSignal`, `checkDone`을 재사용합니다.
기본 모듈 위치는 `~/.bun/install/global/node_modules/dori-mode-scripts/src`이며,
다른 설치 위치는 `DORI_SCRIPTS_DIR`로 지정합니다. `DORI_CONFIG`와
`DORI_STATE_DIR` 및 `~/` 경로는 공식 dori와 동일하게 적용됩니다.

```bash
git clone https://github.com/GunP4ng/lane-control
cd lane-control
bun test
```

원하는 시점에 `bin/` 경로를 `PATH`에 추가하거나 `~/.local/bin`에 심볼릭 링크를 연결합니다.

```bash
# 예: PATH에 추가 (기존 ~/.local/bin 파일을 덮어쓰지 않음)
export PATH="$PWD/bin:$PATH"
```

### WSL에서 Linux용 `codex` 준비

WSL 기본 `PATH`에 Windows npm 사본(`/mnt/c/.../npm/codex`)이 먼저 잡히면 실행 오류가 납니다. `codex` 어댑터는 `/mnt/<drive>/...` 경로를 의도적으로 거부하고 Linux 사용자 영역(`~/.nvm/versions/node/*/bin`, `~/.local/bin`, `~/.npm-global/bin` 등)의 `codex`만 사용합니다. 필요하면 WSL 안에서 설치합니다.

```bash
npm install -g @openai/codex
codex login status   # 로그인 확인 (계정 전환·자동 로그인은 하지 않음)
```

특정 경로를 강제하려면 `LANE_CODEX_BIN=/path/to/linux/codex`를 지정합니다.

## 사용 예

### 1) lane 띄우기 (`omo` · `agy` · `codex` · `omp` 각 한 줄)

```bash
# omo
lane-control launch my-omo "omo task" brief.md /path/to/work done.json none chatgpt-subscription/gpt-6.1-sol:low

# agy (어댑터가 --dangerously-skip-permissions를 항상 추가)
lane-control launch my-agy "agy task" brief.md /path/to/work done.json none agy:gemini-4-neon-high:high

# codex (어댑터가 --dangerously-bypass-approvals-and-sandbox를 항상 추가)
lane-control launch my-codex "codex task" brief.md /path/to/work done.json none codex:gpt-6-sol:low

# omp (어댑터가 --approval-mode yolo를 항상 추가)
lane-control launch my-omp "omp task" brief.md /path/to/work done.json none omp:opencode-go/deepseek-v4.1-flash:low
```

`agy`와 `codex`, `omp`는 위 명령으로 전체 권한을 사용합니다. `agy`의 폴더 신뢰 창은 이 옵션을 사용해도 표시될 수 있으며, 기존과 같이 정확한 `cwd`와 선택된 `Yes`를 확인한 뒤 한 번 승인합니다.

선택적 `brief-gate` 훅을 붙이려면 `--brief-gate` 또는 `LANE_BRIEF_GATE_CMD`를 넘깁니다(`LANE_BRIEF_GATE=0` 또는 `--no-brief-gate`로 건너뜀).

```bash
LANE_BRIEF_GATE_CMD="$HOME/.local/bin/brief-gate" \
  lane-control launch my-lane "gated" brief.md /path/to/work done.json none codex:gpt-6-sol:low
```

### 2) 지시 전송 · 검증 · 중단

```bash
# 지시 전송 및 세션 로그 + 화면 이중 확인 (글이 입력창에 남으면 Enter 1회 재시도)
lane-control send w5Q:p12 instruction.md
lane-control send --text "echo hello" w5Q:p12

# GAP/CONFLICT/OWNER 세 줄을 기록하고 제거한 뒤 등록 브리프에 추가 단계 작성
lane-control send --amend w5Q:p12 policy-instruction.md

# 추가 단계 상한(5개)을 넘겨 6번째부터 강제로 추가
lane-control send --amend --force-amend w5Q:p12 policy-instruction.md

# 세션의 미완료 ask 이벤트를 우선 확인해 질문에 답변 (브리프 변경 없음)
lane-control send --answer w5Q:p12 policy-answer.md

# 대기열 접수 후 실제 세션 기록까지 최대 60초 기다림 (재전송 없음)
lane-control send --wait-delivery 60 w5Q:p12 instruction.md
lane-control send --workflow mass-ulw --workflow-timeout 120 w5Q:p12 instruction.md # native DAG 영수증만 WORKFLOW_OK/0; timeout은 WORKFLOW_UNCONFIRMED/nonzero (재전송 없음)

# 이전 전송 마커 재확인 (재전송 없음)
lane-control send --verify w5Q:p12 "[lane-send-...]"

# 오프라인 판정 테스트 (herdr/ssh 불필요)
lane-control send --check --harness codex ~/.codex/sessions "[lane-send-...]" screen.txt

# 실행 중 turn 중단 (Escape 전송 후 working 이탈 확인)
lane-control send --stop w5Q:p12

# 슬래시 명령을 래핑 없이 원문 전달하고 푸터에서 효과 확인
lane-control send --command [--harness omo|agy|codex] [--timeout N] <pane> "<slash command>"
```

작업 중인 `agy` 화면에 `Press up to edit queued messages`가 보이고 전송 마커가 transcript에 없으면 `send`가 `alt+m`을 한 번 보낸 뒤 다시 전달을 확인합니다. `--verify`와 `--check`는 키를 보내지 않습니다.

`omo`에서 입력창이 비었고 대기열에 접수된 지시의 마커와 `queued messages` 표시가 보이면
`LANE_SEND_QUEUED`와 exit 3을 반환합니다. 세션 기록에 반영되면 `LANE_SEND_OK`와 exit 0입니다.
`QUEUED`는 이미 접수된 지시입니다. 래퍼와 호출자는 exit 3을 재전송 대상으로 취급하면 안 됩니다.
출력의 `MARKER`를 보관하고 `send --verify <pane> <marker>`로 같은 건을 조회하세요.
`--wait-delivery N`은 큐를 처음 확인한 뒤 최대 N초 동안 기록 도착을 기다리며,
기간이 지나도 미확인이면 `QUEUED`/3을 유지합니다. 일반 전달 실패는 `FAIL`/1입니다.

`LANE_SEND_QUEUED`로 끝난 지시는 `<stateDir>/lanes/<key>/pending-instructions.json`에
마커, 접수 시각, 지시 파일 경로와 함께 `pending`으로 기록됩니다. 이후 같은 lane 세션 기록에서
마커가 사용자 메시지로 확인되면(`send --verify` 또는 `lane-status`) 기록이 `delivered`로 바뀌고
`reports.jsonl`에 `kind=instruction_delivered` 보고가 남아 기존 보고 감시가 리드에게 보여 줍니다.

`--answer`는 omo 세션의 미완료 `request_user_input`/`ask_user_question`과 완료 이벤트를
읽습니다. 세션 기록을 찾을 수 없을 때는 상태줄의 `waiting_human · question`,
현재 `Ask user · 29m` 창, 구형 `Question pending`을 보조 신호로 사용합니다.
이미 완료된 질문의 오래된 상태줄은 새 질문으로 취급하지 않습니다.
본문 첫 줄이 번호면 단일 질문의 해당 선택지를 선택하고, 나머지 줄은 같은 응답의 코멘트로
전달합니다. 번호가 없으면 전체 본문을 코멘트로 제출합니다. 질문 모달에는 일반 지시용
마커를 붙이지 않으며, 해당 질문의 완료 기록으로 성공을 확인합니다.
여러 질문에 대한 번호 답변과 범위를 벗어난 번호는 입력 전에 거절합니다.

`--command`는 허용 목록에 정확히 맞는 단일 행 슬래시 명령만 pane을 건드리기 전에 허용합니다.
허용 형식은 `/model <provider/model>`, `/account <provider> pin <name>`, `/fast on|off`뿐입니다.
명령은 지시 마커 없이 `herdr pane run`(HERDR_GATED=1)으로 그대로 전달하고, 화면 푸터에서 효과를 확인합니다.
`/model`은 새 모델, `/account ... pin`은 `@<name>`, `/fast on`은 `⚡`, `/fast off`는 `⚡` 없음을 봅니다.
`--timeout`(기본 60초) 안에 확인되면 `COMMAND_OK <pane> <command> <관찰된 푸터 조각>`과 exit 0,
아니면 `COMMAND_UNCONFIRMED ...`와 non-zero로 끝납니다. 전달한 명령과 영수증은
`~/.local/state/lane-send.log`에 `<시각> <pane> command` 헤더, 명령, 영수증 세 줄로 기록됩니다.

정책 파일의 첫 세 줄은 `GAP: <목표와의 차이>`, `CONFLICT: <none 또는 대체 내용>`,
`OWNER: Sol|Luna|lead`입니다. 헤더는 `~/.local/state/lane-send.log`에 남깁니다.
일반 추가 지시는 열린 등록 lane 하나의 브리프에 잠금을 잡고 번호를 붙여 덧붙인 뒤,
본문 대신 브리프 경로와 단계 번호를 전송합니다. 직전 추가 단계와 본문이 같으면 새 번호를
붙이지 않고 그 단계 번호를 다시 전송합니다(브리프 미변경). 추가 단계가 5개를 넘으면
`AMEND_REFUSED limit=5: launch a new lane for changed judgement criteria`와 exit 1로 거절하며
`--force-amend`로만 넘습니다. `최종 목표`와 `성공 지표` 절의
원본 바이트를 바꾸는 요청은 거절합니다. `DORI_CONFIG`와 `DORI_STATE_DIR`를 따르며,
`LANE_HOST=desktop`의 브리프 변경에는 `LANE_SSH_HOST`를 지정해야 합니다.
운영 래퍼는 `send --amend "$@"`를 호출하며 `--answer`, `--check`, `--verify`, `--stop`도
그대로 전달할 수 있습니다. 옵션 없는 `send`는 기존 본문 직접 전달 동작입니다.

### 3) 완료 판정과 lane 닫기

```bash
# 읽기 전용: dori 상태와 등록된 Done 신호의 현재 실측
lane-status
lane-status my-codex

# 공식 `dori close`를 그대로 호출해 Done 신호가 live일 때만 닫음
lane-close my-codex --note "smoke verified"

# 미전달 대기 지시가 있어도 공식 dori close로 진행 (Done 신호 검증은 유지)
lane-close my-codex --force

# 소유자가 중단한 lane: 등록된 정확한 Done 파일에 stopped 결과를 쓰고 닫음
lane-close my-codex --stopped "소유자 지시로 중단"
```

`lane-status`는 lane마다 `key`, `dori=<상태>`, `pane=<실제 상태>`, `mismatch=<yes|no>`,
`done=live|missing`, `pending=<수>`, 각 신호의 실측 근거(JSON)를 탭으로 구분해 한 줄씩 냅니다.
`pane=`은 실제 pane 상태(`missing` 없음, `shell` 빈 셸, agent `working`/`idle`/`blocked`/`done`,
`unknown` 판정 불가)입니다. `mismatch=yes`는 `working`인데 pane이 `missing`·`shell`·`unknown`이거나,
`paused`인데 pane이 `missing`·`shell`·`unknown`·`working`이거나, 그 밖의 상태인데 pane이 `working`인
경우입니다. `done-claimed`는
완료 주장이고 `live`는 지금 모든 Done 신호가 맞는다는 뜻입니다.
`working`, `paused`, `done-claimed`, `closed` 등은 화면이 아닌 dori 레지스트리에서
읽습니다. 화면의 `agent_status=done`은 완료 판정에 사용하지 않습니다.
신호가 불충족이면 `missing`으로 표시하며 조회 자체는 exit 0입니다.
등록되지 않은 key, 조회 오류는 exit 2, 원격 WSL 상태 불량은 exit 4입니다.
조회는 레지스트리나 Done 파일을 변경하지 않지만, pending 지시가 있으면 세션 기록으로
전달을 재확인해 pending 파일을 갱신하고 `reports.jsonl`에 `instruction_delivered` 또는
완료/종료된 lane의 미전달 지시에 대한 `instruction_lost_on_done` 보고를 남깁니다.
등록된 `command` 신호는 공식 dori 검사기가 실행하므로 읽기 전용 검사 명령을 등록해야 합니다.

`lane-close`는 공식 `dori close`를 호출하기 전에 pending 지시를 먼저 재확인합니다.
전달되지 않은 대기 지시가 남아 있으면 `LANE_CLOSE_BLOCKED pending_instructions=N`을 출력하고
exit 2로 거부하며, `--force`를 준 경우에만 공식 `dori close`로 진행합니다.
`--force`는 pending 보호만 건너뛰며 Done 신호 검증은 공식 dori가 그대로 수행합니다.
공식 `dori watch`의 자동 종료(`done-claimed` 뒤 `closeAfterMin` 경과 시 종료)는 lane-control
밖에서 일어나 막을 수 없으므로, `lane-status`가 그런 완료/종료 lane의 미전달 지시를 감지하면
위 `instruction_lost_on_done` 보고를 남깁니다.

`--stopped`는 단일 `file <경로> json:.done=true` 형식만 허용합니다.
경로는 절대 경로 또는 `~/`여야 하며, 공백이 있으면 Done 신호 안에서 JSON 문자열로
인용합니다. 다른 신호, 추가 조건, 복합 신호, 상대 경로는 쓰기 없이 거절합니다.
`cwd`로 경로를 보완하거나 `done.json`을 추측하지 않습니다.
이미 `.done=true`이면 원본 바이트를 보존하고, 그 외에는 정확한 등록 경로에
`{"done":true,"result":"stopped","note":"<사유>"}`를 쓴 뒤 공식 `dori close`가
신호를 다시 실측하고 종료합니다. 빈 사유는 거절합니다.
`LANE_HOST=desktop`에서는 `LANE_REMOTE_BIN`(기본 `lane-control`)을 통해
대상 호스트의 레지스트리와 파일을 사용합니다. 대상에도 새 버전이 필요합니다.

### 4) WSL/호스트 재시작 뒤 lane 복구 (`recover`)

```bash
lane-control recover [--state-dir DIR] [--boot-id ID]
```

`--state-dir`는 기본 `$DORI_STATE_DIR` 또는 `~/.dori/state`를 쓰고, `--boot-id`는 기본
`/proc/sys/kernel/random/boot_id`를 씁니다. 같은 부팅에서 중복 실행되면
`RECOVERY_IN_PROGRESS`로 끝나며, 그 부팅의 복구가 실패 없이 끝났으면
`ALREADY_RECOVERED <boot>`를 출력합니다.

등록된 `working` herdr lane마다 pane의 `process-info`가 셸만 포그라운드에 있는지 확인하고,
세션 JSONL의 헤더 `cwd`·UUID와 첫 사용자 메시지의 `You are the <key> lane` 표식을 대조한 뒤
`cd <cwd> && ~/.bun/bin/omo --session <id>`로 다시 띄웁니다. pane이 다른 프로그램을 실행 중이면
입력하지 않고 `SKIP ... occupied`로 남깁니다.

재개는 다음을 확인합니다.

- `Resume <status> goal?` 선택 창은 Enter로 `Resume goal`을 고른 뒤 입력창이 비었는지와 턴이
  시작됐는지(`Working`/`Running` 표시 또는 `agent_status=working`)를 확인합니다.
- `Goal paused`/`Goal blocked` 화면은 `/goal resume`을 보낸 뒤 같은 방식으로 확인합니다. 입력창에
  글자가 남아 있으면 Enter를 다시 보내고, 그래도 남으면 `ctrl+u`로 입력창을 비운 뒤 `/goal resume`을
  다시 넣습니다(총 3회 시도 후 `FAILED reason=prompt_not_cleared`).
- goal 파일이 `active`인데 pane이 `idle`/`blocked`이고 턴이 없으면 `send`의 전달 확인 경로로
  `WSL 재시작 뒤 복구: 멈추기 전 단계부터 이어서 한다`를 보내 세션 기록 수신과 `Working`/`Running`
  또는 `agent_status=working`을 확인합니다.
- 화면에 `Permission required` 질문 창이 보이면 자동으로 허용하지 않고
  `FAILED reason=permission_prompt`로 남깁니다.
- 같은 부팅 ID에서 lane의 실패 횟수를 기록하고 3회 실패하면 다음 호출부터
  `SKIP ... reason=failure-limit`로 멈춥니다. 새 부팅 ID에서는 다시 시도합니다.

결과는 공식 `dori` CLI의 `report`로 `milestone`(`AGENT_RESUMED ...`) 또는 `blocker`
(`FAILED reason=...`)를 남기고, 설정된 `leadPane`이 `idle`/`working`/`done`이면
`herdr agent prompt`로 알립니다. 실패가 하나도 없을 때만 `<stateDir>/recovery-<boot>.done`을 쓰며,
실행 로그는 `<stateDir>/recovery-<timestamp>-<pid>.log`에 남습니다.

`hkeep.sh`에서 기존 복구 스크립트 대신 부르는 한 줄 예시:

```bash
if ! lane-control recover 8>&- >> "$log" 2>&1; then
```

개발 검증: `bun test --timeout 30000`. `test/lifecycle.test.ts`는 설치된 공식
dori 모듈/CLI와 격리된 레지스트리를 사용하며 실제 운영 lane은 닫지 않습니다.

## 새 하네스 추가 방법

1. `src/types.ts`의 `HarnessName` 유니온에 새 하네스 이름을 추가합니다.
2. `src/adapters/<harness>.ts`를 만들고 `HarnessAdapter`를 구현합니다. 모델 표기 파서 하나와 핵심 세 함수입니다.
   - `parseModel(raw)`: `<harness>:<model>[:<effort>]` 파싱 (형식 오류 시 `ModelSpecError` throw).
   - `buildLaunch(ctx)`: 실행할 `argv`(및 필요 시 `prependPath`) 반환.
   - `waitReady(ctx)`: `herdr pane get`/`read`로 준비 상태와 안전한 신뢰 창 처리 구현.
   - `verifyDelivery(ctx)`: 해당 하네스 세션 로그에서 마커를 찾고 입력창이 비었는지 판정.
3. `src/adapters/index.ts`의 `ADAPTERS` 배열 앞쪽(명시적 접두사 영역)에 새 어댑터를 등록합니다.
4. `test/adapters.test.ts`, `test/launch.test.ts`, `test/send.test.ts`에 모델 파싱·띄우기·전달 확인 테스트를 추가하고 `bun test`로 검증합니다.

## 원격 실행 (선택)

다른 머신의 WSL에서 lane을 띄우려면 `LANE_HOST=desktop`과 함께 다음을 지정합니다. 원격 머신에도 이 레포와 `bun`이 있어야 합니다.

| 변수 | 뜻 |
| --- | --- |
| `LANE_SSH_HOST` | 원격 머신 `user@host` (필수, 기본값 없음) |
| `LANE_WSL_DISTRO` | 원격 WSL 배포판 이름 (기본 `Ubuntu-24.04`) |
| `LANE_REMOTE_BIN` | 원격 머신 쪽 환경에 두는 `lane-control` 경로 (없으면 원격 PATH의 `lane-control`) |

`~/.local/bin/wsl-health-check`가 있으면 원격 호출 전에 먼저 실행해 실패 시 exit 4로 멈춥니다. 없으면 원격으로 보내지 않고 로컬에서 띄웁니다.

## 하지 않는 것

- **자동 로그인·계정 전환**: 하네스가 로그인을 요구하면 `STARTUP_BLOCKED`(exit 3)로 멈춥니다.
- **임의의 신뢰 창 승인**: 신뢰 창은 화면에 보이는 경로 하나가 `cwd`와 정확히 같고 `Yes`가 선택돼 있을 때만 Enter를 한 번 보냅니다. `agy`·`codex`는 시작할 때 위의 전체 권한 옵션을 항상 사용하며, 별도로 나타나는 다른 질문에는 대신 답하지 않고 exit 3으로 멈춥니다. `recover`도 `Permission required` 질문 창을 자동 허용하지 않습니다.
- **`herdr` 밖의 터미널**: `w<id>:p<id>` 형식의 `herdr` pane만 다룹니다.
- **lane 장부**: 등록·완료 판정·닫기는 공식 `dori`에 맡기고 따로 구현하지 않습니다.

## 주의할 점

- `codex`는 Linux용 바이너리만 씁니다. WSL에서 Windows 사본(`/mnt/<drive>/...`)이 먼저 잡히면 위 "WSL에서 Linux용 codex 준비"대로 설치하거나 `LANE_CODEX_BIN`으로 경로를 지정하세요.
- `codex` 설정(`~/.codex/config.toml`)의 기능 플래그와 고른 모델이 맞지 않으면 첫 턴이 거부될 수 있습니다. 이때는 lane이 `STARTUP_BLOCKED`로 멈추니 모델이나 설정을 맞춘 뒤 다시 띄우세요.
- 하네스 화면 문구(입력창 기호, 신뢰 질문 문장)가 바뀌면 준비 확인·전달 확인이 실패할 수 있습니다. 그때는 해당 어댑터와 `src/screen.ts`의 판정 문구를 고칩니다.
