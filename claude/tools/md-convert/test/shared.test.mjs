// md-convert 를 공유 구조로 옮긴 뒤의 시험. stdio 방식(인자 없이 실행)과 중계(run.sh) 경유를 함께 본다.
// 모든 시험은 CLAUDE_PROJECT_DIR 를 /tmp 아래 임시 프로젝트로 둔다 — 실제 레포의 .claude/mcp-md-convert/ 에 쓰지 않는다.
// 실행 중 폴더(MCP_SHARED_DIR)도 임시 폴더라 실제 ~/.claude/mcp-shared 를 쓰지 않는다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(TOOL_DIR, 'server.mjs');
const CONVERT = path.join(TOOL_DIR, 'convert.mjs');
const RUN_SH = path.join(TOOL_DIR, '..', 'mcp-relay', 'run.sh');
const REAL_CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const FAKE_CHROME = `#!/bin/sh
# 가짜 Chrome: --print-to-pdf=경로 에 내용을 쓴다. FAKE_CHROME_DELAY 초 뒤, FAKE_CHROME_EXIT 로 끝난다.
[ -n "$FAKE_CHROME_DELAY" ] && sleep "$FAKE_CHROME_DELAY"
[ "\${FAKE_CHROME_EXIT:-0}" != 0 ] && { echo "fake chrome failure" >&2; exit "$FAKE_CHROME_EXIT"; }
for a in "$@"; do case "$a" in --print-to-pdf=*) printf '%%PDF-1.4 fake\\n' > "\${a#--print-to-pdf=}";; esac; done
exit 0
`;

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

