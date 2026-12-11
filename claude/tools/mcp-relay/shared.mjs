// mcp-relay/shared.mjs — 레포 도구 MCP 의 공통 입출력 모듈 (node 내장 모듈만 사용)
//
// 왜: 도구 7종이 요청을 읽고 답하는 코드를 각자 복사해 갖고 있었고, 그 코드는 「프로세스 하나가
//     세션 하나만 상대한다」는 전제였다. 공유 구조에서는 프로세스 하나가 여러 세션의 요청을 동시에
//     받으므로 입출력을 여기 한 곳으로 모으고 두 방식을 모두 지원한다.
//   - 인자 없이 실행: 지금과 같은 stdio 방식 (줄바꿈으로 구분된 JSON-RPC)
//   - --shared 로 실행: MCP_SHARED_SOCKET 의 유닉스 소켓에서 여러 중계(mcp-relay)의 연결을 받는다
// 설계 원천: 태스크 그룹 2026-12-09-mcp-shared-structure-relay 맥락 1번 5절.
// stdout 에는 JSON-RPC 만, 로그는 stderr 로.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

const PROTOCOL_V = 1;

// 요청 하나와 그 요청을 보낸 세션의 값을 묶는다. await 를 지나도 값이 따라간다.
const requestStore = new AsyncLocalStorage();

// stdio 방식에서는 프로세스가 곧 세션 하나이므로 initialize 여부를 프로세스 단위로 기억한다.
const stdioConnection = { initialized: false };

function envProjectDir() {
  return process.env.CLAUDE_PROJECT_DIR || process.cwd();
}

// ── 요청별 세션 값 ────────────────────────────────────────────
// 공유 방식: 요청이 들어온 연결의 인사 값. stdio 방식(또는 요청 밖): 환경변수.
// 공유 프로세스의 환경에서는 세션 변수를 지워 두므로(5-5), 요청 밖에서 부르면 빈 값이 나온다.
// 빈 값은 빈 값으로 돌려준다 — 다른 길로 추측하면 남의 세션 값을 집을 수 있다.

export function sessionId() {
  const ctx = requestStore.getStore();
  return ctx ? ctx.sessionId : (process.env.CLAUDE_CODE_SESSION_ID || '');
}

export function panelId() {
  const ctx = requestStore.getStore();
  return ctx ? ctx.panelId : (process.env.CMUX_SURFACE_ID || '');
}

// 프로젝트 폴더는 세션 값이 아니라 공유 프로세스의 키 자체다(5-2). 인사 값이 비면 프로세스의 값을 쓴다.
export function projectDir() {
  const ctx = requestStore.getStore();
  return (ctx && ctx.projectDir) || envProjectDir();
}

// 시험과 진단용: 지금 요청의 연결 정보 전체. 요청 밖이면 stdio 기준 값.
export function requestContext() {
  const ctx = requestStore.getStore();
  if (ctx) {
    return {
      mode: 'shared', sessionId: ctx.sessionId, panelId: ctx.panelId, projectDir: projectDir(),
      cwd: ctx.cwd, initialized: ctx.connection.initialized,
    };
  }
  return {
    mode: 'stdio', sessionId: sessionId(), panelId: panelId(), projectDir: projectDir(),
    cwd: process.cwd(), initialized: stdioConnection.initialized,
  };
}

// ── 오래 도는 반복에서 차례 내주기 ─────────────────────────────
// 공유 프로세스는 여러 세션의 요청을 이벤트 루프 하나에서 처리한다. 파일 수천 개를 동기로 읽고 파싱하는
// 반복은 그동안 다른 연결의 요청을 모두 붙잡는다(맥락 1번 5-8절 2). 그런 반복 안에서
//   const yieldIfDue = yieldTimer();  for (...) { await yieldIfDue(); ... }
// 처럼 쓴다. 마지막으로 내준 뒤 intervalMs 가 지났을 때만 setImmediate 로 한 번 내주고, 아니면 곧바로
// 돌아온다 — 파일마다 내주면 반복 전체가 느려진다. 다른 연결의 가벼운 호출은 대개 이 간격의 두 배쯤
// 기다린다(docs-explorer 실측: 15ms 면 중앙 33ms·최대 49ms, 10ms 면 아래 24번 결과, 5ms 면 중앙 12ms).
// 내준 사이에 다른 요청이 끼어들므로, 반복 앞에서 읽은
// 값을 반복 뒤에 써서 파일을 고치는 구간에는 넣지 않는다(맥락 2번 4-3절).
export function yieldTimer(intervalMs = 10) {
  let last = performance.now();
  return function yieldIfDue() {
    if (performance.now() - last < intervalMs) return undefined;
    return new Promise((resolve) => setImmediate(() => {
      last = performance.now();
      resolve();
    }));
  };
}

