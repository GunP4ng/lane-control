# lane-control

하네스 중립 lane 제어 도구입니다. `herdr` pane과 `hc` 터미널에서 `omo`, `agy`, `codex`, `omp` CLI를 하나의 인터페이스(`launch` / `send` / `status` / `close` / `recover`)로 제어합니다.

새 lane은 기본적으로 `herdr`에 열립니다. `LANE_RUNTIME=hc`를 지정한 launch만 hc를 씁니다.
기존 lane은 환경변수 대신 레코드의 `sessionRef.runtime`을 따릅니다. ref가 없는 구형 레코드는 herdr입니다.
직접 지정하는 주소는 `w1:p3`, `herdr:w1:p3`, `hc:t7` 형식입니다. bare `t7`은 주소로 받지 않습니다.

```bash
LANE_HOST=laptop LANE_RUNTIME=hc lane-control launch my-hc "hc task" brief.md /path/to/work done.json none omo:chatgpt-subscription/gpt-6-luna
LANE_HOST=laptop lane-control send hc:t7 instruction.md
LANE_HOST=laptop lane-control send --verify hc:t7 "[lane-send-...]"
LANE_HOST=laptop lane-control send --stop hc:t7
```

hc 설정 파일(`$XDG_CONFIG_HOME/herdr-core/config.toml`, 기본 `~/.config/herdr-core/config.toml`)에
`notes = false`를 설정합니다. 공식 dori처럼 `--no-parent --no-notify`로 열어 자동 주석이 지시에 섞이지 않게 합니다.

### dori와 lane-control의 경계

| 작업 | 재사용하는 공식 dori 기능 | lane-control이 맡는 부분 |
| --- | --- | --- |
| omo 기동 | `dori launch`의 브리프·등록·기동 | 새 lane의 runtime 선택, brief-gate, 초기 지시·실제 응답 모델과 effort의 기록 확인 |
| 다른 하네스 기동 | `dori launch --dry-run`, `dori adopt`; 설치된 `HcRuntime.create/start` | 하네스별 argv, Linux 바이너리 선택, codex/omp 세션 기록 확인; agy 준비 화면 검사 |
| 상태·전송 | 설치된 `HcRuntime.probe/read/deliver` | 입력창 사전 검사, GAP/CONFLICT/OWNER, 추가 단계 5개 상한, 세션 기록의 사용자 메시지 증명 |
| 질문·특수 키 | hc CLI의 `keys` | 모달의 문자·선택·제출 키와 하네스 질문 완료 확인; dori의 일반 send는 항상 Enter까지 제출하므로 이 경로에는 쓰지 않음 |
| 종료 | `dori close`의 저장된 runtime과 Done 검사 | pending 지시 보호, 명시적 stopped 결과 |
| SSH/WSL | 대상 기기의 같은 dori 설치 | 상태 점검, literal argv와 base64 전송, 대상에서 CLI 재실행 |
| 터미널 소실 복구 | 설치된 `HcRuntime.probe/create/start/close` | working 레코드·기존 omo 세션 대조, 새 ref 저장, goal 재개 확인 |

