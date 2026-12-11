# server-mcp 사용 가이드

멀티 에이전트가 로컬 서버를 세트로 나누어 띄우는 도구의 사용 매뉴얼입니다. 설계 근거는 [DESIGN.md](DESIGN.md)에 있습니다.

> 도구는 user 스코프로 등록됨(`claude mcp list` → `server: … ✔ Connected`). **새 세션부터** `mcp__server__*`로 호출된다(이 하네스는 MCP 도구가 지연 로드라, 처음 쓸 때 스키마를 한 번 불러오는 절차가 있을 수 있다).

---

## 1. 30초 요약

세트 번호로 포트를 정합니다. 데이터·코드 위치·기동할 앱은 세 옵션으로 고르며, 생략하면 아래 기본값을 사용합니다.

| 옵션 | 값 | 기본값 |
|---|---|---|
| `data` | `local` · `dev` · `prod` | 0번 `prod`, 1번 `dev`, 2번 이상 `local` |
| `branch` | 워크트리 브랜치 이름 또는 경로 | 메인 체크아웃(dev) |
| `server` | `min`에 api·admin·landing을 더하는 여덟 조합 | 0·1·2번 `full`, 3번 이상 `min` |

- 세트 0~7의 기준 포트는 `5200 + K×100`이고, 세트 8~17은 7000대부터 7900대까지 사용합니다. 6000번대는 prototype playground용으로 비워 둡니다.
- 앱 오프셋은 dibang `+0`, guest `+1`, admin `+3`, landing-mochung `+4`, api `+80`입니다. `+2`는 삭제된 구 landing 자리로 비어 있습니다.
- `min`은 dibang-wedding·guest-web, `full`은 api·admin·landing-mochung을 모두 더한 다섯 앱입니다. 모든 세트에서 여덟 조합을 고를 수 있습니다.

## 2. 빠른 시작

```jsonc
// 기본값: local 데이터, 메인 체크아웃, dibang-wedding·guest-web. 자기 api가 없으면 5480에 붙습니다.
set_up { "set": 3 }

// 워크트리 브랜치의 FE 두 앱과 api를 5700·5701·5780에 띄웁니다.
set_up { "set": 5, "branch": "fix/perf-and-bug-hunt", "server": "min+api" }

// 경로로도 소스를 고를 수 있습니다. 이 예시는 기동 없이 계획만 확인합니다.
set_up { "set": 5, "branch": ".claude/worktrees/perf-and-bug-hunt", "server": "min+api", "dry_run": true }

// 0번의 생략값은 prod·메인 체크아웃이며, 서버 조합은 full입니다.
set_up { "set": 0, "dry_run": true }

// 세트 기본값과 다른 데이터를 쓸 때 data를 명시합니다.
set_up { "set": 0, "data": "local", "dry_run": true }

// 전체 현황을 봅니다.
set_status { "all": true }

// 로그를 읽고 세트를 종료합니다.
set_logs { "set": 5, "app": "api", "tail": 40 }
set_down { "set": 5 }
```

- `dry_run: true`는 서버를 띄우거나 장부를 고치지 않고 포트와 주입할 환경 변수의 키 이름만 반환합니다. 값은 출력하지 않습니다.
- `branch` 이름은 `git worktree list --porcelain`에서 기존 워크트리를 찾습니다. 상대경로는 메인 체크아웃 기준입니다. 새 브랜치나 워크트리를 만들지는 않습니다.
- 환경 파일은 `branch`와 상관없이 메인 체크아웃의 `apps/<앱>/.env.<suffix>`를 사용합니다. 실행할 코드의 위치만 `branch`를 따르므로 워크트리에 환경 파일을 복사하지 않습니다.
- `set_up`의 옛 `apps`·`root` 인자는 각각 `server`·`branch`로 바뀌었습니다. `env` 대신 `data`를 씁니다. `set_down`의 `apps` 인자는 그대로입니다.

## 3. 도구 레퍼런스

모든 도구는 스키마에 없는 인자를 실행 전에 거절하며, 오류에 허용 인자 목록을 표시합니다.

