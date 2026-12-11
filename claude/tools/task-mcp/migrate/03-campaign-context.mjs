#!/usr/bin/env node
// 03 — 캠페인 맥락을 campaign-main-context 한 자리로 모으고 주제 폴더를 campaign-notes 로 뺍니다.
//
// 설계: SPEC 6절 03 줄 · 2절 · 3-6 · 8절 · note-2 §10 · §15 · §21.
// 사용: node migrate/03-campaign-context.mjs [--dry-run | --apply]
//
// 하는 일 네 가지 — 순서가 그대로입니다.
//   (a) campaign-context/ 를 campaign-main-context/ 로 개명합니다.
//   (b) main-context/ 의 README.md 를 MAIN_CONTEXT.md 로, 나머지 문서를 context-{N} 으로 옮깁니다.
//   (c) campaign-main-context/notes/note-{N} 을 context-{N} 으로 옮깁니다.
//   (d) campaign-main-context 아래 주제 폴더를 campaign-notes/{TOPIC}/ 으로 옮깁니다.
// 문서 안의 상대 링크는 고치지 않고 「확인 필요」로만 셉니다 — 사람이 볼 자리입니다.

import fs from 'node:fs';
import path from 'node:path';

import { campaignRoot, createRun, subDirs } from './common.mjs';

const CONTEXT = 'campaign-main-context';
const LEGACY_CONTEXT = 'campaign-context';
const LEGACY_MAIN = 'main-context';
const NOTES = 'campaign-notes';

function markdownFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((file) => file.endsWith('.md'));
  } catch { return []; }
}

function contextNumbers(dir) {
  return markdownFiles(dir)
    .map((file) => Number(/^context-(\d+)-/.exec(file)?.[1]))
    .filter((number) => Number.isInteger(number));
}

function createdAt(file) {
  try {
    const stat = fs.statSync(file);
    const birth = stat.birthtimeMs && stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
    return { ms: birth, iso: new Date(birth).toISOString() };
  } catch {
    return { ms: 0, iso: new Date(0).toISOString() };
  }
}

// 고쳐야 할지 사람이 봐야 하는 자리를 셉니다. 바깥 주소와 문서 안 앵커는 세지 않습니다.
function relativeLinkCount(text) {
  let count = 0;
  for (const match of String(text).matchAll(/\]\(([^)]+)\)/g)) {
    const target = match[1].trim();
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    count += 1;
  }
  return count;
}

function withFrontMatter(body, { number, title, created, updated }) {
  if (String(body).startsWith('---\n')) return body;
  return `---\nnumber: ${number}\ntitle: ${title}\nauthor: migrate\ncreated_at: ${created}\nupdated_at: ${updated}\n---\n\n${body}`;
}

function renumberFrontMatter(body, number) {
  if (!String(body).startsWith('---\n')) return body;
  return String(body).replace(/^number: .*$/m, `number: ${number}`);
}

function docTitle(file) {
  return file.replace(/\.md$/, '');
}

function writeIndex(dir, campaign, topics) {
  const docs = markdownFiles(dir)
    .filter((file) => /^context-\d+-/.test(file))
    .map((file) => ({ file, number: Number(/^context-(\d+)-/.exec(file)[1]) }))
    .sort((a, b) => a.number - b.number);
  const lines = [`# ${campaign} — campaign-main-context 차례`, ''];
  if (docs.length) {
    lines.push('## 본 맥락 문서', '');
    for (const doc of docs) lines.push(`- [${docTitle(doc.file).replace(/^context-\d+-/, '')}](${doc.file})`);
    lines.push('');
  }
  if (topics.length) {
    lines.push('## 주제 노트', '');
    for (const topic of topics.slice().sort()) lines.push(`- [${topic}](../${NOTES}/${topic}/)`);
    lines.push('');
  }
  fs.writeFileSync(path.join(dir, 'INDEX.md'), `${lines.join('\n')}`);
}

const run = createRun({ number: '03', title: '03 캠페인 맥락', argv: process.argv });
const root = campaignRoot();

