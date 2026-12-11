// manage-env lib — 파서·상수의 단일 원천. sync.mjs · check.mjs · docs.mjs · server.mjs 가 공유한다.
// 불변 원칙: 여기 함수들은 값을 반환값 안에서만 다룬다 — 절대 출력(console)하지 않는다.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SYNC_APPS = ['api', 'dibang-wedding', 'guest-web'];
export const ALL_APPS = ['api', 'invitation-shell', 'dibang-wedding', 'guest-web', 'admin'];
export const ENVS = ['localhost', 'dev', 'prod'];
export const KEY_RE = /^[A-Z_][A-Z0-9_]*(@[a-z-]+)?$/;

export const SCHEMA_FILE = {
  api: 'apps/api/server/config.go',
  'invitation-shell': 'apps/invitation-shell/config.go',
  'dibang-wedding': 'apps/dibang-wedding/src/env.ts',
  'guest-web': 'apps/guest-web/src/env.ts',
  admin: 'apps/admin/src/env.ts',
};

// Render 서비스명 → 앱 (landing 은 env 없음 → null)
export const SERVICE_APP = {
  'dibang-wedding-dev': 'dibang-wedding',
  'dibang-guest-web-dev': 'guest-web',
  'dibang-api-dev': 'api',
  'dibang-invitation-shell-dev': 'invitation-shell',
  'dibang-landing-dev': null,
  'dibang-wedding': 'dibang-wedding',
  'dibang-guest-web': 'guest-web',
  'dibang-api': 'api',
  'dibang-invitation-shell': 'invitation-shell',
  'dibang-landing': null,
};

/** 레포 루트 확인 — .claude/mcp-manage-env 가 있어야 한다. 없으면 throw. */
export function assertRepoRoot(repo) {
  if (!fs.existsSync(path.join(repo, '.claude', 'mcp-manage-env'))) {
    throw new Error('.claude/mcp-manage-env 가 없는 위치입니다 — 레포 루트에서 실행하세요.');
  }
}

/** KEY=값 텍스트 파싱 (첫 등장 우선, 주석·빈 줄 무시). 값은 Map 안에서만. */
export function parseEnvText(text) {
  const m = new Map();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    if (!KEY_RE.test(key)) continue;
    if (!m.has(key)) m.set(key, line.slice(eq + 1));
  }
  return m;
}

/** KEY=값 파일 파싱 — parseEnvText 의 파일 입구. */
export function parseEnvFile(p) {
  if (!fs.existsSync(p)) return new Map();
  return parseEnvText(fs.readFileSync(p, 'utf8'));
}

/** 앱의 분배 명세 = .env.example 키 목록 (순서 보존) */
export function exampleKeys(repo, app) {
  return [...parseEnvFile(path.join(repo, 'apps', app, '.env.example')).keys()];
}

