// docs-explorer 를 공유 구조로 옮긴 뒤의 시험. stdio 방식(인자 없이 실행)과 중계(run.sh) 경유를 함께 본다.
// 모든 시험은 CLAUDE_PROJECT_DIR 를 /tmp 아래 임시 프로젝트(md 파일 + git 저장소)로 둔다 — 실제 레포를 읽거나 쓰지 않는다.
// 실행 중 폴더(MCP_SHARED_DIR)도 임시 폴더라 실제 ~/.claude/mcp-shared 를 쓰지 않는다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(TOOL_DIR, 'server.mjs');
const RUN_SH = path.join(TOOL_DIR, '..', 'mcp-relay', 'run.sh');
const TOOLS = ['map', 'search', 'outline', 'read', 'history']; // 3번 태스크에서 저장한 기준값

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

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

// 임시 작업장: md 파일이 있고 커밋이 두 개인 git 프로젝트, 실행 중 폴더
function workspace(t) {
  // macOS 의 /tmp 는 /private/tmp 를 가리킨다. 중계는 프로젝트 폴더를 실제 경로로 풀어 넘기므로
  // 두 방식을 같은 조건으로 비교하려고 처음부터 실제 경로를 쓴다.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/dxt-'));
  const ws = { dir, proj: path.join(dir, 'p'), rt: path.join(dir, 'r'), bin: path.join(dir, 'bin'), procs: [] };
  const files = {
    '_GUIDE/README.md': '# 안내\n\n## 개요\n업로드 규칙을 적는다.\n\n## 상세\n### 하위\n본문 업로드\n',
    '_GUIDE/sub/a.md': '# 하위 문서\n\n## 절 하나\n내용\n',
    'notes/memo.md': '# 메모\n\n## 기록 [CG-0001]\n업로드 메모\n',
  };
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(ws.proj, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws.proj, rel), src);
  }
  git(ws.proj, 'init', '-q');
  git(ws.proj, 'add', '.');
  git(ws.proj, 'commit', '-qm', 'first');
  fs.appendFileSync(path.join(ws.proj, 'notes/memo.md'), '\n## 추가\n둘째 커밋\n');
  git(ws.proj, 'commit', '-qam', 'second');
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

