// papercup 을 공유 구조로 옮긴 뒤의 시험. stdio 방식(인자 없이 실행)과 중계(run.sh) 경유를 함께 본다.
// CLAUDE_PROJECT_DIR·PAPERCUP_DIR 는 /tmp 아래 임시 폴더, PAPERCUP_PORT 는 쓰이지 않는 번호다 — 실제 신원·수신함을
// 쓰지 않는다. 실행 중 폴더(MCP_SHARED_DIR)도 임시 폴더다.
// LAN 으로 나가는 호출(peer_list 의 방송, peer_send·peer_send_file 의 전송)과 귀(ear.mjs)의 실제 기동은 하지 않는다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(TOOL_DIR, 'server.mjs');
const RUN_SH = path.join(TOOL_DIR, '..', 'mcp-relay', 'run.sh');
const TOOLS = [ // 3번 태스크에서 저장한 기준값 9개
  'peer_ear_up', 'peer_ear_down', 'peer_login', 'peer_whoami', 'peer_list', 'peer_send', 'peer_send_file',
  'peer_inbox', 'peer_mark',
];
const UNUSED_PORT = '47999';

// 이 시험을 실행한 세션의 값이 새지 않게 세션 변수와 공유 구조 변수를 지운다.
function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CLAUDE_CODE_|CMUX_|CODEX_|MCP_SHARED|MCP_RELAY_|PAPERCUP_)/.test(k) || k === 'CLAUDECODE' || k === 'CLAUDE_PID') delete env[k];
  }
  return { ...env, ...extra };
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 임시 작업장: 프로젝트 폴더, 상태 폴더(수신함 두 건), 실행 중 폴더
function workspace(t) {
  // macOS 의 /tmp 는 /private/tmp 를 가리킨다. 중계는 프로젝트 폴더를 실제 경로로 풀어 넘기므로
  // 두 방식을 같은 조건으로 비교하려고 처음부터 실제 경로를 쓴다.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/pct-'));
  const ws = { dir, proj: path.join(dir, 'p'), state: path.join(dir, 'state'), rt: path.join(dir, 'r'), procs: [] };
  fs.mkdirSync(ws.proj, { recursive: true });
  fs.mkdirSync(ws.state, { recursive: true });
  fs.writeFileSync(path.join(ws.state, 'inbox.jsonl'), [
    { no: 1, at: '2026-12-01 10:00', read: false, kind: 'text', from: '동료', fp: 'abcd1234', text: '배포 확인 부탁' },
    { no: 2, at: '2026-12-02 11:00', read: true, read_at: '2026-12-02 12:00', kind: 'file', from: '동료', fp: 'abcd1234', file: 'received-files/a.txt', size: 2048, hash_ok: true },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  ws.env = (extra = {}) => cleanEnv({
    CLAUDE_PROJECT_DIR: ws.proj, PAPERCUP_DIR: ws.state, PAPERCUP_PORT: UNUSED_PORT, MCP_SHARED_DIR: ws.rt, GOWORK: 'off', ...extra,
  });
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
  const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
  const c = {
    exited,
    replies,
    has: (id) => replies.has(id),
    send: (o) => child.stdin.write(JSON.stringify(o) + '\n'),
    end: () => child.stdin.end(),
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

test('(1) 도구 목록: stdio 방식은 9개이고, 중계를 거치면 shared_process 가 더해진다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  const init = await s.init();
  assert.deepEqual(init.result.serverInfo, { name: 'papercup-mcp', version: '0.1.0' });
  const list = await s.request(2, 'tools/list');
  assert.deepEqual(toolNames(list), TOOLS);

  const r = relay(ws);
  await r.init();
  const rlist = await r.request(2, 'tools/list');
  assert.deepEqual(toolNames(rlist), [...TOOLS, 'shared_process']);
  assert.deepEqual(rlist.result.tools.slice(0, TOOLS.length), list.result.tools, '도구 정의는 중계를 거쳐도 그대로');
});

test('(2) 같은 결과: peer_whoami 와 peer_inbox(목록·안 읽음·검색·없는 번호) 등의 응답이 두 방식에서 같다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  const r = relay(ws);
  await r.init();
  const calls = [
    ['peer_whoami', {}],
    ['peer_inbox', {}],
    ['peer_inbox', { unread_only: true }],
    ['peer_inbox', { query: '배포' }],
    ['peer_inbox', { query: '없는말' }],
    ['peer_inbox', { number: 9 }],
    ['peer_mark', { number: 9, read: true }],
    ['peer_send', {}],
    ['peer_ear_down', {}], // 귀가 없는 상태 — 「열린 귀가 없습니다.」
    ['no_tool', {}],
  ];
  let id = 10;
  for (const [name, args] of calls) {
    id += 1;
    const a = await s.call(id, name, args);
    const b = await r.call(id, name, args);
    assert.deepEqual(b.result, a.result, `${name} ${JSON.stringify(args)}`);
  }
  const who = textOf(await r.call(50, 'peer_whoami'));
  assert.match(who, /^이름: [0-9a-f]{4}\n지문\(앞8\): [0-9a-f]{8}\n지문\(전체\): [0-9a-f]{64}$/);
  const inbox = textOf(await r.call(51, 'peer_inbox', { unread_only: true }));
  assert.ok(inbox.includes('• #1 [2026-12-01 10:00] 동료(abcd): 배포 확인 부탁\n\n— 1건.'), inbox);
  const unknown = await r.call(52, 'no_tool');
  assert.deepEqual(unknown.result, { content: [{ type: 'text', text: '알 수 없는 도구: no_tool' }], isError: true });
});

test('(3) 프로젝트 단위 신원: 한 중계에서 peer_login 으로 바꾼 이름이 다른 중계와 stdio 방식의 peer_whoami 에 보인다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws);
  const b = relay(ws);
  await a.init();
  await b.init();
  const before = textOf(await b.call(2, 'peer_whoami'));
  assert.doesNotMatch(before, /^이름: 시험이름$/m, '조건: 바꾸기 전에는 그 이름이 아니어야 한다');
  const login = textOf(await a.call(3, 'peer_login', { name: '시험이름' }));
  assert.equal(login, '문패: 시험이름\n개명은 다음 악수부터 상대에게 반영됩니다.');
  const after = textOf(await b.call(4, 'peer_whoami'));
  assert.match(after, /^이름: 시험이름\n/);
  assert.equal(after.split('\n').slice(1).join('\n'), before.split('\n').slice(1).join('\n'), '지문은 그대로');
  const s = stdio(ws);
  await s.init();
  assert.equal(textOf(await s.call(5, 'peer_whoami')), after);
});

test('(4) 입력을 곧바로 닫아도: stdio 방식에서 요청을 보내자마자 입력을 닫아도 답을 모두 받고 정상 종료한다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  s.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'peer_whoami', arguments: {} } });
  s.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'peer_inbox', arguments: { unread_only: true } } });
  s.end();
  const code = await s.exited;
  assert.equal(code, 0);
  assert.deepEqual([...s.replies.keys()].sort(), [1, 2, 3]);
  assert.match(textOf(s.replies.get(2)), /^이름: [0-9a-f]{4}\n/);
  assert.ok(textOf(s.replies.get(3)).includes('배포 확인 부탁'));
});

test('(5) 섞이지 않음: 중계 두 개가 서로 다른 검색어로 동시에 여러 번 불러도 답이 자기 것이다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  const argsA = { query: '배포' };
  const argsB = { query: '없는말' };
  const expectA = textOf(await s.call(2, 'peer_inbox', argsA));
  const expectB = textOf(await s.call(3, 'peer_inbox', argsB));
  assert.notEqual(expectA, expectB, '조건: 두 인자의 답이 달라야 섞였는지 알 수 있다');
  const a = relay(ws);
  const b = relay(ws);
  await a.init();
  await b.init();
  const ids = Array.from({ length: 10 }, (_, i) => 100 + i);
  for (const id of ids) { a.callAsync(id, 'peer_inbox', argsA); b.callAsync(id, 'peer_inbox', argsB); }
  for (const id of ids) {
    assert.equal(textOf(await a.wait(id)), expectA, `A id ${id}`);
    assert.equal(textOf(await b.wait(id)), expectB, `B id ${id}`);
  }
});
