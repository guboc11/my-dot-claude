#!/usr/bin/env node
// 04 — 캠페인 아래 태스크 그룹 폴더에 task-group- 접두사를 붙입니다.
//
// 설계: SPEC 6절 04 줄 · 2-1 · 2-3 · note-2 §19.
// 사용: node migrate/04-group-prefix.mjs [--dry-run | --apply]
//
// 접두사가 붙으면 그룹 판별이 「이 이름들만 그룹이 아니다」에서 「task-group- 으로 시작하는 것만
// 그룹이다」로 바뀝니다. 예약어 목록이 통째로 필요 없어집니다.
// 그룹인지 아닌지는 알맹이로 봅니다 — 레코드나 태스크 파일이 있어야 그룹입니다. 자료 폴더는
// 이름만으로는 그룹과 구별되지 않기 때문입니다.

import fs from 'node:fs';
import path from 'node:path';

import { campaignRoot, createRun, readJson, subDirs, writeJson } from './common.mjs';

const PREFIX = 'task-group-';
const NOT_GROUPS = new Set([
  'campaign-main-context',
  'campaign-notes',
  'campaign-researches',
  'campaign-context',
  'main-context',
  'researches',
]);

function looksLikeGroup(dir) {
  if (fs.existsSync(path.join(dir, 'TASK_GROUP.json'))) return true;
  if (fs.existsSync(path.join(dir, 'GROUP.json'))) return true;
  try {
    return fs.readdirSync(dir).some((file) => /^task-\d+-.+\.json$/.test(file));
  } catch { return false; }
}

const run = createRun({ number: '04', title: '04 그룹 접두사', argv: process.argv });
const root = campaignRoot();

for (const campaign of subDirs(root)) {
  const base = path.join(root, campaign);
  for (const name of subDirs(base)) {
    const dir = path.join(base, name);
    // 캠페인 아래 폴더를 전부 훑습니다. 접두사·자료 폴더·그룹 아님 셋을 이유와 함께 제외로
    // 세어야 「하위 폴더 N개 = 그룹 + 자료」가 출력에서 맞아떨어집니다.
    if (name.startsWith(PREFIX)) { run.skip('이미 접두사가 붙어 있습니다', dir); continue; }
    if (NOT_GROUPS.has(name)) { run.skip('캠페인 자료 폴더입니다', dir); continue; }
    if (!looksLikeGroup(dir)) { run.skip('레코드도 태스크 파일도 없어 그룹이 아닙니다', dir); continue; }

    const target = path.join(base, `${PREFIX}${name}`);
    if (fs.existsSync(target)) {
      run.fail(`${PREFIX}${name} 이 이미 있습니다. 사람이 정해야 합니다`, dir);
      continue;
    }
    if (run.plan('그룹 접두사 붙이기', dir, target)) {
      fs.renameSync(dir, target);
      // 레코드의 id 도 폴더 이름과 맞춥니다.
      const record = path.join(target, 'TASK_GROUP.json');
      if (fs.existsSync(record)) {
        try {
          const data = readJson(record);
          if (data.id === name) {
            data.id = `${PREFIX}${name}`;
            writeJson(record, data);
          }
        } catch (cause) {
          run.note(`[확인 필요] ${target} 의 레코드 id 를 고치지 못했습니다: ${cause.message}`);
        }
      }
      run.done('prefix', dir, target);
    }
  }
}

run.finish();
