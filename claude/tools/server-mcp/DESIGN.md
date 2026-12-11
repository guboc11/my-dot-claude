# 세트 기반 로컬 서버 운영 — DESIGN

멀티 에이전트(매니저 1명 + 에이전트 N명)가 같은 레포에서 동시에 로컬 서버를 띄우며 생긴 충돌을 줄이기 위한 설계입니다. 호출 예시는 [USAGE.md](USAGE.md)에 있습니다.

---

## 1. 배경·문제

### 1.1 관측된 사고
- **2026-07-11 22:45** — 다른 세션이 `scripts/use-env.sh local`을 실행하자 `apps/{api,dibang-wedding,guest-web}/.env` 심볼릭이 전부 `.env.localhost`로 바뀌었고, Vite가 `.env` 변경을 감지해 매니저의 :5200이 로컬 Supabase(127.0.0.1:54321)로 핫리로드 → Google OAuth가 로컬엔 없어 실패.
- **같은 날 admin 401** — :8082 API가 부팅 시점 env를 메모리에 고정한 채 오래 떠 있어 위임 검증이 실패. 재시작으로 해결.

### 1.2 근본 원인 (전역 공유 상태)
1. 모든 세션이 **`.env` 심볼릭 링크 한 개를 공유**하므로 한 세션의 환경 전환이 모든 세션에 전파됩니다.
2. **`vite.config`의 `strictPort` 고정 포트** 때문에 앱마다 서버 하나만 띄울 수 있어 여러 세트를 함께 운영할 수 없습니다.
3. **프로세스가 기동할 때 읽은 env를 메모리에 고정**하므로 공유 API와 FE는 동시에 한 env만 표현할 수 있습니다.

여러 세트를 병렬로 두려면 이 세 전역 상태를 **세트별 값**으로 바꿔야 합니다.

---

## 2. 목표 / 비목표

**목표**
- 매니저 1 + 에이전트 N, **최대 ~5 세트 동시 안정 운영**.
- 세트마다 독립 env(local/dev/prod) — 서로 안 밟음.
- 로컬 DB는 **공유 1개가 기본**, 스키마 격리 필요 브랜치만 **on-demand 격리 DB**.
- 매니저가 **전체 현황**(세트·소유자·env·데이터소스·URL·포트·pid)을 한눈에.
- 세트 서버 기동·추적을 **서버관리 MCP**가 소유 → `run in background` 규칙을 세트 서버 한정 은퇴.

**비목표**
- 클라우드/CI 오케스트레이션, 프로덕션 배포(render.yaml) 변경.
- 기본값으로 세트별 데이터 격리 — 공유 local = 공유 데이터가 기본, 격리는 opt-in.
- ui-catalogue(컴포넌트 카탈로그)·invitation-shell(OG 서버)의 세트화 — 세트 대상 아님.

---

## 3. 핵심 개념 — 세트(Set)

세트는 **{ 번호 K, 소유자 owner, 선택한 데이터, 소스 트리, DB 타깃, 포트 블록 }**으로 묶습니다. 번호로 포트를 정하고, 데이터·소스 코드·기동할 앱은 세 옵션으로 고릅니다. `data`를 생략하면 세트별 기본값을 사용하고, 명시하면 그 값이 우선합니다.

| 옵션 | 값 | 기본값 |
|---|---|---|
| `data` | `local` · `dev` · `prod` | 0번 `prod`, 1번 `dev`, 2번 이상 `local` |
| `branch` | 워크트리 브랜치 이름 또는 경로 | 메인 체크아웃(dev) |
| `server` | `min`과 api·admin·landing의 조합 여덟 개 | 0·1·2번 `full`, 3번 이상 `min` |

`min`은 dibang-wedding·guest-web이고, `landing`은 landing-mochung입니다. `full`은 api·admin·landing을 모두 더한 다섯 앱입니다. 여덟 값은 11절의 확정 결정에 있습니다.

소유자는 `CMUX_SURFACE_ID`로 구분하며, 다른 소유자의 세트를 대신 기동하거나 종료하지 않습니다. 브랜치 이름은 `git worktree list --porcelain`에서 기존 워크트리를 찾습니다. 상대경로는 메인 체크아웃 기준이며 장부는 메인에 모입니다.

---

## 4. 포트 배분 규칙

