// 이관 스크립트 다섯이 함께 쓰는 뼈대.
//
// 설계: .claude/plans/2026-09-18-task-mcp-stack-model-overhaul/SPEC.md 6절.
//
// 이 폴더의 스크립트는 lib.mjs 를 부르지 않습니다. 교체 전에도 교체 뒤에도 같게 돌아야 하는데,
// lib.mjs 는 이번 라운드에서 내용이 바뀌는 파일이라 그 위에 얹으면 실행 시점에 따라 결과가
// 달라집니다. 그래서 경로 규칙과 레코드 변환을 여기에 한 벌 더 둡니다 — 일부러 겹쳐 둔 것입니다.

import fs from 'node:fs';
import path from 'node:path';

export function projectRoot() {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

export function claudeDir() {
  return path.join(projectRoot(), '.claude');
}

export function tasksRoot() {
  return path.join(claudeDir(), 'mcp-task');
}

export function freshCampaignRoot() {
  return path.join(claudeDir(), 'mcp-task-campaign');
}

export function legacyCampaignRoot() {
  return path.join(claudeDir(), 'campaigns');
}

// 새 경로가 있으면 새 경로, 없으면 옛 경로입니다. 02 를 돌리기 전후 둘 다에서 돌아야 합니다.
export function campaignRoot() {
  return fs.existsSync(freshCampaignRoot()) ? freshCampaignRoot() : legacyCampaignRoot();
}

export function subDirs(root) {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch { return []; }
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

// SPEC 3-1 의 옛 레코드 변환. surface:N 은 사람이 읽는 표시라 ref 로 옮기고 surface 는 비웁니다.
const SURFACE_REF = /^(?:surface:)?(\d+)$/;

function memberEntry(person, role) {
  const raw = String(person?.surface ?? '');
  const ref = SURFACE_REF.exec(raw);
  return {
    name: String(person?.name ?? ''),
    surface: ref ? '' : raw,
    ref: ref ? `surface:${ref[1]}` : (person?.ref ?? null),
    roles: [role],
    scope: person?.scope ?? '',
    session: person?.session ?? null,
  };
}

export function hasLegacyPersonFields(record) {
  return Boolean(record && (record.worker || record.manager));
}

export function toMembersRecord(record) {
  const next = { ...record };
  if (!Array.isArray(next.members)) {
    const members = [];
    if (next.manager) members.push(memberEntry(next.manager, 'manager'));
    if (next.worker) members.push(memberEntry(next.worker, 'worker'));
    next.members = members;
  }
  delete next.worker;
  delete next.manager;
  return next;
}

// 실행 기록은 migrate/log/ 에 남깁니다. 시험은 TASK_MCP_MIGRATE_LOG_DIR 로 임시 폴더를 가리켜
// 레포 작업 트리에 파일을 남기지 않습니다.
export function logDir() {
  return process.env.TASK_MCP_MIGRATE_LOG_DIR
    || path.join(path.dirname(new URL(import.meta.url).pathname), 'log');
}

export function kstStamp() {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    hour12: false,
  }).format(new Date());
  return parts.replace(' ', '-').replace(':', '');
}

export function parseArgs(argv) {
  const rest = argv.slice(2);
  let apply = false;
  for (const arg of rest) {
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') apply = false;
    else {
      process.stderr.write(`알 수 없는 인자입니다: ${arg}\n인자는 --dry-run(기본) 또는 --apply 뿐입니다.\n`);
      process.exit(2);
    }
  }
  return { apply };
}

