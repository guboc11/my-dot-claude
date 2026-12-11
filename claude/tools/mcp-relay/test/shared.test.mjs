// shared.mjs 시험 — 시험용 서버(probe-server)를 실제 프로세스로 띄워 두 방식의 동작을 확인한다.
// 실제 ~/.claude/mcp-shared 는 쓰지 않는다. 소켓 경로 길이 제한(macOS 104바이트) 때문에 /tmp 아래 짧은 폴더를 쓴다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { yieldTimer } from '../shared.mjs';

const PROBE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'probe-server.mjs');
const STAMP = 'stamp-1765280000000';

// 이 테스트를 실행한 세션의 값이 시험 프로세스로 새지 않게, 중계가 지우는 것과 같은 변수를 지운다.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (/^(CLAUDE_CODE_|CMUX_|CODEX_|MCP_SHARED)/.test(k) || k === 'CLAUDE_PID' || k === 'CLAUDECODE') delete env[k];
  }
  return { ...env, ...extra };
}

function tmpDir() {
  return fs.mkdtempSync('/tmp/mr-');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(check, ms = 5000, what = '조건') {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return;
    await sleep(20);
  }
  throw new Error(`${what}이(가) ${ms}ms 안에 만들어지지 않았습니다`);
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 공유 방식 시험 서버를 띄우고 상태 파일이 생길 때까지(= 듣기 시작) 기다린다.
async function startShared(dir, { idleMs, name = 'p' } = {}) {
  const socket = path.join(dir, `${name}.sock`);
  const state = path.join(dir, `${name}.json`);
  const env = cleanEnv({
    CLAUDE_PROJECT_DIR: dir,
    MCP_SHARED: '1',
    MCP_SHARED_SOCKET: socket,
    MCP_SHARED_STATE: state,
    MCP_SHARED_CODE_STAMP: STAMP,
    ...(idleMs ? { MCP_SHARED_IDLE_MS: String(idleMs) } : {}),
  });
  const child = spawn(process.execPath, [PROBE, '--shared'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  return { child, socket, state, exited, stderr: () => stderr, env };
}

async function startSharedReady(dir, opts) {
  const p = await startShared(dir, opts);
  await waitFor(() => fs.existsSync(p.state), 5000, '상태 파일');
  return p;
}

// 도착 순서를 전역 번호로 남긴다. 「B 가 A 보다 먼저」를 시각이 아니라 순서로 단언하기 위해서다.
let arrival = 0;

function connect(socketPath) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    const inbox = [];
    const waiters = [];
    let buf = '';
    const closed = new Promise((r) => sock.on('close', r));
    const deliver = () => {
      for (const w of [...waiters]) {
        const i = inbox.findIndex(w.pred);
        if (i === -1) continue;
        const [m] = inbox.splice(i, 1);
        waiters.splice(waiters.indexOf(w), 1);
        clearTimeout(w.timer);
        w.resolve(m);
      }
    };
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        Object.defineProperty(msg, '_seq', { value: ++arrival });
        inbox.push(msg);
      }
      deliver();
    });
    const c = {
      sock,
      closed,
      send: (obj) => sock.write(JSON.stringify(obj) + '\n'),
      has: (pred) => inbox.some(pred),
      wait: (pred, ms = 5000) => new Promise((res, rej) => {
        const w = { pred, resolve: res };
        w.timer = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error('답을 기다리다 시간이 지났습니다')); }, ms);
        waiters.push(w);
        deliver();
      }),
      close: () => sock.end(),
    };
    sock.once('connect', () => resolve(c));
    sock.once('error', reject);
  });
}

async function hello(socketPath, { session = '', panel = '', projectDir = '' } = {}) {
  const c = await connect(socketPath);
  c.send({ relay: 'hello', v: 1, session_id: session, panel_id: panel, project_dir: projectDir, cwd: projectDir, code_stamp: STAMP });
  c.helloOk = await c.wait((m) => m.relay === 'hello-ok');
  return c;
}

const isAnswer = (id) => (m) => !Object.hasOwn(m, 'relay') && m.id === id;

function callTool(c, id, name, args = {}) {
  c.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}

