// 중계 시험. 실제 중계 실행 파일과 실제 node 공유 프로세스(test/fixtures/probe-server.mjs)를 띄워 확인한다.
// 실제 ~/.claude/mcp-shared 는 쓰지 않는다. 테스트마다 /tmp 아래 짧은 폴더에 실행 파일·shared.mjs·시험용
// 서버를 복사한 「집」을 만들고, 끝나면 그 테스트가 띄운 프로세스만 종료한다.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

var (
	relayBin    string // TestMain 이 한 번 빌드한 실행 파일 (run.sh 가 만드는 것과 같은 보통 빌드)
	relayGapBin string // 빌드 태그 relaygap: 「연결을 고른 뒤 요청을 적기 전」의 틈을 3ms 넓힌 시험 전용 빌드
)

func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("/tmp", "mrb-")
	if err != nil {
		panic(err)
	}
	relayBin = filepath.Join(dir, "mcp-relay")
	relayGapBin = filepath.Join(dir, "mcp-relay-gap")
	for _, b := range [][]string{{"-o", relayBin}, {"-tags", "relaygap", "-o", relayGapBin}} {
		build := exec.Command("go", append(append([]string{"build"}, b...), ".")...)
		build.Env = append(os.Environ(), "GOWORK=off")
		if out, err := build.CombinedOutput(); err != nil {
			panic(fmt.Sprintf("빌드 실패: %v\n%s", err, out))
		}
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

// ── 시험 환경 ────────────────────────────────────────────────

type home struct {
	t      *testing.T
	dir    string // 집: bin/mcp-relay, shared.mjs, test/fixtures/probe-server.mjs
	proj   string
	rt     string // 실행 중 폴더
	server string // probe-server.mjs 의 실제 경로
	mu     sync.Mutex
	relays []*relayProc
}

func copyFile(t *testing.T, src, dst string, mode os.FileMode) {
	t.Helper()
	b, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, b, mode); err != nil {
		t.Fatal(err)
	}
}

// newHome: withBin 이 false 면 실행 파일을 두지 않는다(run.sh 의 빌드를 시험할 때). withSrc 면 Go 소스와 run.sh 도 복사한다.
func newHome(t *testing.T, withBin, withSrc bool) *home {
	t.Helper()
	return newHomeBin(t, map[bool]string{true: relayBin, false: ""}[withBin], withSrc)
}

// newHomeBin: bin 이 빈 문자열이면 실행 파일을 두지 않는다.
func newHomeBin(t *testing.T, bin string, withSrc bool) *home {
	t.Helper()
	withBin := bin != ""
	dir, err := os.MkdirTemp("/tmp", "mrg-")
	if err != nil {
		t.Fatal(err)
	}
	h := &home{t: t, dir: dir, proj: filepath.Join(dir, "p"), rt: filepath.Join(dir, "r")}
	_ = os.MkdirAll(h.proj, 0o755)
	copyFile(t, "shared.mjs", filepath.Join(dir, "shared.mjs"), 0o644)
	copyFile(t, "test/fixtures/probe-server.mjs", filepath.Join(dir, "test", "fixtures", "probe-server.mjs"), 0o644)
	if withBin {
		copyFile(t, bin, filepath.Join(dir, "bin", "mcp-relay"), 0o755)
	}
	if withSrc {
		srcs, _ := filepath.Glob("*.go")
		for _, f := range append(srcs, "go.mod", "run.sh") {
			copyFile(t, f, filepath.Join(dir, f), 0o644)
		}
	}
	h.server, _ = filepath.EvalSymlinks(filepath.Join(dir, "test", "fixtures", "probe-server.mjs"))
	t.Cleanup(h.cleanup)
	return h
}

func (h *home) cleanup() {
	h.mu.Lock()
	rs := h.relays
	h.mu.Unlock()
	for _, r := range rs {
		if r.cmd.Process != nil {
			_ = r.cmd.Process.Kill()
		}
	}
	for _, pid := range h.sharedPids() {
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
	deadline := time.Now().Add(3 * time.Second)
	for len(h.sharedPids()) > 0 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if n := len(h.sharedPids()); n > 0 {
		h.t.Errorf("테스트가 띄운 공유 프로세스 %d개가 남았습니다", n)
	}
	os.RemoveAll(h.dir)
}

// sharedPids: 이 집의 시험용 서버를 --shared 로 실행 중인 node 프로세스. 경로가 테스트마다 달라 남의 프로세스를 집지 않는다.
func (h *home) sharedPids() []int {
	out, _ := exec.Command("ps", "-axo", "pid=,command=").Output()
	var pids []int
	for _, line := range strings.Split(string(out), "\n") {
		if strings.Contains(line, h.server) && strings.Contains(line, "--shared") {
			f := strings.Fields(line)
			if pid, err := strconv.Atoi(f[0]); err == nil {
				pids = append(pids, pid)
			}
		}
	}
	return pids
}

func (h *home) baseEnv(extra map[string]string) []string {
	var env []string
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(name, "CLAUDE_CODE_") || strings.HasPrefix(name, "CMUX_") || strings.HasPrefix(name, "CODEX_") ||
			strings.HasPrefix(name, "MCP_SHARED") || strings.HasPrefix(name, "MCP_RELAY_") ||
			name == "CLAUDE_PROJECT_DIR" || name == "CLAUDECODE" || name == "CLAUDE_PID" {
			continue
		}
		if _, over := extra[name]; over {
			continue
		}
		env = append(env, kv)
	}
	env = append(env, "MCP_SHARED_DIR="+h.rt, "CLAUDE_PROJECT_DIR="+h.proj)
	for k, v := range extra {
		if k == "MCP_SHARED_DIR" || k == "CLAUDE_PROJECT_DIR" {
			env = slicesReplace(env, k, v)
			continue
		}
		env = append(env, k+"="+v)
	}
	return env
}