| 도구 | 인자 | 설명 |
|---|---|---|
| `set_up` | `set`, `data?`, `server?`, `db_branch?`, `dry_run?`, `branch?` | 선택한 데이터·소스 트리·앱 조합으로 기동하고 로그와 장부를 기록합니다. |
| `set_down` | `set`, `apps?` | 프로세스를 종료하고 장부를 정리합니다. |
| `set_status` | `set?`, `all?`, `prune?` | 현황을 표시합니다. `all`은 모든 패널을 보고, `prune`은 죽은 항목을 정리합니다. |
| `set_logs` | `set`, `app`, `tail?` | 서버 로그의 마지막 부분을 읽습니다. |
| `set_env` | `set`, `env` | 환경을 전환하지 않고 `set_up`의 `data` 옵션을 안내하는 오류만 반환합니다. |
| `set_db_branch` | `name`, `drop?` | 로컬 격리 데이터베이스를 세트2 api에 연결하거나 삭제합니다. |

## 4. 데이터·서버 조합·api 연결

`data`를 생략하면 0번은 `prod`, 1번은 `dev`, 2번 이상은 `local`입니다. 세트 기본값과 다른 데이터를 쓸 때 `data`를 명시하며, `local`·`dev`·`prod` 중 명시한 값이 우선합니다. local은 공유 로컬 Supabase(54321)와 공유 postgres(54322)를 사용하며, prod와 dev는 각 환경 파일을 사용합니다. 명시한 값으로 바뀔 수 있으므로 세트 번호만 보고 데이터 소스를 판단하지 않습니다.

| `server` 값 | 뜨는 앱 |
|---|---|
| `min` | dibang-wedding · guest-web |
| `min+api` | dibang-wedding · guest-web · api |
| `min+admin` | dibang-wedding · guest-web · admin |
| `min+landing` | dibang-wedding · guest-web · landing-mochung |
| `min+api+admin` | dibang-wedding · guest-web · api · admin |
| `min+api+landing` | dibang-wedding · guest-web · api · landing-mochung |
| `min+admin+landing` | dibang-wedding · guest-web · admin · landing-mochung |
| `full` | dibang-wedding · guest-web · api · admin · landing-mochung |

- 이번 목록에 api가 있거나 같은 세트 장부의 api PID가 살아 있으면 FE의 `VITE_API_BASE_URL`은 자기 세트 `+80`입니다. 없으면 `http://localhost:5480`입니다.
- 자기 api가 없고 5480도 꺼졌을 때만 경고합니다. 5480을 자동 기동하거나 같은 데이터의 다른 api를 찾아 연결하지 않습니다.
- api가 포함된 조합은 api를 FE보다 먼저 기동합니다.
- api의 CORS는 자기 세트의 dibang·guest·admin·landing-mochung 출처를 허용합니다. 세트2 api에는 3~17번 dibang·guest 출처를 더합니다.
- `landing`은 `landing-mochung`을 뜻합니다. 각 세트의 `+4`에서 `python3 -m http.server`로 띄우는 정적 앱이므로 환경 변수 주입을 받지 않습니다. 제작 CTA는 로컬에서도 운영 주소인 `https://app.dibang.io/...`로 이동합니다.

### 4-1. admin 환경 규칙

admin도 공통 FE 규칙에 따라 자기 api 또는 5480을 호출합니다. server-mcp는 `VITE_API_BASE_URL`, 선택한 `data`를 나타내는 `VITE_ENV_NAME`, 그리고 같은 세트의 guest·dibang 포트를 가리키는 `VITE_LOCAL_GUEST_WEB_URL`·`VITE_LOCAL_DIBANG_URL`을 주입합니다. 기존 `VITE_GUEST_WEB_URL`·`VITE_DIBANG_URL`은 환경 파일 값을 그대로 보존합니다.

