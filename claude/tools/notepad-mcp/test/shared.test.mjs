// notepad 를 공유 구조로 옮긴 뒤의 시험. stdio 방식(인자 없이 실행)과 중계(run.sh) 경유를 함께 본다.
// HOME 과 CLAUDE_PROJECT_DIR 를 /tmp 아래 임시 폴더로 두고, 그 안에 세션 ID 가 다른 대화 기록 두 개를 지어 둔다 —
// 실제 ~/.claude/projects 의 대화 기록과 실제 .claude/mcp-notepad 를 읽거나 쓰지 않는다.
// 실행 중 폴더(MCP_SHARED_DIR)도 임시 폴더다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(TOOL_DIR, 'server.mjs');
const RUN_SH = path.join(TOOL_DIR, '..', 'mcp-relay', 'run.sh');
const TOOLS = [ // 3번 태스크에서 저장한 기준값 8개
  'note_add', 'note_add_conversation', 'note_new_topic', 'note_append', 'note_list', 'note_read', 'note_search', 'note_source',
];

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

// 임시 작업장: HOME 아래 대화 기록 두 개(세션 A, B — 내용과 마지막 사용자 줄 번호가 서로 다름), 프로젝트, 실행 중 폴더
function workspace(t) {
  // macOS 의 /tmp 는 /private/tmp 를 가리킨다. 중계는 프로젝트 폴더를 실제 경로로 풀어 넘기고 대화 기록 폴더 이름은
  // 프로젝트 경로에서 나오므로, 두 방식을 같은 조건으로 비교하려고 처음부터 실제 경로를 쓴다.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/npt-'));
  const ws = { dir, home: path.join(dir, 'home'), proj: path.join(dir, 'p'), rt: path.join(dir, 'r'), procs: [] };
  fs.mkdirSync(ws.proj, { recursive: true });
  const tdir = path.join(ws.home, '.claude', 'projects', ws.proj.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(tdir, { recursive: true });
  const line = (type, text) => JSON.stringify({ type, cwd: ws.proj, message: { role: type, content: [{ type: 'text', text }] } });
  // A: 마지막 사용자 줄이 3줄, B: 마지막 사용자 줄이 5줄 — 참조의 lines 로도 어느 파일인지 가려진다
  fs.writeFileSync(path.join(tdir, 'sess-a.jsonl'), [line('user', '알파 질문 하나'), line('assistant', '알파 답'), line('user', '알파 질문 둘')].join('\n') + '\n');
  fs.writeFileSync(path.join(tdir, 'sess-b.jsonl'), [line('user', '베타 질문 하나'), line('assistant', '베타 답'), line('user', '베타 질문 둘'), line('assistant', '베타 답 둘'), line('user', '베타 질문 셋')].join('\n') + '\n');
  ws.env = (extra = {}) => cleanEnv({ HOME: ws.home, CLAUDE_PROJECT_DIR: ws.proj, MCP_SHARED_DIR: ws.rt, GOWORK: 'off', ...extra });
  ws.noteMeta = (text) => {
    const rel = /\n(\.claude\/mcp-notepad\/\S+\.md)$/.exec(text)?.[1];
    assert.ok(rel, `영수증에 경로가 없습니다: ${text}`);
    const raw = fs.readFileSync(path.join(ws.proj, rel), 'utf8');
    return { transcript: /^transcript: (.*)$/m.exec(raw)[1], lines: /^lines: (.*)$/m.exec(raw)[1], id: path.basename(rel, '.md') };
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

const stdio = (ws, sid) => client(ws, [process.execPath, SERVER], sid ? { CLAUDE_CODE_SESSION_ID: sid } : {});
const relay = (ws, sid) => client(ws, ['sh', RUN_SH, SERVER], sid ? { CLAUDE_CODE_SESSION_ID: sid } : {});
const textOf = (m) => m.result?.content?.[0]?.text;
const toolNames = (m) => m.result.tools.map((t) => t.name);
const OWN = { 'sess-a': { transcript: 'sess-a.jsonl', lines: '3' }, 'sess-b': { transcript: 'sess-b.jsonl', lines: '5' } };

test('(0) 도구 목록과 같은 결과: stdio 방식은 8개, 중계는 + shared_process. 읽기·오류 응답이 두 방식에서 같다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws, 'sess-a');
  const init = await s.init();
  assert.deepEqual(init.result.serverInfo, { name: 'notepad-mcp', version: '0.1.0' });
  const list = await s.request(2, 'tools/list');
  assert.deepEqual(toolNames(list), TOOLS);
  const r = relay(ws, 'sess-a');
  await r.init();
  const rlist = await r.request(2, 'tools/list');
  assert.deepEqual(toolNames(rlist), [...TOOLS, 'shared_process']);
  assert.deepEqual(rlist.result.tools.slice(0, TOOLS.length), list.result.tools, '도구 정의는 중계를 거쳐도 그대로');

  await s.call(3, 'note_new_topic', { topic: '같은결과', body: '첫 줄' });
  const calls = [
    ['note_list', {}],
    ['note_search', { query: '첫 줄' }],
    ['note_search', { query: '알파', deep: true }],
    ['note_read', { id: '없는메모' }],
    ['note_append', { id: '없는주제', body: 'x' }],
    ['note_add_conversation', { from: 3, to: 1 }],
    ['no_tool', {}],
  ];
  let id = 10;
  for (const [name, args] of calls) {
    id += 1;
    const a = await s.call(id, name, args);
    const b = await r.call(id, name, args);
    assert.deepEqual(b.result, a.result, `${name} ${JSON.stringify(args)}`);
  }
  const unknown = await r.call(50, 'no_tool');
  assert.deepEqual(unknown.result, { content: [{ type: 'text', text: '알 수 없는 도구: no_tool' }], isError: true });
});

test('(1) 자기 세션의 대화 기록: 세션 A 와 B 의 중계가 남긴 메모가 각자 자기 대화 기록을 가리킨다(순서를 바꿔도 같음)', async (t) => {
  const ws = workspace(t);
  for (const order of [['sess-a', 'sess-b'], ['sess-b', 'sess-a']]) {
    const clients = {};
    for (const sid of order) { clients[sid] = relay(ws, sid); await clients[sid].init(); }
    let id = 10;
    for (const sid of order) {
      const m = await clients[sid].call(++id, 'note_add', { body: `${sid} 메모`, context: order.join('>') });
      const meta = ws.noteMeta(textOf(m));
      assert.deepEqual({ transcript: meta.transcript, lines: meta.lines }, OWN[sid], `${order.join('>')} 순서에서 ${sid}`);
    }
  }
});

test('(2) 섞이지 않음: 두 중계가 동시에 여러 번 메모를 남겨도 참조가 한 번도 바뀌지 않는다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws, 'sess-a');
  const b = relay(ws, 'sess-b');
  await a.init();
  await b.init();
  // 주제 노트는 notepad 폴더가 이미 있어야 만들어진다(날짜 노트만 폴더를 만든다 — 지금 도구의 동작). 먼저 한 장 남긴다.
  await a.call(2, 'note_add', { body: '폴더 만들기' });
  const ids = Array.from({ length: 12 }, (_, i) => 100 + i);
  for (const id of ids) {
    a.callAsync(id, 'note_add', { body: `A ${id}` });
    b.callAsync(id, 'note_new_topic', { topic: `B주제${id}`, body: `B ${id}` });
  }
  for (const id of ids) {
    const ma = ws.noteMeta(textOf(await a.wait(id)));
    const mb = ws.noteMeta(textOf(await b.wait(id)));
    assert.deepEqual({ transcript: ma.transcript, lines: ma.lines }, OWN['sess-a'], `A id ${id}`);
    assert.deepEqual({ transcript: mb.transcript, lines: mb.lines }, OWN['sess-b'], `B id ${id}`);
  }
});

test('(3) 세션 ID 가 없는 중계: 메모의 대화 기록 참조가 비어 있고, 대화 메모는 지금처럼 거절한다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws, 'sess-a'); // 공유 프로세스를 세션 A 가 먼저 켜게 한다 — 그 값이 새면 안 된다
  await a.init();
  const n = relay(ws, null);
  await n.init();
  const meta = ws.noteMeta(textOf(await n.call(2, 'note_add', { body: '세션 없음' })));
  assert.deepEqual({ transcript: meta.transcript, lines: meta.lines }, { transcript: '', lines: '' });
  const conv = await n.call(3, 'note_add_conversation', { from: 1, to: 2 });
  assert.equal(textOf(conv), 'Error: 현재 세션의 대화 파일을 찾지 못했습니다 (CLAUDE_CODE_SESSION_ID 없음).');
  // 같은 공유 프로세스의 세션 A 는 여전히 자기 기록을 가리킨다
  const own = ws.noteMeta(textOf(await a.call(4, 'note_add', { body: 'A' })));
  assert.deepEqual({ transcript: own.transcript, lines: own.lines }, OWN['sess-a']);
});

