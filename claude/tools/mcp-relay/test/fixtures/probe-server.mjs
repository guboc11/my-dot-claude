#!/usr/bin/env node
// probe-server — shared.mjs 의 serve() 로 만든 시험용 서버. 공통 입출력 모듈과 중계(mcp-relay)를 시험하는 상대.
// 인자 없이 실행하면 stdio 방식, --shared 로 실행하면 공유 방식이다.
import { execFile } from 'node:child_process';
import { serve, sessionId, panelId, projectDir, requestContext } from '../../shared.mjs';

const text = (s) => ({ type: 'string', description: s });
const num = (s) => ({ type: 'number', description: s });

const TOOLS = [
  { name: 'whoami', description: '이 요청의 세션 값 세 가지, pid, 이 연결에서 initialize 를 받았는지', inputSchema: { type: 'object', properties: {} } },
  { name: 'echo', description: '받은 글을 그대로 돌려준다', inputSchema: { type: 'object', properties: { text: text('돌려줄 글') }, required: ['text'] } },
  { name: 'sleep_async', description: '프로세스를 멈추지 않고 ms 만큼 기다린 뒤 답한다', inputSchema: { type: 'object', properties: { ms: num('대기 밀리초') }, required: ['ms'] } },
  { name: 'block_sync', description: '프로세스를 실제로 멈추고 ms 만큼 기다린다(대조용)', inputSchema: { type: 'object', properties: { ms: num('대기 밀리초') }, required: ['ms'] } },
  { name: 'throw_later', description: '답한 뒤 처리하지 않은 오류를 일으킨다', inputSchema: { type: 'object', properties: {} } },
  { name: 'exit_now', description: '답하지 않고 프로세스를 종료한다', inputSchema: { type: 'object', properties: {} } },
  { name: 'child_env_names', description: '자식 프로세스가 물려받은 환경변수 이름 목록(값은 돌려주지 않음)', inputSchema: { type: 'object', properties: {} } },
  { name: 'env_names', description: '이 프로세스의 환경변수 이름 목록(값은 돌려주지 않음)', inputSchema: { type: 'object', properties: {} } },
];

const DISPATCH = {
  // 값을 바로 돌려주는 도구
  whoami: () => JSON.stringify({
    session_id: sessionId(), panel_id: panelId(), project_dir: projectDir(),
    pid: process.pid, initialized: requestContext().initialized,
  }),
  echo: ({ text: t }) => t,
  // Promise 를 돌려주는 도구. await 를 지난 뒤에도 그 요청의 세션 값이 나와야 한다.
  sleep_async: async ({ ms }) => {
    await new Promise((r) => setTimeout(r, Number(ms) || 0));
    return JSON.stringify({ slept: Number(ms) || 0, session_id: sessionId(), panel_id: panelId() });
  },
  // 대조용으로만 쓰는, 일부러 프로세스를 멈추는 호출. 도구 코드에서는 이렇게 하면 안 된다.
  block_sync: ({ ms }) => {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(ms) || 0);
    return JSON.stringify({ blocked: Number(ms) || 0 });
  },
  throw_later: () => {
    setTimeout(() => { throw new Error('probe: 처리하지 않은 오류'); }, 10);
    setTimeout(() => { Promise.reject(new Error('probe: 처리하지 않은 거절')); }, 20);
    return 'thrown later';
  },
  exit_now: () => { process.exit(7); },
  env_names: () => JSON.stringify(Object.keys(process.env)),
  child_env_names: () => new Promise((resolve, reject) => {
    execFile(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(Object.keys(process.env)))'],
      (err, stdout) => (err ? reject(err) : resolve(stdout)));
  }),
};

serve({
  serverInfo: { name: 'probe-server', version: '0.0.0' },
  tools: TOOLS,
  dispatch: DISPATCH,
  // stdio 방식에서 입력이 닫혔을 때의 동작을 시험마다 고른다('exit' 기본, 'drain' 은 papercup 이 쓰는 것)
  onStdinEnd: process.env.PROBE_STDIN_END || undefined,
  startedLog: () => `started. projectDir=${projectDir()}`,
});
