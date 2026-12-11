#!/usr/bin/env node
// 05 — 캠페인의 researches/ 를 정리합니다. 비어 있으면 지우고, 실물이 있으면 campaign-researches/
// 로 개명합니다.
//
// 설계: SPEC 6절 05 줄 · 8절 · note-2 §11 · §20 · §22.
// 사용: node migrate/05-researches.mjs [--dry-run | --apply]
//
// 조사는 이제 캠페인이 아니라 태스크 그룹의 researches/research-{YYYY-MM-DD}-{TOPIC}/ 에 삽니다.
// 캠페인에 남은 실물은 어느 그룹 것인지 아직 안 정했으므로 이름만 바꿔 둡니다. 새 이름은
// task-group- 접두사와 부딪히지 않아 그룹으로 오인되지 않습니다.

import fs from 'node:fs';
import path from 'node:path';

import { campaignRoot, createRun, subDirs } from './common.mjs';

const LEGACY = 'researches';
const CURRENT = 'campaign-researches';

function countFiles(dir) {
  let count = 0;
  const walk = (at) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(at, entry.name));
      else count += 1;
    }
  };
  try { walk(dir); } catch { /* 없음 */ }
  return count;
}

const run = createRun({ number: '05', title: '05 조사 폴더', argv: process.argv });
const root = campaignRoot();

for (const campaign of subDirs(root)) {
  const base = path.join(root, campaign);
  const legacy = path.join(base, LEGACY);
  if (!fs.existsSync(legacy)) { run.skip('옛 researches 폴더가 없습니다', base); continue; }

  const entries = fs.readdirSync(legacy);
  if (!entries.length) {
    if (run.plan('빈 조사 폴더 지우기', legacy, null)) {
      fs.rmSync(legacy, { recursive: true, force: true });
      run.done('remove-empty-researches', legacy, null);
    }
    continue;
  }

  const target = path.join(base, CURRENT);
  if (fs.existsSync(target)) {
    run.fail(`${CURRENT} 가 이미 있습니다. 사람이 정해야 합니다`, legacy);
    continue;
  }
  if (run.plan('조사 폴더 개명', legacy, target, `폴더 ${entries.length}개 · 파일 ${countFiles(legacy)}개`)) {
    fs.renameSync(legacy, target);
    run.done('rename-researches', legacy, target);
  }
}

run.finish();