func slicesReplace(env []string, k, v string) []string {
	for i, kv := range env {
		if strings.HasPrefix(kv, k+"=") {
			env[i] = k + "=" + v
		}
	}
	return env
}

// ── 중계 프로세스 손잡이 ─────────────────────────────────────

type relayProc struct {
	t      *testing.T
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	mu     sync.Mutex
	cond   *sync.Cond
	resp   map[string]map[string]any
	stderr bytes.Buffer
	errMu  sync.Mutex
	exited chan struct{}
}

func (h *home) start(extra map[string]string) *relayProc {
	return h.startCmd(exec.Command(filepath.Join(h.dir, "bin", "mcp-relay"), h.server), extra)
}

func (h *home) startCmd(cmd *exec.Cmd, extra map[string]string) *relayProc {
	h.t.Helper()
	cmd.Dir = h.proj
	cmd.Env = h.baseEnv(extra)
	p := &relayProc{t: h.t, cmd: cmd, resp: map[string]map[string]any{}, exited: make(chan struct{})}
	p.cond = sync.NewCond(&p.mu)
	stdin, _ := cmd.StdinPipe()
	stdout, _ := cmd.StdoutPipe()
	stderr, _ := cmd.StderrPipe()
	p.stdin = stdin
	if err := cmd.Start(); err != nil {
		h.t.Fatal(err)
	}
	h.mu.Lock()
	h.relays = append(h.relays, p)
	h.mu.Unlock()
	go func() {
		br := bufio.NewReader(stdout)
		for {
			line, err := br.ReadBytes('\n')
			if len(bytes.TrimSpace(line)) > 0 {
				var m map[string]any
				if json.Unmarshal(line, &m) != nil {
					p.t.Errorf("표준 출력에 JSON 이 아닌 줄: %.120s", line)
				} else {
					p.mu.Lock()
					// id 는 JSON 숫자라 float64 로 읽힌다. fmt.Sprint 는 1000000 을 "1e+06" 으로 적어 짝을 못 찾으므로
					// 지수 없이 적는다(21번 태스크에서 시험 도구의 이 결함을 찾음).
					key := fmt.Sprint(m["id"])
					if f, ok := m["id"].(float64); ok {
						key = strconv.FormatFloat(f, 'f', -1, 64)
					}
					p.resp[key] = m
					p.cond.Broadcast()
					p.mu.Unlock()
				}
			}
			if err != nil {
				break
			}
		}
	}()
	go func() {
		b := make([]byte, 4096)
		for {
			n, err := stderr.Read(b)
			p.errMu.Lock()
			p.stderr.Write(b[:n])
			p.errMu.Unlock()
			if err != nil {
				break
			}
		}
	}()
	go func() { _ = cmd.Wait(); close(p.exited); p.mu.Lock(); p.cond.Broadcast(); p.mu.Unlock() }()
	return p
}

func (p *relayProc) errText() string {
	p.errMu.Lock()
	defer p.errMu.Unlock()
	return p.stderr.String()
}

func (p *relayProc) send(v any) {
	b, _ := json.Marshal(v)
	_, _ = p.stdin.Write(append(b, '\n'))
}

func (p *relayProc) has(id int) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, ok := p.resp[strconv.Itoa(id)]
	return ok
}

func (p *relayProc) await(id int, timeout time.Duration) map[string]any {
	p.t.Helper()
	key := strconv.Itoa(id)
	deadline := time.Now().Add(timeout)
	timer := time.AfterFunc(timeout, func() { p.mu.Lock(); p.cond.Broadcast(); p.mu.Unlock() })
	defer timer.Stop()
	p.mu.Lock()
	defer p.mu.Unlock()
	for {
		if m, ok := p.resp[key]; ok {
			delete(p.resp, key)
			return m
		}
		if time.Now().After(deadline) {
			p.t.Fatalf("id %d 의 답을 %v 안에 받지 못했습니다. stderr:\n%s", id, timeout, p.errText())
		}
		p.cond.Wait()
	}
}

// awaitOK: await 와 같지만 시간이 지나면 실패로 끝내지 않고 false 를 돌려준다(「답이 오지 않음」을 세는 시험용).
func (p *relayProc) awaitOK(id int, timeout time.Duration) (map[string]any, bool) {
	key := strconv.Itoa(id)
	deadline := time.Now().Add(timeout)
	timer := time.AfterFunc(timeout, func() { p.mu.Lock(); p.cond.Broadcast(); p.mu.Unlock() })
	defer timer.Stop()
	p.mu.Lock()
	defer p.mu.Unlock()
	for {
		if m, ok := p.resp[key]; ok {
			delete(p.resp, key)
			return m, true
		}
		if time.Now().After(deadline) {
			return nil, false
		}
		p.cond.Wait()
	}
}