hc 상태는 공식 어댑터의 agent 보고를 사용합니다. omo가 감시 때문에 `working`을 보고해도
마지막 화면에 빈 omo 입력창이 확인되면 dori와 동일하게 `idle`로 봅니다.
셸이 포그라운드에 있거나 상태가 불명확하면 일반 지시를 보내지 않습니다.
hc 전송은 비교 조건을 붙여 한 번 제출하며, 성공 판정은 기존처럼 세션 기록으로만 합니다.
hc에서는 추가 Enter 재시도와 agy 대기열 강제 제출 키를 보내지 않습니다.
화면에 사람의 초안이 있거나 입력창을 확인할 수 없으면 전송·명령을 거절합니다.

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
| `omo` | `<provider>/<model>[:<effort>]` 또는 `omo:<model>[:<effort>]` (`low\|medium\|high\|xhigh`) | 공식 `DORI_GATED=1 dori launch --model <model>` 직접 호출 | 새 초기 지시의 사용자 기록과 그 뒤 실제 응답 모델·thinking 기록 확인; effort 선택 불가 기록은 안내만 출력 | `~/.omo/agent/sessions/--<cwd>--/*.jsonl`의 `role:"user"` 마커 + `❯` 입력창 비어 있음 + `Goal paused` 아님 |
| `agy` | `agy:<model>:<effort>` (`low\|medium\|high\|xhigh\|max`) | `dori launch --dry-run` → `herdr tab create` → `dori adopt` → `agy --model ... --effort ... --settings <세션 전용 권한> --dangerously-skip-permissions -i <프롬프트>` (항상 전체 권한, 기존 `settings.json` 미수정) | `herdr pane get` 폴링 (`working\|idle\|done`); 화면에 `Do you trust the contents of this project?`가 뜨면 경로가 `cwd`와 정확히 같고 `Yes`가 선택된 경우에만 Enter 1회 후 재확인, 그 외 `blocked`는 exit 3 | `$ANTIGRAVITY_CLI_CONFIG_DIR/brain/<agent_session>/.system_generated/logs/transcript.jsonl`의 `USER_INPUT` 마커 + 입력창 비어 있음(`Auto mode:` 플레이스홀더 허용) |
| `codex` | `codex:<model>[:<effort>]` (`low\|medium\|high\|xhigh\|max\|ultra`) | WSL Linux용 `codex` 바이너리 탐색(`/mnt/<drive>/...` Windows 사본 거부) → `dori launch --dry-run` → `herdr tab create` → `dori adopt` → `codex --model <model> [-c model_reasoning_effort="<effort>"] -C <cwd> --dangerously-bypass-approvals-and-sandbox <프롬프트>` (항상 YOLO 모드) | 같은 cwd의 초기 사용자 지시 + turn_context(model/effort) + assistant 응답 기록; trust와 기록 전 오류만 화면 확인 | `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` 중 해당 `cwd` 세션의 `response_item`/`UserMessage` 마커 + `›` 입력창 비어 있음(`Ask Codex...` 플레이스홀더 허용) |
| `omp` | `omp:<provider>/<model>[:<effort>]` (`off\|minimal\|low\|medium\|high\|xhigh\|max\|persistent\|auto`) | WSL Linux용 `omp` 바이너리 탐색(`/mnt/<drive>/...` Windows 사본 거부, `LANE_OMP_BIN` 재정의) → `dori launch --dry-run` → `herdr tab create` → `dori adopt` → 절대 경로 `omp --model <provider/model> [--thinking <effort>] --cwd <cwd> --approval-mode yolo <프롬프트>` (항상 YOLO 모드) | 같은 cwd의 초기 사용자 지시 + 실제 assistant(provider/model) + thinking 기록; trust와 기록 전 오류만 화면 확인 | `$PI_CODING_AGENT_DIR/sessions` 또는 `~/.omp/agent/sessions`의 세션 JSONL에서 해당 `cwd` `session` 헤더의 `type:"message"` 사용자 마커 + `╰─` 입력창 비어 있음(`Ask anything...` 플레이스홀더 허용) |

omo/omp/codex 기동 성공은 기동 시각 이후 첫 지시가 사용자 메시지로 기록되고 요청한 모델의 응답이 기록된 경우뿐입니다. 푸터나 working/idle 상태만으로 성공하지 않습니다. `STARTUP_OK`는 실제 `model=`, 기록된 `effort=`, `log=`를 출력합니다. 모델이 다르면 `MODEL_FAIL requested=... actual=...`(exit 3), effort가 다르면 `EFFORT_FAIL requested=... actual=...`(exit 5)입니다. `auto`는 자동 선택된 실제 단계를 안내합니다. `thinkingSelection.clampReason=model-not-reasoning`이면 `EFFORT_UNSUPPORTED` 한 줄을 안내하며 실패로 보지 않습니다. `off`만으로 선택 불가를 추정하지 않습니다. 제공자 오류는 기록된 문장을 그대로 보여 줍니다. 기록을 찾지 못하면 성공으로 대체하지 않고 `STARTUP_UNCONFIRMED`(exit 3)입니다. 사용자 초안, trust/권한 창, 초기 지시가 기록되기 전 CLI 오류는 화면으로 확인합니다. 세션 헤더만 만들어진 `No model selected.` 실패도 여기에 포함됩니다.

### omp 자격 증명 준비

omp는 API 키 없이 시작하면 `No API key found for ...` 화면에서 `STARTUP_BLOCKED`(exit 3)로 멈춥니다. API 키는 `omp auth import <파일>`로 등록합니다. 파일은 다음 JSON 형식이어야 합니다.

```json
{"version":1,"credentials":[{"provider":"<이름>","credential":{"type":"api_key","key":"<키>"}}]}
```

가져오기 파일은 먼저 `chmod 600 <파일>`로 소유자만 읽게 하고, `omp auth import <파일>` 뒤에는 삭제하세요. 실제 키 값은 이 문서·브리프·저장소에 남기지 않습니다.

OAuth 로그인은 다른 프로그램과 공유하지 마세요. 같은 갱신 토큰을 두 곳에서 쓰면 서로 무효화됩니다.

## 설치

필수 도구: `bun` (>= 1.1), 선택한 runtime의 `herdr` 또는 `hc`, 공식 `dori` CLI.
`send --amend`와 `send --answer`는 Bash, Python 3 및 Linux 표준 도구를 사용합니다.