// 임시 작업장: 가짜 Chrome, md 파일, 프로젝트 폴더, 실행 중 폴더
function workspace(t) {
  // macOS 의 /tmp 는 /private/tmp 를 가리킨다. 중계는 프로젝트 폴더를 실제 경로로 풀어 공유 프로세스에
  // 넘기므로(맥락 1번 5-2), 두 방식을 같은 조건으로 비교하려고 처음부터 실제 경로를 쓴다.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/mdt-'));
  const ws = {
    dir,
    proj: path.join(dir, 'p'),
    rt: path.join(dir, 'r'),
    chrome: path.join(dir, 'chrome.sh'),
    md: path.join(dir, 'p', 'doc.md'),
    procs: [],
  };
  fs.mkdirSync(ws.proj, { recursive: true });
  fs.writeFileSync(ws.chrome, FAKE_CHROME, { mode: 0o755 });
  fs.writeFileSync(ws.md, '# 제목\n\n| 가 | 나 |\n|---|---|\n| 1 | 2 |\n');
  ws.env = (extra = {}) => cleanEnv({ CLAUDE_PROJECT_DIR: ws.proj, MCP_SHARED_DIR: ws.rt, MD_CONVERT_CHROME: ws.chrome, GOWORK: 'off', ...extra });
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
  let order = 0;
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
      m._order = ++order;
      replies.set(m.id, m);
      for (const w of [...waiters]) if (replies.has(w.id)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(replies.get(w.id)); }
    }
  });
  const c = {
    child,
    stderr: () => stderr,
    has: (id) => replies.has(id),
    send: (o) => child.stdin.write(JSON.stringify(o) + '\n'),
    wait: (id, ms = 20000) => new Promise((resolve, reject) => {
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

test('(1) 도구 목록: stdio 방식은 convert_pdf 하나이고, 중계를 거치면 shared_process 가 더해진다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  const init = await s.init();
  assert.deepEqual(init.result.serverInfo, { name: 'md-convert', version: '0.1.0' });
  const list = await s.request(2, 'tools/list');
  assert.deepEqual(toolNames(list), ['convert_pdf']); // 3번 태스크에서 저장한 기준값과 같음
  assert.deepEqual(list.result.tools[0].inputSchema.required, ['files', 'topic']);

  const r = relay(ws);
  await r.init();
  const rlist = await r.request(2, 'tools/list');
  assert.deepEqual(toolNames(rlist), ['convert_pdf', 'shared_process']);
  assert.deepEqual(rlist.result.tools[0], list.result.tools[0], '도구 정의는 중계를 거쳐도 그대로');
});

test('(2) 같은 결과: stdio 방식과 중계 경유의 변환 응답 글이 같고 pdf 가 만들어진다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  const a = await s.call(2, 'convert_pdf', { files: [ws.md], topic: 'same' });
  const r = relay(ws);
  await r.init();
  const b = await r.call(2, 'convert_pdf', { files: [ws.md], topic: 'same' });
  assert.equal(a.result.isError, undefined);
  assert.equal(textOf(a), textOf(b));
  const lines = textOf(a).split('\n');
  assert.match(lines[0], /^폴더: .*\/\.claude\/mcp-md-convert\/\d{4}-\d{2}-\d{2}-same$/);
  assert.match(lines[1], /^생성: .*\/doc\.pdf \(\d+\.\d KB\)$/);
  assert.equal(lines[2], '완료 — 1개 (원본 md는 그대로, pdf는 git 추적 제외 폴더)');
  const pdf = lines[1].replace(/^생성: /, '').replace(/ \(.*$/, '');
  assert.ok(pdf.startsWith(ws.proj), '임시 프로젝트 안에 써야 한다');
  assert.ok(fs.statSync(pdf).size > 0);
});

test('(3) 막지 않음: A 의 변환(가짜 Chrome 2초)이 진행 중일 때 B 의 tools/list 가 먼저 돌아온다', async (t) => {
  const ws = workspace(t);
  const env = { FAKE_CHROME_DELAY: '2' };
  const a = relay(ws, env);
  const b = relay(ws, env);
  await a.init();
  await b.init();
  a.callAsync(10, 'convert_pdf', { files: [ws.md], topic: 'slow' });
  // 조건: A 의 변환이 공유 프로세스 안에서 처리 중이다
  let inflight = 0;
  for (let i = 0; i < 50 && inflight < 1; i++) {
    const st = await b.call(100 + i, 'shared_process', { action: 'status' });
    inflight = Number(/처리 중 호출 수: (\d+)/.exec(textOf(st))?.[1] ?? 0);
    if (inflight < 1) await sleep(20);
  }
  assert.ok(inflight >= 1, 'A 의 호출이 처리 중이어야 한다');
  const listB = await b.request(20, 'tools/list');
  assert.deepEqual(toolNames(listB), ['convert_pdf', 'shared_process']);
  assert.equal(a.has(10), false, 'B 의 답을 받은 시점에 A 는 아직 답을 받지 않았어야 한다');
  const ra = await a.wait(10);
  assert.equal(ra.result.isError, undefined, textOf(ra));
});

test('(4) 오류 글: 없는 파일과 Chrome 실패가 지금과 같은 글로 돌아온다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  const missing = path.join(ws.proj, 'none.md');
  const nofile = await s.call(2, 'convert_pdf', { files: [missing], topic: 'e' });
  assert.equal(nofile.result.isError, true);
  assert.equal(textOf(nofile), `오류: 파일 없음: ${missing}`);

  const f = stdio(ws, { FAKE_CHROME_EXIT: '1' });
  await f.init();
  const fail = await f.call(2, 'convert_pdf', { files: [ws.md], topic: 'e' });
  assert.equal(fail.result.isError, true);
  assert.ok(textOf(fail).startsWith(`오류: 인쇄 실패 (${ws.md}): Command failed: ${ws.chrome} --headless`), textOf(fail));

  const unknown = await s.call(3, 'no_tool');
  assert.deepEqual(unknown.result, { content: [{ type: 'text', text: '없는 도구: no_tool' }], isError: true });
  const ping = await s.request(4, 'ping');
  assert.deepEqual(ping.error, { code: -32601, message: 'unknown method: ping' }); // 지금까지의 답 그대로
});

test('(5) CLI: 같은 파일을 변환하면 종료 코드 0, 없는 파일이면 0이 아닌 종료 코드', (t) => {
  const ws = workspace(t);
  const ok = spawnSync(process.execPath, [CONVERT, ws.md, '--topic', 'cli'], { cwd: ws.proj, env: ws.env(), encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  const lines = ok.stdout.trim().split('\n');
  assert.match(lines[0], /^생성: .*\/doc\.pdf \(\d+\.\d KB\)$/);
  assert.match(lines[1], /^완료 — 1개, 폴더: /);
  assert.ok(fs.statSync(lines[0].replace(/^생성: /, '').replace(/ \(.*$/, '')).size > 0);

  const bad = spawnSync(process.execPath, [CONVERT, path.join(ws.proj, 'none.md'), '--topic', 'cli'], { cwd: ws.proj, env: ws.env(), encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /^\[md-convert\] 파일 없음: /);
});

test('(6) 실제 Chrome: 작은 md 하나가 실제 pdf 로 만들어진다', async (t) => {
  if (!fs.existsSync(REAL_CHROME)) {
    console.log(`(6) 건너뜀: 표준 경로에 Chrome 이 없습니다 (${REAL_CHROME})`);
    t.skip('Chrome 없음');
    return;
  }
  const ws = workspace(t);
  const s = client(ws, [process.execPath, SERVER], { MD_CONVERT_CHROME: REAL_CHROME });
  await s.init();
  const r = await s.call(2, 'convert_pdf', { files: [ws.md], topic: 'real' });
  assert.equal(r.result.isError, undefined, textOf(r));
  const pdf = textOf(r).split('\n')[1].replace(/^생성: /, '').replace(/ \(.*$/, '');
  const head = fs.readFileSync(pdf).subarray(0, 5).toString();
  assert.equal(head, '%PDF-');
  assert.ok(fs.statSync(pdf).size > 1000);
  console.log(`(6) 실제 Chrome 으로 변환함: ${fs.statSync(pdf).size} 바이트`);
});
