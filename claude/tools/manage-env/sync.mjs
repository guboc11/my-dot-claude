#!/usr/bin/env node
// manage-env sync — 값 파일(.claude/mcp-manage-env/{환경}.env) → apps/*/.env.{환경} 분배 생성기
// 설계: .claude/plans/2026-07-30-manage-env-mcp/PLAN.md §5 / 파서·상수는 lib.mjs 공유(중복 금지)
//
// 불변 원칙: 값을 표준 출력·표준 에러에 절대 찍지 않는다 — 키 이름·파일 경로·개수만.
//
// 규칙:
//   1. 앱별 apps/{앱}/.env.example 의 키 목록·순서가 분배 명세 (매핑 파일을 따로 만들지 않는다).
//   2. 값 파일 표기: KEY=값 (공유) / KEY@앱=값 (그 앱에만). 찾는 순서: KEY@앱 → KEY.
//   3. 값 없는 필수 키(config.go required · env.ts 비 optional)면 키 이름만 찍고 실패(exit 1).
//      값 없는 선택 키는 경고 후 생략. `KEY=` 처럼 빈 값은 값 없음과 같다.
//   4. 출력 순서는 항상 .env.example 순서.
//   5. 대상 앱: api · dibang-wedding · guest-web
//      (admin=런타임 토글, invitation-shell=Render env 전용, cmd/*=자체 cmdConfig — 1단계 제외, PLAN §9)
//
// 실행: 레포 루트에서  node ~/.claude/tools/manage-env/sync.mjs [localhost|dev|prod|all]

import fs from 'node:fs';
import path from 'node:path';
import { SYNC_APPS, ENVS, assertRepoRoot, parseEnvFile, exampleKeys, schema, ledgerLookup, rewriteLedger } from './lib.mjs';

const REPO = process.cwd();
try { assertRepoRoot(REPO); } catch (e) { console.error(`[manage-env] ${e.message}`); process.exit(1); }

/** 한 환경의 값 파일을 canonical 순서로 재작성. 반환: true=정상(재작성 또는 변경 없음/건너뜀), false=가드 실패. */
function reorderLedger(envName) {
  const file = `.claude/mcp-manage-env/${envName}.env`;
  // MANAGE_ENV_TEST_DROP_KEY: 게이트에서 "가드가 실제로 막는가"를 증명하기 위한 시험 전용 플래그
  const r = rewriteLedger(REPO, envName, { dropKey: process.env.MANAGE_ENV_TEST_DROP_KEY });
  if (r.status === 'strangers') {
    // 템플릿 밖 주석 → 정렬 건너뜀 (분배는 계속 — 사람 메모 보존이 우선)
    console.error(`[정렬 건너뜀] ${file} — 템플릿 밖 주석 발견 (줄: ${r.lines.join(', ')}). 사람 메모는 guide.yaml 로 옮긴 뒤 다시 실행하세요.`);
  } else if (r.status === 'failed') {
    console.error(`[정렬 실패] ${file} — 무손실 가드: 재작성 결과가 원본과 다름 (${r.diff.join(', ')}). 쓰지 않음.`);
    return false;
  } else if (r.status === 'same') {
    console.log(`[정렬] ${file} — 변경 없음`);
  } else if (r.status === 'written') {
    console.log(`[정렬] ${file} — ${r.keyCount}개 키 canonical 재정렬 (백업: ${r.backup})`);
  }
  return true;
}

/** 한 환경을 분배한다. 성공 여부를 돌려준다. */
export function sync(envName) {
  const ledger = parseEnvFile(path.join(REPO, '.claude/mcp-manage-env', `${envName}.env`));
  let ok = true;
  for (const app of SYNC_APPS) {
    const keys = exampleKeys(REPO, app);
    const sch = schema(REPO, app);
    const lines = [];
    const missingRequired = [];
    const skippedOptional = [];
    for (const k of keys) {
      const { found, value } = ledgerLookup(ledger, k, app);
      if (found) lines.push(`${k}=${value}`);
      else if (sch.get(k)?.required) missingRequired.push(k);
      else skippedOptional.push(k);
    }
    if (missingRequired.length) {
      console.error(`[실패] apps/${app}/.env.${envName} — 필수 키 값 없음: ${missingRequired.join(', ')}`);
      ok = false;
      continue; // 실패한 앱의 파일은 건드리지 않는다
    }
    const header =
      `# 생성됨: manage-env sync (${envName}) — 직접 편집 금지\n` +
      `# 값 수정은 .claude/mcp-manage-env/${envName}.env 에서 하고 sync 를 다시 실행한다. 키 목록·순서 = .env.example\n`;
    fs.writeFileSync(path.join(REPO, 'apps', app, `.env.${envName}`), header + lines.join('\n') + '\n');
    const skipNote = skippedOptional.length ? `  (값 없는 선택 키 생략: ${skippedOptional.join(', ')})` : '';
    console.log(`[생성] apps/${app}/.env.${envName} — ${lines.length}개 키${skipNote}`);
  }
  return ok;
}

const arg = process.argv[2] || 'all';
const targets = arg === 'all' ? ENVS : [arg];
if (!targets.every((e) => ENVS.includes(e))) {
  console.error(`[manage-env] 알 수 없는 환경: ${arg} (localhost|dev|prod|all)`);
  process.exit(1);
}
let allOk = true;
for (const e of targets) {
  allOk = reorderLedger(e) && allOk; // 정렬 먼저 (가드 실패 시에도 분배는 원본 맵으로 무해하게 진행)
  allOk = sync(e) && allOk;
}
process.exit(allOk ? 0 : 1);