`status`와 `close --stopped`는 설치된 공식 `dori-mode-scripts`의
`Registry`, `statusOf`, `parseSignal`, `checkDone`을 재사용합니다.
기본 모듈 위치는 `~/.bun/install/global/node_modules/dori-mode-scripts/src`이며,
다른 설치 위치는 `DORI_SCRIPTS_DIR`로 지정합니다. `DORI_CONFIG`와
`DORI_STATE_DIR` 및 `~/` 경로는 공식 dori와 동일하게 적용됩니다.
hc는 같은 공식 dori 소스 설치의 `src/runtime/hc`를 불러옵니다.
스크립트 디렉터리의 실제 경로에서 `../../../../src/runtime`을 찾으며, 별도 배치는
`DORI_RUNTIME_DIR=/absolute/path/to/dori/src/runtime`으로 지정합니다.
새 의존성은 추가하지 않습니다.

설치된 dori는 `config.laneRuntime`을 `DORI_RUNTIME`보다 우선합니다.
이 값이 `LANE_RUNTIME` 선택과 충돌하거나 omo를 시작하면 lane-control은 원본 옆에 권한 0600의
`.lane-control-<random>.json` 사본을 만들어 그 launch에만 적용합니다.
원본 설정과 token home은 유지합니다. omo 사본은 dori의 화면 목표 대기를 끄고 요청한 effort를 시작 argv의 `--thinking`으로 적용합니다. 최종 기동 판정은 원래 설정의 대기 상한 내에서 세션 기록으로 합니다. 사본은 실행 중 lane의 `DORI_CONFIG`로 필요하므로 보관됩니다.
해당 config 디렉터리는 쓰기 가능해야 하며, 그 lane이 종료된 뒤 사본을 삭제할 수 있습니다.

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