async function call(c, id, name, args, ms) {
  callTool(c, id, name, args);
  return c.wait(isAnswer(id), ms);
}

const textOf = (answer) => answer.result.content[0].text;

async function control(c, line, reply) {
  c.send(line);
  return c.wait((m) => m.relay === reply);
}

// 한 연결로 보낸 호출과 다른 연결로 보낸 status 는 서로 다른 소켓이라, 공유 프로세스가 어느 쪽을 먼저 읽을지
// 정해져 있지 않다(부하가 있으면 status 가 먼저 처리되어 처리 중 0 이 나온다). 그래서 한 번만 묻지 않고, 기대한
// 상태가 될 때까지 짧은 간격으로 되풀이해 묻는다. 정해진 시간이 지나도 안 되면 마지막 값을 적어 실패한다 —
// 조건 확인을 느슨하게 하는 것이 아니라 확인할 때를 기다리는 것이다.
async function waitStatus(c, pred, what, ms = 2000) {
  const until = Date.now() + ms;
  for (;;) {
    const st = await control(c, { relay: 'status' }, 'status-ok');
    if (pred(st)) return st;
    if (Date.now() >= until) {
      throw new Error(`${what}: ${ms}ms 동안 기다렸지만 마지막 status 는 처리 중 ${st.inflight}건, 연결 ${st.connections}개였습니다`);
    }
    await sleep(10);
  }
}

function withDir(fn) {
  return async () => {
    const dir = tmpDir();
    const children = [];
    try {
      await fn(dir, children);
    } finally {
      for (const p of children) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}

// ── stdio 방식 ───────────────────────────────────────────────

test('stdio 방식: initialize·tools/list·echo·whoami 가 지금 서버와 같은 꼴로 답하고 환경변수의 세션 값을 돌려준다', withDir(async (dir) => {
  const env = cleanEnv({ CLAUDE_CODE_SESSION_ID: 'sess-stdio', CMUX_SURFACE_ID: 'panel-stdio', CLAUDE_PROJECT_DIR: dir });
  const child = spawn(process.execPath, [PROBE], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  const replies = new Map();
  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const m = JSON.parse(line); // 표준 출력에는 JSON-RPC 줄만 있어야 한다
      replies.set(m.id, m);
    }
  });
  const send = (o) => child.stdin.write(JSON.stringify(o) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: '안녕' } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'whoami', arguments: {} } });
  send({ jsonrpc: '2.0', id: 5, method: 'nope/method' });
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
  send({ jsonrpc: '2.0', id: 7, method: 'ping' });
  await waitFor(() => replies.size === 7, 5000, '답 7개');

  assert.deepEqual(replies.get(1).result, {
    protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'probe-server', version: '0.0.0' },
  });
  assert.ok(replies.get(2).result.tools.some((t) => t.name === 'whoami'));
  assert.deepEqual(replies.get(3).result, { content: [{ type: 'text', text: '안녕' }] });
  const who = JSON.parse(textOf(replies.get(4)));
  assert.equal(who.session_id, 'sess-stdio');
  assert.equal(who.panel_id, 'panel-stdio');
  assert.equal(who.project_dir, dir);
  assert.equal(who.initialized, true);
  assert.deepEqual(replies.get(5).error, { code: -32601, message: 'Method not found: nope/method' });
  assert.deepEqual(replies.get(6).result, { content: [{ type: 'text', text: '알 수 없는 도구: no_such_tool' }], isError: true });
  assert.deepEqual(replies.get(7).result, {});

  child.stdin.end();
  assert.equal(await exited, 0); // 표준 입력이 닫히면 종료
}));

