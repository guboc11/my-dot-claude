// document-template 을 공유 구조로 옮긴 뒤의 시험. stdio 방식(인자 없이 실행)과 중계(run.sh) 경유를 함께 본다.
// 모든 시험은 CLAUDE_PROJECT_DIR 를 /tmp 아래 임시 프로젝트(git 저장소)로 두고, 정의도 그 안에 직접 만든다 —
// 실제 레포의 규칙 폴더와 정의를 읽거나 쓰지 않는다. 실행 중 폴더(MCP_SHARED_DIR)도 임시 폴더다.
// shape_new 는 도구 폴더(shapes/)에 파일을 쓰므로 부르지 않는다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TOOL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(TOOL_DIR, 'server.mjs');
const RUN_SH = path.join(TOOL_DIR, '..', 'mcp-relay', 'run.sh');
const TOOLS = [ // 3번 태스크에서 저장한 기준값 8개
  'shape_new', 'shape_register', 'template_register', 'template_add', 'template_pack', 'template_list',
  'readme_set', 'readme_remove',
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

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

// 임시 작업장: 정의 _NOTE(dated-folder)를 둔 git 프로젝트, 실행 중 폴더
function workspace(t) {
  // macOS 의 /tmp 는 /private/tmp 를 가리킨다. 중계는 프로젝트 폴더를 실제 경로로 풀어 넘기므로
  // 두 방식을 같은 조건으로 비교하려고 처음부터 실제 경로를 쓴다.
  const dir = fs.realpathSync(fs.mkdtempSync('/tmp/dtt-'));
  const ws = { dir, proj: path.join(dir, 'p'), rt: path.join(dir, 'r'), bin: path.join(dir, 'bin'), procs: [] };
  const def = '.claude/mcp-document-template';
  const files = {
    [`${def}/shapes.json`]: `${JSON.stringify({ shapes: [{ name: 'dated-folder', registered_at: '2026-08-16' }, { name: 'flat-file', registered_at: '2026-08-16' }] }, null, 2)}\n`,
    [`${def}/_NOTE/config.json`]: `${JSON.stringify({
      shape: 'dated-folder',
      item_pattern: '{date}-{TAG}-{title}',
      tags: ['SWEEP', 'PROBE'],
      entry: 'SUMMARY.md',
      index: { file: 'INDEX.md', section: '## 주제 목록', row: '- [{item}](./{item}/SUMMARY.md) — {summary}' },
      tidy: { by: 'month', grace_days: 4 },
    }, null, 2)}\n`,
    [`${def}/_NOTE/README.md`]: '# _NOTE\n\n# definition\n\n시험용 정의.\n\n# 1 규칙\n\n본문\n',
    [`${def}/_NOTE/stubs/SUMMARY.md`]: '# {item}\n\n{summary}\n',
  };
  for (const [rel, src] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(ws.proj, rel)), { recursive: true });
    fs.writeFileSync(path.join(ws.proj, rel), src);
  }
  git(ws.proj, 'init', '-q');
  git(ws.proj, 'add', '.');
  git(ws.proj, 'commit', '-qm', 'first');
  ws.env = (extra = {}) => cleanEnv({ CLAUDE_PROJECT_DIR: ws.proj, MCP_SHARED_DIR: ws.rt, GOWORK: 'off', ...extra });
  ws.index = () => fs.readFileSync(path.join(ws.proj, '_NOTE', 'INDEX.md'), 'utf8');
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

// 오래된 항목 하나를 git 이 추적하게 두고(git mv 갈래), 하나는 추적하지 않게 둔다(rename 갈래)
function oldItems(ws) {
  for (const name of ['2000-01-01-SWEEP-old-tracked', '2000-02-01-SWEEP-old-loose']) {
    fs.mkdirSync(path.join(ws.proj, '_NOTE', name), { recursive: true });
    fs.writeFileSync(path.join(ws.proj, '_NOTE', name, 'SUMMARY.md'), `# ${name}\n`);
  }
  git(ws.proj, 'add', '_NOTE/2000-01-01-SWEEP-old-tracked');
  git(ws.proj, 'commit', '-qm', 'old');
}

