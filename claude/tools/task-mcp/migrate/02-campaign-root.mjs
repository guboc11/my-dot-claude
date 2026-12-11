#!/usr/bin/env node
// 02 — 캠페인 폴더를 .claude/campaigns 에서 .claude/mcp-task-campaign 으로 옮기고 옛 자리에
// 상대 심볼릭 링크를 남깁니다. 실행 중인 옛 서버가 옛 경로를 읽기 때문입니다.
//
// 설계: SPEC 6절 02 줄 · 5-7 · 8절 · note-2 §16.
// 사용: node migrate/02-campaign-root.mjs [--dry-run | --apply]
//
// .gitignore 를 먼저 검사합니다. 두 줄이 없는 채로 폴더를 옮기면 1.8GB 가 git 추적으로 들어옵니다.

import fs from 'node:fs';
import path from 'node:path';

import {
  claudeDir,
  createRun,
  freshCampaignRoot,
  legacyCampaignRoot,
  projectRoot,
  subDirs,
} from './common.mjs';

const REQUIRED_IGNORES = ['.claude/mcp-task-campaign/', '.claude/mcp-task-backlog/'];

function missingIgnoreLines() {
  const file = path.join(projectRoot(), '.gitignore');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return REQUIRED_IGNORES; }
  const lines = new Set(text.split('\n').map((line) => line.trim()));
  return REQUIRED_IGNORES.filter((needed) => !lines.has(needed) && !lines.has(needed.replace(/\/$/, '')));
}

const missing = missingIgnoreLines();
if (missing.length) {
  process.stderr.write(`.gitignore 에 두 줄이 없습니다. 먼저 넣으십시오: ${missing.join(' · ')}\n`);
  process.exit(1);
}

const run = createRun({ number: '02', title: '02 캠페인 경로', argv: process.argv });

const fresh = freshCampaignRoot();
const legacy = legacyCampaignRoot();
const freshExists = fs.existsSync(fresh);
let legacyStat = null;
try { legacyStat = fs.lstatSync(legacy); } catch { /* 없음 */ }
const legacyIsLink = Boolean(legacyStat?.isSymbolicLink());
const legacyIsDir = Boolean(legacyStat?.isDirectory()) && !legacyIsLink;

if (freshExists && legacyIsDir) {
  process.stderr.write('.claude/mcp-task-campaign 과 .claude/campaigns 가 둘 다 실물 폴더입니다. 어느 쪽이 정본인지 사람이 정해야 합니다.\n');
  process.exit(1);
}

const movePlanned = !freshExists && legacyIsDir;
if (movePlanned) {
  if (run.plan('캠페인 뿌리 옮기기', legacy, fresh, `캠페인 ${subDirs(legacy).length}개`)) {
    fs.renameSync(legacy, fresh);
    run.done('move', legacy, fresh);
  }
} else if (freshExists) {
  run.skip('캠페인 뿌리가 이미 새 자리에 있습니다', fresh);
} else {
  run.skip('옮길 캠페인 폴더가 없습니다', legacy);
}

// 링크는 옮긴 뒤에 겁니다. 이미 있으면 그대로 둡니다.
// 판정 기준을 run.apply 가 아니라 movePlanned 로 둔 까닭은 dry-run 도 같은 수를 내야 하기
// 때문입니다. 옛 기준으로는 dry-run 이 옮기기 1건만 세고 링크 1건을 빠뜨렸습니다(백로그 3).
const needsLink = !legacyIsLink && (freshExists || movePlanned);
if (needsLink) {
  const linkAt = path.join(claudeDir(), 'campaigns');
  if (!fs.existsSync(linkAt) || !fs.lstatSync(linkAt).isSymbolicLink()) {
    if (run.plan('옛 경로에 링크 걸기', linkAt, fresh, '상대 링크 campaigns → mcp-task-campaign')) {
      fs.symlinkSync('mcp-task-campaign', linkAt, 'dir');
      run.done('symlink', linkAt, fresh);
    }
  } else {
    run.skip('옛 자리에 링크가 이미 있습니다', linkAt);
  }
} else if (legacyIsLink) {
  run.skip('옛 자리가 이미 링크입니다', legacy);
} else {
  run.skip('걸어 둘 옛 경로가 없습니다', legacy);
}

const campaignsNow = subDirs(freshExists || run.apply ? fresh : legacy).length;
run.note(`캠페인 ${campaignsNow}개`);
run.finish();