// ── JSON-RPC 처리 (두 방식 공통) ─────────────────────────────

function normalizeOptions(options) {
  if (!options || !options.serverInfo || !options.dispatch || !options.tools) {
    throw new Error('serve() 에는 serverInfo, tools, dispatch 가 필요합니다.');
  }
  const messages = options.messages || {};
  return {
    serverInfo: options.serverInfo,
    defaultProtocolVersion: options.defaultProtocolVersion || '2025-06-18',
    tools: options.tools,
    dispatch: options.dispatch,
    ping: options.ping !== false,
    parseError: options.parseError || 'log',
    onStdinEnd: options.onStdinEnd || 'exit',
    formatResult: options.formatResult || ((text) => text),
    unknownTool: messages.unknownTool || ((name) => `알 수 없는 도구: ${name}`),
    toolError: messages.toolError || ((e) => `Error: ${e.message}`),
    methodNotFound: messages.methodNotFound || ((method) => `Method not found: ${method}`),
    log: options.log || ((...a) => process.stderr.write(`[${options.serverInfo.name}] ${a.join(' ')}\n`)),
    startedLog: options.startedLog,
  };
}

// 답이 있는 메시지면 Promise<답 객체>, 없으면(알림) Promise<undefined>.
// 도구 함수는 값을 바로 돌려줘도 되고 Promise 를 돌려줘도 된다. 어느 쪽이든 다음 요청을 막지 않는다.
async function answer(opts, msg, connection) {
  const { id, method, params } = msg;
  const ok = (result) => ({ jsonrpc: '2.0', id, result });
  if (method === 'initialize') {
    connection.initialized = true;
    return ok({
      protocolVersion: params?.protocolVersion || opts.defaultProtocolVersion,
      capabilities: { tools: {} },
      serverInfo: opts.serverInfo,
    });
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return undefined;
  if (method === 'ping' && opts.ping) return ok({});
  if (method === 'tools/list') {
    const tools = typeof opts.tools === 'function' ? opts.tools() : opts.tools;
    return ok({ tools });
  }
  if (method === 'tools/call') {
    const fn = opts.dispatch[params?.name];
    if (!fn) return ok({ content: [{ type: 'text', text: opts.unknownTool(params?.name) }], isError: true });
    try {
      const text = await fn(params?.arguments || {});
      return ok({ content: [{ type: 'text', text: opts.formatResult(text) }] });
    } catch (e) {
      return ok({ content: [{ type: 'text', text: opts.toolError(e) }], isError: true });
    }
  }
  if (id != null) return { jsonrpc: '2.0', id, error: { code: -32601, message: opts.methodNotFound(method) } };
  return undefined;
}

// 줄바꿈으로 구분된 스트림을 줄 단위로 넘긴다. 2MB 같은 긴 줄도 여러 조각에 걸쳐 모은다.
function lineReader(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) onLine(line);
    }
  };
}

// ── stdio 방식 ───────────────────────────────────────────────

function serveStdio(opts) {
  let inflight = 0;
  let stdinEnded = false;
  const maybeExit = () => { if (stdinEnded && inflight === 0) process.exit(0); };
  const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', lineReader((line) => {
    let msg;
    try { msg = JSON.parse(line); } catch (e) {
      if (opts.parseError === 'reply') write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: e.message } });
      else opts.log('parse fail:', line.slice(0, 120));
      return;
    }
    inflight++;
    answer(opts, msg, stdioConnection)
      .then((reply) => { if (reply) write(reply); })
      .catch((e) => opts.log('handle error:', e.message))
      .finally(() => { inflight--; maybeExit(); });
  }));
  // 'exit': 지금 대부분의 도구처럼 바로 끝낸다. 'drain': 처리 중 답을 마저 쓰고 끝낸다(papercup).
  process.stdin.on('end', () => {
    if (opts.onStdinEnd === 'drain') { stdinEnded = true; maybeExit(); } else process.exit(0);
  });
  if (opts.startedLog) opts.log(opts.startedLog());
}

// ── 공유 방식 ────────────────────────────────────────────────

function readEnvNumber(env, name, fallback) {
  const n = Number(env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function writeFileAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// MCP_SHARED 로 시작하는 환경변수를 읽어 담고 process.env 에서 지운다. 도구가 실행하는 자식
// 프로세스(papercup 의 수신 대기, prototype 의 개발 서버)가 공유 프로세스의 소켓·상태 경로를 물려받지 않게.
function takeSharedEnv() {
  const taken = {};
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('MCP_SHARED')) { taken[name] = process.env[name]; delete process.env[name]; }
  }
  return taken;
}