- 세트 0~7의 기준 포트는 `5200 + K*100`으로 계산하며 5200부터 5900까지 사용합니다.
- 세트 8~17은 `7000 + (K-8)*100`으로 계산하며 7000부터 7900까지 사용합니다.
- 6000번대는 prototype playground 예약 대역이므로 건너뜁니다.
- 블록 안에서는 다음 고정 오프셋을 사용합니다.

| 오프셋 | 앱 | 종류 |
|---|---|---|
| +0 | dibang-wedding | fe |
| +1 | guest-web | fe |
| +2 | 비어 있음(삭제된 구 landing 자리) | — |
| +3 | admin | fe |
| +4 | landing-mochung | static |
| +80 | api | api |

- 세트별 포트 예시는 다음과 같습니다. 앱은 `server` 조합에 포함될 때 기동하며 데이터는 `data`로 고릅니다.

| 세트 | 블록 | dibang | guest | admin | landing-mochung | api |
|---|---|---|---|---|---|---|
| 0 | 52xx | 5200 | 5201 | 5203 | 5204 | 5280 |
| 1 | 53xx | 5300 | 5301 | 5303 | 5304 | 5380 |
| 2 | 54xx | 5400 | 5401 | 5403 | 5404 | 5480 |
| 3 | 55xx | 5500 | 5501 | 5503 | 5504 | 5580 |
| 5 | 57xx | 5700 | 5701 | 5703 | 5704 | 5780 |
| 8 | 70xx | 7000 | 7001 | 7003 | 7004 | 7080 |
| 17 | 79xx | 7900 | 7901 | 7903 | 7904 | 7980 |

- 4자리 세트 포트는 로컬 Supabase의 5자리 포트(api 54321, db 54322, shadow 54320, pooler 54329, studio 54323)와 겹치지 않습니다.
- 18 이상은 8000번대의 api 8080과 invitation-shell 8090에 닿으므로 허용하지 않습니다.
- FE는 `vite --port <블록포트> --strictPort`, api는 `PORT=<블록포트>`로 포트를 지정합니다. `landing-mochung`은 `python3 -m http.server <포트> --directory apps/landing-mochung`으로 띄웁니다.

---

## 5. 데이터·주소 주입 규칙

`data`를 생략하면 0번은 `prod`, 1번은 `dev`, 2번 이상은 `local`입니다. 다른 데이터가 필요하면 `data`를 명시하며 그 값이 세트 기본값보다 우선합니다. 환경 파일은 `branch`와 상관없이 메인 체크아웃의 `apps/<앱>/.env.<suffix>`에서 읽고, 실행할 코드의 위치만 `branch`를 따릅니다. API도 메인 파일을 프로세스 환경 변수로 주입하므로 워크트리에 환경 파일을 복사하지 않습니다. 기존 OS 환경 변수가 있으면 API 환경 파일보다 우선하며, 세트 고유값인 `PORT`·`ALLOWED_ORIGINS`·격리 DB의 `DATABASE_URL`은 마지막에 덮어씁니다. FE와 API 모두 주입값이 `.env`보다 우선함을 실측했습니다.
- Vite: `VITE_SUPABASE_URL=<sentinel>`로 띄우니 `/src/env.ts`가 sentinel을 서빙(=`.env.prod` 무시).
- Go: `PORT`/`DATABASE_URL` 주입이 godotenv 로드값을 이김(:8099 프로브).

주입값은 `import.meta.env`(FE) 또는 `os` env(API)로 흘러 기존 스키마(`src/env.ts` Zod, `server.LoadConfig`)를 그대로 통과합니다.

### 5.1 주입 매트릭스 (앱별)

런처가 세트 K, `data`, 이번 앱 목록과 기존 api 장부에서 값을 계산해 주입합니다.