func (p *relayProc) callAsync(id int, tool string, args map[string]any) {
	if args == nil {
		args = map[string]any{}
	}
	p.send(map[string]any{"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args}})
}

func (p *relayProc) call(id int, tool string, args map[string]any) map[string]any {
	p.t.Helper()
	p.callAsync(id, tool, args)
	return p.await(id, 20*time.Second)
}

func (p *relayProc) initialize(id int) map[string]any {
	p.t.Helper()
	p.send(map[string]any{"jsonrpc": "2.0", "id": id, "method": "initialize", "params": map[string]any{"protocolVersion": "2025-06-18"}})
	m := p.await(id, 20*time.Second)
	p.send(map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"})
	return m
}

func textOf(m map[string]any) string {
	res, _ := m["result"].(map[string]any)
	content, _ := res["content"].([]any)
	if len(content) == 0 {
		return ""
	}
	c, _ := content[0].(map[string]any)
	s, _ := c["text"].(string)
	return s
}

func isError(m map[string]any) bool {
	res, _ := m["result"].(map[string]any)
	b, _ := res["isError"].(bool)
	return b
}

type who struct {
	SessionID   string `json:"session_id"`
	PanelID     string `json:"panel_id"`
	ProjectDir  string `json:"project_dir"`
	Pid         int    `json:"pid"`
	Initialized bool   `json:"initialized"`
}

func (p *relayProc) whoami(id int) who {
	p.t.Helper()
	m := p.call(id, "whoami", nil)
	if isError(m) {
		p.t.Fatalf("whoami 가 오류: %s", textOf(m))
	}
	var w who
	if err := json.Unmarshal([]byte(textOf(m)), &w); err != nil {
		p.t.Fatalf("whoami 답을 읽지 못함: %v %v", err, m)
	}
	return w
}

var reNum = func(label string) *regexp.Regexp { return regexp.MustCompile(label + `: (\d+)`) }

func (p *relayProc) status(id int) (pid, conns, inflight int, text string) {
	p.t.Helper()
	m := p.call(id, buttonName, map[string]any{"action": "status"})
	text = textOf(m)
	num := func(label string) int {
		if s := reNum(label).FindStringSubmatch(text); s != nil {
			n, _ := strconv.Atoi(s[1])
			return n
		}
		return -1
	}
	return num("pid"), num("연결 수"), num("처리 중 호출 수"), text
}

func (p *relayProc) close() { _ = p.stdin.Close() }

func (p *relayProc) alive() bool {
	select {
	case <-p.exited:
		return false
	default:
		return true
	}
}

func waitUntil(t *testing.T, what string, timeout time.Duration, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("%s 이(가) %v 안에 이루어지지 않았습니다", what, timeout)
		}
		time.Sleep(30 * time.Millisecond)
	}
}

// ── (1) 세션 값 ──────────────────────────────────────────────

func TestSessionValuesPerRelay(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(map[string]string{"CLAUDE_CODE_SESSION_ID": "sess-A", "CMUX_SURFACE_ID": "panel-A"})
	b := h.start(map[string]string{"CLAUDE_CODE_SESSION_ID": "sess-B", "CMUX_SURFACE_ID": "panel-B"})
	c := h.start(map[string]string{"CMUX_SURFACE_ID": "panel-C"}) // codex 처럼 세션 ID 가 없음
	for _, p := range []*relayProc{a, b, c} {
		p.initialize(1)
	}
	wa, wb, wc := a.whoami(2), b.whoami(2), c.whoami(2)
	if wa.SessionID != "sess-A" || wa.PanelID != "panel-A" {
		t.Fatalf("A: %+v", wa)
	}
	if wb.SessionID != "sess-B" || wb.PanelID != "panel-B" {
		t.Fatalf("B: %+v", wb)
	}
	if wc.SessionID != "" || wc.PanelID != "panel-C" {
		t.Fatalf("C: 세션 ID 가 빈 값이어야 함: %+v", wc)
	}
	if wa.Pid != wb.Pid || wb.Pid != wc.Pid {
		t.Fatalf("세 중계가 같은 공유 프로세스여야 함: %d %d %d", wa.Pid, wb.Pid, wc.Pid)
	}
	if real, _ := filepath.EvalSymlinks(h.proj); wa.ProjectDir != real {
		t.Fatalf("project_dir %q != %q", wa.ProjectDir, real)
	}
}

// ── (2) 중복 방지 ────────────────────────────────────────────

func TestTenRelaysStartOneShared(t *testing.T) {
	h := newHome(t, true, false)
	if len(h.sharedPids()) != 0 {
		t.Fatal("조건: 시작 전 공유 프로세스가 없어야 함")
	}
	var wg sync.WaitGroup
	ready := make(chan struct{})
	ps := make([]*relayProc, 10)
	for i := range ps {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-ready
			ps[i] = h.start(nil)
		}(i)
	}
	close(ready)
	wg.Wait()
	pids := map[int]bool{}
	for _, p := range ps {
		p.initialize(1)
		pids[p.whoami(2).Pid] = true
	}
	attempted, spawned := 0, 0
	for _, p := range ps {
		attempted += strings.Count(p.errText(), "연결되지 않아 켜기를 시도")
		spawned += strings.Count(p.errText(), "공유 프로세스를 켭니다")
	}
	if attempted < 2 {
		t.Fatalf("조건: 공유 프로세스가 없던 상태에서 여러 중계가 겹쳐 켜기를 시도했어야 함 (시도 %d)", attempted)
	}
	if spawned != 1 {
		t.Fatalf("켠 횟수가 1이어야 함: %d", spawned)
	}
	if len(pids) != 1 {
		t.Fatalf("whoami pid 가 모두 같아야 함: %v", pids)
	}
	if n := len(h.sharedPids()); n != 1 {
		t.Fatalf("node 공유 프로세스 수 %d", n)
	}
	t.Logf("겹쳐 시도한 중계 %d개, 켠 횟수 %d", attempted, spawned)
}

