// prototype-mcp 를 공유 구조로 옮긴 뒤의 시험. stdio 방식(인자 없이 실행)과 중계(run.sh) 경유를 함께 본다.
// 모든 시험은 CLAUDE_PROJECT_DIR 를 /tmp 아래 임시 프로젝트(git 저장소)로 둔다 — 실제 레포의 _PROTOTYPES,
// apps/playground, 시안 서버 장부를 읽거나 쓰지 않는다. 실행 중 폴더(MCP_SHARED_DIR)도 임시 폴더다.
// 개발 서버를 켜는 proto_up 과 proto_build 는 실행하지 않는다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(TOOL_DIR, 'server.mjs');
const RUN_SH = path.join(TOOL_DIR, '..', 'mcp-relay', 'run.sh');
const TOOLS = [ // 3번 태스크에서 저장한 기준값 14개
  'proto_new', 'proto_up', 'proto_down', 'proto_status', 'proto_board', 'proto_frame', 'proto_frame_edit',
  'proto_frame_move', 'proto_frame_remove', 'proto_spec_write', 'proto_spec_confirm', 'proto_spec_show',
  'proto_build', 'proto_done',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 이 시험을 실행한 세션의 값이 새지 않게 세션 변수와 공유 구조 변수를 지운다.
function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CLAUDE_CODE_|CMUX_|CODEX_|MCP_SHARED|MCP_RELAY_)/.test(k) || k === 'CLAUDECODE' || k === 'CLAUDE_PID') delete env[k];
  }
  return { ...env, ...extra };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 임시 작업장: 헌장·CLAUDE.md·playground 폴더가 있는 git 프로젝트, 실행 중 폴더