test('(4) stdio 방식: 환경변수의 세션 ID 로 지금과 같이 동작한다(없으면 비움)', async (t) => {
  const ws = workspace(t);
  const b = stdio(ws, 'sess-b');
  await b.init();
  const meta = ws.noteMeta(textOf(await b.call(2, 'note_add', { body: 'stdio B' })));
  assert.deepEqual({ transcript: meta.transcript, lines: meta.lines }, OWN['sess-b']);
  const conv = await b.call(3, 'note_add_conversation', { from: 1, to: 5, context: '대화' });
  const cm = ws.noteMeta(textOf(conv));
  assert.deepEqual({ transcript: cm.transcript, lines: cm.lines }, { transcript: 'sess-b.jsonl', lines: '1-5' });
  const none = stdio(ws, null);
  await none.init();
  const nm = ws.noteMeta(textOf(await none.call(2, 'note_add', { body: '없음' })));
  assert.deepEqual({ transcript: nm.transcript, lines: nm.lines }, { transcript: '', lines: '' });
});

test('(5) note_source: 참조를 따라가 각 세션 자기의 대화를 읽는다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws, 'sess-a');
  const b = relay(ws, 'sess-b');
  await a.init();
  await b.init();
  const ca = ws.noteMeta(textOf(await a.call(2, 'note_add_conversation', { from: 1, to: 3 })));
  const cb = ws.noteMeta(textOf(await b.call(2, 'note_add_conversation', { from: 1, to: 5 })));
  // 서로 상대가 만든 메모를 열어도 그 메모의 참조(만든 세션의 기록)를 따라간다
  for (const c of [a, b]) {
    const sa = textOf(await c.call(10, 'note_source', { id: ca.id }));
    const sb = textOf(await c.call(11, 'note_source', { id: cb.id }));
    assert.ok(sa.startsWith('sess-a.jsonl 1-3줄  (사용자 2 · 클로드 1)') && sa.includes('알파 질문 둘') && !sa.includes('베타'), sa);
    assert.ok(sb.startsWith('sess-b.jsonl 1-5줄  (사용자 3 · 클로드 2)') && sb.includes('베타 질문 셋') && !sb.includes('알파'), sb);
  }
});