// ── (3) 강제 종료 ────────────────────────────────────────────

func TestKilledSharedRecovers(t *testing.T) {
	h := newHome(t, true, false)
	p := h.start(nil)
	p.initialize(1)
	before := p.whoami(2)
	p.callAsync(10, "sleep_async", map[string]any{"ms": 3000})
	waitUntil(t, "sleep_async 가 처리 중", 5*time.Second, func() bool {
		_, _, inflight, _ := p.status(100 + int(time.Now().UnixNano()%1000))
		return inflight >= 1
	})
	if err := syscall.Kill(before.Pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	m := p.await(10, 10*time.Second)
	if !isError(m) || textOf(m) != disconnectMsg {
		t.Fatalf("끊긴 호출의 답이 정해진 오류여야 함: %v", m)
	}
	after := p.whoami(11)
	if after.Pid == before.Pid {
		t.Fatal("새 공유 프로세스여야 함")
	}
	if !after.Initialized {
		t.Fatal("다시 연결한 뒤 initialize 를 다시 보냈어야 함")
	}
}

// ── (4) exit_now ─────────────────────────────────────────────

func TestExitNowGivesErrorAndRelaySurvives(t *testing.T) {
	h := newHome(t, true, false)
	p := h.start(nil)
	p.initialize(1)
	old := p.whoami(2).Pid
	m := p.call(3, "exit_now", nil)
	if !isError(m) {
		t.Fatalf("isError 결과여야 함: %v", m)
	}
	if !p.alive() {
		t.Fatal("중계는 살아 있어야 함")
	}
	if p.whoami(4).Pid == old {
		t.Fatal("새 공유 프로세스로 다시 켜져야 함")
	}
}

// ── (5) 2MB ──────────────────────────────────────────────────

func TestEchoTwoMegabytes(t *testing.T) {
	h := newHome(t, true, false)
	p := h.start(nil)
	p.initialize(1)
	big := strings.Repeat("가나다라마바사", 100000) + strings.Repeat("x", 1_400_000)
	if len(big) <= 2*1024*1024 {
		t.Fatal("조건: 2MB 를 넘어야 함")
	}
	m := p.call(2, "echo", map[string]any{"text": big})
	if textOf(m) != big {
		t.Fatalf("2MB 글이 그대로 돌아와야 함 (길이 %d)", len(textOf(m)))
	}
}

// ── (6) 코드 반영 ────────────────────────────────────────────

func TestCodeChangeRestarts(t *testing.T) {
	h := newHome(t, true, false)
	first := h.start(nil)
	first.initialize(1)
	pid0 := first.whoami(2).Pid

	// 대조: 아무것도 고치지 않으면 새 중계가 같은 프로세스에 붙는다
	same := h.start(nil)
	same.initialize(1)
	if same.whoami(2).Pid != pid0 {
		t.Fatal("코드를 안 고쳤는데 다시 켜짐")
	}

	step := func(name string, change func()) int {
		t.Helper()
		before := first.whoami(int(time.Now().UnixNano() % 100000))
		change()
		p := h.start(nil)
		p.initialize(1)
		w := p.whoami(2)
		if w.Pid == before.Pid {
			t.Fatalf("%s: 새 중계가 다시 켜야 함 (pid 그대로 %d)", name, w.Pid)
		}
		// 먼저 있던 중계의 다음 호출도 성공한다
		if f := first.whoami(int(time.Now().UnixNano()%100000) + 100000); f.Pid != w.Pid {
			t.Fatalf("%s: 먼저 있던 중계도 새 프로세스에 닿아야 함 %d != %d", name, f.Pid, w.Pid)
		}
		return w.Pid
	}
	step("수정 시각을 올림", func() {
		future := time.Now().Add(5 * time.Second)
		_ = os.Chtimes(h.server, future, future)
	})
	step("수정 시각을 과거로 돌림", func() {
		past := time.Date(2001, 1, 1, 0, 0, 0, 0, time.UTC)
		_ = os.Chtimes(h.server, past, past)
	})
	step(".md 자료 파일을 고침", func() {
		_ = os.WriteFile(filepath.Join(filepath.Dir(h.server), "NOTE.md"), []byte("바뀐 자료\n"), 0o644)
	})
	waitUntil(t, "옛 공유 프로세스들이 연결이 닫힌 뒤 종료", 10*time.Second, func() bool { return len(h.sharedPids()) == 1 })
}

// ── (7) 버튼 ─────────────────────────────────────────────────

func TestButton(t *testing.T) {
	h := newHome(t, true, false)
	p := h.start(nil)
	p.initialize(1)
	p.send(map[string]any{"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
	list := p.await(2, 10*time.Second)
	tools := list["result"].(map[string]any)["tools"].([]any)
	if last := tools[len(tools)-1].(map[string]any)["name"]; last != buttonName {
		t.Fatalf("마지막 도구가 %s 여야 함: %v", buttonName, last)
	}
	pid := p.whoami(3).Pid
	sp, conns, _, text := p.status(4)
	if sp != pid || conns != 1 {
		t.Fatalf("status 가 pid·연결 수를 돌려줘야 함: %s", text)
	}

	m := p.call(5, buttonName, map[string]any{"action": "stop"})
	if isError(m) || !strings.Contains(textOf(m), "다음 도구 호출 때 다시 켜집니다") {
		t.Fatalf("stop 답: %v", m)
	}
	waitUntil(t, "stop 뒤 공유 프로세스가 없어짐", 10*time.Second, func() bool { return !pidAlive(pid) })
	pid2 := p.whoami(6).Pid
	if pid2 == pid {
		t.Fatal("다음 호출에서 다시 켜져야 함")
	}

	m = p.call(7, buttonName, map[string]any{"action": "restart"})
	if isError(m) {
		t.Fatalf("restart 오류: %s", textOf(m))
	}
	pid3 := p.whoami(8).Pid
	if pid3 == pid2 {
		t.Fatal("restart 뒤 pid 가 바뀌어야 함")
	}
	waitUntil(t, "restart 뒤 옛 프로세스 종료", 10*time.Second, func() bool { return !pidAlive(pid2) })
	if m := p.call(9, buttonName, map[string]any{"action": "nope"}); !isError(m) {
		t.Fatal("모르는 action 은 오류여야 함")
	}
}

// ── (8) 세션 종료 ────────────────────────────────────────────

func TestSessionEndKeepsShared(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil)
	b := h.start(nil)
	a.initialize(1)
	b.initialize(1)
	pid := a.whoami(2).Pid
	b.whoami(2)
	_, before, _, _ := a.status(3)
	if before != 2 {
		t.Fatalf("조건: 연결 수 2 여야 함: %d", before)
	}
	b.close()
	select {
	case <-b.exited:
	case <-time.After(5 * time.Second):
		t.Fatal("표준 입력을 닫으면 중계가 끝나야 함")
	}
	if code := b.cmd.ProcessState.ExitCode(); code != 0 {
		t.Fatalf("종료 코드 %d", code)
	}
	if !pidAlive(pid) {
		t.Fatal("공유 프로세스는 남아야 함")
	}
	waitUntil(t, "연결 수가 1 줄어듦", 5*time.Second, func() bool {
		_, n, _, _ := a.status(int(time.Now().UnixNano() % 100000))
		return n == before-1
	})
}

// ── (9) 켤 수 없음 ───────────────────────────────────────────

func TestCannotStart(t *testing.T) {
	h := newHome(t, true, false)
	p := h.startCmd(exec.Command(filepath.Join(h.dir, "bin", "mcp-relay"), filepath.Join(h.dir, "없는", "server.mjs")), nil)
	p.send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	m := p.await(1, 10*time.Second)
	e, _ := m["error"].(map[string]any)
	if e == nil || e["code"].(float64) != -32000 || !strings.Contains(e["message"].(string), "서버 파일") {
		t.Fatalf("initialize 가 이유를 적은 오류여야 함: %v", m)
	}
	for id := 2; id <= 3; id++ {
		m = p.call(id, "whoami", nil)
		if !isError(m) || !strings.Contains(textOf(m), "서버 파일") {
			t.Fatalf("tools/call 이 isError 여야 함: %v", m)
		}
	}
	if !p.alive() {
		t.Fatal("중계는 멈추지 않아야 함")
	}
}

// ── (10) 응답 없음 ───────────────────────────────────────────

func TestHungSharedIsReplaced(t *testing.T) {
	h := newHome(t, true, false)
	p := h.start(map[string]string{"MCP_RELAY_PONG_TIMEOUT_MS": "1500", "MCP_RELAY_PING_AFTER_MS": "500"})
	p.initialize(1)
	pid := p.whoami(2).Pid

	// 대조: 멈추지 않는 3초 대기는 ping 에 pong 이 오므로 종료시키지 않는다(ping 시작 0.5초 + 한도 1.5초 < 3초)
	if m := p.call(3, "sleep_async", map[string]any{"ms": 3000}); isError(m) {
		t.Fatalf("sleep_async 가 정상 답이어야 함: %s", textOf(m))
	}
	if !pidAlive(pid) || strings.Contains(p.errText(), "pong 을 보내지 않아") {
		t.Fatal("pong 이 오는 동안에는 종료시키면 안 됨")
	}

	p.callAsync(4, "block_sync", map[string]any{"ms": 60000})
	m := p.await(4, 20*time.Second)
	if !isError(m) || textOf(m) != disconnectMsg {
		t.Fatalf("멈춘 호출은 정해진 오류여야 함: %v", m)
	}
	waitUntil(t, "멈춘 공유 프로세스 종료", 10*time.Second, func() bool { return !pidAlive(pid) })
	if w := p.whoami(5); w.Pid == pid {
		t.Fatal("다음 호출이 새 프로세스에서 성공해야 함")
	}
}

// ── (11) 권한과 경로 ─────────────────────────────────────────

func TestPermissionsAndPathLength(t *testing.T) {
	h := newHome(t, true, false)
	long := h.proj
	for len(long) < 230 {
		long = filepath.Join(long, strings.Repeat("긴폴더이름", 4))
	}
	_ = os.MkdirAll(long, 0o755)
	p := h.start(map[string]string{"CLAUDE_PROJECT_DIR": long})
	p.initialize(1)
	w := p.whoami(2)
	if real, _ := filepath.EvalSymlinks(long); w.ProjectDir != real || len(real) < 200 {
		t.Fatalf("조건: 200자 넘는 프로젝트 경로여야 함 (%d)", len(real))
	}
	matches, _ := filepath.Glob(filepath.Join(h.rt, "*.sock"))
	if len(matches) != 1 {
		t.Fatalf("소켓 1개여야 함: %v", matches)
	}
	if len(matches[0]) > maxSocketPathBytes {
		t.Fatalf("소켓 경로 %d바이트", len(matches[0]))
	}
	if fi, _ := os.Stat(h.rt); fi.Mode().Perm() != 0o700 {
		t.Fatalf("실행 중 폴더 권한 %v", fi.Mode().Perm())
	}
	if fi, _ := os.Stat(matches[0]); fi.Mode().Perm() != 0o600 {
		t.Fatalf("소켓 권한 %v", fi.Mode().Perm())
	}

	// 실행 중 폴더가 길어 소켓 경로가 한도를 넘으면 잘린 경로로 연결하지 않고 이유를 답한다
	deep := filepath.Join(h.dir, strings.Repeat("r", 90))
	q := h.start(map[string]string{"MCP_SHARED_DIR": deep})
	q.send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	m := q.await(1, 10*time.Second)
	if e, _ := m["error"].(map[string]any); e == nil || !strings.Contains(e["message"].(string), "한도") {
		t.Fatalf("소켓 경로 한도 초과는 오류여야 함: %v", m)
	}
}

// ── (12) 환경 ────────────────────────────────────────────────

func TestSharedEnvDropsSessionVars(t *testing.T) {
	h := newHome(t, true, false)
	p := h.start(map[string]string{
		"CLAUDE_CODE_SESSION_ID": "sess-E", "CMUX_SURFACE_ID": "panel-E",
		"CLAUDE_CODE_MESSAGING_TOKEN": "secret-token", "CODEX_THING": "x", "CLAUDECODE": "1",
	})
	p.initialize(1)
	if w := p.whoami(2); w.SessionID != "sess-E" {
		t.Fatal("조건: 중계는 세션 값을 갖고 있어야 함")
	}
	var names []string
	_ = json.Unmarshal([]byte(textOf(p.call(3, "env_names", nil))), &names)
	if len(names) == 0 {
		t.Fatal("환경변수 이름 목록이 비었음")
	}
	for _, n := range names {
		if strings.HasPrefix(n, "CLAUDE_CODE_") || strings.HasPrefix(n, "CMUX_") || strings.HasPrefix(n, "CODEX_") ||
			n == "CLAUDECODE" || strings.HasPrefix(n, "MCP_SHARED") || strings.HasPrefix(n, "MCP_RELAY_") {
			t.Fatalf("공유 프로세스 환경에 남으면 안 되는 변수: %s", n)
		}
	}
}

// ── (13) run.sh ──────────────────────────────────────────────

func TestRunShBuildsOnceAndFallsBack(t *testing.T) {
	h := newHome(t, false, true)
	if _, err := os.Stat(filepath.Join(h.dir, "bin", "mcp-relay")); err == nil {
		t.Fatal("조건: 실행 파일이 없어야 함")
	}
	var wg sync.WaitGroup
	ready := make(chan struct{})
	ps := make([]*relayProc, 5)
	for i := range ps {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-ready
			ps[i] = h.startCmd(exec.Command("sh", filepath.Join(h.dir, "run.sh"), h.server), map[string]string{"GOWORK": "off"})
		}(i)
	}
	close(ready)
	wg.Wait()
	pids := map[int]bool{}
	for _, p := range ps {
		p.initialize(1)
		pids[p.whoami(2).Pid] = true
	}
	builds := 0
	for _, p := range ps {
		builds += strings.Count(p.errText(), "중계를 빌드합니다")
	}
	if builds != 1 || len(pids) != 1 {
		t.Fatalf("빌드 %d번, 공유 프로세스 %d개 (각각 1이어야 함)", builds, len(pids))
	}
	// 셸 프로세스가 남지 않는다: 실행 중인 것은 실행 파일 자신이다
	for _, p := range ps {
		out, _ := exec.Command("ps", "-o", "command=", "-p", strconv.Itoa(p.cmd.Process.Pid)).Output()
		if !strings.Contains(string(out), filepath.Join("bin", "mcp-relay")) {
			t.Fatalf("exec 로 실행 파일로 바뀌어야 함: %q", out)
		}
	}

	// go 가 없으면 node 로 직접(지금 방식) 실행한다
	h2 := newHome(t, false, true)
	nodePath, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node 없음")
	}
	nodeOnly := filepath.Join(h2.dir, "nodeonly")
	_ = os.MkdirAll(nodeOnly, 0o755)
	_ = os.Symlink(nodePath, filepath.Join(nodeOnly, "node"))
	q := h2.startCmd(exec.Command("/bin/sh", filepath.Join(h2.dir, "run.sh"), h2.server),
		map[string]string{"PATH": nodeOnly + ":/usr/bin:/bin"})
	q.initialize(1)
	if m := q.call(2, "echo", map[string]any{"text": "직접 실행"}); textOf(m) != "직접 실행" {
		t.Fatalf("node 직접 실행에서 도구 호출이 성공해야 함: %v", m)
	}
	if !strings.Contains(q.errText(), "go 명령이 없어") {
		t.Fatalf("이유를 한 줄로 적어야 함: %s", q.errText())
	}
	if m, _ := filepath.Glob(filepath.Join(h2.rt, "*.sock")); len(m) != 0 {
		t.Fatal("직접 실행이면 공유 프로세스가 없어야 함")
	}
}