function workspace(t) {
  // macOS 의 /tmp 는 /private/tmp 를 가리킨다. 중계는 프로젝트 폴더를 실제 경로로 풀어 넘기므로
  // 두 방식을 같은 조건으로 비교하려고 처음부터 실제 경로를 쓴다.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/ptt-'));
  const ws = { dir, proj: path.join(dir, 'p'), rt: path.join(dir, 'r'), bin: path.join(dir, 'bin'), procs: [] };
  const files = {
    '_PROTOTYPES/README.md': '# 시안 헌장\n\n# definition\n\n시안은 질문 하나에 답한다.\n\n# 1 범위\n\n범위 본문\n\n# 2 규칙\n\n## 2-1 이름\n\n이름 규칙\n',
    '_PROTOTYPES/INDEX.md': '# 시안 목록\n',
    'CLAUDE.md': '# 현관\n\n## 디자인 시스템\n\nlng-* 토큰만 쓴다.\n',
    'apps/playground/package.json': '{"dependencies":{"react":"19"}}\n',
  };
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(ws.proj, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws.proj, rel), src);
  }
  fs.mkdirSync(path.join(ws.proj, 'apps/playground/src/prototypes'), { recursive: true });
  for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'first']]) {
    const r = spawnSync('git', args, { cwd: ws.proj, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  ws.env = (extra = {}) => cleanEnv({ CLAUDE_PROJECT_DIR: ws.proj, MCP_SHARED_DIR: ws.rt, GOWORK: 'off', ...extra });
  t.after(() => {
    for (const p of ws.procs) if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    // 이 시험이 켠 공유 프로세스만 끈다(실행 중 폴더의 상태 파일로 pid 를 찾는다)
    if (fs.existsSync(ws.rt)) {
      for (const f of fs.readdirSync(ws.rt).filter((n) => n.endsWith('.json'))) {
        try {
          const pid = JSON.parse(fs.readFileSync(path.join(ws.rt, f), 'utf8')).pid;
          if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
        } catch { /* 이미 없음 */ }
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return ws;
}

// 「git rev-parse」만 2초 늦게 끝나는 가짜 git. 시작하면 표시 파일(ws.revStarted)을 남긴다.
function slowGitPath(ws) {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, '진짜 git 이 있어야 한다');
  fs.mkdirSync(ws.bin, { recursive: true });
  ws.revStarted = path.join(ws.dir, 'git-rev-parse-started');
  fs.writeFileSync(path.join(ws.bin, 'git'), `#!/bin/sh\nif [ "$1" = rev-parse ]; then : > "${ws.revStarted}"; sleep 2; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return `${ws.bin}:${process.env.PATH}`;
}

// stdio MCP 손잡이 (서버를 직접 실행하든 run.sh 로 중계를 실행하든 같은 꼴)
function client(ws, argv, extraEnv) {
  const child = spawn(argv[0], argv.slice(1), { cwd: ws.proj, env: ws.env(extraEnv), stdio: ['pipe', 'pipe', 'pipe'] });
  ws.procs.push(child);
  const replies = new Map();
  const waiters = [];
  let buf = '';
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const m = JSON.parse(line); // 표준 출력에는 JSON-RPC 줄만 있어야 한다
      replies.set(m.id, m);
      for (const w of [...waiters]) if (replies.has(w.id)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(replies.get(w.id)); }
    }
  });
  const c = {
    has: (id) => replies.has(id),
    send: (o) => child.stdin.write(JSON.stringify(o) + '\n'),
    wait: (id, ms = 30000) => new Promise((resolve, reject) => {
      if (replies.has(id)) return resolve(replies.get(id));
      const w = { id, resolve };
      w.timer = setTimeout(() => reject(new Error(`id ${id} 의 답이 ${ms}ms 안에 오지 않았습니다\n${stderr}`)), ms);
      waiters.push(w);
    }),
    async request(id, method, params) { c.send({ jsonrpc: '2.0', id, method, params }); return c.wait(id); },
    async init() {
      const r = await c.request(1, 'initialize', { protocolVersion: '2025-06-18' });
      c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      return r;
    },
    call: (id, name, args = {}) => c.request(id, 'tools/call', { name, arguments: args }),
    callAsync: (id, name, args = {}) => c.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
  };
  return c;
}

const stdio = (ws, extraEnv) => client(ws, [process.execPath, SERVER], extraEnv);
const relay = (ws, extraEnv) => client(ws, ['sh', RUN_SH, SERVER], extraEnv);
const textOf = (m) => m.result?.content?.[0]?.text;
const toolNames = (m) => m.result.tools.map((t) => t.name);

// 시안 하나를 설계서 승인·스토리보드까지 준비한다(stdio 방식으로)
async function prepareProto(s, name, startId) {
  let id = startId;
  const created = await s.call(id++, 'proto_new', { name, form: 'MOBILE', goal: `${name} 목표` });
  assert.equal(created.result.isError, undefined, textOf(created));
  await s.call(id++, 'proto_spec_write', { name, title: `${name} 주제`, normal: `${name} 평범판`, detail: `${name} 끝판왕` });
  await s.call(id++, 'proto_spec_confirm', { name, note: '진행' });
  const board = await s.call(id++, 'proto_board', { name });
  assert.equal(board.result.isError, undefined, textOf(board));
}

test('(1) 도구 목록: stdio 방식은 14개이고, 중계를 거치면 shared_process 가 더해진다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  const init = await s.init();
  assert.deepEqual(init.result.serverInfo, { name: 'prototype-mcp', version: '0.1.0' });
  const list = await s.request(2, 'tools/list');
  assert.deepEqual(toolNames(list), TOOLS);

  const r = relay(ws);
  await r.init();
  const rlist = await r.request(2, 'tools/list');
  assert.deepEqual(toolNames(rlist), [...TOOLS, 'shared_process']);
  assert.deepEqual(rlist.result.tools.slice(0, TOOLS.length), list.result.tools, '도구 정의는 중계를 거쳐도 그대로');
});

test('(2) 같은 결과: 읽기만 하는 호출과 오류의 응답이 두 방식에서 같다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  await prepareProto(s, 'same-result', 10);
  const r = relay(ws);
  await r.init();
  const calls = [
    ['proto_status', {}],
    ['proto_spec_show', { name: 'same-result' }],
    ['proto_spec_show', { name: 'same-result', address: '1' }],
    ['proto_spec_show', { name: 'same-result', address: '9' }],
    ['proto_done', { name: 'same-result' }],
    ['proto_board', { name: 'same-result' }], // 이미 있으면 현황만 다시 안내(멱등)
    ['proto_board', { name: 'none-such' }],
    ['proto_new', { name: 'same-result' }], // form 없음 오류
    ['no_tool', {}],
  ];
  let id = 100;
  for (const [name, args] of calls) {
    id += 1;
    const a = await s.call(id, name, args);
    const b = await r.call(id, name, args);
    assert.deepEqual(b.result, a.result, `${name} ${JSON.stringify(args)}`);
  }
  // 고치기 전과 같은 글인지 대표 몇 개를 직접 본다
  const status = textOf(await r.call(200, 'proto_status'));
  assert.match(status, /- \d{4}-\d{2}-\d{2}-MOBILE-same-result — 판정 대기/);
  assert.ok(status.includes(`■ 서버 현황 (장부: ${path.join(ws.proj, '.claude/mcp-prototype/ledger.json')})`), status);
  const unknown = await r.call(201, 'no_tool');
  assert.deepEqual(unknown.result, { content: [{ type: 'text', text: '알 수 없는 도구: no_tool' }], isError: true });
});

test('(3) 시안 만들기: proto_new 의 응답과 만든 파일이 두 방식에서 같은 꼴이다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  const r = relay(ws);
  await r.init();
  const a = await s.call(2, 'proto_new', { name: 'via-stdio', form: 'MOBILE', goal: '같은 꼴' });
  const b = await r.call(2, 'proto_new', { name: 'via-relay', form: 'MOBILE', goal: '같은 꼴' });
  assert.equal(a.result.isError, undefined, textOf(a));
  assert.equal(textOf(b).replaceAll('via-relay', 'X'), textOf(a).replaceAll('via-stdio', 'X'));
  const day = /(\d{4}-\d{2}-\d{2})-MOBILE-via-stdio/.exec(textOf(a))[1];
  for (const n of ['via-stdio', 'via-relay']) {
    const id = `${day}-MOBILE-${n}`;
    const summary = fs.readFileSync(path.join(ws.proj, '_PROTOTYPES', id, 'SUMMARY.md'), 'utf8');
    assert.ok(summary.startsWith(`# ${id}\n\n폼팩터: MOBILE\n\n## 확인 목표\n\n같은 꼴\n`), summary);
    assert.ok(fs.existsSync(path.join(ws.proj, 'apps/playground/src/prototypes', id, 'index.tsx')));
  }
  const index = fs.readFileSync(path.join(ws.proj, '_PROTOTYPES/INDEX.md'), 'utf8');
  assert.ok(index.includes(`- [${day}-MOBILE-via-stdio](./${day}-MOBILE-via-stdio/) — 같은 꼴\n`), index);
  assert.ok(index.includes(`- [${day}-MOBILE-via-relay](./${day}-MOBILE-via-relay/) — 같은 꼴\n`), index);
});

test('(4) 섞이지 않음: 중계 두 개가 서로 다른 시안을 동시에 여러 번 읽어도 답이 자기 것이고, 같은 시안에 동시에 깐 컷 번호가 겹치지 않는다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  await prepareProto(s, 'proto-a', 10);
  await prepareProto(s, 'proto-b', 20);
  const expectA = textOf(await s.call(30, 'proto_spec_show', { name: 'proto-a' }));
  const expectB = textOf(await s.call(31, 'proto_spec_show', { name: 'proto-b' }));
  assert.notEqual(expectA, expectB, '조건: 두 시안의 답이 달라야 섞였는지 알 수 있다');

  const a = relay(ws);
  const b = relay(ws);
  await a.init();
  await b.init();
  const ids = Array.from({ length: 10 }, (_, i) => 100 + i);
  for (const id of ids) { a.callAsync(id, 'proto_spec_show', { name: 'proto-a' }); b.callAsync(id, 'proto_spec_show', { name: 'proto-b' }); }
  for (const id of ids) {
    assert.equal(textOf(await a.wait(id)), expectA, `A id ${id}`);
    assert.equal(textOf(await b.wait(id)), expectB, `B id ${id}`);
  }

  // 두 세션이 같은 시안에 컷을 동시에 깐다 — 공유 프로세스의 opLock 이 한 줄로 세워 번호가 겹치지 않아야 한다
  const frameIds = Array.from({ length: 8 }, (_, i) => 300 + i);
  for (const id of frameIds) {
    a.callAsync(id, 'proto_frame', { name: 'proto-a', page: 'A쪽', state: `a${id}` });
    b.callAsync(id, 'proto_frame', { name: 'proto-a', page: 'B쪽', state: `b${id}` });
  }
  const files = [];
  for (const id of frameIds) {
    for (const c of [a, b]) {
      const m = await c.wait(id);
      assert.equal(m.result.isError, undefined, textOf(m));
      files.push(/프레임 추가 — (f\d+) @/.exec(textOf(m))[1]);
    }
  }
  assert.equal(new Set(files).size, 16, `컷 번호가 겹치면 안 된다: ${files.join(',')}`);
  const day = fs.readdirSync(path.join(ws.proj, '_PROTOTYPES')).find((n) => n.endsWith('-MOBILE-proto-a'));
  const manifest = JSON.parse(fs.readFileSync(path.join(ws.proj, 'apps/playground/src/prototypes', day, 'storyboard.json'), 'utf8'));
  assert.equal(manifest.frames.length, 16, '매니페스트에 16컷이 모두 남아야 한다(덮어쓰기로 사라지지 않음)');
  assert.equal(manifest.nextId, 17);
});

test('(5) 막지 않음: A 의 proto_status(git rev-parse 2초)가 처리 중일 때 B 의 tools/list 가 먼저 돌아온다', async (t) => {
  const ws = workspace(t);
  const env = { PATH: slowGitPath(ws) };
  const a = relay(ws, env);
  const b = relay(ws, env);
  await a.init();
  await b.init();
  a.callAsync(10, 'proto_status', {});
  // 조건: A 가 git rev-parse 를 기다리는 구간에 들어섰다(가짜 git 이 남긴 표시 파일 — 공유 프로세스와 무관하게 확인됨)
  for (let i = 0; i < 300 && !fs.existsSync(ws.revStarted); i++) await sleep(10);
  assert.ok(fs.existsSync(ws.revStarted), 'A 의 git rev-parse 가 시작됐어야 한다');
  // 조건: A 의 호출이 공유 프로세스 안에서 처리 중이다(버튼 status 의 처리 중 호출 수)
  const st = await b.call(100, 'shared_process', { action: 'status' });
  assert.equal(a.has(10), false, 'B 의 status 가 돌아온 시점에 A 는 아직 처리 중이어야 한다 — A 가 끝난 뒤에야 돌아왔다면 공유 프로세스가 git 을 기다리며 멈춘 것');
  assert.ok(Number(/처리 중 호출 수: (\d+)/.exec(textOf(st))?.[1] ?? 0) >= 1, 'A 의 호출이 처리 중이어야 한다');
  const listB = await b.request(20, 'tools/list');
  assert.deepEqual(toolNames(listB), [...TOOLS, 'shared_process']);
  assert.equal(a.has(10), false, 'B 의 답을 받은 시점에 A 는 아직 답을 받지 않았어야 한다');
  const ra = await a.wait(10);
  assert.equal(ra.result.isError, undefined, textOf(ra));
  assert.match(textOf(ra), /■ 서버 현황/);
});