| 앱 | 주입 키 | 값 |
|---|---|---|
| **공통(FE)** | 환경 파일의 `VITE_*` | `data`에 맞는 환경 파일 값 |
| | `VITE_API_BASE_URL` | 이번 목록에 api가 있거나 같은 세트 장부의 api PID가 살아 있으면 자기 `+80`, 없으면 `http://localhost:5480` |
| **dibang-wedding** | `VITE_GUEST_WEB_URL` | 세트 guest 포트 |
| | `VITE_SITE_URL`, `VITE_INVITATION_SHARE_URL` | 자기/공유 링크 origin |
| **guest-web** | `VITE_DIBANG_URL` | 세트 dibang 포트 |
| | `VITE_BASE_URL` | 자기 포트 |
| **admin** | `VITE_API_BASE_URL`, `VITE_ENV_NAME` | 공통 FE 규칙으로 고른 api와 `data` 값 (§9) |
| | `VITE_LOCAL_GUEST_WEB_URL`, `VITE_LOCAL_DIBANG_URL` | 세트 guest·dibang 포트 — 결혼식 상세의 로컬 링크용. 기존 배포 링크 키는 환경 파일 값 보존 (§9) |
| **landing-mochung** | 없음 | 정적 파일이라 환경 값을 주입하지 않음 |
| **api** | `PORT` | 블록+80 |
| | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | `data`에 맞는 환경의 값 |
| | `DATABASE_URL` | 공유 postgres 또는 branch DB (§6) |
| | **`ALLOWED_ORIGINS`** | 자기 세트의 dibang·guest·admin·landing-mochung 출처. 세트2 api에는 3~17번 dibang·guest 출처를 추가 |
| | `ADMIN_EMAIL`, `UPLOAD_*` | env 기본 |

`landing-mochung`의 정적 방식은 한시적입니다. 나중에 이 앱을 `landing`으로 승격해 빌드가 있는 앱으로 바꾸면 환경 주입을 적용하고 `kind: static`을 제거합니다. 그전까지 제작 CTA는 로컬에서도 운영 주소로 이동합니다.

### 5.2 주의: 앱 상호참조 URL
`VITE_GUEST_WEB_URL`, `VITE_DIBANG_URL`, `VITE_BASE_URL`은 소스에서 `env.X ?? 'http://localhost:52xx'` 형태의 dev 기본값을 사용합니다. 잘못된 기본값을 사용하지 않도록 항상 세트의 실제 포트를 주입해야 합니다. `apps/dibang-wedding/src/lib/external-urls.ts`와 `apps/guest-web/src/lib/config.ts`에서 확인했습니다.

### 5.3 데이터 선택과 api 연결

- `data: "local"`은 공유 로컬 Supabase(54321)와 공유 postgres(54322)를 사용합니다. `db_branch`가 있으면 api의 DB 대상을 지정한 격리 DB로 바꿉니다.
- `data: "dev"`와 `data: "prod"`는 각각 dev·prod 환경 파일을 사용합니다. 명시한 `data`는 세트 기본값보다 우선하므로 데이터 소스가 포트 대역에 고정되지는 않습니다.
- 자기 api가 없으면 FE는 5480에 연결합니다. 같은 데이터의 다른 세트를 자동으로 찾지 않습니다. 자기 api도 없고 5480도 꺼졌을 때만 경고하며, 5480을 자동 기동하지 않습니다.
- 이번 목록에 api가 있으면 FE보다 먼저 기동합니다.

---

## 6. DB 모델

### 6.1 공유 로컬 스택 (싱글톤)
- `supabase start`로 뜨는 풀스택(api 54321 / db 54322 / studio 54323)은 고정 포트라 **1개만**.
- 규칙: `supabase status`로 확인 → **떠 있으면 재사용, 없으면 기동**. 모든 local 세트 API의 기본 DSN = 이 공유 postgres.
- 트레이드오프: 공유 local = **공유 데이터**(한 세트의 쓰기가 다른 세트·매니저에도 보임).

### 6.2 스키마 격리 브랜치 (on-demand)
스키마가 다른 브랜치를 병렬로 시험할 때 격리 데이터베이스를 사용합니다. 예를 들어 한 브랜치가 `a` 칼럼을 추가하고 다른 브랜치가 `b` 칼럼을 삭제하는 경우입니다.

도메인 테이블이 `auth.users`에 FK(외래 키)로 묶여 있어 `public`만 별도 데이터베이스로 분리할 수 없습니다. `weddings.host_id`, `profiles.user_id`, `photos.guest_user_id` 등이 해당하며, Postgres의 외래 키는 데이터베이스 경계를 넘지 못합니다. 따라서 **데이터베이스 전체를 형제 데이터베이스로 복제합니다.**