# 슬래시 명령을 래핑 없이 원문 전달하고 기록(모델) 또는 푸터에서 효과 확인
lane-control send --command [--harness omo|agy|codex] [--timeout N] <pane> "<slash command>"
```

등록 lane에 일반 지시를 보내면 완료 상태(`done-claimed`, `verified-done`) 또는 live Done 파일을 확인해, 해당 파일을 같은 폴더의 `.previous-<고유값>`으로 보관하고 공식 dori Registry로 `working`을 기록한 뒤 전송합니다. 전달이나 대기열 접수가 확인되면 열린 상태를 유지하며, 둘 다 확인되지 않은 경우에만 이전 파일과 상태를 복원하되 새 Done 파일이나 이후 변경된 상태는 덮어쓰지 않습니다. `LANE_REOPENED` 한 줄로 알리며 `--command`, `--check`, `--verify`, `--stop`은 완료를 변경하지 않습니다.
이미 종료 중인 dori watch와의 경쟁을 취소할 수는 없으므로, 전달 또는 접수 확인 뒤 등록부와 터미널을 다시 읽어 닫혔으면 성공·접수 영수증 대신 `LANE_SEND_FAIL lane closed; launch a new lane`과 nonzero를 반환합니다.

작업 중인 `agy` 화면에 `Press up to edit queued messages`가 보이고 전송 마커가 transcript에 없으면 `send`가 `alt+m`을 한 번 보낸 뒤 다시 전달을 확인합니다. `--verify`와 `--check`는 키를 보내지 않습니다.

`omo`에서 입력창이 비었고 대기열에 접수된 지시의 마커와 `queued messages` 표시가 보이면
`LANE_SEND_QUEUED`와 exit 3을 반환합니다. 세션 기록에 반영되면 `LANE_SEND_OK`와 exit 0입니다.
`QUEUED`는 이미 접수된 지시입니다. 래퍼와 호출자는 exit 3을 재전송 대상으로 취급하면 안 됩니다.
출력의 `MARKER`를 보관하고 `send --verify <pane> <marker>`로 같은 건을 조회하세요.
`--wait-delivery N`은 큐를 처음 확인한 뒤 최대 N초 동안 기록 도착을 기다리며,
기간이 지나도 미확인이면 `QUEUED`/3을 유지합니다. 일반 전달 실패는 `FAIL`/1입니다.

대기열 접수가 확인된 지시는 `<stateDir>/lanes/<key>/pending-instructions.json`에
마커, 접수 시각, 지시 파일 경로와 함께 즉시 `pending`으로 기록됩니다. 전달 대기가 중단되거나
끝내 전달되지 않아도 열린 상태와 기록을 유지하며 기존 `instruction_late` 알림 대상이 됩니다. 이후 같은 lane 세션 기록에서
마커가 사용자 메시지로 확인되면(`send --verify`, `lane-status`, `watch`) 기록이 `delivered`로 바뀌고
`reports.jsonl`에 `kind=instruction_delivered` 보고가 남습니다. `watch`는 이 확인을 주기적으로 돌리고,
정한 시간(`--late-after`, 기본 600초) 안에 기록에 나타나지 않은 지시를 `kind=instruction_late`로 한 번 남깁니다.
두 보고 모두 `watch`가 `DINSTR` 줄로 리드에게 보여 줍니다. 늦은 지시를 저절로 다시 보내지는 않습니다.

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
명령은 지시 마커 없이 herdr의 `pane run` 또는 hc의 공식 dori 전달 경로로 그대로 전달합니다. omo/omp/codex의 `/model`은 보내기 직전 같은 cwd의 모든 기존 세션 파일과 각각의 끝 위치를 저장하고, 그 파일들의 전송 경계 이후 새 `model_change`/`turn_context`로 확인합니다. 여러 파일에서 새 모델이 기록되면 요청한 모델이 하나라도 있으면 성공하고, 없으면 관측한 실제 모델들을 표시합니다. 보낸 뒤 새로 생긴 하위 세션 파일은 열지 않습니다. 기존 파일이 있으면 과거 이벤트나 푸터 글자로 성공하지 않습니다. 보내기 전에 세션 기록이 하나도 없었거나 agy `/model`이면 기존 푸터 확인을 사용합니다. `/account`의 표시 이름과 `/fast` 상태도 기록에 같은 정보가 없어 푸터로 확인합니다.
`/model`은 새 모델, `/account ... pin`은 `@<name>`, `/fast on`은 `⚡`, `/fast off`는 `⚡` 없음을 봅니다.
`--timeout`(기본 60초) 안에 확인되면 `COMMAND_OK <pane> <command> model=<기록된 모델>`(모델 기록) 또는 `COMMAND_OK <pane> <command> <관찰된 푸터 조각>`과 exit 0,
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
설정된 이름을 쓰면 해당 호스트의 SSH/WSL 설정으로 등록 브리프를 변경합니다.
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
새 일반 지시는 위의 완료 무효화로 옛 완료에 의한 종료를 방지합니다. 이미 진행 중인 공식 `dori watch`의
종료나 이후 별도 완료 주장은 취소하지 않으며, `lane-status`가 완료/종료 lane의 미전달 지시를 감지하면
위 `instruction_lost_on_done` 보고를 남깁니다.

`--stopped`는 단일 `file <경로> json:.done=true` 형식만 허용합니다.
경로는 절대 경로 또는 `~/`여야 하며, 공백이 있으면 Done 신호 안에서 JSON 문자열로
인용합니다. 다른 신호, 추가 조건, 복합 신호, 상대 경로는 쓰기 없이 거절합니다.
`cwd`로 경로를 보완하거나 `done.json`을 추측하지 않습니다.
이미 `.done=true`이면 원본 바이트를 보존하고, 그 외에는 정확한 등록 경로에
`{"done":true,"result":"stopped","note":"<사유>"}`를 쓴 뒤 공식 `dori close`가
신호를 다시 실측하고 종료합니다. 빈 사유는 거절합니다.
`LANE_HOST=desktop` 또는 설정된 원격 호스트에서는 `LANE_REMOTE_BIN`(기본 `lane-control`)을 통해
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

hc lane은 기존 터미널이 사라진 경우에만 새 터미널을 만듭니다.
기존 터미널은 셸이어도 초안을 보존하려고 건드리지 않습니다.
같은 cwd의 세션 헤더와 UUID를 확인하고, session 값이 비었으면 lane 표식이 있는
세션을 하나만 찾을 때 복구합니다. 새 터미널에서도 같은 `omo --session <id>`를 실행하며,
레지스트리의 다른 필드를 보존해 `pane`, `sessionRef.id`, `session`만 바꿉니다.
생성 중 lane이 종료·중단되거나 ref가 바뀌면 새 터미널을 닫고 덮어쓰지 않습니다.
공식 레지스트리에는 프로세스 간 CAS가 없으므로 복구 중 다른 writer로 같은 레코드를 변경하지 마세요.
hc만 있는 레지스트리에는 herdr 서버가 필요하지 않습니다.
omo 경로는 `~/.local/bin/omo`를 먼저 쓰고, 없으면 `~/.bun/bin/omo`를 씁니다.
터미널의 루트 셸만 종료했을 때는 native omo가 살아남을 수 있습니다.
이 경우 native omo의 `This session is open in another process` 보호가 작동하며,
복구기는 `FAILED reason=session_in_use`로 즉시 보고하고 takeover 질문에 자동으로 답하지 않습니다. 완전한 재부팅 복구 시험은
원본 omo PID까지 사라진 상태에서 실행합니다.

omp lane은 명부의 `harness=omp` 또는 omp 기록의 세션 ID·lane 표식으로 구분합니다.
기록은 omp의 프로필·agent 디렉터리 설정을 따르며, 세션 ID 또는 lane 표식의 후보가 하나일 때만 복구합니다.
명부 cwd와 기록 cwd가 달라도 복구하며, 새 터미널·`cd`·`--cwd`에는 기록의 cwd를 씁니다.
후보 탐색은 실행당 한 번, 파일당 최대 64 KiB의 앞부분만 읽습니다.
`harness=omo` 등 다른 하네스로 명시된 lane과 종료된 lane은 omp 기록을 읽지 않습니다.
`omp --restore <기록> --model <최초 모델> --thinking <최초 effort>`로 끊긴 턴과 하위 작업을
이어 갑니다. 모델·effort를 기록에서 읽을 수 없거나 후보가 없거나 여럿이면 새 터미널을 띄우지 않습니다.
끝의 NUL 바이트만 원본을 `.nul-bak`에 보존한 뒤 자르며, 중간 JSON·UTF-8 손상은 수정하지 않습니다.
이미 백업이 있으면 UUID를 붙인 새 백업을 남기고 계속합니다. 살아 있는 hc 창과 종료된 lane은 그대로 둡니다.
omp에는 omo goal 명령이나 이어가기 메시지를 보내지 않으며, 빈 입력창과 working 상태를 확인합니다.
성공 로그의 goal은 `not-applicable`입니다.

omo 재개는 다음을 확인합니다.

- `Resume <status> goal?` 선택 창은 Enter로 `Resume goal`을 고른 뒤 입력창이 비었는지와 턴이
  시작됐는지(`Working`/`Running` 표시 또는 `agent_status=working`)를 확인합니다.
- `Goal paused`/`Goal blocked` 화면은 `/goal resume`을 보낸 뒤 같은 방식으로 확인합니다.
  자신이 넣은 `/goal resume`이 남은 경우만 제한적으로 다시 제출합니다.
  다른 글자가 보이면 `FAILED reason=draft_present`로 멈추고 사람의 초안을 지우지 않습니다.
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

### 5) 받는 컴퓨터에서 보고·질문·멈춤·늦은 지시 받기 (`watch`)

```bash
# 받는 컴퓨터(리드)에서 켜 둔다. --host마다 하나의 연결을 열고, 없으면 local만 본다.
lane-control watch --host local --host desktop