// 「git rev-parse」만 2초 늦게 끝나는 가짜 git. 시작하면 표시 파일(ws.revStarted)을 남긴다.
function slowGitPath(ws) {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, '진짜 git 이 있어야 한다');
  fs.mkdirSync(ws.bin, { recursive: true });
  ws.revStarted = path.join(ws.dir, 'git-rev-parse-started');
  fs.writeFileSync(path.join(ws.bin, 'git'), `#!/bin/sh\nif [ "$3" = rev-parse ]; then : > "${ws.revStarted}"; sleep 2; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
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
    sendRaw: (line) => child.stdin.write(`${line}\n`),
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

test('(1) 도구 목록: stdio 방식은 8개이고, 중계를 거치면 shared_process 가 더해진다. 해석 못 한 줄에는 지금처럼 -32700 을 답한다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  const init = await s.init();
  assert.deepEqual(init.result.serverInfo, { name: 'document-template', version: '0.1.0' });
  const list = await s.request(2, 'tools/list');
  assert.deepEqual(toolNames(list), TOOLS);
  s.sendRaw('{이건 JSON 이 아님');
  const parse = await s.wait(null);
  assert.equal(parse.error.code, -32700);

  const r = relay(ws);
  await r.init();
  const rlist = await r.request(2, 'tools/list');
  assert.deepEqual(toolNames(rlist), [...TOOLS, 'shared_process']);
  assert.deepEqual(rlist.result.tools.slice(0, TOOLS.length), list.result.tools, '도구 정의는 중계를 거쳐도 그대로');
});

test('(2) 같은 결과: template_list 와 template_add 의 응답이 두 방식에서 같은 꼴이다', async (t) => {
  const ws = workspace(t);
  const s = stdio(ws);
  await s.init();
  const r = relay(ws);
  await r.init();
  const reg = await s.call(2, 'template_register', { name: '_NOTE' });
  assert.equal(reg.result.isError, undefined, textOf(reg));
  const listA = await s.call(3, 'template_list');
  const listB = await r.call(3, 'template_list');
  assert.deepEqual(listB.result, listA.result);
  assert.match(textOf(listA), /^- _NOTE — dated-folder, 항목 0, 미정리 0, INDEX 누락 0·잔존 0/);

  const a = await s.call(4, 'template_add', { name: '_NOTE', title: 'via-stdio', tag: 'SWEEP', summary: '같은 꼴' });
  const b = await r.call(4, 'template_add', { name: '_NOTE', title: 'via-relay', tag: 'SWEEP', summary: '같은 꼴' });
  assert.equal(a.result.isError, undefined, textOf(a));
  assert.equal(textOf(b).replaceAll('via-relay', 'X'), textOf(a).replaceAll('via-stdio', 'X'));
  assert.match(textOf(a), /^template_add\(_NOTE\) 완료\n- 생성: \d{4}-\d{2}-\d{2}-SWEEP-via-stdio\/SUMMARY\.md\n- 쓴 파일: SUMMARY\.md\n- INDEX\.md에 등재$/);
  for (const [id, args] of [[5, { name: '_NOTE', title: 'via-stdio', tag: 'SWEEP' }], [6, { name: '_NONE' }], [7, { name: '_NOTE' }]]) {
    const ea = await s.call(id, 'template_add', args);
    const eb = await r.call(id, 'template_add', args);
    assert.equal(ea.result.isError, true);
    assert.deepEqual(eb.result, ea.result, JSON.stringify(args));
  }
  const after = await r.call(8, 'template_list');
  assert.deepEqual(after.result, (await s.call(8, 'template_list')).result);
  assert.match(textOf(after), /^- _NOTE — dated-folder, 항목 2, 미정리 0, INDEX 누락 0·잔존 0/);
  const unknown = await r.call(9, 'no_tool');
  assert.deepEqual(unknown.result, { content: [{ type: 'text', text: '알 수 없는 도구: no_tool' }], isError: true });
});

test('(3) git 으로 옮기기: 중계를 거친 template_pack 이 추적 항목은 git mv 로, 아닌 항목은 그냥 옮긴다', async (t) => {
  const ws = workspace(t);
  const r = relay(ws);
  await r.init();
  await r.call(2, 'template_register', { name: '_NOTE' });
  oldItems(ws);
  const pack = await r.call(3, 'template_pack', { name: '_NOTE' });
  assert.equal(textOf(pack), 'template_pack(_NOTE) 완료\n- 이동: 2건');
  assert.ok(fs.existsSync(path.join(ws.proj, '_NOTE/2000-01/2000-01-01-SWEEP-old-tracked/SUMMARY.md')));
  assert.ok(fs.existsSync(path.join(ws.proj, '_NOTE/2000-02/2000-02-01-SWEEP-old-loose/SUMMARY.md')));
  const status = git(ws.proj, 'status', '--porcelain');
  assert.match(status, /^R {2}_NOTE\/2000-01-01-SWEEP-old-tracked\/SUMMARY\.md -> _NOTE\/2000-01\/2000-01-01-SWEEP-old-tracked\/SUMMARY\.md$/m, status);
  assert.match(status, /^\?\? _NOTE\/2000-02\/$/m, status);
});

test('(4) 차례가 깨지지 않음: 중계 두 개가 동시에 문서를 여러 개 만들어도 모두 INDEX 에 등재된다', async (t) => {
  const ws = workspace(t);
  const a = relay(ws);
  const b = relay(ws);
  await a.init();
  await b.init();
  await a.call(2, 'template_register', { name: '_NOTE' });
  const ids = Array.from({ length: 6 }, (_, i) => 100 + i);
  for (const id of ids) {
    a.callAsync(id, 'template_add', { name: '_NOTE', title: `from-a-${id}`, tag: 'SWEEP', summary: `A ${id}` });
    b.callAsync(id, 'template_add', { name: '_NOTE', title: `from-b-${id}`, tag: 'PROBE', summary: `B ${id}` });
  }
  for (const id of ids) {
    for (const c of [a, b]) {
      const m = await c.wait(id);
      assert.equal(m.result.isError, undefined, textOf(m));
    }
  }
  const index = ws.index();
  const rows = index.split('\n').filter((line) => line.startsWith('- ['));
  assert.equal(rows.length, 12, index);
  for (const id of ids) {
    assert.ok(index.includes(`-SWEEP-from-a-${id}/SUMMARY.md) — A ${id}`), `A ${id} 누락`);
    assert.ok(index.includes(`-PROBE-from-b-${id}/SUMMARY.md) — B ${id}`), `B ${id} 누락`);
  }
  const list = textOf(await a.call(200, 'template_list'));
  assert.match(list, /^- _NOTE — dated-folder, 항목 12, 미정리 0, INDEX 누락 0·잔존 0/);
});

// 「git mv」만 1초 늦게 끝나는 가짜 git. 시작하면 표시 파일(ws.mvStarted)을 남긴다.
function slowMvGitPath(ws) {
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, '진짜 git 이 있어야 한다');
  fs.mkdirSync(ws.bin, { recursive: true });
  ws.mvStarted = path.join(ws.dir, 'git-mv-started');
  fs.writeFileSync(path.join(ws.bin, 'git'), `#!/bin/sh\nif [ "$3" = mv ]; then : > "${ws.mvStarted}"; sleep 1; fi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  return `${ws.bin}:${process.env.PATH}`;
}

