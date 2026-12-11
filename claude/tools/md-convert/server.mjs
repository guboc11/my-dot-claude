#!/usr/bin/env node
// md-convert MCP — md 원본 → 인쇄용 pdf.
// 변환 본체는 convert.mjs 의 convertFiles 를 그대로 재사용한다 (변환 로직 중복 구현 금지).
// 계획: _ARCHIVED/_PLAN/2026-08-01-md-convert-mcp/PLAN.md
// 입출력은 공통 모듈(../mcp-relay/shared.mjs)이 맡는다. 인자 없이 실행하면 지금처럼 stdio 방식,
// --shared 로 실행하면 여러 세션이 함께 쓰는 공유 방식이다.
import { serve } from '../mcp-relay/shared.mjs';
import { convertFiles } from './convert.mjs';

const log = (...a) => console.error('[md-convert]', ...a);

async function toolConvertPdf({ files, topic, landscape }) {
  // 의존성 부재 시 convertFiles 가 설치 명령 한 줄을 담아 throw → serve 가 「오류: …」로 그대로 반환
  const { outDir, results } = await convertFiles({ files, topic, landscape: !!landscape });
  return [
    `폴더: ${outDir}`,
    ...results.map((r) => `생성: ${r.pdf} (${(r.bytes / 1024).toFixed(1)} KB)`),
    `완료 — ${results.length}개 (원본 md는 그대로, pdf는 git 추적 제외 폴더)`,
  ].join('\n');
}

const TOOLS = [
  {
    name: 'convert_pdf',
    description:
      'md 파일들을 인쇄용 pdf로 변환한다. 원본 md는 그대로 두고 .claude/mcp-md-convert/{오늘}-{topic}/ 폴더를 만들어 파생 pdf를 쓴다. 칼럼 많은 표 문서는 landscape를 켠다. (후속 형식은 convert_html 등으로 추가 예정)',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array', items: { type: 'string' }, minItems: 1,
          description: '변환할 md 파일 경로 목록 (레포 루트 기준 상대경로 또는 절대경로)',
        },
        topic: {
          type: 'string',
          description: '산출 폴더의 주제부 — .claude/mcp-md-convert/{오늘}-{topic}/ (kebab-case 권장)',
        },
        landscape: {
          type: 'boolean',
          description: 'A4 가로 방향으로 인쇄 (기본 false). 칼럼 많은 표 문서용',
        },
      },
      required: ['files', 'topic'],
    },
    run: toolConvertPdf,
  },
];

// md-convert 는 다른 도구와 글과 기본값이 조금 다르다. 바뀌면 세션이 보는 응답이 달라지므로 그대로 넘긴다.
serve({
  serverInfo: { name: 'md-convert', version: '0.1.0' },
  defaultProtocolVersion: '2024-11-05',
  tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  dispatch: Object.fromEntries(TOOLS.map((t) => [t.name, t.run])),
  ping: false, // 지금까지 ping 을 모르는 메서드로 답해 왔다
  messages: {
    unknownTool: (name) => `없는 도구: ${name}`,
    toolError: (e) => `오류: ${e.message}`,
    methodNotFound: (method) => `unknown method: ${method}`,
  },
  log,
  startedLog: () => 'ready',
});