test('stdio 방식 onStdinEnd: drain 은 입력이 닫혀도 처리 중인 호출의 답을 마저 쓰고 끝나고, exit 는 바로 끝나 그 답이 없다', withDir(async (dir) => {
  async function run(mode) {
    const env = cleanEnv({ CLAUDE_PROJECT_DIR: dir, ...(mode ? { PROBE_STDIN_END: mode } : {}) });
    const child = spawn(process.execPath, [PROBE], { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = new Promise((r) => child.on('exit', (code) => r(code)));
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sleep_async', arguments: { ms: 300 } } })}\n`);
    child.stdin.end(); // 요청을 보내자마자 입력을 닫는다
    const code = await exited;
    const ids = out.split('\n').filter(Boolean).map((l) => JSON.parse(l).id);
    return { code, ids };
  }
  const drain = await run('drain');
  assert.equal(drain.code, 0);
  assert.deepEqual(drain.ids, [1], 'drain: 처리 중이던 sleep_async 의 답을 받아야 한다');
  const exit = await run(undefined);
  assert.equal(exit.code, 0);
  assert.deepEqual(exit.ids, [], '대조(exit 기본): 입력이 닫히면 바로 끝나 답이 없다 — 이 대조가 성립해야 drain 시험이 의미 있다');
}));

// ── 공유 방식 ────────────────────────────────────────────────

test('공유 방식: 인사 값이 다른 두 연결은 각자 자기 세션 값을 받고, 요청 번호가 같아도 답이 섞이지 않는다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const a = await hello(p.socket, { session: 'sess-A', panel: 'panel-A', projectDir: dir });
  const b = await hello(p.socket, { session: 'sess-B', panel: 'panel-B', projectDir: dir });

  // 코드 시각은 받은 문자열 그대로 돌아온다
  assert.equal(a.helloOk.code_stamp, STAMP);
  assert.equal(a.helloOk.pid, p.child.pid);

  // 같은 id 로 동시에 — await 를 지나는 sleep_async 로 두 요청이 겹치게 한다
  callTool(a, 1, 'sleep_async', { ms: 300 });
  callTool(b, 1, 'sleep_async', { ms: 100 });
  const [ra, rb] = await Promise.all([a.wait(isAnswer(1)), b.wait(isAnswer(1))]);
  assert.deepEqual(JSON.parse(textOf(ra)), { slept: 300, session_id: 'sess-A', panel_id: 'panel-A' });
  assert.deepEqual(JSON.parse(textOf(rb)), { slept: 100, session_id: 'sess-B', panel_id: 'panel-B' });

  const wa = JSON.parse(textOf(await call(a, 2, 'whoami')));
  const wb = JSON.parse(textOf(await call(b, 2, 'whoami')));
  assert.deepEqual([wa.session_id, wa.panel_id], ['sess-A', 'panel-A']);
  assert.deepEqual([wb.session_id, wb.panel_id], ['sess-B', 'panel-B']);
  assert.equal(wa.initialized, false); // 이 연결에서는 initialize 를 보내지 않았다

  a.send({ jsonrpc: '2.0', id: 3, method: 'initialize', params: {} });
  const init = await a.wait(isAnswer(3));
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(JSON.parse(textOf(await call(a, 4, 'whoami'))).initialized, true);
  assert.equal(JSON.parse(textOf(await call(b, 4, 'whoami'))).initialized, false); // 연결마다 따로

  // 빈 인사 값은 빈 값으로 돌아온다
  const e = await hello(p.socket, { session: '', panel: '', projectDir: dir });
  const we = JSON.parse(textOf(await call(e, 1, 'whoami')));
  assert.equal(we.session_id, '');
  assert.equal(we.panel_id, '');
  a.close(); b.close(); e.close();
}));

test('막지 않음: A 의 sleep_async(800) 가 처리 중일 때 B 의 whoami 가 먼저 돌아온다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const a = await hello(p.socket, { session: 'sess-A', projectDir: dir });
  const b = await hello(p.socket, { session: 'sess-B', projectDir: dir });

  callTool(a, 1, 'sleep_async', { ms: 800 });
  // 조건이 실제로 만들어졌는지 먼저: A 의 호출이 공유 프로세스 안에서 처리 중이다
  await waitStatus(b, (st) => st.inflight === 1, 'A 의 sleep_async 가 처리 중이 되지 않았습니다');

  const rb = await call(b, 1, 'whoami');
  assert.equal(JSON.parse(textOf(rb)).session_id, 'sess-B');
  assert.equal(a.has(isAnswer(1)), false, 'B 의 답을 받은 시점에 A 는 아직 답을 받지 않았어야 한다');
  const ra = await a.wait(isAnswer(1));
  assert.ok(rb._seq < ra._seq);
  a.close(); b.close();
}));