function serveShared(opts, sharedEnv) {
  const socketPath = sharedEnv.MCP_SHARED_SOCKET;
  const statePath = sharedEnv.MCP_SHARED_STATE || '';
  if (!socketPath) {
    opts.log('MCP_SHARED_SOCKET 이 없어 공유 방식으로 시작할 수 없습니다.');
    process.exit(2);
  }
  // 코드 시각은 중계가 계산한 문자열이다. 여기서는 해석하지 않고 그대로 보관해 돌려준다(계산 규칙은 중계 한 곳).
  const codeStamp = sharedEnv.MCP_SHARED_CODE_STAMP || '';
  const idleMs = readEnvNumber(sharedEnv, 'MCP_SHARED_IDLE_MS', 600000);
  const startedAt = new Date().toISOString();
  const connections = new Set();
  let inflight = 0;
  let stopping = false;
  let released = false; // 소켓 경로와 상태 파일을 놓았는가. 놓은 뒤에는 다시 건드리지 않는다.
  let idleTimer = null;

  // 오래 사는 프로세스라 예상 못 한 오류 하나로 모든 세션의 도구가 끊기면 안 된다. 남기고 버틴다.
  process.on('uncaughtException', (e) => opts.log('uncaughtException:', e?.stack || String(e)));
  process.on('unhandledRejection', (e) => opts.log('unhandledRejection:', e?.stack || String(e)));

  // 경로를 놓는 순서: 듣기를 닫고(이때 node 가 소켓 파일을 곧바로 지운다. 2026-12-09 실측, 연결이
  // 열려 있어도 close() 직후 사라짐) → 내 pid 가 적힌 상태 파일만 지운다. 이 뒤에 같은 경로로 새 공유
  // 프로세스가 켜질 수 있으므로, 종료 시점에 다시 지우러 가면 새 프로세스의 파일을 지우게 된다.
  // 상태 파일이 있다는 것은 「그 pid 가 지금 그 소켓에서 듣고 있다」는 뜻으로 유지한다.
  function release() {
    if (released) return;
    released = true;
    clearTimeout(idleTimer);
    try { server.close(); } catch { /* 이미 닫힘 */ }
    if (statePath) {
      try {
        if (JSON.parse(fs.readFileSync(statePath, 'utf8')).pid === process.pid) fs.unlinkSync(statePath);
      } catch { /* 이미 없거나 남의 것 */ }
    }
  }
  function exitNow(code) { release(); process.exit(code); }
  process.on('SIGTERM', () => exitNow(0));
  process.on('SIGINT', () => exitNow(0));

  function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = null;
    if (connections.size === 0 && !stopping && !released) {
      idleTimer = setTimeout(() => { opts.log(`연결 없이 ${idleMs}ms 가 지나 종료합니다.`); exitNow(0); }, idleMs);
    }
  }

  // 물러나는 프로세스가 끝나는 때는 「연결이 하나도 남지 않았을 때」다. 처리 중 호출이 0이 된 때로
  // 잡으면, 그 순간 다른 중계가 막 보낸 요청이 처리되지 못하고 사라진다(매니저 정정 2-I).
  function maybeFinishStop() {
    if (stopping && connections.size === 0) { opts.log('연결이 모두 닫혀 종료합니다.'); process.exit(0); }
  }

  // stop: 듣기를 닫고 상태 파일을 지운 다음에야 stop-ok 를 답한다. stop-ok 를 받은 중계는 곧바로 같은
  // 경로에 새 공유 프로세스를 켜므로, 그 전에 경로를 비워 둬야 한다. stop 을 보내지 않은 연결에는
  // bye 를 보내 「새 요청은 새로 연결해 보내라」고 알린다. 그 뒤에도 열린 연결로 들어오는 요청은
  // 끝까지 처리한다. 최대 graceMs 가 지나면 남은 연결을 두고 끝낸다.
  function beginStop(graceMs, requester) {
    if (!stopping) {
      stopping = true;
      release();
      setTimeout(() => {
        opts.log(`유예 ${graceMs}ms 가 지나 연결 ${connections.size}개·처리 중 호출 ${inflight}건을 두고 종료합니다.`);
        process.exit(0);
      }, graceMs).unref();
    }
    for (const sock of connections) {
      if (!sock.destroyed) sock.write(JSON.stringify(sock === requester ? { relay: 'stop-ok' } : { relay: 'bye' }) + '\n');
    }
    maybeFinishStop();
  }

  function statusLine() {
    return {
      relay: 'status-ok', v: PROTOCOL_V, pid: process.pid, started_at: startedAt,
      connections: connections.size, inflight, code_stamp: codeStamp,
      socket: socketPath, project_dir: envProjectDir(), stopping,
    };
  }

  const server = net.createServer((sock) => {
    if (stopping) { sock.destroy(); return; }
    connections.add(sock);
    armIdle();
    const connection = { initialized: false };
    let ctx = null; // 인사 전에는 null
    const write = (obj) => { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); };

    sock.setEncoding('utf8');
    sock.on('data', lineReader((line) => {
      let msg;
      try { msg = JSON.parse(line); } catch {
        if (!ctx) { sock.destroy(); return; }
        if (opts.parseError === 'reply') write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
        else opts.log('parse fail:', line.slice(0, 120));
        return;
      }
      const isControl = msg && typeof msg === 'object' && !Array.isArray(msg) && Object.hasOwn(msg, 'relay');

      // 첫 줄은 반드시 인사. 누가 보낸 요청인지 모른 채 처리하면 세션 값이 비거나 틀린다.
      if (!ctx) {
        if (!isControl || msg.relay !== 'hello') { sock.destroy(); return; }
        ctx = {
          sessionId: typeof msg.session_id === 'string' ? msg.session_id : '',
          panelId: typeof msg.panel_id === 'string' ? msg.panel_id : '',
          projectDir: typeof msg.project_dir === 'string' ? msg.project_dir : '',
          cwd: typeof msg.cwd === 'string' ? msg.cwd : '',
          connection,
        };
        write({ relay: 'hello-ok', v: PROTOCOL_V, pid: process.pid, code_stamp: codeStamp, started_at: startedAt });
        return;
      }

      if (isControl) {
        if (msg.relay === 'ping') write({ relay: 'pong' });
        else if (msg.relay === 'status') write(statusLine());
        else if (msg.relay === 'stop') {
          const grace = Number(msg.grace_ms);
          beginStop(Number.isFinite(grace) && grace >= 0 ? grace : 120000, sock);
        } else opts.log('모르는 제어 줄:', String(msg.relay).slice(0, 40));
        return;
      }

      inflight++;
      requestStore.run(ctx, () => answer(opts, msg, connection))
        .then((reply) => { if (reply) write(reply); })
        .catch((e) => opts.log('handle error:', e.message))
        .finally(() => { inflight--; });
    }));
    sock.on('error', () => { /* 끊긴 중계. close 에서 정리 */ });
    sock.on('close', () => { connections.delete(sock); armIdle(); maybeFinishStop(); });
  });

  server.on('error', (e) => {
    // 이미 다른 공유 프로세스가 이 소켓을 잡고 있다(5-5의 5번). 중복 실행을 스스로 끝낸다.
    if (e.code === 'EADDRINUSE') { opts.log(`소켓이 이미 사용 중이라 종료합니다: ${socketPath}`); process.exit(3); }
    opts.log('server error:', e.message);
    process.exit(1);
  });

  // 소켓 파일이 만들어지는 순간부터 0600 이 되도록 umask 를 잠시 좁힌다. 소켓 파일은 listen() 호출
  // 안에서 만들어지므로(2026-12-09 실측) 바로 다음 줄에서 되돌린다 — 콜백까지 미루면 그 사이 다른
  // 파일의 권한까지 좁아진다. 이어서 chmod 로 한 번 더 못 박는다.
  const previousUmask = process.umask(0o177);
  server.listen(socketPath, () => {
    try { fs.chmodSync(socketPath, 0o600); } catch (e) { opts.log('chmod 실패:', e.message); }
    if (statePath) {
      writeFileAtomic(statePath, JSON.stringify({
        pid: process.pid, started_at: startedAt, socket: socketPath, code_stamp: codeStamp,
        project_dir: envProjectDir(), server: path.resolve(process.argv[1] || ''),
      }, null, 2) + '\n');
    }
    armIdle();
    opts.log(`shared ready. socket=${socketPath} pid=${process.pid}`);
    if (opts.startedLog) opts.log(opts.startedLog());
  });
  process.umask(previousUmask);
}

// ── 진입 ─────────────────────────────────────────────────────
// options:
//   serverInfo              { name, version } — initialize 답에 그대로
//   tools                   tools/list 의 배열(또는 배열을 돌려주는 함수)
//   dispatch                { 도구이름: (args) => 글 | Promise<글> }
//   defaultProtocolVersion  상대가 버전을 안 보냈을 때 (기본 '2025-06-18', md-convert 는 '2024-11-05')
//   ping                    false 면 ping 을 모르는 메서드로 다룸 (기본 true)
//   parseError              'log'(기본) | 'reply'(-32700 답, document-template)
//   onStdinEnd              'exit'(기본) | 'drain'(처리 중 답을 마저 씀, papercup)
//   formatResult            도구 반환값을 글로 바꾸는 함수 (기본 그대로, papercup 은 String)
//   messages                { unknownTool(name), toolError(e), methodNotFound(method) } — 도구마다 다른 글
//   log                     로그 함수 (기본 stderr 에 [serverInfo.name] 접두)
//   startedLog              시작 로그 한 줄을 만드는 함수 (선택)
export function serve(options) {
  const opts = normalizeOptions(options);
  if (process.argv.includes('--shared')) serveShared(opts, takeSharedEnv());
  else serveStdio(opts);
}
