#!/usr/bin/env node
// 01 — 그룹 레코드를 GROUP.json 에서 TASK_GROUP.json 으로 옮기고 worker · manager 를 members 로 바꿉니다.
//
// 설계: SPEC 6절 01 줄 · 3-1(옛 레코드 읽기) · note-2 §26.
// 사용: node migrate/01-group-record.mjs [--dry-run | --apply]

import fs from 'node:fs';
import path from 'node:path';

import {
  campaignRoot,
  createRun,
  hasLegacyPersonFields,
  readJson,
  subDirs,
  tasksRoot,
  toMembersRecord,
  writeJson,
} from './common.mjs';

const LEGACY = 'GROUP.json';
const CURRENT = 'TASK_GROUP.json';

// 그룹은 독립 자리와 캠페인 한 겹 아래에 삽니다. .claude/tasks 는 mcp-task 를 가리키는
// 심볼릭 링크라 따라가지 않습니다 — 따라가면 같은 폴더를 두 번 셉니다.
function groupDirs() {
  const out = subDirs(tasksRoot()).map((name) => path.join(tasksRoot(), name));
  const campaigns = campaignRoot();
  for (const campaign of subDirs(campaigns)) {
    const dir = path.join(campaigns, campaign);
    for (const group of subDirs(dir)) out.push(path.join(dir, group));
  }
  return out;
}

function updatedAt(record) {
  return String(record?.updated_at || record?.created_at || '');
}

const run = createRun({ number: '01', title: '01 그룹 레코드', argv: process.argv });

for (const dir of groupDirs()) {
  const legacy = path.join(dir, LEGACY);
  const current = path.join(dir, CURRENT);
  const hasLegacy = fs.existsSync(legacy);
  const hasCurrent = fs.existsSync(current);

  // 캠페인 한 겹 아래에는 자료 폴더도 있습니다. 레코드가 없으면 그룹이 아니므로 제외로 셉니다.
  if (!hasLegacy && !hasCurrent) {
    run.skip('그룹 레코드가 없습니다', dir);
    continue;
  }

  if (hasLegacy && hasCurrent) {
    // 둘 다 있으면 updated_at 이 늦은 쪽을 남기고 다른 쪽을 지웁니다.
    let legacyRecord;
    let currentRecord;
    try {
      legacyRecord = readJson(legacy);
      currentRecord = readJson(current);
    } catch (cause) {
      run.fail('레코드를 읽지 못했습니다', dir, cause.message);
      continue;
    }
    const keepLegacy = updatedAt(legacyRecord) > updatedAt(currentRecord);
    if (keepLegacy) {
      if (run.plan('둘 다 있음 — 옛 쪽이 최신', legacy, current, `updated_at ${updatedAt(legacyRecord)}`)) {
        writeJson(current, toMembersRecord(legacyRecord));
        fs.rmSync(legacy, { force: true });
        run.done('replace-with-legacy', legacy, current);
      }
    } else if (run.plan('둘 다 있음 — 새 쪽이 최신', legacy, null, `updated_at ${updatedAt(currentRecord)}`)) {
      if (hasLegacyPersonFields(currentRecord)) writeJson(current, toMembersRecord(currentRecord));
      fs.rmSync(legacy, { force: true });
      run.done('drop-legacy', legacy, null);
    }
    continue;
  }

  if (hasLegacy) {
    let record;
    try {
      record = readJson(legacy);
    } catch (cause) {
      run.fail('레코드를 읽지 못했습니다', legacy, cause.message);
      continue;
    }
    if (run.plan('레코드 개명', legacy, current)) {
      writeJson(current, toMembersRecord(record));
      fs.rmSync(legacy, { force: true });
      run.done('rename', legacy, current);
    }
    continue;
  }

  // 새 이름인데 옛 두 칸이 남아 있으면 members 로만 바꿉니다.
  let record;
  try {
    record = readJson(current);
  } catch (cause) {
    run.fail('레코드를 읽지 못했습니다', current, cause.message);
    continue;
  }
  if (hasLegacyPersonFields(record)) {
    if (run.plan('명단 변환', current, current)) {
      writeJson(current, toMembersRecord(record));
      run.done('convert-members', current, current);
    }
    continue;
  }
  run.skip('이미 members 입니다', current);
}

run.finish();