// 차례로 두 번 부른 결과(기준값)
async function sequentialPacks(t) {
  const ws = workspace(t);
  const r = relay(ws);
  await r.init();
  await r.call(2, 'template_register', { name: '_NOTE' });
  oldItems(ws);
  const texts = [textOf(await r.call(3, 'template_pack', { name: '_NOTE' })), textOf(await r.call(4, 'template_pack', { name: '_NOTE' }))];
  // 두 번째는 옮길 것이 없다는 답 — 예전에 차례로 불렀을 때와 같은 답이다(git 실패 같은 오류가 아님)
  assert.deepEqual(texts, ['template_pack(_NOTE) 완료\n- 이동: 2건', 'Error: 미정리 0건 — 묶을 항목이 없습니다.']);
  return { texts, status: git(ws.proj, 'status', '--porcelain'), index: ws.index() };
}

// 첫 pack 이 git mv 를 기다리는 중임을 확인한 뒤 두 번째 pack 을 보내고, 줄에 서 있는 동안 다른 연결의 template_list 가
// 곧바로 돌아오는지 본다. first·second 는 pack 을 보낼 손잡이(같은 중계일 수도 있음), other 는 list 를 보낼 다른 중계.
async function overlappingPacks(ws, first, second, other) {
  first.callAsync(10, 'template_pack', { name: '_NOTE' });
  for (let i = 0; i < 300 && !fs.existsSync(ws.mvStarted); i++) await sleep(10);
  assert.ok(fs.existsSync(ws.mvStarted), '조건: 첫 pack 이 git mv 를 기다리는 중이어야 한다');
  second.callAsync(11, 'template_pack', { name: '_NOTE' });
  const t0 = performance.now();
  const list = await other.call(12, 'template_list');
  const waited = performance.now() - t0;
  assert.equal(first.has(10), false, '조건: list 가 돌아온 시점에 첫 pack 은 아직 처리 중이어야 한다(겹침이 실제로 일어남)');
  assert.ok(waited < 1000, `줄에 서 있는 동안 다른 연결의 template_list 가 ${waited.toFixed(0)}ms 기다렸다`);
  assert.match(textOf(list), /^- _NOTE — dated-folder, /);
  return [textOf(await first.wait(10)), textOf(await second.wait(11))];
}