절차:
1. 공유 postgres(54322)를 `pg_dump`와 `psql`로 형제 데이터베이스에 복제합니다. 이 방식은 활성 연결이 있어도 동작하며, 템플릿 데이터베이스에 연결이 없어야 하는 `CREATE DATABASE ... TEMPLATE` 방식은 사용하지 않습니다.
2. 형제 데이터베이스에 스키마 변경 마이그레이션을 적용합니다.
3. 세트2 API에 `DATABASE_URL=postgres://...@127.0.0.1:54322/branch_<name>`을 주입하고 다시 기동합니다.
4. auth와 storage는 그대로 공유합니다. 복제 스냅샷의 `auth.users`가 외래 키를 만족하며, 사진은 텍스트 object 키를 통해 공유 스토리지에서 읽습니다.

복제는 특정 시점의 스냅샷입니다. 복제한 뒤 새로 가입한 사용자는 공유 `auth`에는 기록되지만 형제 데이터베이스에는 없습니다. 브랜치 스키마 검증에는 기존 시드 사용자를 사용하며, `auth` 또는 `storage` 스키마 자체를 바꾸는 작업은 별도로 다룹니다.

---

## 7. 서버관리 MCP 설계

무의존성 stdio MCP이며, owner 격리는 2026-09-18 개편 이전의 task-mcp 구현에서 가져온 것입니다. 합의대로 **기동 + 현황 장부**를 둘 다 소유합니다.

### 7.1 장부(현황판) 스키마
파일 기반: `<project>/.claude/mcp-server/set-{K}/{app}.json`
```json
{
  "set": 1,
  "owner": "<CMUX_SURFACE_ID>",
  "app": "guest-web",
  "env": "local",
  "dbTarget": "shared | branch:feat_x | dev | prod",
  "port": 5301,
  "url": "http://localhost:5301",
  "pid": 12345,
  "logPath": ".claude/mcp-server/set-1/guest-web.log",
  "startedAt": "2026-07-14T...",
  "status": "up | dead | orphan"
}
```

### 7.2 도구
모든 도구는 스키마에 없는 인자를 실행 전에 거절하고 허용 인자 목록을 안내합니다. `dry_run`은 포트와 주입할 환경 변수의 키 이름만 출력하며 값은 출력하지 않습니다.

| 도구 | 동작 |
|---|---|
| `set_up(set, data?, server?, db_branch?, dry_run?, branch?)` | 선택한 데이터·소스 트리·앱 조합으로 주입값을 계산하고 detached 기동한 뒤 장부를 기록합니다. |
| `set_down(set, apps?)` | pid 종료 + 장부 정리 |
| `set_status(set?, all?)` | 장부 조회(기본 내 owner만, `all`=전체). 라이브 생존 확인 옵션 |
| `set_env(set, env)` | 환경을 전환하지 않고 `set_up`의 `data` 옵션을 안내하는 오류를 반환합니다. |
| `set_db_branch(name, drop?)` | 격리 DB를 복제해 세트2 api에 연결하거나 삭제합니다. 5480을 쓰는 앱들이 같은 DB를 봅니다. |
| `set_logs(set, app, tail?)` | 로그 조회 — TUI 로그 뷰 대체 |

### 7.3 프로세스 생명주기
- **detached 기동**(`child_process.spawn({detached:true, stdio: [ignore, logfd, logfd]})` + `unref()`) → 패널·MCP 재시작에도 서버 생존.
- stdout/stderr → `logPath` 파일(장부에 경로 보관).
- `set_status`가 pid 생존 확인 → 죽은/고아 항목 표시·정리.
- **가시성**: `set_status`는 TUI 백그라운드의 상위호환 — 크로스패널 + env·데이터소스·URL·세트 묶음까지.

### 7.4 owner 격리
- `set_up`이 `owner = CMUX_SURFACE_ID` 도장. `set_status` 기본은 내 세트만, `all:true`로 전체(매니저용). 옛 task-mcp의 격리 로직을 가져온 것이며, 서버 장부는 지금도 이 방식입니다.
- **지금의 task-mcp와는 다릅니다.** task는 2026-09-18 개편으로 담당자 선택이 생성자 `owner`가 아니라 그룹 `members`의 역할과 태스크 `assignee` 기준으로 바뀌었습니다. 두 도구의 격리를 같은 것으로 읽지 마십시오.

---

## 8. `run in background` 규칙 변경

- 기존: "개발 서버는 `run_in_background:true`로" (목적 = TUI 가시성).
- 변경: "**세트 서버는 서버관리 MCP로**". MCP가 더 많은 정보(env·데이터소스·URL·크로스패널)를 주므로 상위호환.
- 일회성 명령(빌드·테스트·curl 등)은 `run_in_background` 유지. → 규칙이 사라지는 게 아니라 **세트 서버에 한해 대체**.

