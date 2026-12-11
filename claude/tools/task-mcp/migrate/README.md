# migrate — task MCP 실물 이관 스크립트

2026-09-18 개편으로 저장 자리와 레코드 이름이 바뀝니다. 이 폴더의 스크립트 다섯이 실물 장부를
새 모양으로 옮깁니다. 설계는 `.claude/plans/2026-09-18-task-mcp-stack-model-overhaul/SPEC.md` 6절이고,
경위는 태스크 그룹 `2026-09-07-task-mcp-batch-backlog-spec` 의 노트 2(§16 · §19 · §20 · §26)에 있습니다.

## 공통 규칙

- **기본은 `--dry-run` 입니다.** 인자를 안 주면 무엇을 어디로 옮길지만 찍고 아무것도 건드리지
  않습니다. 실제로 옮기려면 `--apply` 를 붙입니다.
- 두 경우 모두 훑어본 항목 한 건에 한 줄씩 찍고, 끝에 `대상 N건 · 처리 N건 · 제외 N건` 을 냅니다.
  자세한 것은 아래 「무엇을 어떻게 세는가」에 있습니다.
- `--apply` 는 `migrate/log/{YYYY-MM-DD-HHmm}-{번호}.jsonl` 에 한 줄씩
  `{ at, action, from, to }` 를 남깁니다. 날짜는 KST 기준입니다.
- **멱등입니다.** 두 번 돌리면 두 번째는 처리 0건이고, 훑은 항목이 전부 이유가 붙은 제외로 갑니다.
- 프로젝트 자리는 `CLAUDE_PROJECT_DIR` 이고, 없으면 현재 폴더입니다.
- 스크립트는 `lib.mjs` 를 부르지 않습니다. 교체 전에도 교체 뒤에도 같게 돌아야 하는데 `lib.mjs` 는
  이번 라운드에서 내용이 바뀌는 파일입니다. 경로 규칙과 레코드 변환은 `common.mjs` 에 한 벌 더
  두었습니다 — 일부러 겹쳐 둔 것입니다.
- 시험은 `TASK_MCP_MIGRATE_LOG_DIR` 로 기록 폴더를 임시 자리로 돌려 레포 작업 트리에 파일을
  남기지 않습니다.

**실물 장부에 `--apply` 하는 것은 매니저만 합니다.** 워커와 테스터는 `--dry-run` 까지입니다.
실행 직전에 `git status` 로 추적 파일이 `.gitignore` 한 줄 말고 없는지 확인합니다.

## 무엇을 어떻게 세는가

세는 단위는 **훑어본 항목 한 건**이고 두 모드에서 같습니다. 그래서 `--dry-run` 의 수를 보고
`--apply` 가 무엇을 할지 그대로 읽을 수 있습니다.

```
대상 = 처리 + 제외
```

| 칸 | 뜻 |
|---|---|
| 대상 | 스크립트가 훑어본 항목 전부입니다. 처리한 것과 제외한 것을 더한 수입니다. |
| 처리 | 옮기거나 지운 것입니다. `--dry-run` 은 「처리 예정」으로 적고 수는 `--apply` 와 같습니다. |
| 제외 | 지나간 것입니다. 한 건마다 `[제외]` 줄에 이유가 붙고, 끝에 이유별 개수를 모아 보여 줍니다. |

제외 가운데 **사람이 보고 정해야 하는 것은 오류로 갈라 셉니다.** 레코드를 읽지 못했거나 옮길
이름이 이미 있는 자리가 여기 듭니다. `[오류]` 줄로 찍고 이유별 개수 옆에 `[오류]` 표를 달며,
맨 끝에 사람이 볼 안내 한 줄을 냅니다. 오류가 있어도 나머지 항목은 계속 처리하고 종료 코드는
0 입니다. 아예 멈추는 자리는 두 곳뿐이고 둘 다 종료 코드 1 입니다 — 02 의 `.gitignore` 검사와
02 의 「두 자리가 모두 실물 폴더」 검사입니다.

**뒷정리는 대상 밖입니다.** 옮기고 난 빈 폴더를 지우는 일(03 의 `main-context` 와 `notes`)은
옮긴 실물을 보고 정해지므로 `--dry-run` 이 미리 셀 수 없습니다. `[뒷정리]` 줄로 찍고 집계에서도
따로 냅니다. 기록(`log/*.jsonl`)에는 처리와 같은 꼴로 한 줄씩 남습니다.

출력 예입니다. 같은 자리에서 두 번 돌린 것입니다.