// 「git log」만 2초 늦게 끝나는 가짜 git. 시작하면 표시 파일(ws.logStarted)을 남긴다. 나머지 명령은 진짜 git 에 그대로 넘긴다.
function slowGitPath(ws) {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, '진짜 git 이 있어야 한다');
  fs.mkdirSync(ws.bin, { recursive: true });
  ws.logStarted = path.join(ws.dir, 'git-log-started');
  fs.writeFileSync(path.join(ws.bin, 'git'), `#!/bin/sh\nif [ "$1" = log ]; then : > "${ws.logStarted}"; sleep 2; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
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

test('(1) 도구 목록: stdio 방식은 다섯 도구이고, 중계를 거치면 shared_process 가 더해진다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  const init = await s.init();
  assert.deepEqual(init.result.serverInfo, { name: 'docs-explorer-mcp', version: '0.1.0' });
  const list = await s.request(2, 'tools/list');
  assert.deepEqual(toolNames(list), TOOLS);

  const r = relay(ws);
  await r.init();
  const rlist = await r.request(2, 'tools/list');
  assert.deepEqual(toolNames(rlist), [...TOOLS, 'shared_process']);
  assert.deepEqual(rlist.result.tools.slice(0, TOOLS.length), list.result.tools, '도구 정의는 중계를 거쳐도 그대로');
});

test('(2) 같은 결과: map·search·read·history 와 오류·없는 도구의 응답이 두 방식에서 같다', async (t) => {
  const ws = workspace(t);
  const calls = [
    ['map', {}],
    ['search', { query: '업로드' }],
    ['read', { doc: '_GUIDE/README.md', ids: ['2-1', '1'] }],
    ['read', { ids: ['CG-0001'] }],
    ['history', { doc: 'notes/memo.md' }],
    ['history', { doc: 'notes/memo.md', range: '1..2', confirm: true }],
    ['outline', { doc: '없는문서' }],
    ['search', { query: '' }],
    ['no_tool', {}],
  ];
  const s = stdio(ws);
  await s.init();
  const r = relay(ws);
  await r.init();
  let id = 10;
  for (const [name, args] of calls) {
    id += 1;
    const a = await s.call(id, name, args);
    const b = await r.call(id, name, args);
    assert.deepEqual(b.result, a.result, `${name} ${JSON.stringify(args)}`);
  }
  // 고치기 전과 같은 글인지 대표 몇 개를 직접 본다
  const hist = textOf(await r.call(50, 'history', { doc: 'notes/memo.md' }));
  assert.match(hist, /^notes\/memo\.md — 2번 고쳐짐 /);
  const missing = await r.call(51, 'outline', { doc: '없는문서' });
  assert.equal(missing.result.isError, true);
  assert.equal(textOf(missing), `Error: 문서를 찾을 수 없음: ${path.join(ws.proj, '없는문서')}\n등록된 주제: GUIDE`);
  const unknown = await r.call(52, 'no_tool');
  assert.deepEqual(unknown.result, { content: [{ type: 'text', text: '알 수 없는 도구: no_tool' }], isError: true });
});

test('(3) 섞이지 않음: 중계 두 개가 서로 다른 인자로 동시에 여러 번 불러도 답이 자기 것이다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  const argsA = { doc: '_GUIDE/README.md', ids: ['2'] };
  const argsB = { doc: 'notes/memo.md', ids: ['1'] };
  const expectA = textOf(await s.call(2, 'read', argsA));
  const expectB = textOf(await s.call(3, 'read', argsB));
  assert.notEqual(expectA, expectB, '조건: 두 인자의 답이 달라야 섞였는지 알 수 있다');

  const a = relay(ws);
  const b = relay(ws);
  await a.init();
  await b.init();
  const ids = Array.from({ length: 12 }, (_, i) => 100 + i);
  for (const id of ids) { a.callAsync(id, 'read', argsA); b.callAsync(id, 'read', argsB); }
  for (const id of ids) {
    assert.equal(textOf(await a.wait(id)), expectA, `A id ${id}`);
    assert.equal(textOf(await b.wait(id)), expectB, `B id ${id}`);
  }
});

test('(4) 막지 않음: A 의 history(git log 2초)가 처리 중일 때 B 의 tools/list 가 먼저 돌아온다', async (t) => {
  const ws = workspace(t);
  const env = { PATH: slowGitPath(ws) };
  const a = relay(ws, env);
  const b = relay(ws, env);
  await a.init();
  await b.init();
  a.callAsync(10, 'history', { doc: 'notes/memo.md' });
  // 조건: A 의 호출이 공유 프로세스 안에서 처리 중이다
  let inflight = 0;
  for (let i = 0; i < 100 && inflight < 1; i++) {
    const st = await b.call(100 + i, 'shared_process', { action: 'status' });
    inflight = Number(/처리 중 호출 수: (\d+)/.exec(textOf(st))?.[1] ?? 0);
    if (inflight < 1) await sleep(20);
  }
  assert.ok(inflight >= 1, 'A 의 호출이 처리 중이어야 한다');
  // 조건: A 가 git log 를 기다리는 구간에 들어섰다(그 앞의 git ls-files 구간에서 B 를 보내면 막는 호출이어도 통과한다)
  for (let i = 0; i < 300 && !fs.existsSync(ws.logStarted); i++) await sleep(10);
  assert.ok(fs.existsSync(ws.logStarted), 'A 의 git log 가 시작됐어야 한다');
  assert.equal(a.has(10), false, '조건: B 를 보내는 시점에 A 는 아직 처리 중이다');
  const listB = await b.request(20, 'tools/list');
  assert.deepEqual(toolNames(listB), [...TOOLS, 'shared_process']);
  assert.equal(a.has(10), false, 'B 의 답을 받은 시점에 A 는 아직 답을 받지 않았어야 한다');
  const ra = await a.wait(10);
  assert.equal(ra.result.isError, undefined, textOf(ra));
  assert.match(textOf(ra), /^notes\/memo\.md — 2번 고쳐짐 /);
});

test('(6) 차례 내주기: 문서 2,000개를 읽는 map 이 처리 중인 동안 다른 중계의 tools/list 가 100ms 안에 돌아온다', async (t) => {
  const ws = workspace(t);
  // 문서마다 절 90개·900줄 남짓 — 모두 읽고 파싱하는 데 수백 ms 가 걸리게 한다
  const body = Array.from({ length: 90 }, (_, i) => `## 절 ${i + 1}\n${'본문 줄 내용입니다.\n'.repeat(9)}`).join('\n');
  for (let d = 0; d < 20; d++) {
    const dir = path.join(ws.proj, 'bulk', `d${d}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let f = 0; f < 100; f++) fs.writeFileSync(path.join(dir, `doc${f}.md`), `# 문서 ${d}-${f}\n\n${body}`);
  }
  const a = relay(ws);
  const b = relay(ws);
  await a.init();
  await b.init();
  const started = performance.now();
  a.callAsync(10, 'map', {});
  // 조건: A 의 호출이 공유 프로세스 안에서 처리 중이다
  let inflight = 0;
  for (let i = 0; i < 100 && inflight < 1; i++) {
    const st = await b.call(100 + i, 'shared_process', { action: 'status' });
    inflight = Number(/처리 중 호출 수: (\d+)/.exec(textOf(st))?.[1] ?? 0);
  }
  assert.ok(inflight >= 1, 'A 의 호출이 처리 중이어야 한다');
  // A 가 끝날 때까지 B 를 이어서 보내 가장 오래 기다린 한 번을 잰다. 한 번만 보내면 A 가 git 을 기다리는
  // 구간에 끼어들어 차례를 내주지 않아도 통과할 수 있으므로, 파싱 구간에 걸리는 호출이 반드시 생기게 한다.
  let maxWait = 0;
  let answeredBeforeA = 0;
  for (let id = 1000; !a.has(10); id++) {
    const t0 = performance.now();
    const listB = await b.request(id, 'tools/list');
    maxWait = Math.max(maxWait, performance.now() - t0);
    assert.deepEqual(toolNames(listB), [...TOOLS, 'shared_process']);
    if (!a.has(10)) answeredBeforeA += 1;
  }
  const ra = await a.wait(10);
  const aMs = performance.now() - started;
  assert.equal(ra.result.isError, undefined, textOf(ra));
  assert.match(textOf(ra), /- bulk\/  2000개/);
  assert.ok(aMs >= 250, `조건: A 가 충분히 오래 걸려야 막는지 알 수 있다 (A ${aMs.toFixed(0)}ms)`);
  assert.ok(answeredBeforeA >= 3, `조건: A 가 끝나기 전에 B 가 여러 번 돌아와야 한다 (${answeredBeforeA}번)`);
  assert.ok(maxWait < 100, `B 가 가장 오래 기다린 시간 ${maxWait.toFixed(1)}ms (A ${aMs.toFixed(0)}ms, B ${answeredBeforeA}번)`);
  console.log(`(6) A ${aMs.toFixed(0)}ms 동안 B ${answeredBeforeA}번, 가장 오래 기다린 B ${maxWait.toFixed(1)}ms`);
});