// 세는 단위는 「훑어본 항목 한 건」이고 두 모드에서 같습니다.
//
//   대상 = 처리 + 제외
//
// 처리는 dry-run 에서 「처리 예정」(plan 수), --apply 에서 「처리」(done 수)이며 두 수가 같아야
// 합니다. 제외는 이유를 반드시 달고, 이유가 사람이 봐야 하는 것이면 오류로 따로 셉니다.
// 뒷정리(빈 폴더 지우기)는 옮기고 난 실물을 보고 정해지므로 dry-run 이 미리 셀 수 없습니다.
// 그래서 대상 밖의 별도 수로 두고 --apply 에서만 늘어납니다.
//
// 2026-09-18 정합 개선 전에는 skip 이 이유 없이 수만 늘렸고, dry-run 의 「실행」이 언제나 0 이라
// 같은 줄의 세 수가 두 모드에서 다른 뜻이었습니다(백로그 3).
export function createRun({ number, title, argv }) {
  const { apply } = parseArgs(argv);
  const relative = (file) => (file ? path.relative(projectRoot(), file) || file : null);
  const records = [];
  const excluded = [];
  let planned = 0;
  let executed = 0;
  let cleaned = 0;

  function exclude(mark, reason, at, detail) {
    if (!reason) throw new Error('제외에는 이유가 있어야 합니다. skip(이유, 자리) 로 부르십시오.');
    excluded.push({ reason, error: mark === '[오류]' });
    const where = at ? ` ${relative(at)} ` : ' ';
    process.stdout.write(`${mark}${where} ${reason}${detail ? `: ${detail}` : ''}\n`);
  }

  return {
    apply,
    // 지금까지 센 항목 수입니다. 걸음이 여러 개인 스크립트가 「이 항목에서 아무것도 세지 않았다」를
    // 알아내 이미 처리된 것으로 적을 때 씁니다.
    touched() { return planned + excluded.length; },
    // 옮길 것 한 건을 알립니다. dry-run 이면 false 를 돌려주므로 호출부가 실제 작업을 건너뜁니다.
    plan(action, from, to, note = '') {
      planned += 1;
      const arrow = to ? ` → ${relative(to)}` : ' → (지움)';
      process.stdout.write(`${apply ? '[실행]' : '[예정]'} ${action}  ${relative(from)}${arrow}${note ? `  ${note}` : ''}\n`);
      return apply;
    },
    done(action, from, to) {
      executed += 1;
      records.push({ at: new Date().toISOString(), action, from: relative(from), to: relative(to) });
    },
    // 옮기고 난 실물을 보고 하는 뒷정리입니다. plan 을 거치지 않으므로 대상에 넣지 않습니다.
    cleanup(action, from, to) {
      cleaned += 1;
      records.push({ at: new Date().toISOString(), action, from: relative(from), to: relative(to) });
      process.stdout.write(`[뒷정리] ${action}  ${relative(from)}\n`);
    },
    // 정상적으로 지나가는 자리입니다 — 이미 처리됐거나 애초에 대상이 아닌 것입니다.
    skip(reason, at) { exclude('[제외]', reason, at); },
    // 사람이 보고 정해야 하는 자리입니다 — 읽기 실패나 이름 충돌입니다.
    fail(reason, at, detail) { exclude('[오류]', reason, at, detail); },
    note(text) { process.stdout.write(`${text}\n`); },
    finish() {
      let logPath = null;
      if (apply && records.length) {
        const dir = logDir();
        fs.mkdirSync(dir, { recursive: true });
        logPath = path.join(dir, `${kstStamp()}-${number}.jsonl`);
        fs.writeFileSync(logPath, `${records.map((line) => JSON.stringify(line)).join('\n')}\n`);
      }

      const processed = apply ? executed : planned;
      const targets = planned + excluded.length;
      const errors = excluded.filter((item) => item.error).length;
      const lines = [`\n${title} — 대상 ${targets}건 · ${apply ? '처리' : '처리 예정'} ${processed}건 · 제외 ${excluded.length}건`];

      if (excluded.length) {
        lines.push('  제외 사유');
        const byReason = new Map();
        for (const item of excluded) {
          const seen = byReason.get(item.reason) || { count: 0, error: item.error };
          byReason.set(item.reason, { count: seen.count + 1, error: seen.error || item.error });
        }
        for (const [reason, { count, error }] of byReason) {
          lines.push(`    ${reason} — ${count}건${error ? ' [오류]' : ''}`);
        }
      }
      if (cleaned) lines.push(`  뒷정리 ${cleaned}건 — 옮기고 난 빈 폴더를 지운 것이며 대상에 넣지 않습니다.`);
      if (apply && executed !== planned) {
        lines.push(`  계획한 ${planned}건 가운데 ${executed}건을 처리했습니다. 위의 [오류] 줄을 확인하십시오.`);
      }

      lines.push(apply
        ? (logPath ? `\n기록: ${logPath}` : '')
        : '\ndry-run 입니다. 실제로 옮기려면 --apply 를 붙이십시오.');
      if (errors) lines.push(`오류 ${errors}건이 있습니다. 사람이 보고 정한 뒤 다시 실행하십시오.`);

      process.stdout.write(`${lines.filter((line) => line !== '').join('\n')}\n`);
      return { targets, processed, executed, planned, cleaned, excluded: excluded.length, errors, logPath };
    },
  };
}