결혼식 상세에서 열어 보는 링크는 로컬 주소가 있으면 이를 우선 표시하고, prod·dev에서만 옆에 `[배포]` 링크를 표시합니다. local에서는 `[배포]`를 표시하지 않습니다. 세트2 admin(5403)의 guest 링크는 5401, dibang 링크는 5400입니다. 실제 호스트에게 보내는 초대 링크는 배포 주소를 기본으로 복사하며, 로컬 주소는 별도 `[로컬 복사]`로 제공합니다. 로컬 키가 없는 배포 admin은 기존 배포 링크만 표시합니다.

## 5. DB 스키마 격리 (db_branch)
`branch`는 소스 코드 선택이고, `db_branch`는 격리 데이터베이스 선택입니다. 로컬 격리 데이터베이스를 준비할 때 다음과 같이 실행합니다.

```jsonc
set_db_branch { "name": "feat_x" }                // 로컬 DB를 branch_feat_x로 복제하고 세트2 api에 연결합니다.
set_db_branch { "name": "feat_x", "drop": true } // 격리 DB를 삭제합니다.
```

- `set_db_branch`는 기존처럼 세트2 api만 다시 띄웁니다. 5480을 쓰는 앱들이 같은 격리 데이터베이스를 보므로, 이 api를 공유하는 두 패널이 서로 다른 격리 DB에 동시에 연결할 수 없습니다.
- 로컬 postgres(54322)를 통째로 복제합니다. 로그인 계정과 사진은 공유하고 테이블 스키마만 분리합니다.
- local 전용이며 prod와 dev에는 영향을 주지 않습니다.

## 6. 안전 규칙 (필독)
- 다른 소유자의 실행 중인 세트를 종료하거나 다시 띄우지 않습니다. `set_status`의 소유자(@)와 데이터 소스를 먼저 확인합니다.
- 검증과 실험에는 빈 세트를 사용하고 작업에 맞는 `data`·`branch`·`server`를 고릅니다.
- `set_down`으로 종료해 포트와 장부를 함께 정리합니다. 죽은 채 남은 항목은 `set_status { "prune": true }`로 정리합니다.
- **`server.mjs`가 바뀌면 각 패널이 `/mcp`로 server 를 재연결한 뒤에 서버를 다시 띄웁니다.** 패널마다 자기 MCP 프로세스를 따로 물고 있어서, 재연결하지 않은 패널은 **옛 규칙으로 서버를 계속 띄웁니다.** 오류가 나지 않아 알아채기 어렵습니다 — 2026-08-29에 대역 규칙을 넣은 직후, 재연결하지 않은 패널이 띄운 api 가 옛 허용 목록(`5400,5401,5402,5203`)을 물고 떠서 세트3의 요청이 CORS 로 막혔습니다. 새 코드가 계산한 값은 `5400,5401,5403,5500,5501,…`이었습니다.
- 재연결은 그 패널을 쓰는 사람이 해야 합니다. 다른 패널이 대신 걸어 줄 수 없습니다. 규칙이 바뀌는 변경을 넣은 뒤에는 **쓰는 패널 전부에 재연결을 알립니다.**

## 7. 트러블슈팅
- `● up`이 아니라 `◐ starting`으로 오래 머무르면 `set_logs`로 포트 충돌이나 데이터베이스 연결 실패가 있는지 확인합니다.
- api가 `database "…" does not exist`를 반환하면 격리 DB 이름이 `branch_<name>`인지, `set_db_branch`로 먼저 만들었는지 확인합니다.
- `set_db_branch`가 복제에 실패하면 `supabase status`로 로컬 Supabase가 기동됐는지 확인합니다. 복제는 호스트 `pg_dump`의 버전 차이를 피하려고 `supabase_db_*` 컨테이너 내부 PG 도구로 수행합니다.
- 도구가 보이지 않으면 새 세션인지 확인하고 `claude mcp list`에서 `server ✔ Connected` 상태를 확인합니다.

## 8. 저장 위치
- 코드: 메인 체크아웃의 `.claude/tools/server-mcp/server.mjs`
- 현황 장부: `<repo>/.claude/mcp-server/set-{K}/{app}.json` (gitignore)
- 로그: `<repo>/.claude/mcp-server/set-{K}/{app}.log`
