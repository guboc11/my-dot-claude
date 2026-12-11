// reminder 를 공유 구조로 옮긴 뒤의 시험. stdio 방식(인자 없이 실행)과 중계(run.sh) 경유를 함께 본다.
// CLAUDE_PROJECT_DIR 와 실행 중 폴더(MCP_SHARED_DIR)는 /tmp 아래 임시 폴더다 — 실제 .claude/mcp-reminders 를
// 읽거나 쓰지 않고, 다른 세션이 켜 둔 리마인드를 건드리지 않는다. 훅(hook.mjs)은 고치지 않고 실행만 한다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(TOOL_DIR, 'server.mjs');
const HOOK = path.join(TOOL_DIR, 'hook.mjs');
const RUN_SH = path.join(TOOL_DIR, '..', 'mcp-relay', 'run.sh');
const TOOLS = ['reminder_on', 'reminder_off', 'reminder_set', 'reminder_always', 'reminder_group', 'reminder_list']; // 3번 태스크 기준값
const NO_SID = 'Error: CLAUDE_CODE_SESSION_ID 가 없어 어느 세션인지 알 수 없습니다. 리마인드를 켜지 않았습니다.\n'
  + '(이 서버는 Claude Code가 띄운 세션 안에서만 동작합니다.)';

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

function workspace(t) {
  // macOS 의 /tmp 는 /private/tmp 를 가리킨다. 중계는 프로젝트 폴더를 실제 경로로 풀어 넘기므로 처음부터 실제 경로를 쓴다.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/rmt-'));
  const ws = { dir, proj: path.join(dir, 'p'), rt: path.join(dir, 'r'), procs: [] };
  fs.mkdirSync(ws.proj, { recursive: true });
  ws.env = (extra = {}) => cleanEnv({ CLAUDE_PROJECT_DIR: ws.proj, MCP_SHARED_DIR: ws.rt, GOWORK: 'off', ...extra });
  ws.sessionFiles = (sid) => {
    const d = path.join(ws.proj, '.claude', 'mcp-reminders', 'sessions', sid);
    return fs.existsSync(d) ? fs.readdirSync(d).sort() : [];
  };
  // 훅을 Claude Code 처럼 실행한다: 표준 입력에 훅 입력 JSON(cwd, session_id)
  ws.hook = (sid) => {
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ cwd: ws.proj, session_id: sid }), env: cleanEnv(), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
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
      const m = JSON.parse(line);
      replies.set(m.id, m);
      for (const w of [...waiters]) if (replies.has(w.id)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(replies.get(w.id)); }
    }
  });
  const c = {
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

const stdio = (ws, sid) => client(ws, [process.execPath, SERVER], sid ? { CLAUDE_CODE_SESSION_ID: sid } : {});
const relay = (ws, sid) => client(ws, ['sh', RUN_SH, SERVER], sid ? { CLAUDE_CODE_SESSION_ID: sid } : {});
const textOf = (m) => m.result?.content?.[0]?.text;

test('(0) 도구 목록과 같은 결과: stdio 방식은 6개, 중계는 + shared_process. 오류·없는 도구 응답이 두 방식에서 같다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws, 'sess-a');
  assert.deepEqual((await s.init()).result.serverInfo, { name: 'reminder-mcp', version: '0.1.0' });
  const list = await s.request(2, 'tools/list');
  assert.deepEqual(list.result.tools.map((x) => x.name), TOOLS);
  const r = relay(ws, 'sess-a');
  await r.init();
  const rlist = await r.request(2, 'tools/list');
  assert.deepEqual(rlist.result.tools.map((x) => x.name), [...TOOLS, 'shared_process']);
  assert.deepEqual(rlist.result.tools.slice(0, TOOLS.length), list.result.tools);
  let id = 10;
  for (const [name, args] of [
    ['reminder_set', { label: 'lint', text: '빌드 전에 lint' }], // 처음 부른 쪽만 「등록」이라 아래에서 따로 본다
    ['reminder_on', {}],
    ['reminder_on', { label: 'nope' }],
    ['reminder_group', { name: 'Bad' }],
    ['reminder_off', { name: 'none' }],
    ['no_tool', {}],
  ]) {
    id += 1;
    const a = await s.call(id, name, args);
    const b = await r.call(id, name, args);
    if (id === 11) assert.equal(textOf(b), textOf(a).replace('등록했습니다', '고쳤습니다'));
    else assert.deepEqual(b.result, a.result, `${name} ${JSON.stringify(args)}`);
  }
});

test('(1) 자기 폴더: 세션 A 중계로 켠 것은 sessions/sess-a 에만 생기고, B 의 목록에 「이 세션」으로 나오지 않는다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws, 'sess-a');
  const b = relay(ws, 'sess-b');
  await a.init();
  await b.init();
  assert.match(textOf(await a.call(2, 'reminder_on', { text: 'A 의 리마인드', name: 'a-only' })), /^켰습니다 — \[REMINDER:a-only\]/);
  assert.deepEqual(ws.sessionFiles('sess-a'), ['a-only.md']);
  assert.deepEqual(ws.sessionFiles('sess-b'), []);
  const lb = textOf(await b.call(2, 'reminder_list', {}));
  assert.match(lb, /이 세션에 켜진 리마인드:\n {2}\(없음\)/);
  assert.ok(!lb.includes('a-only'), lb);
  const la = textOf(await a.call(3, 'reminder_list', {}));
  assert.match(la, /이 세션에 켜진 리마인드:\n {2}- a-only: A 의 리마인드/);
});