/** 앱 스키마: Map<키, {required, hasDefault}> — 코드에서 읽기 전용 수집. */
export function schema(repo, app) {
  const m = new Map();
  const file = SCHEMA_FILE[app];
  const src = fs.readFileSync(path.join(repo, file), 'utf8');
  if (file.endsWith('.go')) {
    for (const g of src.matchAll(/envconfig:"([A-Z0-9_]+)"([^`\n]*)/g)) {
      m.set(g[1], { required: g[2].includes('required:"true"'), hasDefault: g[2].includes('default:"') });
    }
  } else {
    for (const g of src.matchAll(/^\s*(VITE_[A-Z0-9_]+):\s*(z\..+?),?\s*$/gm)) {
      m.set(g[1], { required: !g[2].includes('.optional()'), hasDefault: false });
    }
  }
  return m;
}

/** guide.yaml 최소 파서 — 2단(키 → 한 줄 문자열 필드) 고정 형식 전용. 없으면 빈 Map. */
export function parseGuide(repo) {
  const guide = new Map();
  const p = path.join(repo, '.claude/mcp-manage-env/guide.yaml');
  if (!fs.existsSync(p)) return guide;
  let current = null;
  for (const raw of fs.readFileSync(p, 'utf8').split('\n')) {
    const top = raw.match(/^([A-Z_][A-Z0-9_]*):\s*$/);
    if (top) { current = {}; guide.set(top[1], current); continue; }
    if (!current) continue;
    const field = raw.match(/^  ([a-z_]+):\s*(.*)$/);
    if (field) current[field[1]] = field[2].replace(/^"|"$/g, '');
  }
  return guide;
}

/** guide.yaml 의 섹션 구조: [{title, keys[]}] — 값 파일 재작성 시 같은 섹션 제목을 재생성해
 *  카탈로그와 값 파일의 시각 대응을 만든다. 섹션 밖 키는 없는 것이 현행 (있으면 '기타'로). */
export function parseGuideSections(repo) {
  const sections = [];
  const p = path.join(repo, '.claude/mcp-manage-env/guide.yaml');
  if (!fs.existsSync(p)) return sections;
  let current = null;
  for (const raw of fs.readFileSync(p, 'utf8').split('\n')) {
    const sec = raw.match(/^# ─+(.+?)─+\s*$/);
    if (sec) { current = { title: sec[1].trim(), keys: [] }; sections.push(current); continue; }
    const top = raw.match(/^([A-Z_][A-Z0-9_]*):\s*$/);
    if (top) {
      if (!current) { current = { title: '기타', keys: [] }; sections.push(current); }
      current.keys.push(top[1]);
    }
  }
  return sections;
}

/** render.yaml 최소 파서 — 이 레포의 들여쓰기 구조(services[].name / envVars[].key) 전용.
 *  반환: Map<서비스명, Map<키, 'value'|'sync:false'>> */
export function parseRenderYaml(repo) {
  const services = new Map();
  let current = null;
  let pendingKey = null;
  for (const raw of fs.readFileSync(path.join(repo, 'render.yaml'), 'utf8').split('\n')) {
    const name = raw.match(/^    name:\s*(\S+)/);
    if (name) { current = new Map(); services.set(name[1], current); pendingKey = null; continue; }
    if (!current) continue;
    const key = raw.match(/^      - key:\s*([A-Z0-9_]+)/);
    if (key) { pendingKey = key[1]; continue; }
    if (pendingKey) {
      if (/^\s+value:/.test(raw)) { current.set(pendingKey, 'value'); pendingKey = null; }
      else if (/^\s+sync:\s*false/.test(raw)) { current.set(pendingKey, 'sync:false'); pendingKey = null; }
    }
  }
  return services;
}

/** 값 파일에서 앱 기준 값 탐색: KEY@앱 → KEY 순. `KEY=` 처럼 빈 값은 없는 것으로 본다 —
 *  빈 자리가 「채워짐」으로 잡히거나 공유 값을 가리지 않게. value 는 호출자 안에서만 쓴다. */
export function ledgerLookup(ledger, key, app) {
  const filled = (k) => ledger.has(k) && ledger.get(k).trim() !== '';
  if (filled(`${key}@${app}`)) return { found: true, scoped: true, value: ledger.get(`${key}@${app}`) };
  if (filled(key)) return { found: true, scoped: false, value: ledger.get(key) };
  return { found: false, scoped: false, value: undefined };
}

// ── 값 파일 재작성 (canonical = guide.yaml 순서) ─────────────────────────
// 값 파일에 쓰기가 들어가는 유일한 지점 — 무손실 가드가 본체다:
// 재작성 조립 결과의 파싱 맵(키→값)이 기대와 완전히 같지 않으면 절대 쓰지 않는다.
// 주석 방침: 머리 주석·섹션 제목은 아래 템플릿이 관리. 사람 글은 guide.yaml 담당이므로
// 템플릿 밖 주석 줄이 보이면 쓰지 않고 줄 위치만 돌려준다 (메모를 조용히 버리지 않기).

const ledgerHeader = (envName) => [
  `# .claude/mcp-manage-env/${envName}.env — ${envName} 환경 값의 단일 원천 (gitignore, 커밋 금지)`,
  `# 편집은 이 파일에서만. 앱 폴더의 .env.${envName} 는 manage-env sync 가 만드는 생성물.`,
  `# 표기: KEY=값 (공유 — example 에 이 키를 둔 모든 앱에 분배) / KEY@앱=값 (그 앱에만)`,
  `# 순서: guide.yaml(canonical) — sync 가 자동 정렬. 사람 메모는 이 파일이 아니라 guide.yaml 에.`,
];
const COMMENT_ALLOW = [/^# \.claude\/(env|mcp-manage-env)\//, /^# 유래:/, /^# 편집/, /^# 표기:/, /^# 순서:/, /^# ─/, /^#\s*$/];

/** 값 파일 원문에서 템플릿 밖 주석의 줄 번호를 찾는다. */
export function ledgerStrangers(raw) {
  return raw.split('\n').flatMap((line, i) => {
    const t = line.trim();
    return t.startsWith('#') && !COMMENT_ALLOW.some((re) => re.test(t)) ? [i + 1] : [];
  });
}

/** 값 파일을 canonical 순서로 다시 쓴다. addKey 를 주면 빈 값 줄을 더한다. 값은 출력하지 않는다.
 *  반환 status: missing(파일 없음) · strangers(템플릿 밖 주석, lines=줄 번호) · failed(가드, diff=키 목록) ·
 *  same(변경 없음) · written(backup=백업 폴더). keyCount 는 쓴 뒤 키 개수. */
export function rewriteLedger(repo, envName, { addKey, dropKey } = {}) {
  const p = path.join(repo, '.claude/mcp-manage-env', `${envName}.env`);
  if (!fs.existsSync(p)) return { status: 'missing' };
  const raw = fs.readFileSync(p, 'utf8');

  const strangers = ledgerStrangers(raw);
  if (strangers.length) return { status: 'strangers', lines: strangers };

  const expected = parseEnvText(raw);
  if (addKey) expected.set(addKey, '');
  const orderedKeys = canonicalSort(repo, [...expected.keys()]);
  // 검증용 훼손 주입 지점 — "가드가 실제로 막는가"를 증명하기 위한 시험 전용
  const emitKeys = dropKey ? orderedKeys.filter((k) => k !== dropKey) : orderedKeys;

  const lines = ledgerHeader(envName);
  const placed = new Set();
  for (const sec of parseGuideSections(repo)) {
    const secKeys = emitKeys.filter((k) => !placed.has(k) && sec.keys.includes(k.split('@')[0]));
    if (!secKeys.length) continue;
    lines.push('', `# ── ${sec.title} ──`);
    for (const k of secKeys) { lines.push(`${k}=${expected.get(k)}`); placed.add(k); }
  }
  const rest = emitKeys.filter((k) => !placed.has(k));
  if (rest.length) {
    lines.push('', '# ── 기타 (guide.yaml 미등재 — check E·F항 확인) ──');
    for (const k of rest) lines.push(`${k}=${expected.get(k)}`);
  }
  const assembled = lines.join('\n') + '\n';

  // ★ 무손실 가드 — 전후 파싱 맵 완전 동일 아니면 쓰지 않는다 ★
  const reparsed = parseEnvText(assembled);
  const diff = [];
  for (const k of expected.keys()) {
    if (!reparsed.has(k)) diff.push(`${k}(소실)`);
    else if (reparsed.get(k) !== expected.get(k)) diff.push(`${k}(값 변형)`);
  }
  for (const k of reparsed.keys()) if (!expected.has(k)) diff.push(`${k}(발생)`);
  if (diff.length) return { status: 'failed', diff };

  if (assembled === raw) return { status: 'same', keyCount: expected.size };
  const backup = fs.mkdtempSync(path.join(os.tmpdir(), 'manage-env-reorder-'));
  fs.copyFileSync(p, path.join(backup, `${envName}.env`));
  fs.writeFileSync(p, assembled);
  return { status: 'written', keyCount: expected.size, backup };
}

/** guide.yaml 에서 키 묶음 하나를 다른 키 앞·뒤로 옮긴다. 묶음은 키 줄부터 다음 키나 섹션 제목 전까지.
 *  항목 내용이 그대로인지 다시 파싱해 대조하고, 같을 때만 쓴다. 반환: { moved, reason }. */
export function moveGuideKey(repo, key, anchor, place) {
  const p = path.join(repo, '.claude/mcp-manage-env/guide.yaml');
  const lines = fs.readFileSync(p, 'utf8').split('\n');
  const boundary = (l) => /^[A-Z_][A-Z0-9_]*:\s*$/.test(l) || /^# ─+.+?─+\s*$/.test(l);
  const blockOf = (arr, k) => {
    const start = arr.findIndex((l) => new RegExp(`^${k}:\\s*$`).test(l));
    if (start < 0) return null;
    let end = start + 1;
    while (end < arr.length && !boundary(arr[end])) end++;
    return [start, end];
  };
  const src = blockOf(lines, key);
  if (!src) return { moved: false, reason: `guide.yaml 에 없는 키: ${key}` };
  if (!blockOf(lines, anchor)) return { moved: false, reason: `guide.yaml 에 없는 기준 키: ${anchor}` };
  const before = parseGuide(repo);
  const block = lines.slice(src[0], src[1]);
  if (block[block.length - 1]?.trim() !== '') block.push(''); // 파일 끝 묶음도 빈 줄로 나뉘게
  const rest = [...lines.slice(0, src[0]), ...lines.slice(src[1])];
  const dst = blockOf(rest, anchor);
  rest.splice(place === 'before' ? dst[0] : dst[1], 0, ...block);
  const text = rest.join('\n');
  if (text === lines.join('\n')) return { moved: false, reason: '이미 그 자리에 있음' };

  fs.writeFileSync(p, text);
  const after = parseGuide(repo);
  const same = after.size === before.size && [...before].every(([k, v]) => JSON.stringify(after.get(k)) === JSON.stringify(v));
  if (!same) {
    fs.writeFileSync(p, lines.join('\n'));
    return { moved: false, reason: '옮긴 뒤 항목 내용이 달라져 되돌림' };
  }
  return { moved: true };
}

/** canonical 정렬 — 기준은 guide.yaml 의 키 등장 순서 (사람이 읽는 카탈로그와 값 파일의 한 줄 대응).
 *  guide 에 없는 키는 말미(원래 상대 순서 유지 — 어차피 E·F항이 잡음), KEY@앱 파생 키는 기본 키 바로 뒤.
 *  check(H항)와 sync(정렬 재작성)가 공유한다 — 중복 구현 금지. */
export function canonicalSort(repo, keys) {
  const canon = [...parseGuide(repo).keys()];
  const rank = new Map(canon.map((k, i) => [k, i]));
  const base = (k) => k.split('@')[0];
  return keys
    .map((k, i) => ({ k, i }))
    .sort((a, b) => {
      const ra = rank.has(base(a.k)) ? rank.get(base(a.k)) : canon.length + 1;
      const rb = rank.has(base(b.k)) ? rank.get(base(b.k)) : canon.length + 1;
      if (ra !== rb) return ra - rb;
      const da = a.k.includes('@') ? 1 : 0; // 기본 키가 파생(@앱)보다 먼저
      const db = b.k.includes('@') ? 1 : 0;
      if (da !== db) return da - db;
      return a.i - b.i; // 안정 정렬 — 원래 상대 순서 보존
    })
    .map((x) => x.k);
}