---

## 9. admin 특수 처리 폐기 (2026-08-28 관리자 결정)

admin을 세 백엔드 사이에서 전환하는 크로스-env 콘솔로 다루던 전제를 폐기했습니다. 브라우저 환경 토글과 그룹별 URL 주입이 사라졌으므로 server-mcp의 admin 전용 분기도 함께 제거했습니다. admin은 다른 프론트엔드와 같은 환경 1대1 경로를 사용합니다.

| admin | 데이터 소스 | api |
|---|---|---|
| 세트 K의 `+3` | `data`로 선택(생략 시 0번 prod, 1번 dev, 2번 이상 local) | 자기 api가 있으면 `+80`, 없으면 5480 |

2026-11-19 옵션 변경 뒤에도 admin의 환경 전환 기능은 되살리지 않습니다. admin은 `data`에 맞는 접미사가 붙은 환경 파일을 읽습니다. local 파일 접미사는 `localhost`입니다. server-mcp가 직접 주입하는 값은 공통 FE 규칙으로 고른 api 주소인 `VITE_API_BASE_URL`, 선택한 `data`를 나타내는 `VITE_ENV_NAME`, 그리고 같은 세트의 guest·dibang 포트를 가리키는 `VITE_LOCAL_GUEST_WEB_URL`·`VITE_LOCAL_DIBANG_URL` 네 개입니다. 기존 `VITE_GUEST_WEB_URL`·`VITE_DIBANG_URL`은 덮어쓰지 않고 환경 파일 값을 통과시킵니다.

2026-10-03 보강: 로컬 링크 주입이 빠져 있던 동안 local admin(5403)이 `.env.localhost`의 옛 5200대 주소로 링크해서, 로컬 데이터의 결혼식을 prod 세트 guest-web(5201)에서 열었고 「불러오는 중」에서 멈췄습니다. 처음에는 배포 링크 키를 세트 포트로 덮어썼지만, 배포 주소도 함께 제공해야 하므로 로컬 키 두 개를 별도로 주입하도록 바꿨습니다. 화면에서 열어 보는 링크는 로컬이 우선이고, prod·dev에서는 옆에 `[배포]`를 표시합니다. local에서는 이를 표시하지 않습니다. 호스트 초대는 실제 전달용이므로 배포 주소를 기본 복사하고, 로컬 주소는 `[로컬 복사]`로 제공합니다. 로컬 키가 없는 배포 admin은 기존 배포 링크만 표시합니다.

과거 환경 전환용 `VITE_PROD_*`, `VITE_DEV_*`, `VITE_LOCAL_*` 아홉 개와 `VITE_SET_GUEST_BASE_URL`은 더 이상 주입하지 않습니다. 이번 로컬 링크용 두 키는 그 환경 전환 키와 별개입니다. 2026-08-28에 모든 api에 세트0 admin 출처를 넣던 CORS 특례를 제거했습니다. 각 api가 자기 세트의 admin 출처만 허용하는 규칙은 그대로입니다.

---

## 10. 롤아웃 (단계)

> **구현 현황(2026-07-14):** Phase 1–3 완료 — 게이트 A(다중 env 병렬·주입 격리·CORS)·B(guest/landing 실서빙·set_env 전환·admin 정적매핑)·C(형제 DB 격리·공유 auth/storage) 전부 통과. Phase 4: `server-mcp` user 스코프 등록 완료 + 5세트 동시 스모크 통과. 세트0 풀 실기동 검증만 사용자 승인 대기. 구현: `~/.claude/tools/server-mcp/server.mjs`. 태스크 장부: `.claude/tasks/2026-07-14-server-mcp/`.

| Phase | 내용 | 검증 게이트 |
|---|---|---|
| 0 | 세트0을 현행 포트 근처로 정의(하위호환). `use-env.sh`는 레거시 단일 모드로 유지 | 세트0만으로 기존 동작 재현 |
| 1 | MCP 최소기능(`set_up/down/status`), local·공유 DB만 | 세트0·세트1 병렬 기동, 포트·주입 격리 확인 |
| 2 | `set_env`(dev/prod 전환), `ALLOWED_ORIGINS`·상호참조 URL 주입 완성, admin 통합 | 세트별 다른 env 동시, CORS OK, admin 토글 정합 |
| 3 | `set_db_branch`(격리 DB), `set_logs`, 고아 정리 | A/B 스키마 격리 병렬 테스트 통과 |
| 4 | `run in background` 규칙 문서 갱신, `use-env.sh` 폐기 검토 | 문서·팀 합의 |