```text
[예정] 레코드 개명  .claude/mcp-task/2026-08-01-a/GROUP.json → .claude/mcp-task/2026-08-01-a/TASK_GROUP.json
[제외] .claude/mcp-task-campaign/c1/campaign-main-context  그룹 레코드가 없습니다

01 그룹 레코드 — 대상 2건 · 처리 예정 1건 · 제외 1건
  제외 사유
    그룹 레코드가 없습니다 — 1건
```

```text
[제외] .claude/mcp-task/2026-08-01-a/TASK_GROUP.json  이미 members 입니다
[제외] .claude/mcp-task-campaign/c1/campaign-main-context  그룹 레코드가 없습니다

01 그룹 레코드 — 대상 2건 · 처리 0건 · 제외 2건
  제외 사유
    이미 members 입니다 — 1건
    그룹 레코드가 없습니다 — 1건
```

2026-09-18 정합 개선 전에는 제외가 이유 없이 수만 늘렸고, `--dry-run` 의 「실행」이 언제나 0 이라
같은 줄의 세 수가 두 모드에서 다른 뜻이었습니다. 02 는 `--dry-run` 에서 링크 걸기를 세지 않아
대상이 1 대 2 로 갈렸고, 04 는 자료 폴더를 어느 칸에도 넣지 않아 「하위 폴더 168개」가 출력의
어느 수와도 맞지 않았습니다. 근거는 백로그 3 이고 검증은 `test/g13-migrate.test.mjs` 의 G13-06
네 건입니다.

## 순서와 기대값

수치는 SPEC 6절의 값이고, 실행 직전에 다시 재어 이관 대장에 적습니다. 다르다고 실패가 아니라
왜 달라졌는지를 적습니다.

| 순서 | 스크립트 | 하는 일 | 기대값 (SPEC 6절) | 실측 (2026-09-18) |
|---|---|---|---|---|
| 01 | `01-group-record.mjs` | `GROUP.json` → `TASK_GROUP.json` 개명, `worker`·`manager` → `members[]` | 대상 211개 | **213개** (`.claude/mcp-task` 147 + 캠페인 66) |
| 02 | `02-campaign-root.mjs` | `.gitignore` 검사 뒤 `.claude/campaigns` → `.claude/mcp-task-campaign`, 옛 자리에 상대 링크 | 캠페인 12개 | 12개 |
| 03 | `03-campaign-context.mjs` | `campaign-context/` → `campaign-main-context/`, `main-context/` 문서를 `context-{N}` 으로, 차례 다시 쓰기 | `main-context/` 0 · `campaign-context/` 0 · `MAIN_CONTEXT.md` 12 · `context-*.md` 58 + 옛 notes 수 | **대상 90건** → `context-*.md` 55개 · `MAIN_CONTEXT.md` 11개 |
| 04 | `04-group-prefix.mjs` | 캠페인 아래 그룹 폴더에 `task-group-` 접두사 | 168개 | **102개** (나머지 66개는 자료 폴더입니다) |
| 05 | `05-researches.mjs` | 캠페인 `researches/` 가 비었으면 삭제, 실물이 있으면 `campaign-researches/` 로 개명 | `researches/` 0 · `campaign-researches/` 2 · 파일 47 그대로 | **대상 8건** — 개명 2 · 삭제 6 · 폴더 10개 · 파일 47개 |

수가 SPEC 과 다른 자리는 태스크 그룹 노트 「이관 dry-run 대장」에 까닭까지 적었습니다.
짧게 적으면 이렇습니다. 01 의 213 은 명세를 쓴 뒤 그룹 두 개가 더 생긴 것입니다. 03 의 58 은
`main-context/` 의 `.md` 파일 수이고 그 가운데 `INDEX.md` 4개와 `README.md` 4개를 뺀 50개가
`context-` 문서가 됩니다. `MAIN_CONTEXT.md` 가 11개인 까닭은 `envelope-video` 에 맥락 폴더가 아예
없어 스크립트가 없는 문서를 지어내지 않기 때문입니다. 04 의 168 은 캠페인 아래 하위 폴더를 전부
센 수이고 그 가운데 태스크 그룹은 102개입니다.

이 표는 2026-09-18 에 실물로 잰 기록이라 그대로 둡니다. 다만 그때 사람이 말로 풀어야 했던 차이를
지금은 스크립트가 직접 냅니다 — 04 를 다시 돌리면 대상이 하위 폴더 전부이고, 그 가운데 자료
폴더와 이미 접두사가 붙은 것이 이유별로 제외에 잡힙니다.

## 01 — 그룹 레코드