# 처음 켤 때 기존 보고 감시의 커서를 이어받는다 (경로는 보내는 쪽 컴퓨터의 경로)
lane-control watch --host desktop --adopt-cursor '~/.dori/state/lead-report-cursor'

# 말없이 멈춘 hc 레인을 알리는 기준 시간 (기본 1800초 = 30분)
lane-control watch --stall-after 1800
```

한 줄에 하나씩 다섯 가지를 출력합니다.

| 앞머리 | 뜻 |
| --- | --- |
| `DREPORT <lane> <kind> <text>` | 레인 보고. 기존 보고 감시와 같은 모양이라 `^DREPORT ` 필터를 그대로 쓴다 |
| `DQUESTION <lane> <kind> <msg>` | hc 레인이 질문·허가 창에 막힘(`blocked`, `kind`는 `question`/`permission` 등). 같은 창은 한 번만 |
| `DSTALL <lane> <분> <화면의 마지막 뜻 있는 한 줄>` | dori 상태가 `working`인 hc 레인에 정한 시간보다 오래 진행 흔적이 없음. hc 상태 단어와 무관하며 같은 멈춤은 한 번만 |
| `DSTALL <lane> <분> error: <status.msg 한 줄>` | dori 상태가 `working`인 hc 레인이 `error` 상태로 2분 넘게 멈춤. 짧은 오류는 알리지 않고 같은 오류는 한 번만 |
| `DINSTR <lane> <kind> <text>` | 늦은 지시(`instruction_late`)와 그 뒤의 전달(`instruction_delivered`), 닫힐 때 남은 지시 |
| `DWATCH <host> <내용>` | 깨진 보고 줄, 끊긴 연결, hc 조회 실패 같은 watch 자체의 문제. 같은 문제는 한 번만 |

- 어디까지 받았는지는 받는 쪽만 적습니다. 보내는 쪽(`watch --emit`)은 상태를 갖지 않고, 받는 쪽이 알려 준
  위치부터 (레인, 줄 번호, 내용)을 읽어 줍니다. 받는 쪽은 자기 출력에 쓰기가 성공한 뒤에만 커서를 올립니다.
  그래서 끊어진 연결에 딸린 옛 읽기 프로세스가 남아 있어도 보고를 가로챌 수 없습니다.
- 상태는 `--state-dir`(기본 `${XDG_STATE_HOME:-~/.local/state}/lane-control/watch/<host>.json`)에 있습니다.
  처음 켜면 그때까지의 보고는 건너뛰고, 그 뒤에 생긴 레인은 첫 줄부터 읽습니다. 잘리거나 다시 쓰인
  `reports.jsonl`은 처음부터 다시 읽습니다. 커서 형식은 기존 감시와 같은 `{line, digest}`입니다.
- `DSTALL`은 dori 레지스트리 상태가 `working`인 hc 레인의 진행 흔적을 봅니다.
  `paused`, 닫힘, `done-claimed`, `verified-done` 레인은 빠집니다. 진행 흔적은 마지막 `kind` 보고의 `at`,
  `hc --json get`의 `status_ms`(없으면 `created_ms`), 같은 조회의 터미널 cwd와 status.app으로 찾은 세션 기록의 mtime 중
  가장 최근 시각입니다. adopt 등록부의 기본 cwd는 쓰지 않으며, 터미널 cwd가 없으면 등록부로 대체하지 않습니다.
  같은 cwd의 하위 작업 세션도 셉니다. 이 시각부터 `--stall-after` 이상 지나면
  hc 단어가 `working`, `done`, `compacting` 등 무엇이든 알립니다. `<분>`은 그 시각부터 지난 시간입니다.
  omo, omp, codex 기록을 찾으며, omp/codex는 앞 64KB의 완성된 줄들에서 session/session_meta의 cwd를
  찾아 기억하고 이후에는 파일 내용 대신 mtime을 봅니다. omp의 title 줄 뒤에 오는 session 줄도 찾습니다.
  메타데이터가 아직 없으면 파일이 바뀐 뒤 다시 보고, changes.jsonl 같은 변경 기록은 세션으로 보지 않습니다.
  agy처럼 cwd로 기록을 찾을 수 없거나 기록이 없는 레인은 hc가
  `working`이면 긴 작업의 오탐을 피하려고 알리지 않고, 그 밖의 단어이면 보고·상태 시각으로 판단합니다.
  마지막 줄은 `hc --json read` 화면에서 빈 줄, 경계선, 빈 입력창을 건너뛴 마지막 내용입니다.
  `error`이면 `status_ms`부터 2분(옵션 없는 상수) 넘게 이어졌을 때 `DSTALL <lane> <분> error: <status.msg 한 줄>`로
  알립니다. 스스로 다시 시도해 2분 안에 살아나는 짧은 오류는 알리지 않고, `status_ms`가 없으면 알리지 않습니다.
- 같은 멈춤과 오류는 받는 쪽 상태가 레인별 기준 시각을 기억해 한 번만 출력합니다. 상태 전환,
  새 `kind` 보고, 세션 기록 증가 뒤 다시 조용해지면 새 멈춤으로, 다시 일하다가 또 `error`가 나면 새 오류로
  한 번 더 알립니다. 받는 쪽을 다시 켜도 이미 알린 멈춤과 오류는 되풀이하지 않습니다.
- 연결이 끊기거나 보내는 쪽이 멈추면(주기의 세 배 + 30초 동안 소식이 없으면) watch가 다시 연결합니다.
  보내는 쪽은 받는 쪽이 stdin을 닫거나 출력이 끊기면 끝나지만, 정확함은 그것에 기대지 않습니다.
- 한 레인의 깨진 줄은 그 레인만 멈추고 `DWATCH`로 한 번 알립니다. 고쳐지면 그 줄부터 이어 읽습니다.
- 원격 호스트는 위의 `--host` 설정(`desktop`, 설정한 이름)과 같은 SSH/WSL 경로를 씁니다.
- `SIGTERM`/`SIGINT`로 끝내면 쓰던 줄과 커서 저장을 마친 뒤 끝납니다. 강제 종료(`SIGKILL`)가 쓰기와 저장
  사이에 걸리면 그 한 줄이 다음에 한 번 더 나올 수 있습니다.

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

### 기존 호스트와 기본값

`LANE_HOST` 기본값은 계속 `desktop`입니다. `local`과 `laptop`은 항상 로컬이며,
`desktop`은 기존 환경변수와 실행 가능한 `~/.local/bin/wsl-health-check`를 사용합니다.
이 세 이름은 예약되어 있어 설정으로 재정의하지 않습니다. 기존 이름을 선택하면 새 설정 파일을 읽지 않습니다.

다른 머신의 WSL에서 lane을 띄우려면 기존 방식인 `LANE_HOST=desktop`과 함께 다음을 지정합니다. 원격 머신에도 이 레포와 `bun`이 있어야 합니다.

| 변수 | 뜻 |
| --- | --- |
| `LANE_SSH_HOST` | 원격 머신 `user@host` (필수, 기본값 없음) |
| `LANE_WSL_DISTRO` | 원격 WSL 배포판 이름 (기본 `Ubuntu-24.04`) |
| `LANE_REMOTE_BIN` | 원격 머신 쪽 환경에 두는 `lane-control` 경로 (없으면 원격 PATH의 `lane-control`) |

`~/.local/bin/wsl-health-check`가 있으면 원격 호출 전에 먼저 실행해 실패 시 exit 4로 멈춥니다. 없으면 원격으로 보내지 않고 로컬에서 띄웁니다.
기존 `send --amend`의 desktop 브리프 변경은 이 검사기 유무와 무관하게 SSH를 사용합니다.

### 설정으로 추가하는 호스트

기본 파일은 `$XDG_CONFIG_HOME/lane-control/hosts.json`(XDG 미설정 시
`~/.config/lane-control/hosts.json`)입니다. `LANE_HOSTS_FILE=/absolute/path/hosts.json`으로
파일을 직접 지정할 수 있습니다. JSON 루트에는 `hosts`만 두고, 각 항목에는
필수 `sshHost`, 필수 `wslDistro`, 선택 `remoteBin`(기본 `lane-control`)만 둡니다.

```json
{
  "hosts": {
    "workstation": {
      "sshHost": "user@192.0.2.10",
      "wslDistro": "Ubuntu-24.04",
      "remoteBin": "/home/user/.local/share/lane-control/bin/lane-control"
    },
    "notebook": {
      "sshHost": "user@192.0.2.20",
      "wslDistro": "Ubuntu-22.04",
      "remoteBin": "/home/user/.local/share/lane-control/bin/lane-control"
    }
  }
}
```

위 주소와 계정은 문서용 값이며 설치 완료를 뜻하지 않습니다. 실제 장비 값은 저장소 밖의
로컬 설정 파일에만 두세요. `remoteBin`의 Linux 사용자와
설치 경로는 대상 WSL에서 확인해 바꾸세요. SSH 키·암호·토큰은 이 파일에 넣지 않습니다.
SSH 사용자·포트·키 선택 등은 OpenSSH 설정의 별칭으로도 지정할 수 있습니다.

- 호스트 이름: 영문자/숫자로 시작하는 1~64자의 영문자·숫자·`_`·`-`.
- `sshHost`: 옵션이나 공백 없는 SSH 별칭 또는 `user@host`. `wslDistro`: 영문자/숫자로
  시작하고 영문자·숫자·`.`·`_`·`-`만 쓰는 단일 토큰. 셸 구문은 거절합니다.
- `remoteBin`: 절대 Linux 경로 또는 단일 명령 이름. 인자를 붙이지 않습니다.
  경로의 공백과 작은따옴표는 그대로 전달하며 제어 문자는 거절합니다.
- 이름 있는 호스트는 **항상 SSH/WSL**을 사용합니다. desktop 검사기가 없어도 원격으로
  보내며, 실패해도 로컬로 대체하지 않습니다. desktop 전용 검사기를 호출하지 않습니다.
- 이름 있는 호스트의 세 값은 기존 래퍼가 내보낸 `LANE_SSH_HOST`, `LANE_WSL_DISTRO`,
  `LANE_REMOTE_BIN`보다 우선합니다. 기본 `remoteBin`도 기존 환경변수를 물려받지 않습니다.
- 알 수 없는 이름, 없는 파일, 잘못된 JSON·필드·값은 작업 전에 거절합니다.
  launch/status/close 및 일반 send는 exit 2, 정책 셸의 `--amend`/`--answer`는 exit 1입니다.
- 원격 CLI는 `LANE_HOST=local LANE_IN_REMOTE=1`로 실행합니다. 대상에 같은 호스트 설정
  파일을 복사할 필요는 없습니다. 이 파일은 제어하는 쪽에서 관리합니다.

```bash
LANE_HOST=workstation LANE_RUNTIME=hc lane-control launch qa-workstation "host QA" brief.md /home/user/qa done.json none omo:MODEL
LANE_HOST=workstation lane-control send hc:t7 instruction.md
LANE_HOST=workstation lane-control send --amend hc:t7 policy-instruction.md
lane-control status qa-workstation --host workstation
lane-control close qa-workstation --host workstation
```

`launch`, `status`, `close`의 `--host NAME`은 `LANE_HOST`보다 우선합니다.
send와 그 하위 모드는 `LANE_HOST`를 사용합니다. `recover`는 계속 대상 기기에서 로컬로 실행합니다.

### 배포 래퍼 이관 (병합 후에만)

이 저장소의 `bin/lane-*`는 TypeScript 진입점입니다. 저장소 밖의
`~/.local/bin/lane-launch` 같은 운영 정책 래퍼는 자동으로 바뀌지 않습니다.
예전 래퍼에 `case "$LANE_HOST" in laptop|desktop)` 검사가 있으면 새 이름을 CONTROL 호출
전에 거절합니다. 병합 후 그 고정 목록 검사를 제거하고 lane-control의 경계 검사에 맡기세요.
기본 `LANE_HOST=desktop`, brief-gate, 보고 경로 추가 정책, 기존 desktop SSH 기본값은
유지할 수 있습니다. send/status/close 래퍼에도 같은 고정 목록이 있는지 확인합니다.
이 PR은 운영 래퍼·배포본·장비 설정을 변경하지 않습니다.

배포 전에는 운영 래퍼를 거치지 않고 작업 트리의 절대 경로를 호출합니다.
호스트 이름은 보내는 쪽에서만 해석하므로, 대상의 기존 안정 버전 `f8f9a53`도 사용할 수 있습니다.
`remoteBin`은 그 대상의 기존 `bin/lane-control`을 가리킵니다. 대상에는 별칭 대신 기존
`LANE_HOST=local LANE_IN_REMOTE=1`만 전달합니다. hc를 쓰면 대상에 기존 hc 지원 버전과
공식 dori가 필요합니다. 다른 버전을 격리 시험해야 한다면 대상에 별도 작업 트리를 만들고
그 트리의 `bin/lane-control`을 지정하세요. 운영 배포 경로를 덮어쓰지 않습니다.

```bash
LANE_HOSTS_FILE=/absolute/path/hosts.json LANE_HOST=notebook LANE_RUNTIME=hc \
  /absolute/path/worktree-lane-control/bin/lane-control launch \
  qa-notebook "host QA" brief.md /home/user/qa done.json none omo:MODEL