test('대조: A 가 block_sync(800) 로 프로세스를 멈추면 B 의 whoami 는 A 뒤로 밀린다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const a = await hello(p.socket, { session: 'sess-A', projectDir: dir });
  const b = await hello(p.socket, { session: 'sess-B', projectDir: dir });

  callTool(a, 1, 'block_sync', { ms: 800 });
  await sleep(150); // A 의 줄이 먼저 도착해 멈춤이 시작되도록
  const sentB = Date.now();
  const pb = call(b, 1, 'whoami');
  const [ra, rb] = await Promise.all([a.wait(isAnswer(1)), pb]);
  assert.ok(ra._seq < rb._seq, '멈추는 호출은 다른 연결의 답을 뒤로 밀어야 한다');
  assert.ok(Date.now() - sentB >= 400, 'B 가 그동안 실제로 기다렸어야 한다');
  a.close(); b.close();
}));

test('처리하지 않은 오류 뒤에도 프로세스가 살아 있고 echo 가 동작한다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const a = await hello(p.socket, { projectDir: dir });
  assert.equal(textOf(await call(a, 1, 'throw_later')), 'thrown later');
  await waitFor(() => p.stderr().includes('uncaughtException') && p.stderr().includes('unhandledRejection'), 3000, '오류 로그');
  assert.ok(alive(p.child.pid));
  assert.equal(textOf(await call(a, 2, 'echo', { text: 'still here' })), 'still here');
  a.close();
}));

test('echo 는 2MB 글도 그대로 돌려준다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const a = await hello(p.socket, { projectDir: dir });
  const big = '가나다라마바사'.repeat(100000) + 'x'.repeat(1_400_000);
  assert.ok(Buffer.byteLength(big) > 2 * 1024 * 1024);
  assert.equal(textOf(await call(a, 1, 'echo', { text: big }, 15000)), big);
  a.close();
}));

test('stop: 듣기를 닫고 상태 파일을 지운 뒤 stop-ok 를 답하고, 처리 중 호출을 마친 뒤 연결이 모두 닫히면 종료한다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const a = await hello(p.socket, { session: 'sess-A', projectDir: dir });
  const ctl = await hello(p.socket, { projectDir: dir });

  callTool(a, 1, 'sleep_async', { ms: 600 });
  await waitStatus(ctl, (st) => st.inflight === 1, 'A 의 sleep_async 가 처리 중이 되지 않았습니다'); // 처리 중이라는 조건부터
  await control(ctl, { relay: 'stop', grace_ms: 5000 }, 'stop-ok');

  // stop-ok 를 받은 시점에 경로가 이미 비어 있어야 한다
  assert.equal(fs.existsSync(p.socket), false, 'stop-ok 전에 소켓 파일이 사라져야 한다');
  assert.equal(fs.existsSync(p.state), false, 'stop-ok 전에 상태 파일이 지워져야 한다');
  assert.ok(alive(p.child.pid), '처리 중 호출이 있으니 아직 살아 있어야 한다');
  await assert.rejects(connect(p.socket), 'stop 뒤의 새 연결은 받지 않는다');

  const ra = await a.wait(isAnswer(1));
  assert.equal(JSON.parse(textOf(ra)).session_id, 'sess-A'); // 이미 열린 연결은 정상 답을 받는다
  a.close(); ctl.close();
  assert.equal(await p.exited, 0);
}));

test('stop 뒤 다른 연결은 bye 를 받고, 그 연결로 보낸 요청도 정상 답을 받으며, 연결이 모두 닫히면 종료한다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const other = await hello(p.socket, { session: 'sess-O', projectDir: dir });
  const ctl = await hello(p.socket, { projectDir: dir });
  await control(ctl, { relay: 'stop', grace_ms: 10000 }, 'stop-ok');
  await other.wait((m) => m.relay === 'bye');
  assert.equal(ctl.has((m) => m.relay === 'bye'), false, 'stop 을 보낸 연결은 bye 가 아니라 stop-ok 를 받는다');

  // 물러나는 중이어도 열린 연결의 요청은 끝까지 처리한다
  assert.equal(JSON.parse(textOf(await call(other, 1, 'sleep_async', { ms: 200 }))).session_id, 'sess-O');
  ctl.close();
  await sleep(300);
  assert.ok(alive(p.child.pid), '연결이 하나라도 남아 있으면 살아 있어야 한다');
  other.close();
  assert.equal(await p.exited, 0);
}));