test('(2) 전체 목록의 「← 이 세션」 표시가 부른 중계의 세션에 붙는다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws, 'sess-a');
  const b = relay(ws, 'sess-b');
  await a.init();
  await b.init();
  await a.call(2, 'reminder_on', { text: 'A', name: 'ra' });
  await b.call(2, 'reminder_on', { text: 'B', name: 'rb' });
  const la = textOf(await a.call(3, 'reminder_list', { all: true }));
  const lb = textOf(await b.call(3, 'reminder_list', { all: true }));
  assert.match(la, /전체 세션 \(2개\):\n {2}sess-a ← 이 세션\n {4}ra\n {2}sess-b\n {4}rb\n/);
  assert.match(lb, /전체 세션 \(2개\):\n {2}sess-a\n {4}ra\n {2}sess-b ← 이 세션\n {4}rb\n/);
});

test('(3) 훅과 맞물림: A 중계로 켠 것이 session_id A 의 훅에만 나온다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws, 'sess-a');
  await a.init();
  assert.equal(ws.hook('sess-a'), '', '켜기 전에는 0바이트');
  await a.call(2, 'reminder_set', { label: 'lint', text: '빌드 전에 lint 먼저' });
  await a.call(3, 'reminder_on', { label: 'lint' });
  await a.call(4, 'reminder_on', { text: '즉석 문구', name: 'quick' });
  assert.equal(ws.hook('sess-a'), '[REMINDER:lint] 빌드 전에 lint 먼저\n[REMINDER:quick] 즉석 문구\n');
  assert.equal(ws.hook('sess-b'), '');
  await a.call(5, 'reminder_off', { name: 'quick' });
  assert.equal(ws.hook('sess-a'), '[REMINDER:lint] 빌드 전에 lint 먼저\n');
});

test('(4) 세션 ID 가 없는 중계: 켜기·끄기는 지금과 같은 오류 글이고, 먼저 켠 세션의 값이 새지 않는다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws, 'sess-a'); // 공유 프로세스를 세션 A 가 먼저 켜게 한다
  await a.init();
  const n = relay(ws, null);
  await n.init();
  const on = await n.call(2, 'reminder_on', { text: 'x' });
  assert.equal(textOf(on), NO_SID);
  assert.equal(on.result.isError, true);
  assert.equal(textOf(await n.call(3, 'reminder_off', {})), NO_SID);
  assert.deepEqual(ws.sessionFiles('sess-a'), [], 'A 의 폴더에 쓰지 않음');
  assert.ok(!fs.existsSync(path.join(ws.proj, '.claude', 'mcp-reminders', 'sessions')), '어느 세션 폴더도 생기지 않음');
  // 프리셋은 세션과 무관하므로 그대로 동작한다
  assert.match(textOf(await n.call(4, 'reminder_set', { label: 'p', text: 'ok' })), /^프리셋을 등록했습니다 — p/);
  // 경로 문자가 든 세션 ID 의 거절도 그대로
  const bad = relay(ws, 'a/b');
  await bad.init();
  assert.equal(textOf(await bad.call(2, 'reminder_on', { text: 'x' })), 'Error: 세션 id에 경로 문자가 있습니다: a/b');
});

test('(5) 두 중계가 동시에 켜고 끄기를 반복해도 서로의 폴더에 쓰지 않는다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws, 'sess-a');
  const b = relay(ws, 'sess-b');
  await a.init();
  await b.init();
  const N = 20;
  let id = 100;
  const pend = [];
  for (let i = 0; i < N; i++) {
    for (const [c, tag] of [[a, 'a'], [b, 'b']]) {
      c.callAsync(++id, 'reminder_on', { text: `${tag}${i}`, name: `${tag}-${i}` }); pend.push([c, id]);
      if (i % 2) { c.callAsync(++id, 'reminder_off', { name: `${tag}-${i}` }); pend.push([c, id]); }
    }
  }
  for (const [c, i] of pend) assert.ok(!(await c.wait(i)).result.isError, `id ${i}`);
  const want = (tag) => Array.from({ length: N }, (_, i) => i).filter((i) => i % 2 === 0).map((i) => `${tag}-${i}.md`).sort();
  assert.deepEqual(ws.sessionFiles('sess-a'), want('a'));
  assert.deepEqual(ws.sessionFiles('sess-b'), want('b'));
  assert.equal(ws.hook('sess-a').split('\n').filter(Boolean).every((l) => l.startsWith('[REMINDER:a-')), true);
});

test('(6) stdio 방식: 환경변수의 세션 ID 로 지금과 같이 동작한다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws, 'sess-s');
  await s.init();
  await s.call(2, 'reminder_on', { text: 'stdio', name: 'st' });
  assert.deepEqual(ws.sessionFiles('sess-s'), ['st.md']);
  assert.match(textOf(await s.call(3, 'reminder_list', { all: true })), / {2}sess-s ← 이 세션\n/);
  assert.equal(ws.hook('sess-s'), '[REMINDER:st] stdio\n');
  const none = stdio(ws, null);
  await none.init();
  assert.equal(textOf(await none.call(2, 'reminder_on', { text: 'x' })), NO_SID);
});