// 캠페인 한 곳의 네 걸음입니다. 걸음마다 일찍 빠져나가는 자리가 있어 함수로 두고, 부르는 쪽에서
// 「아무것도 세지 않고 끝났다」를 잡아 이미 옮긴 것으로 적습니다. 그렇게 해야 재실행에서 캠페인이
// 대상에서 통째로 사라지지 않습니다.
function migrateCampaign(campaign) {
  const base = path.join(root, campaign);
  const context = path.join(base, CONTEXT);
  const legacyContext = path.join(base, LEGACY_CONTEXT);
  const legacyMain = path.join(base, LEGACY_MAIN);

  // (a) 맥락 폴더 개명
  if (fs.existsSync(legacyContext)) {
    if (fs.existsSync(context)) {
      run.fail('campaign-context 와 campaign-main-context 가 둘 다 있습니다. 사람이 정해야 합니다', base);
      return;
    }
    if (run.plan('맥락 폴더 개명', legacyContext, context)) {
      fs.renameSync(legacyContext, context);
      run.done('rename-context', legacyContext, context);
    }
  }

  // dry-run 에서는 (a) 를 실제로 옮기지 않았으므로 읽는 자리와 쓸 자리가 다릅니다.
  // 읽기는 실물이 있는 쪽에서 하고, 출력에 적는 목적지는 언제나 새 이름입니다.
  const readDir = fs.existsSync(context) ? context : legacyContext;
  const workDir = context;
  const hasContextDir = fs.existsSync(readDir);
  const legacyMainExists = fs.existsSync(legacyMain);
  if (!hasContextDir && !legacyMainExists) {
    run.skip('옮길 맥락 폴더가 없습니다', base);
    return;
  }

  let next = (contextNumbers(readDir).reduce((max, n) => Math.max(max, n), 0)) + 1;

  // (b) main-context 의 문서
  if (legacyMainExists) {
    const mainContextTarget = path.join(workDir, 'MAIN_CONTEXT.md');
    const mainContextExists = fs.existsSync(path.join(readDir, 'MAIN_CONTEXT.md'));
    const readme = path.join(legacyMain, 'README.md');
    if (fs.existsSync(readme)) {
      if (mainContextExists) {
        run.note(`[확인 필요] ${campaign}: MAIN_CONTEXT.md 와 main-context/README.md 가 둘 다 있습니다. README.md 를 context 문서로 옮깁니다.`);
      } else if (run.plan('README 를 MAIN_CONTEXT 로', readme, mainContextTarget)) {
        fs.mkdirSync(workDir, { recursive: true });
        fs.renameSync(readme, mainContextTarget);
        run.done('readme-to-main-context', readme, mainContextTarget);
      }
    }

    const docs = markdownFiles(legacyMain)
      // README.md 는 MAIN_CONTEXT.md 로 갑니다. 이미 MAIN_CONTEXT.md 가 있을 때만 맥락 문서로 남습니다.
      .filter((file) => file !== 'INDEX.md')
      .filter((file) => file !== 'README.md' || mainContextExists)
      .map((file) => ({ file, ...createdAt(path.join(legacyMain, file)) }))
      .sort((a, b) => a.ms - b.ms || a.file.localeCompare(b.file));

    for (const doc of docs) {
      const source = path.join(legacyMain, doc.file);
      const title = docTitle(doc.file);
      const target = path.join(workDir, `context-${next}-${title}.md`);
      const body = fs.readFileSync(source, 'utf8');
      const links = relativeLinkCount(body);
      const note = links ? `확인 필요: 링크 ${links}개` : '';
      if (run.plan('맥락 문서 옮기기', source, target, note)) {
        fs.mkdirSync(workDir, { recursive: true });
        fs.writeFileSync(target, withFrontMatter(body, {
          number: next, title, created: doc.iso, updated: new Date().toISOString(),
        }));
        fs.rmSync(source, { force: true });
        run.done('move-context-doc', source, target);
      }
      next += 1;
    }

    const oldIndex = path.join(legacyMain, 'INDEX.md');
    if (fs.existsSync(oldIndex)) {
      const oldLines = fs.readFileSync(oldIndex, 'utf8').split('\n').filter((line) => line.startsWith('- ')).length;
      if (run.plan('옛 차례 지우기', oldIndex, null, `줄 ${oldLines}개는 새 차례로 다시 씁니다`)) {
        fs.rmSync(oldIndex, { force: true });
        run.done('drop-old-index', oldIndex, null);
      }
    }

    if (run.apply) {
      const left = fs.existsSync(legacyMain) ? fs.readdirSync(legacyMain) : [];
      if (!left.length) {
        fs.rmSync(legacyMain, { recursive: true, force: true });
        run.cleanup('remove-empty-main-context', legacyMain, null);
      } else {
        run.note(`[확인 필요] ${campaign}: main-context 에 ${left.length}개가 남아 폴더를 지우지 않았습니다 — ${left.join(', ')}`);
      }
    }
  }

  // 여기까지 온 캠페인은 위에서 이미 세었습니다. 남은 걸음만 건너뛰므로 다시 세지 않습니다.
  if (!fs.existsSync(readDir) && !fs.existsSync(workDir)) return;

  // (c) notes/ → context-
  const notesDir = path.join(fs.existsSync(readDir) ? readDir : workDir, 'notes');
  if (fs.existsSync(notesDir)) {
    const notes = markdownFiles(notesDir)
      .filter((file) => /^note-\d+-/.test(file))
      .sort((a, b) => Number(/^note-(\d+)-/.exec(a)[1]) - Number(/^note-(\d+)-/.exec(b)[1]));
    for (const file of notes) {
      const source = path.join(notesDir, file);
      const rest = file.replace(/^note-\d+-/, '');
      const target = path.join(workDir, `context-${next}-${rest}`);
      if (run.plan('주제 없는 노트를 맥락 문서로', source, target)) {
        fs.writeFileSync(target, renumberFrontMatter(fs.readFileSync(source, 'utf8'), next));
        fs.rmSync(source, { force: true });
        run.done('note-to-context', source, target);
      }
      next += 1;
    }
    if (run.apply) {
      const left = fs.readdirSync(notesDir);
      if (!left.length) {
        fs.rmSync(notesDir, { recursive: true, force: true });
        run.cleanup('remove-empty-notes', notesDir, null);
      } else {
        run.note(`[확인 필요] ${campaign}: notes 에 ${left.length}개가 남았습니다 — ${left.join(', ')}`);
      }
    }
  }

  // (d) 주제 폴더 → campaign-notes/
  const topicBase = fs.existsSync(readDir) ? readDir : workDir;
  const topics = subDirs(topicBase).filter((name) => name !== 'notes');
  for (const topic of topics) {
    const source = path.join(topicBase, topic);
    const target = path.join(base, NOTES, topic);
    if (run.plan('주제 폴더 옮기기', source, target)) {
      fs.mkdirSync(path.join(base, NOTES), { recursive: true });
      fs.renameSync(source, target);
      run.done('move-topic', source, target);
    }
  }

  // 차례는 옮기고 난 실물에서 다시 씁니다.
  if (run.apply) {
    const movedTopics = subDirs(path.join(base, NOTES));
    writeIndex(workDir, campaign, movedTopics);
  }
}

for (const campaign of subDirs(root)) {
  const before = run.touched();
  migrateCampaign(campaign);
  if (run.touched() === before) run.skip('맥락이 이미 새 자리에 있습니다', path.join(root, campaign));
}

run.finish();