test('대조: stop 뒤 처리 중 호출이 0이어도 연결이 남아 있으면 grace 까지 살아 있다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const other = await hello(p.socket, { projectDir: dir });
  const ctl = await hello(p.socket, { projectDir: dir });
  const t0 = Date.now();
  await control(ctl, { relay: 'stop', grace_ms: 1500 }, 'stop-ok');
  assert.equal((await control(other, { relay: 'status' }, 'status-ok')).inflight, 0); // 조건: 처리 중 0
  await sleep(800);
  assert.ok(alive(p.child.pid), '처리 중이 0이어도 연결이 있으면 grace 전에 끝나면 안 된다');
  assert.equal(await p.exited, 0);
  assert.ok(Date.now() - t0 >= 1400, 'grace 가 지난 뒤에 끝나야 한다');
  other.close(); ctl.close();
}));

test('stop 뒤 교체: 옛 프로세스가 끝나도 새 프로세스의 소켓과 상태 파일이 남고 새 연결은 새 프로세스에 닿는다', withDir(async (dir, children) => {
  const old = await startSharedReady(dir);
  children.push(old);
  const a = await hello(old.socket, { session: 'sess-A', projectDir: dir });
  const ctl = await hello(old.socket, { projectDir: dir });
  callTool(a, 1, 'sleep_async', { ms: 700 });
  await waitStatus(ctl, (st) => st.inflight === 1, 'A 의 sleep_async 가 처리 중이 되지 않았습니다');
  await control(ctl, { relay: 'stop', grace_ms: 5000 }, 'stop-ok');

  // 중계가 하듯 stop-ok 를 받자마자 같은 경로로 새 프로세스를 켠다
  const neu = await startSharedReady(dir);
  children.push(neu);
  assert.ok(alive(old.child.pid), '교체 시점에 옛 프로세스는 아직 처리 중이어야 한다');

  const ra = await a.wait(isAnswer(1));
  assert.equal(JSON.parse(textOf(ra)).slept, 700);
  a.close(); ctl.close();
  assert.equal(await old.exited, 0);

  assert.ok(fs.existsSync(neu.socket), '옛 프로세스가 끝난 뒤에도 새 소켓 파일이 남아야 한다');
  assert.ok(fs.existsSync(neu.state), '옛 프로세스가 끝난 뒤에도 새 상태 파일이 남아야 한다');
  assert.equal(JSON.parse(fs.readFileSync(neu.state, 'utf8')).pid, neu.child.pid);
  const c = await hello(neu.socket, { projectDir: dir });
  assert.equal(c.helloOk.pid, neu.child.pid);
  assert.equal(JSON.parse(textOf(await call(c, 1, 'whoami'))).pid, neu.child.pid);
  c.close();
}));

test('연결이 없으면 MCP_SHARED_IDLE_MS 뒤 스스로 종료하고, 연결이 있는 동안에는 종료하지 않는다', withDir(async (dir, children) => {
  // 연결이 있는 동안
  const held = await startSharedReady(dir, { idleMs: 300, name: 'held' });
  children.push(held);
  const c = await hello(held.socket, { projectDir: dir });
  await sleep(1000);
  assert.ok(alive(held.child.pid), '연결이 있으면 300ms 가 지나도 살아 있어야 한다');
  c.close();
  assert.equal(await held.exited, 0);
  assert.equal(fs.existsSync(held.socket), false);
  assert.equal(fs.existsSync(held.state), false);

  // 처음부터 연결이 없으면
  const idle = await startSharedReady(dir, { idleMs: 300, name: 'idle' });
  children.push(idle);
  const t0 = Date.now();
  assert.equal(await idle.exited, 0);
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(fs.existsSync(idle.socket), false);
  assert.equal(fs.existsSync(idle.state), false);
}));