// ── (14) 교체 중 경쟁 ────────────────────────────────────────

func TestReplacementRace(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil)
	a.initialize(1)
	old := a.whoami(2).Pid
	a.callAsync(10, "sleep_async", map[string]any{"ms": 3000})
	waitUntil(t, "A 의 호출이 처리 중", 5*time.Second, func() bool {
		_, _, n, _ := a.status(200 + int(time.Now().UnixNano()%1000))
		return n >= 1
	})
	_ = os.WriteFile(filepath.Join(filepath.Dir(h.server), "CHANGE.md"), []byte("x"), 0o644)
	b := h.start(nil)
	b.initialize(1)
	neu := b.whoami(2).Pid
	if neu == old {
		t.Fatal("B 는 새 프로세스에 연결되어야 함")
	}
	if m := a.await(10, 10*time.Second); isError(m) {
		t.Fatalf("A 의 호출은 정상 답이어야 함: %s", textOf(m))
	}
	waitUntil(t, "옛 프로세스 종료", 10*time.Second, func() bool { return !pidAlive(old) })
	c := h.start(nil)
	c.initialize(1)
	if c.whoami(2).Pid != neu {
		t.Fatal("C 도 새 프로세스에 연결되어야 함(소켓 파일이 지워지지 않았어야 함)")
	}
	if n := len(h.sharedPids()); n != 1 {
		t.Fatalf("끝에 node 공유 프로세스 1개여야 함: %d", n)
	}
}