```sh
node .claude/tools/task-mcp/migrate/01-group-record.mjs            # 무엇을 옮길지만 봅니다
node .claude/tools/task-mcp/migrate/01-group-record.mjs --apply    # 실제로 옮깁니다
```

독립 그룹(`.claude/mcp-task/` 바로 아래)과 캠페인 한 겹 아래의 그룹을 훑습니다.
`.claude/tasks` 는 `mcp-task` 를 가리키는 심볼릭 링크라 따라가지 않습니다 — 따라가면 같은 폴더를
두 번 셉니다.

| 만나는 모양 | 하는 일 | `action` |
|---|---|---|
| `GROUP.json` 만 있음 | `TASK_GROUP.json` 으로 옮기고 명단을 바꿉니다 | `rename` |
| 둘 다 있고 옛 쪽 `updated_at` 이 늦음 | 옛 내용을 새 이름에 쓰고 옛 파일을 지웁니다 | `replace-with-legacy` |
| 둘 다 있고 새 쪽 `updated_at` 이 늦음 | 옛 파일만 지웁니다 | `drop-legacy` |
| `TASK_GROUP.json` 만 있는데 `worker`·`manager` 가 남음 | 명단만 바꿉니다 | `convert-members` |
| `TASK_GROUP.json` 만 있고 `members` 도 있음 | 건너뜁니다 | — |

명단 변환은 SPEC 3-1 그대로입니다. `worker` 는 `roles:["worker"]`, `manager` 는
`roles:["manager"]` 가 되고, `surface` 값이 `surface:29` 같은 번호 꼴이면 `ref` 로 옮기고
`surface` 는 빈 값이 됩니다. UUID 는 `surface` 에 그대로 남습니다.

## 02 — 캠페인 경로

```sh
node .claude/tools/task-mcp/migrate/02-campaign-root.mjs
node .claude/tools/task-mcp/migrate/02-campaign-root.mjs --apply
```

**먼저 `.gitignore` 를 검사합니다.** `.claude/mcp-task-campaign/` 과 `.claude/mcp-task-backlog/`
두 줄이 없으면 아무것도 하지 않고 종료 코드 1 로 멈춥니다. 캠페인 폴더가 1.8GB 라 이 검사 없이
옮기면 그만큼이 git 추적으로 들어옵니다. `.gitignore` 에 줄을 넣는 것은 매니저이고 커밋은
관리자님 몫입니다.

검사를 지나면 폴더를 옮기고 옛 자리에 상대 심볼릭 링크를 겁니다.

```
.claude/campaigns  →  .claude/mcp-task-campaign   (mv)
.claude/campaigns  →  mcp-task-campaign           (상대 링크)
```

링크를 남기는 까닭은 이미 떠 있는 옛 서버 프로세스가 옛 경로를 읽기 때문입니다. 2026-08-16 에
`.claude/tasks -> mcp-task` 로 같은 처방을 쓴 선례가 있습니다. 링크를 지우는 것은 옛 세션이 전부
사라진 뒤 별도 승인으로 합니다.

두 자리가 모두 실물 폴더이면 어느 쪽이 정본인지 사람이 정해야 하므로 종료 코드 1 로 멈춥니다.

## 03 — 캠페인 맥락

```sh
node .claude/tools/task-mcp/migrate/03-campaign-context.mjs
node .claude/tools/task-mcp/migrate/03-campaign-context.mjs --apply
```

캠페인마다 네 걸음을 순서대로 밟습니다.

| 걸음 | 하는 일 | `action` |
|---|---|---|
| (a) | `campaign-context/` → `campaign-main-context/` | `rename-context` |
| (b) | `main-context/README.md` → `campaign-main-context/MAIN_CONTEXT.md` | `readme-to-main-context` |
| (b) | `main-context/` 의 나머지 문서 → `context-{N}-{옛 파일 이름}.md` | `move-context-doc` |
| (b) | `main-context/INDEX.md` 는 지웁니다. 차례는 옮긴 뒤 실물에서 다시 씁니다 | `drop-old-index` |
| (c) | `campaign-main-context/notes/note-{N}` → `context-{N}` | `note-to-context` |
| (d) | `campaign-main-context/{주제}/` → `campaign-notes/{주제}/` | `move-topic` |

번호는 파일 생성 시각(없으면 수정 시각) 순으로 1부터 매기고, 노트는 그 뒤로 이어 붙입니다.
앞머리(`number` · `title` · `author` · `created_at` · `updated_at`)를 붙이며 `title` 은 옛 파일
이름입니다. 이미 앞머리가 있는 파일은 그대로 두고 `number` 만 맞춥니다.