test('(6) 한 줄로 섬: 중계 두 개가 같은 정의에 template_pack 을 겹쳐 부른 결과가 차례로 두 번 부른 결과와 같다', async (t) => {
  const expected = await sequentialPacks(t);
  const ws = workspace(t);
  const env = { PATH: slowMvGitPath(ws) };
  const a = relay(ws, env);
  const b = relay(ws, env);
  const c = relay(ws, env);
  await a.init();
  await b.init();
  await c.init();
  await a.call(2, 'template_register', { name: '_NOTE' });
  oldItems(ws);
  const texts = await overlappingPacks(ws, a, b, c);
  assert.deepEqual(texts, expected.texts, `겹쳐 부른 결과: ${JSON.stringify(texts)}`);
  assert.equal(git(ws.proj, 'status', '--porcelain'), expected.status, '옮긴 결과(git 상태)도 같아야 한다');
  assert.equal(ws.index(), expected.index);
});

test('(7) 한 줄로 섬: 한 중계 안에서 template_pack 두 개를 겹쳐 보내도 차례로 두 번 부른 결과와 같다', async (t) => {
  const expected = await sequentialPacks(t);
  const ws = workspace(t);
  const env = { PATH: slowMvGitPath(ws) };
  const a = relay(ws, env);
  const c = relay(ws, env);
  await a.init();
  await c.init();
  await a.call(2, 'template_register', { name: '_NOTE' });
  oldItems(ws);
  const texts = await overlappingPacks(ws, a, a, c);
  assert.deepEqual(texts, expected.texts, `겹쳐 부른 결과: ${JSON.stringify(texts)}`);
  assert.equal(git(ws.proj, 'status', '--porcelain'), expected.status, '옮긴 결과(git 상태)도 같아야 한다');
  assert.equal(ws.index(), expected.index);
});

test('(5) 막지 않음: A 의 template_pack(git rev-parse 2초)이 처리 중일 때 B 의 tools/list 가 먼저 돌아온다', async (t) => {
  const ws = workspace(t);
  const env = { PATH: slowGitPath(ws) };
  const a = relay(ws, env);
  const b = relay(ws, env);
  await a.init();
  await b.init();
  await a.call(2, 'template_register', { name: '_NOTE' });
  oldItems(ws);
  a.callAsync(10, 'template_pack', { name: '_NOTE' });
  // 조건: A 가 git rev-parse 를 기다리는 구간에 들어섰다(가짜 git 이 남긴 표시 파일 — 공유 프로세스와 무관하게 확인됨)
  for (let i = 0; i < 300 && !fs.existsSync(ws.revStarted); i++) await sleep(10);
  assert.ok(fs.existsSync(ws.revStarted), 'A 의 git rev-parse 가 시작됐어야 한다');
  // 조건: A 의 호출이 공유 프로세스 안에서 처리 중이다(버튼 status 의 처리 중 호출 수)
  const t0 = performance.now();
  const st = await b.call(100, 'shared_process', { action: 'status' });
  const waited = performance.now() - t0;
  // git rev-parse 는 2초 잔다. 그동안 B 가 1초 안에 돌아오지 못하면 공유 프로세스가 git 을 기다리며 멈춘 것이다.
  // (A 가 끝나기 전에 돌아왔는지만 보면, 멈춘 뒤 A 의 다음 git mv 가 차례를 내줄 때 끼어들어 통과할 수 있다)
  assert.ok(waited < 1000, `B 의 status 가 ${waited.toFixed(0)}ms 걸렸다 — git 을 기다리는 동안 공유 프로세스가 멈춘 것`);
  assert.equal(a.has(10), false, 'B 의 status 가 돌아온 시점에 A 는 아직 처리 중이어야 한다 — A 가 끝난 뒤에야 돌아왔다면 공유 프로세스가 git 을 기다리며 멈춘 것');
  assert.ok(Number(/처리 중 호출 수: (\d+)/.exec(textOf(st))?.[1] ?? 0) >= 1, 'A 의 호출이 처리 중이어야 한다');
  const listB = await b.request(20, 'tools/list');
  assert.deepEqual(toolNames(listB), [...TOOLS, 'shared_process']);
  assert.equal(a.has(10), false, 'B 의 답을 받은 시점에 A 는 아직 답을 받지 않았어야 한다');
  const ra = await a.wait(10);
  assert.equal(textOf(ra), 'template_pack(_NOTE) 완료\n- 이동: 2건');
});