test('같은 소켓으로 두 번째 프로세스를 실행하면 종료 코드 3으로 끝나고 첫 프로세스는 계속 동작한다', withDir(async (dir, children) => {
  const first = await startSharedReady(dir);
  children.push(first);
  const stateBefore = fs.readFileSync(first.state, 'utf8');
  const second = await startShared(dir);
  children.push(second);
  assert.equal(await second.exited, 3);
  assert.equal(fs.readFileSync(first.state, 'utf8'), stateBefore, '두 번째가 첫 프로세스의 상태 파일을 바꾸면 안 된다');
  const c = await hello(first.socket, { projectDir: dir });
  assert.equal(textOf(await call(c, 1, 'echo', { text: 'ok' })), 'ok');
  assert.equal(c.helloOk.pid, first.child.pid);
  c.close();
}));

test('인사 없이 JSON-RPC 줄을 먼저 보내면 연결이 닫힌다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const c = await connect(p.socket);
  c.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  await c.closed;
  assert.equal(c.has(isAnswer(1)), false);
  assert.ok(alive(p.child.pid));
}));

test('소켓 권한은 0600 이고 정상 종료 뒤 소켓과 상태 파일이 남지 않는다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  assert.equal(fs.statSync(p.socket).mode & 0o777, 0o600);
  assert.ok(fs.statSync(p.socket).isSocket());
  const st = JSON.parse(fs.readFileSync(p.state, 'utf8'));
  assert.equal(st.pid, p.child.pid);
  assert.equal(st.socket, p.socket);
  assert.equal(st.code_stamp, STAMP);
  assert.equal(st.project_dir, dir);
  assert.equal(st.server, PROBE);
  assert.ok(st.started_at);
  p.child.kill('SIGTERM');
  assert.equal(await p.exited, 0);
  assert.equal(fs.existsSync(p.socket), false);
  assert.equal(fs.existsSync(p.state), false);
}));

test('자식 프로세스는 MCP_SHARED 로 시작하는 환경변수를 물려받지 않는다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  // 조건: 공유 프로세스는 이 값들을 받아 실제로 쓰고 있다(그 소켓에서 듣고 있음)
  assert.ok(Object.keys(p.env).filter((k) => k.startsWith('MCP_SHARED')).length >= 4);
  const c = await hello(p.socket, { projectDir: dir });
  const names = JSON.parse(textOf(await call(c, 1, 'child_env_names')));
  assert.ok(names.includes('PATH'), '자식이 환경을 실제로 받았어야 한다');
  assert.deepEqual(names.filter((n) => n.startsWith('MCP_SHARED')), []);
  c.close();
}));

test('exit_now: 답 없이 프로세스가 끝나면 연결이 닫힌다', withDir(async (dir, children) => {
  const p = await startSharedReady(dir);
  children.push(p);
  const c = await hello(p.socket, { projectDir: dir });
  callTool(c, 1, 'exit_now');
  await c.closed;
  assert.equal(await p.exited, 7);
  assert.equal(c.has(isAnswer(1)), false);
}));

test('yieldTimer: 간격이 지나기 전에는 곧바로 돌아오고, 지나면 차례를 내줘 그 사이 다른 일이 실행된다', async () => {
  const yieldIfDue = yieldTimer(20);
  assert.equal(yieldIfDue(), undefined, '간격 전에는 Promise 를 만들지 않는다');
  let ran = false;
  setImmediate(() => { ran = true; });
  const until = performance.now() + 25;
  while (performance.now() < until) { /* 동기 작업 흉내 */ }
  assert.equal(ran, false, '조건: 동기 구간 동안 다른 일은 아직 실행되지 않았다');
  const pending = yieldIfDue();
  assert.ok(pending instanceof Promise, '간격이 지나면 차례를 내준다');
  await pending;
  assert.equal(ran, true, '내준 사이에 다른 일이 실행됐어야 한다');
  assert.equal(yieldIfDue(), undefined, '내준 뒤에는 간격을 다시 센다');
});
