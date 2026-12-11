// mcp-relay — 세션 쪽 중계. 세션이 stdio 방식 MCP 서버로 실행하고, 짝인 공유 프로세스(node)에
// 줄을 그대로 옮긴다. 도구의 내용을 모른다. 규칙의 원천: 태스크 그룹
// 2026-12-09-mcp-shared-structure-relay 맥락 1번 5절과 6절.
//
// 이 파일: 실행 인자와 경로(키·소켓·잠금·상태·로그)를 정한다 (5-1, 5-2).
package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

// macOS 의 유닉스 소켓 경로 한도는 104바이트다. 끝의 NUL 과 여유를 두고 100바이트에서 끊는다.
const maxSocketPathBytes = 100

type config struct {
	serverPath  string // server.mjs 의 실제 경로
	toolDir     string // server.mjs 가 있는 폴더
	toolName    string // 도구 폴더 이름 (소켓 이름의 앞부분)
	projectDir  string // CLAUDE_PROJECT_DIR 또는 현재 작업 폴더의 실제 경로
	runtimeDir  string // 실행 중 폴더 (MCP_SHARED_DIR 또는 ~/.claude/mcp-shared)
	key         string
	socketPath  string
	lockPath    string
	statePath   string
	logPath     string
	sharedMjs   string // 공통 입출력 모듈. 코드 시각 계산에 들어간다
	pingAfter   time.Duration
	pongTimeout time.Duration
	stopGrace   time.Duration // 옛 프로세스에 넘기는 마무리 시간(grace_ms). 중계가 기다리는 시간이 아니다
	// 인사 답과 stop-ok 를 기다리는 시간. 둘 다 받자마자 답하는 줄이라, 이 안에 답이 없으면 응답이 없는 것으로 본다(5-6절 2·3번).
	controlTimeout time.Duration
	// 설정 단계에서 생긴 오류. 중계는 끝나지 않고 요청마다 이 이유로 답한다.
	err error
}

func envDuration(name string, def time.Duration) time.Duration {
	if v := os.Getenv(name); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return time.Duration(n) * time.Millisecond
		}
	}
	return def
}

func realOrAbs(p string) (string, error) {
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	real, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return abs, err
	}
	return real, nil
}

// sharedMjsPath: 실행 파일은 mcp-relay/bin/ 에 있으므로 한 칸 위의 shared.mjs 가 공통 모듈이다.
func sharedMjsPath() string {
	if p := os.Getenv("MCP_RELAY_SHARED_MJS"); p != "" {
		return p
	}
	exe, err := os.Executable()
	if err != nil {
		return ""
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	return filepath.Join(filepath.Dir(filepath.Dir(exe)), "shared.mjs")
}

func shortHash(s string, n int) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])[:n]
}

func loadConfig(arg string) *config {
	c := &config{
		pingAfter:   envDuration("MCP_RELAY_PING_AFTER_MS", 10*time.Second),
		pongTimeout: envDuration("MCP_RELAY_PONG_TIMEOUT_MS", 120*time.Second),
		stopGrace:   envDuration("MCP_RELAY_STOP_GRACE_MS", 120*time.Second),
		// 이 값을 올리면 멈춘 프로세스를 새 세션이 되살리는 시간도 그만큼 는다(맥락 1번 11절).
		controlTimeout: envDuration("MCP_RELAY_CONTROL_TIMEOUT_MS", 10*time.Second),
		sharedMjs:      sharedMjsPath(),
	}
	server, err := realOrAbs(arg)
	c.serverPath = server
	c.toolDir = filepath.Dir(server)
	c.toolName = filepath.Base(c.toolDir)
	if err != nil {
		c.err = fmt.Errorf("서버 파일을 찾을 수 없습니다: %s", server)
	}

	proj := os.Getenv("CLAUDE_PROJECT_DIR")
	if proj == "" {
		proj, _ = os.Getwd()
	}
	if real, err := realOrAbs(proj); err == nil {
		proj = real
	}
	c.projectDir = proj

	rt := os.Getenv("MCP_SHARED_DIR")
	if rt == "" {
		home, _ := os.UserHomeDir()
		rt = filepath.Join(home, ".claude", "mcp-shared")
	}
	c.runtimeDir = rt
	c.key = shortHash(c.projectDir+"\n"+c.serverPath, 12)
	base := c.toolName + "-" + c.key
	c.socketPath = filepath.Join(rt, base+".sock")
	c.lockPath = filepath.Join(rt, base+".lock")
	c.statePath = filepath.Join(rt, base+".json")
	c.logPath = filepath.Join(rt, "logs", base+".log")

	if c.err == nil && len(c.socketPath) > maxSocketPathBytes {
		// 잘린 경로로 연결하면 엉뚱한 소켓에 닿을 수 있으므로 시도하지 않는다.
		c.err = fmt.Errorf("소켓 경로가 %d바이트로 한도(%d)를 넘습니다: %s. MCP_SHARED_DIR 을 더 짧은 폴더로 지정하십시오",
			len(c.socketPath), maxSocketPathBytes, c.socketPath)
	}
	if c.err == nil {
		if err := ensurePrivateDir(rt); err != nil {
			c.err = fmt.Errorf("실행 중 폴더를 만들 수 없습니다: %v", err)
		} else if err := ensurePrivateDir(filepath.Dir(c.logPath)); err != nil {
			c.err = fmt.Errorf("로그 폴더를 만들 수 없습니다: %v", err)
		}
	}
	return c
}

// 소켓·상태·로그가 다른 사용자에게 보이지 않도록 폴더는 0700 이다.
func ensurePrivateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

// codeStamp: 도구 폴더의 모든 파일과 shared.mjs 의 「상대 경로, 수정 시각(나노초), 크기」를 경로순으로
// 이어 붙인 sha256 의 앞 16자. 공유 프로세스는 이 값을 해석하지 않고 보관만 한다. 다르면 다시 켠다.
// .mjs 만 보지 않는 까닭: 도구가 실행 중 읽어 메모리에 두는 자료 파일(ALIASES.md 등)이 바뀌어도
// 새 세션부터 새로 읽게 하려는 것이다. 파일을 지우거나 더한 것도 잡힌다.
func codeStamp(toolDir, sharedMjs string) string {
	var lines []string
	_ = filepath.WalkDir(toolDir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if p != toolDir {
				name := d.Name()
				if name == "node_modules" || name == "test" || name == "bin" || strings.HasPrefix(name, ".") {
					return filepath.SkipDir
				}
			}
			return nil
		}
		info, err := d.Info()
		if err != nil {
			return nil
		}
		rel, _ := filepath.Rel(toolDir, p)
		lines = append(lines, fmt.Sprintf("%s\x00%d\x00%d", rel, info.ModTime().UnixNano(), info.Size()))
		return nil
	})
	sort.Strings(lines)
	if info, err := os.Stat(sharedMjs); err == nil {
		lines = append(lines, fmt.Sprintf("<shared.mjs>\x00%d\x00%d", info.ModTime().UnixNano(), info.Size()))
	} else {
		lines = append(lines, "<shared.mjs>\x00missing")
	}
	return shortHash(strings.Join(lines, "\n"), 16)
}