**문서 안의 상대 링크는 고치지 않습니다.** 이름이 바뀌므로 서로를 가리키던 링크는 깨집니다.
dry-run 출력에 `확인 필요: 링크 N개` 로 적어 사람이 볼 수 있게만 합니다. 옛 이름과 새 이름의
대응표는 `--apply` 가 남기는 기록의 `from` · `to` 에 그대로 있습니다.

맥락 폴더가 아예 없는 캠페인은 건너뜁니다 — 없는 `MAIN_CONTEXT.md` 를 지어내지 않습니다.

## 04 — 그룹 접두사

```sh
node .claude/tools/task-mcp/migrate/04-group-prefix.mjs
node .claude/tools/task-mcp/migrate/04-group-prefix.mjs --apply
```

캠페인 아래 폴더 가운데 **알맹이로 보아 그룹인 것**에만 `task-group-` 을 붙입니다. 그룹이라는
증거는 `TASK_GROUP.json` · `GROUP.json` · `task-{N}-*.json` 셋 중 하나입니다. 이름만으로는 자료
폴더와 그룹이 구별되지 않아 이렇게 판별합니다. `campaign-main-context` · `campaign-notes` ·
`campaign-researches` · `campaign-context` · `main-context` · `researches` 는 대상이 아닙니다.

폴더 이름을 바꾼 뒤 `TASK_GROUP.json` 의 `id` 도 폴더 이름과 맞춥니다.

## 05 — 조사 폴더

```sh
node .claude/tools/task-mcp/migrate/05-researches.mjs
node .claude/tools/task-mcp/migrate/05-researches.mjs --apply
```

캠페인의 `researches/` 가 비어 있으면 지우고, 파일이 있으면 `campaign-researches/` 로 이름만
바꿉니다. 조사는 이제 태스크 그룹의 `researches/research-{YYYY-MM-DD}-{TOPIC}/` 에 사는데, 캠페인에
남은 실물이 어느 그룹 것인지는 아직 안 정했기 때문입니다(SPEC 8절). 새 이름은 `task-group-`
접두사와 부딪히지 않아 그룹으로 오인되지 않습니다.

## 되돌리는 법

`--apply` 가 남긴 기록을 **거꾸로 읽어** 반대로 옮깁니다.

```sh
# 어떤 기록이 있는지 봅니다
ls .claude/tools/task-mcp/migrate/log/

# 마지막 실행의 줄을 거꾸로 훑습니다
tac .claude/tools/task-mcp/migrate/log/2026-09-18-1130-01.jsonl | while read -r line; do
  echo "$line"
done
```

| `action` | 되돌리는 법 |
|---|---|
| `rename` | `to` 를 `from` 으로 되옮깁니다. 명단은 `members` 에서 다시 읽을 수 있습니다 — `roles` 에 `worker` 가 있는 항목이 옛 `worker`, `manager` 가 있는 항목이 옛 `manager` 이고, `surface` 가 비었으면 `ref` 가 옛 값입니다 |
| `replace-with-legacy` · `drop-legacy` | 지운 파일은 git 이 추적하지 않는 자리라 되살릴 수 없습니다. 그래서 이 두 가지는 `--dry-run` 출력에서 사람이 먼저 확인합니다 |
| `convert-members` | 같은 파일 안의 변환이라 위의 명단 규칙을 거꾸로 적용합니다 |
| `move` | `to` 를 `from` 으로 `mv` 합니다. 먼저 링크를 지웁니다 |
| `symlink` | 링크만 지웁니다 |
| `rename-context` · `move-topic` · `rename-researches` · `prefix` | `to` 를 `from` 으로 되옮깁니다 |
| `readme-to-main-context` · `note-to-context` | `to` 를 `from` 으로 되옮깁니다. 앞머리의 `number` 는 옛 값으로 되돌려야 합니다 |
| `move-context-doc` | `to` 를 `from` 으로 되옮기고 스크립트가 붙인 앞머리 여섯 줄을 뗍니다 |
| `drop-old-index` · `remove-empty-main-context` · `remove-empty-notes` · `remove-empty-researches` | 지운 것이라 되살릴 수 없습니다. 지우기 전에 `--dry-run` 출력으로 사람이 확인합니다 |

`.claude/mcp-task/` 와 `.claude/campaigns/` 는 `.gitignore` 가 빼는 자리라 git 으로 되돌릴 수
없습니다. 그래서 이관은 **테스터의 dry-run 검산 → 매니저 실행 → 테스터 사후 검산** 순서로 갑니다.