// ── (15) 살아 있는 소켓을 지우지 않음 ────────────────────────

func TestDecideOnDialFailure(t *testing.T) {
	enoent := &net.OpError{Op: "dial", Err: os.NewSyscallError("connect", syscall.ENOENT)}
	refused := &net.OpError{Op: "dial", Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
	// 입력은 「상태 파일의 pid 가 이 서버의 공유 프로세스로 확인되었는가」다(pid 가 살아 있는지가 아니다).
	cases := []struct {
		name     string
		err      error
		verified bool
		want     dialAction
	}{
		{"파일 없음", enoent, false, actStart},
		{"파일 없음 + 확인된 주인", enoent, true, actStart},
		{"거부 + 확인된 주인", refused, true, actWaitRetry},
		{"거부 + 확인 안 됨(죽음·상태 파일 없음·명령줄 다름)", refused, false, actRemoveAndStart},
	}
	for _, c := range cases {
		if got := decideOnDialFailure(c.err, c.verified); got != c.want {
			t.Errorf("%s: %v != %v", c.name, got, c.want)
		}
	}
}

// verifyShared: 살아 있는 무관한 프로세스, 죽은 pid, 0 은 확인되지 않고, 이 서버의 공유 프로세스만 확인된다.
// (확인된 주인이 연결을 거부하는 경우의 통합 시험은 relay_fix_test.go 의 TestVerifiedOwnerRefusingIsReplacedAfterWait)
func TestVerifySharedUsesCommandLine(t *testing.T) {
	h := newHome(t, true, false)
	p := h.start(nil)
	p.initialize(1)
	pid := p.whoami(2).Pid
	r := &relay{cfg: &config{serverPath: h.server}}
	if _, err := r.verifyShared(pid); err != nil {
		t.Fatalf("이 서버의 공유 프로세스는 확인되어야 함: %v", err)
	}
	other := unrelatedProcess(t)
	if _, err := r.verifyShared(other); err == nil {
		t.Fatal("살아 있는 무관한 프로세스는 확인되면 안 됨")
	}
	if _, err := r.verifyShared(0); err == nil {
		t.Fatal("pid 0 은 확인되면 안 됨")
	}
	dead := exec.Command("true")
	_ = dead.Run()
	if _, err := r.verifyShared(dead.Process.Pid); err == nil {
		t.Fatal("끝난 프로세스는 확인되면 안 됨")
	}
	if !pidAlive(other) {
		t.Fatal("확인만으로 무관한 프로세스가 영향을 받으면 안 됨")
	}
}

// ── (16) 처음 켜는 시간 ──────────────────────────────────────

func TestStartupTiming(t *testing.T) {
	measure := func(withBin bool) time.Duration {
		h := newHome(t, withBin, true)
		if withBin {
			// run.sh 가 낡았다고 보지 않게 실행 파일을 소스보다 새것으로
			future := time.Now().Add(time.Minute)
			_ = os.Chtimes(filepath.Join(h.dir, "bin", "mcp-relay"), future, future)
		}
		t0 := time.Now()
		p := h.startCmd(exec.Command("sh", filepath.Join(h.dir, "run.sh"), h.server), map[string]string{"GOWORK": "off"})
		p.initialize(1)
		d := time.Since(t0)
		built := strings.Contains(p.errText(), "중계를 빌드합니다")
		if built == withBin {
			t.Fatalf("조건: 실행 파일 있음=%v 인데 빌드 여부=%v", withBin, built)
		}
		return d
	}
	for _, withBin := range []bool{true, false} {
		var ds []string
		for i := 0; i < 3; i++ {
			ds = append(ds, measure(withBin).Round(time.Millisecond).String())
		}
		t.Logf("처음 켜는 시간 (실행 파일 있음=%v): %s", withBin, strings.Join(ds, ", "))
	}
}

// ── (17) 교체 중에도 다른 세션의 호출을 잃지 않음 (bye) ──────

func TestByeLosesNoCalls(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil)
	b := h.start(nil)
	a.initialize(1)
	b.initialize(1)
	old := a.whoami(2).Pid
	b.whoami(2)
	a.callAsync(10, "sleep_async", map[string]any{"ms": 3000})

	var errs, n int
	pidsSeen := map[int]int{}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 500; i++ {
			// 500번이 교체 시점(약 0.2~1초)을 넘어 이어지도록 호출 사이를 조금 띄운다.
			// 띄우지 않으면 C 가 켜기 전에 500번이 끝나 경쟁이 만들어지지 않는다(첫 실행에서 확인).
			time.Sleep(3 * time.Millisecond)
			id := 1000 + i
			if i%25 == 0 {
				m := b.call(id, "whoami", nil)
				if isError(m) {
					errs++
					continue
				}
				var w who
				_ = json.Unmarshal([]byte(textOf(m)), &w)
				pidsSeen[w.Pid]++
				continue
			}
			m := b.call(id, "echo", map[string]any{"text": fmt.Sprintf("b-%d", i)})
			n++
			if isError(m) || textOf(m) != fmt.Sprintf("b-%d", i) {
				errs++
			}
		}
	}()
	// B 가 한창 보내는 중에 코드를 고치고 C 를 시작한다
	time.Sleep(150 * time.Millisecond)
	_ = os.WriteFile(filepath.Join(filepath.Dir(h.server), "CHANGE.md"), []byte("x"), 0o644)
	c := h.start(nil)
	c.initialize(1)
	neu := c.whoami(2).Pid
	<-done
	if neu == old {
		t.Fatal("조건: C 가 새 프로세스를 켰어야 함")
	}
	if pidsSeen[old] == 0 {
		t.Fatalf("조건: B 가 교체 전에 옛 프로세스에서 처리되고 있었어야 함: %v", pidsSeen)
	}
	if errs != 0 {
		t.Fatalf("B 의 호출 가운데 오류 %d건 (echo %d번)", errs, n)
	}
	if pidsSeen[neu] == 0 {
		t.Fatalf("B 의 호출이 어느 시점부터 새 pid 에서 처리되어야 함: %v", pidsSeen)
	}
	if m := a.await(10, 10*time.Second); isError(m) {
		t.Fatalf("A 의 sleep_async 는 정상 답이어야 함: %s", textOf(m))
	}
	waitUntil(t, "옛 프로세스가 연결이 모두 닫힌 뒤 종료", 10*time.Second, func() bool { return !pidAlive(old) })
	if k := len(h.sharedPids()); k != 1 {
		t.Fatalf("끝에 node 공유 프로세스 1개여야 함: %d", k)
	}
	t.Logf("B: echo %d번, whoami pid 분포 %v", n, pidsSeen)
}

