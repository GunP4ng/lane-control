# hc runtime 검증 (2026-12-23)

기준 커밋: `472ca9f`. 기존 테스트는 150 pass / 0 fail이었다.
변경 후 전체 테스트는 **182 pass / 0 fail**, TypeScript 검사는 exit 0이다.
새 의존성이나 테스트 건너뛰기는 추가하지 않았다.

## 검증 범위

| 시나리오 | 결과 |
| --- | --- |
| 기본 herdr 유지, `LANE_RUNTIME=hc`만 hc 기동, 공식 dori 등록·adopt | PASS |
| hc send / answer / stop / command / verify, 기존 herdr 회귀 | PASS |
| SSH/WSL 대상 CLI에서 hc 전송 5개 모드 실행 | PASS |
| GAP/CONFLICT/OWNER, 보호된 절, 추가 단계 5개 상한 | PASS |
| 실제 native omo 기동·응답·사용자 세션 기록 전달 증명 | PASS |
| 사람의 입력 초안 보존, 감시 중인 omo의 idle 판정 | PASS |
| 격리 core SIGKILL 뒤 동일 root·foreground omo PID 유지 | PASS |
| 터미널과 원본 omo 소실 뒤 같은 omo UUID 재개 | PASS |
| 공식 dori close, 레지스트리 closed, QA 자원 정리 | PASS |

실제 시험은 별도 `HC_SESSION`, XDG runtime/config/state/data 디렉터리에서 실행했고,
live core와 core id·PID가 다른지 먼저 확인했다. 모델과 세션 기록은 실제 native omo를 사용했다.
원격 자동 테스트는 SSH/WSL 경계에서 로컬 Bash 대상과 CLI를 실행하는 격리 fixture이며,
실제 데스크탑의 live 레인이나 설정은 변경하지 않았다.

## 발견한 복구 실패의 원인

`hc kill`로 루트 셸이 종료돼도 native omo는 살아남을 수 있었다.
새 omo가 같은 세션을 열면 `This session is open in another process`와 takeover 질문에서
입력을 기다렸고, 기존 복구기는 이를 알지 못해 `recovery_timeout`으로 끝났다.

이제 이 상태는 즉시 `session_in_use`로 보고하고 takeover 키를 보내지 않는다.
재부팅 시험은 원본 omo PID까지 소실했음을 확인한 뒤 같은 세션을 재개한다.
제한 시간 증가는 해결책으로 사용하지 않았다.

## 실행한 검사

```text
bun test --timeout 30000
182 pass, 0 fail, 19 files

bun <cached TypeScript 5.9.3>/bin/tsc --noEmit --types <existing bun-types>,<existing @types/node>
exit 0

check-test-junk.ts: no findings
```

TypeScript 7 기반 별도 정적 감사 도구는 설치된 캐시에 Linux native 패키지가 없어
실행되지 않았다. 컴파일 검사는 기존 TypeScript 5.9.3 캐시로 수행했고,
새 런타임 코드의 타입 탈출·빈 catch는 직접 검토했다.

hc 주소 허용을 제거하는 변이에서 새 동작 테스트 7개가 실패하는 것을 확인했고 원복했다.
기존 herdr 테스트는 유지했다. 기존의 hc 미지원 skip 사례만 미지원 `omo-host` 사례로 갱신했다.

## 원자료

이 레인의 지속 작업 디렉터리 `evidence/`에 로그, 격리 시험 스크립트,
원본·복구 세션 증거, 실제 PTY 스트림과 xterm PNG를 보존했다.
원본 세션 로그와 화면은 공개 브랜치에 올리지 않는다.
PR 설명과 `RESULT.md`가 최종 경로를 명시한다.

자가 검토: 공식 dori의 hc 어댑터를 재사용하며 정책·전달 증명은 기존 소유자에 남겼다.
등록된 runtime을 상태·pending·복구에서도 보존하고, 새 hc 전송에는 중복 Enter를 보내지 않는다.
설정 사본의 수명, 프로세스 간 registry CAS 부재, 살아 있는 기존 hc 터미널의 복구 제외는
README에 명시했다. 기존 전송·기동 상태 흐름은 불필요한 재구조화 없이 유지했다.