---

## 11. 리스크·미결정

**리스크**
- **메모리**: 5세트면 Vite 인스턴스 ~15개(개당 수백 MB) → 32GB 권장. "필요한 앱만 기동"으로 완화.
- **고아 프로세스**: detached 기동이라 방치 시 유령 서버 → `set_status` 생존 확인·정리 필수.
- **MCP 무게**: 프로세스 생명주기까지 책임 → task-mcp보다 안정성 부담 큼.
- **DB 복제 스냅샷**: 복제 후 신규 유저 부재(§6.2).

**결정 (2026-07-14, 매니저)**
1. 장부·기동 = **신규 MCP `server-mcp`** (`claude mcp add server --scope user`로 등록).
2. admin 포트 = **5203 이동**.
3. API = **블록 안(+80)**.
4. 세트0 기본 env = **prod**(확인용). **2026-11-19 결정으로 대체했습니다.**
5. admin 그룹 매핑 = **정적 관례 매핑**이었으나 2026-08-28 결정으로 폐기했습니다.

**결정 (2026-08-28, 관리자)**
6. **2026-11-19 결정으로 대체했습니다. 아래는 당시 결정 원문입니다.** 데이터 소스는 포트 대역으로 고정합니다. 5200대는 prod, 5300대는 dev, 5400대 이후는 local이며 입력으로 바꾸지 않습니다. 세트3 이상은 세트2 api 5480을 공유합니다. admin은 자기 세트의 api만 부르는 환경 1대1 앱으로 바꾸고 특수 분기를 제거합니다. `landing-mochung`은 세트0의 `+4` 정적 앱으로 편입하며, 나중에 `landing`으로 승격할 때 환경 주입 방식으로 바꿉니다.

**결정 (2026-11-19, 관리자)**

7. 세트 번호로 포트를 정하고, 데이터·브랜치·서버를 다음 옵션으로 고릅니다. 관리자 정정에 따라 `data` 생략 시 0번은 `prod`, 1번은 `dev`, 2번 이상은 `local`이며 명시한 값이 우선합니다.

| 인자 | 값 | 기본값 |
|---|---|---|
| `set` | 0~17. 0~7은 5200~5900, 8~17은 7000~7900이며 기존 오프셋 유지 | 필수 |
| `data` | `local` · `dev` · `prod` | 0번 `prod`, 1번 `dev`, 2번 이상 `local` |
| `branch` | 워크트리 브랜치 이름 또는 경로 | 메인 체크아웃(dev) |
| `server` | 아래 여덟 값 | 0·1·2번 `full`, 3번 이상 `min` |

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

그 세트에 api가 있으면 앱은 자기 api(`+80`)에 붙고, 없으면 세트2 api(5480)에 붙습니다. CORS는 자기 세트의 FE 출처를 허용하고 세트2에 3~17번 dibang·guest 출처를 더하는 규칙을 유지합니다.

관리자 지적으로 버린 안은 `add` 배열, `["api"]` 같은 배열 값, 같은 데이터의 가장 작은 번호 세트 api 자동 선택, 세트 안 데이터·브랜치 섞임 거절, 별도 prod 표시 규칙, `set_db_branch` 확장, CORS 전체 허용입니다. 설계에 없는 규칙을 더하지 않습니다.

---

## 부록: 확인된 코드 근거
- FE env 키·상호참조: `apps/dibang-wedding/src/env.ts`, `apps/guest-web/.env.localhost`, `apps/*/src/lib/*` 폴백.
- Go config 키: `apps/api/server/config.go` (`PORT`, `DATABASE_URL`, `SUPABASE_*`, `ALLOWED_ORIGINS`, `ADMIN_EMAIL`, `UPLOAD_*`).
- 포트 고정: `apps/{dibang-wedding,guest-web,landing,admin}/vite.config.ts` (strictPort).
- 로컬 Supabase 포트: `supabase/config.toml`.
- FK 결합: `supabase/migrations/*` (`references auth.users`).
- 주입 우선순위: Vite `injected-sentinel` 실측 / Go :8099 프로브 실측.