test('(5) 새로 읽음: 한 세션이 쓴 문서와 별칭을 다른 중계의 search 가 프로세스를 다시 켜지 않고 찾는다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws);
  const b = relay(ws);
  await a.init();
  await b.init();
  const before = textOf(await b.call(2, 'search', { query: '새로쓴낱말' }));
  assert.match(before, /^"새로쓴낱말" 검색: 0개 문서/, '조건: 쓰기 전에는 없어야 한다');
  const pidBefore = /pid: (\d+)/.exec(textOf(await a.call(3, 'shared_process', { action: 'status' })))?.[1];
  assert.ok(pidBefore, '공유 프로세스 pid 를 읽을 수 있어야 한다');

  // 세션 A 가 문서를 쓰고(이 도구엔 쓰기 도구가 없으므로 세션이 파일을 직접 고치는 경우), 별칭도 더한다
  fs.writeFileSync(path.join(ws.proj, 'notes', 'new.md'), '# 새 문서\n\n## 새로쓴낱말 절\n본문\n');
  const aliases = path.join(ws.proj, '.claude/tools/docs-explorer-mcp/ALIASES.md');
  fs.mkdirSync(path.dirname(aliases), { recursive: true });
  fs.writeFileSync(aliases, '- 신조어 = 새로쓴낱말\n');

  const after = textOf(await b.call(4, 'search', { query: '새로쓴낱말' }));
  assert.match(after, /^"새로쓴낱말" 검색: 2개 문서/); // 새 문서와, 본문에 그 낱말이 있는 ALIASES.md
  assert.ok(after.includes('notes/new.md — 새 문서'), after);
  const viaAlias = textOf(await b.call(5, 'search', { query: '신조어' }));
  assert.ok(viaAlias.includes('notes/new.md') && viaAlias.includes('별칭: 신조어 → 새로쓴낱말'), viaAlias);
  const pidAfter = /pid: (\d+)/.exec(textOf(await b.call(6, 'shared_process', { action: 'status' })))?.[1];
  assert.equal(pidAfter, pidBefore, '같은 공유 프로세스가 새 문서를 찾아야 한다');
});