```

hc launch도 같은 SSH/WSL 경로로 대상의 CLI에 `LANE_RUNTIME=hc`를 넘깁니다.
`hc:t7`은 대상 core의 주소이며 로컬 core의 같은 번호와 섞지 않습니다.
`recover`는 복구할 기기의 로컬 서비스에서 실행합니다. 대상 기기의 hc 세션 선택이 별도라면
그 서비스에도 같은 `HC_SESSION`과 XDG 경로가 필요합니다.

### 두 기기 배포와 되돌리기

1. 데스크탑 WSL에 같은 커밋의 lane-control과 hc 지원 공식 dori를 먼저 준비합니다.
   Linux용 `hc`, native `omo`, `notes = false`, 서비스의 PATH/XDG/HC_SESSION을 확인합니다.
   기존 herdr 레코드와 세션은 그대로 둡니다.
2. 노트북에 같은 커밋을 배치하고 `LANE_SSH_HOST`, `LANE_WSL_DISTRO`, 대상 `LANE_REMOTE_BIN`을 확인합니다.
   로컬 시험 후 원격의 새 시험 lane에만 `LANE_RUNTIME=hc`를 사용합니다.
3. 적용 전 리드가 저장소 밖의 `~/.local/bin/lane-launch`, `lane-send`, `lane-status`, `lane-close`,
   `LANE_CONTROL_BIN` 경로와 `hkeep.sh`/복구 서비스의 실제 호출 경로를 확인합니다.
   기본 runtime을 전역 hc로 바꾸거나 이미 도는 herdr lane을 이전할 필요가 없습니다.
4. 되돌릴 때 새 launch에서 `LANE_RUNTIME=hc`를 제거하면 새 lane은 다시 herdr입니다.
   이미 연 hc lane은 이 버전으로 완료·종료한 뒤 실행 파일을 이전 커밋으로 되돌립니다.
   이전 버전은 hc 레코드를 제어하지 못합니다. 사용자 세션·레코드를 일괄 삭제하지 않습니다.

## 하지 않는 것

- **자동 로그인·계정 전환**: 하네스가 로그인을 요구하면 `STARTUP_BLOCKED`(exit 3)로 멈춥니다.
- **임의의 신뢰 창 승인**: 신뢰 창은 화면에 보이는 경로 하나가 `cwd`와 정확히 같고 `Yes`가 선택돼 있을 때만 Enter를 한 번 보냅니다. `agy`·`codex`는 시작할 때 위의 전체 권한 옵션을 항상 사용하며, 별도로 나타나는 다른 질문에는 대신 답하지 않고 exit 3으로 멈춥니다. `recover`도 `Permission required` 질문 창을 자동 허용하지 않습니다.
- **기타 runtime·라이브 이전**: herdr와 로컬 hc 주소만 다룹니다. `omo-host`, hc machine 주소,
  라이브 herdr lane의 이전, doriterm 기기 연결과 리스너 변경은 포함하지 않습니다.
- **lane 장부**: 등록·완료 판정·닫기는 공식 `dori`에 맡기고 따로 구현하지 않습니다.

## 주의할 점

- `codex`는 Linux용 바이너리만 씁니다. WSL에서 Windows 사본(`/mnt/<drive>/...`)이 먼저 잡히면 위 "WSL에서 Linux용 codex 준비"대로 설치하거나 `LANE_CODEX_BIN`으로 경로를 지정하세요.
- `codex` 설정(`~/.codex/config.toml`)의 기능 플래그와 고른 모델이 맞지 않으면 첫 턴이 거부될 수 있습니다. 이때는 lane이 `STARTUP_BLOCKED`로 멈추니 모델이나 설정을 맞춘 뒤 다시 띄우세요.
- 하네스 화면 문구(입력창 기호, 신뢰 질문 문장)가 바뀌면 준비 확인·전달 확인이 실패할 수 있습니다. 그때는 해당 어댑터와 `src/screen.ts`의 판정 문구를 고칩니다.