// (17b) 오래 걸리는 호출 없이, B 가 여러 갈래로 동시에 보내는 중에 교체한다. (17)에서는 A 의 3초 호출이
// 처리 중 수를 0 위로 붙잡아 「처리 중이 0이면 종료」 결함이 드러나지 않았다(변이 시험에서 확인). 여기서는
// 옛 프로세스가 끝나는 순간과 B 의 요청이 오가는 순간이 겹친다.
func TestByeLosesNoCallsWithoutLongCall(t *testing.T) {
	h := newHome(t, true, false)
	b := h.start(nil)
	b.initialize(1)
	old := b.whoami(2).Pid
	var mu sync.Mutex
	errs, total := 0, 0
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func(g int) {
			defer wg.Done()
			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}
				id := 100000*(g+1) + i
				m := b.call(id, "echo", map[string]any{"text": strconv.Itoa(id)})
				mu.Lock()
				total++
				if isError(m) || textOf(m) != strconv.Itoa(id) {
					errs++
				}
				mu.Unlock()
			}
		}(g)
	}
	for round := 0; round < 5; round++ {
		time.Sleep(100 * time.Millisecond)
		_ = os.WriteFile(filepath.Join(filepath.Dir(h.server), "CHANGE.md"), []byte(strconv.Itoa(round)), 0o644)
		c := h.start(nil)
		c.initialize(1)
		c.whoami(2)
		c.close()
	}
	time.Sleep(200 * time.Millisecond)
	close(stop)
	wg.Wait()
	if b.whoami(3).Pid == old {
		t.Fatal("조건: 교체가 실제로 일어났어야 함")
	}
	if total < 200 {
		t.Fatalf("조건: 교체 동안 호출이 충분히 오갔어야 함: %d", total)
	}
	if errs != 0 {
		t.Fatalf("B 의 호출 %d번 가운데 오류 %d건", total, errs)
	}
	t.Logf("B: 4갈래 동시 echo %d번, 교체 5번, 오류 0건", total)
}

// ── (18) 스스로 끄는 시점 앞뒤의 시작 ────────────────────────

func TestStartAroundIdleExit(t *testing.T) {
	h := newHome(t, true, false)
	env := map[string]string{"MCP_SHARED_IDLE_MS": "150"}
	pids := map[int]bool{}
	for i := 0; i < 30; i++ {
		p := h.start(env)
		p.initialize(1)
		m := p.call(2, "whoami", nil)
		if isError(m) {
			t.Fatalf("%d번째 중계의 첫 호출이 실패: %s\n%s", i, textOf(m), p.errText())
		}
		var w who
		_ = json.Unmarshal([]byte(textOf(m)), &w)
		pids[w.Pid] = true
		p.close()
		<-p.exited
		time.Sleep(time.Duration(100+(i%6)*20) * time.Millisecond) // 150ms 앞뒤를 고루 지난다
	}
	if len(pids) < 2 {
		t.Fatalf("조건: 스스로 끄기가 실제로 일어나 여러 번 다시 켜졌어야 함: %d", len(pids))
	}
	t.Logf("30번 시작 동안 켜진 공유 프로세스 %d개", len(pids))
}
