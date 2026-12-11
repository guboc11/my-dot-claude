// 이 파일: 공유 프로세스와의 연결 하나(sconn), 인사, 잠금, 켜기, 응답이 없는 공유 프로세스를 끝내고
// 다시 켜기 (맥락 1번 5-4, 5-5, 5-6, 5-7. 개정 2 반영).
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type pendingReq struct {
	method string
	since  time.Time
}

// sconn: 공유 프로세스와 맺은 연결 하나. 요청과 그 답은 연결에 묶인다. 연결이 바뀌는 동안에도
// 옛 연결에 보낸 요청의 답은 옛 연결로 돌아오므로, 처리 중 요청 기록도 연결마다 따로 둔다.
type sconn struct {
	c     net.Conn
	br    *bufio.Reader
	wmu   sync.Mutex
	pid   int // 인사 답의 pid
	stamp string

	// mu 하나가 아래 상태를 모두 지킨다. 「물러나는 중·닫힘」의 판단과 「답을 기다리는 요청」의 기록·교체가
	// 같은 잠금 안에서 일어나야, 적혔지만 아무도 답하지 않는 요청이 생기지 않는다(5-6절, 11절 1번).
	mu        sync.Mutex
	pending   map[string]pendingReq
	drop      map[string]bool // 세션에 넘기지 않을 답(다시 보낸 initialize)
	draining  bool            // 물러나는 연결: 새 요청은 보내지 않고, 남은 답만 받은 뒤 닫는다
	closed    bool
	pingSince time.Time // 답 없는 ping 을 처음 보낸 시각
	lastPing  time.Time
	killing   bool
	ctrlSkip  int // 시간이 지나 버린 제어 줄의 답 수. 늦게 오면 그만큼 버린다(6절)

	ctrlMu sync.Mutex                      // 제어 줄(status, stop)을 연결마다 한 번에 하나씩
	ctrl   chan map[string]json.RawMessage // status-ok, stop-ok
	done   chan struct{}                   // 읽기가 끝나면 닫힘
}

func (s *sconn) write(line []byte) error {
	s.wmu.Lock()
	defer s.wmu.Unlock()
	buf := make([]byte, 0, len(line)+1)
	buf = append(buf, line...)
	buf = append(buf, '\n')
	_, err := s.c.Write(buf)
	return err
}

// track: 이 연결이 물러나는 중이거나 닫혔으면 적지 않고 false. 아니면 답을 기다리는 요청으로 적는다.
// 판단과 기록이 한 잠금 안이므로, 적힌 요청은 반드시 답(정상 답 또는 끊김 처리의 답)을 받는다.
func (s *sconn) track(key, method string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.draining || s.closed {
		return false
	}
	s.pending[key] = pendingReq{method: method, since: time.Now()}
	return true
}

func (s *sconn) usable() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.draining && !s.closed
}

func newSconn(c net.Conn) *sconn {
	return &sconn{
		c: c, br: bufio.NewReaderSize(c, 64*1024),
		pending: map[string]pendingReq{}, drop: map[string]bool{},
		ctrl: make(chan map[string]json.RawMessage, 4), done: make(chan struct{}),
	}
}

func pidAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	return syscall.Kill(pid, 0) == nil
}

// peerPID: 유닉스 소켓의 상대(듣는 프로세스)의 pid 를 OS 에 묻는다(macOS LOCAL_PEERPID).
// 듣는 쪽이 멈춰 인사에 답하지 못해도 나온다(매니저 2026-12-09 실측). 모르면 0.
func peerPID(c net.Conn) int {
	uc, ok := c.(*net.UnixConn)
	if !ok {
		return 0
	}
	raw, err := uc.SyscallConn()
	if err != nil {
		return 0
	}
	const solLocal, localPeerPID = 0, 0x002
	pid := 0
	_ = raw.Control(func(fd uintptr) {
		if v, err := syscall.GetsockoptInt(int(fd), solLocal, localPeerPID); err == nil {
			pid = v
		}
	})
	return pid
}

// flock 잠금. 잡은 프로세스가 죽으면 OS 가 풀어 주므로 낡은 잠금이 남지 않는다.
func lockFile(path string) (func(), error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		f.Close()
		return nil, err
	}
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		f.Close()
	}, nil
}

type stateFile struct {
	Pid       int    `json:"pid"`
	Socket    string `json:"socket"`
	CodeStamp string `json:"code_stamp"`
}

func readState(path string) (stateFile, bool) {
	var st stateFile
	b, err := os.ReadFile(path)
	if err != nil {
		return st, false
	}
	if json.Unmarshal(b, &st) != nil {
		return st, false
	}
	return st, true
}

// ── 종료 대상 확인과 신호 (5-6절 「종료 대상 pid」) ─────────────

// verifiedPID: 「이 서버의 공유 프로세스로 살아 있다」고 확인된 pid. verifyShared 로만 만든다.
// 신호를 보내는 terminate 는 이 꼴만 받으므로, 확인되지 않은 pid 에는 신호가 갈 길이 없다.
type verifiedPID struct{ pid int }

// verifyShared: pid 가 살아 있고, 그 명령줄이 「<server.mjs 의 실제 경로> --shared」로 끝나야 한다.
// pid 번호만 보면, 공유 프로세스가 정리 없이 죽은 뒤 그 번호를 받은 무관한 프로세스를 주인으로 잘못 본다.
// 드물게 지나는 길이라 외부 명령(ps) 한 번을 쓴다.
func (r *relay) verifyShared(pid int) (verifiedPID, error) {
	if pid <= 0 {
		return verifiedPID{}, errors.New("확인할 pid 가 없음")
	}
	if !pidAlive(pid) {
		return verifiedPID{}, errors.New("그 pid 의 프로세스가 없음")
	}
	out, err := exec.Command("ps", "-ww", "-o", "command=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return verifiedPID{}, fmt.Errorf("명령줄을 읽지 못함: %v", err)
	}
	if !strings.HasSuffix(strings.TrimSpace(string(out)), r.cfg.serverPath+" --shared") {
		return verifiedPID{}, errors.New("명령줄이 이 서버의 공유 프로세스가 아님")
	}
	return verifiedPID{pid}, nil
}

// terminate: 신호를 보내는 유일한 곳. SIGTERM 을 보내고 5초 뒤에도 남아 있으면 SIGKILL.
// sendSignal: 다른 프로세스에 신호를 보내는 유일한 호출. 시험에서는 기록만 하는 함수로 바꿔 끼운다.
var sendSignal = syscall.Kill

// signalRefusal: 어떤 신호도 보내면 안 되는 pid 면 그 이유를, 아니면 빈 글을 돌려준다.
// verifiedPID 의 빈 값은 pid 0 이고 kill(0, 신호)는 중계가 속한 프로세스 묶음 전체(세션 자신이 들어 있을 수 있음)에
// 신호를 보낸다. 지금은 확인을 거친 뒤에만 terminate 를 부르지만, 뒤에 확인을 빠뜨린 호출이 생겨도 세션이 통째로
// 끝나지 않게 함수 안에서 막는다(23번 재판정의 권고).
func signalRefusal(pid int) string {
	switch {
	case pid <= 1:
		return "pid 가 1 이하입니다(0 은 프로세스 묶음 전체, 1 은 launchd, 음수는 묶음)"
	case pid == os.Getpid():
		return "중계 자신의 pid 입니다"
	case pid == os.Getppid():
		return "중계를 실행한 부모 프로세스의 pid 입니다"
	}
	return ""
}

func terminate(v verifiedPID) {
	if why := signalRefusal(v.pid); why != "" {
		fmt.Fprintf(os.Stderr, "[mcp-relay] 신호를 보내지 않습니다: pid %d — %s\n", v.pid, why)
		return
	}
	_ = sendSignal(v.pid, syscall.SIGTERM)
	deadline := time.Now().Add(5 * time.Second)
	for pidAlive(v.pid) && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	if pidAlive(v.pid) {
		_ = sendSignal(v.pid, syscall.SIGKILL)
		end := time.Now().Add(2 * time.Second)
		for pidAlive(v.pid) && time.Now().Before(end) {
			time.Sleep(20 * time.Millisecond)
		}
	}
}

// ── 인사 ─────────────────────────────────────────────────────

// helloError: 연결은 됐지만 인사 답을 받기 전에 「닫힌」 경우. 그 연결로는 아직 아무 요청도 보내지 않았으므로
// 연결 실패와 같이 다루고 처음부터 다시 시도한다(5-7절, 최대 3번).
type helloError struct{ err error }

func (e *helloError) Error() string { return "인사 답을 받지 못했습니다: " + e.err.Error() }
func (e *helloError) Unwrap() error { return e.err }

// helloTimeout: 연결은 열려 있는데 인사 답이 제한 시간 안에 없음(5-6절 2번). 닫힌 경우와 다르다.
// 상대 pid 는 OS 에 물어 얻은 값이다(종료 대상 후보. 확인은 verifyShared 가 한다).
type helloTimeout struct {
	peer int
	wait time.Duration
}

func (e *helloTimeout) Error() string {
	return fmt.Sprintf("공유 프로세스(pid %d)가 %v 안에 인사에 답하지 않았습니다", e.peer, e.wait)
}

// dialHello: 연결하고 인사를 주고받는다. 성공하면 읽기를 시작하지 않은 연결을 돌려준다.
func (r *relay) dialHello(wait time.Duration) (*sconn, error) {
	c, err := net.DialTimeout("unix", r.cfg.socketPath, 2*time.Second)
	if err != nil {
		return nil, err
	}
	cwd, _ := os.Getwd()
	hello, _ := json.Marshal(map[string]any{
		"relay":       "hello",
		"v":           1,
		"session_id":  os.Getenv("CLAUDE_CODE_SESSION_ID"),
		"panel_id":    os.Getenv("CMUX_SURFACE_ID"),
		"project_dir": r.cfg.projectDir,
		"cwd":         cwd,
		"code_stamp":  r.stamp,
	})
	s := newSconn(c)
	_ = c.SetDeadline(time.Now().Add(wait))
	if err := s.write(hello); err != nil {
		return nil, r.helloFailed(c, err, wait)
	}
	line, err := s.br.ReadBytes('\n')
	if err != nil {
		return nil, r.helloFailed(c, err, wait)
	}
	_ = c.SetDeadline(time.Time{})
	var ok struct {
		Relay     string          `json:"relay"`
		Pid       int             `json:"pid"`
		CodeStamp json.RawMessage `json:"code_stamp"`
	}
	if json.Unmarshal(line, &ok) != nil || ok.Relay != "hello-ok" {
		c.Close()
		return nil, &helloError{errors.New("인사 답의 꼴이 맞지 않습니다")}
	}
	s.pid = ok.Pid
	var st string
	if json.Unmarshal(ok.CodeStamp, &st) != nil {
		st = string(bytes.TrimSpace(ok.CodeStamp)) // 문자열이 아니면 다른 값으로 보고 다시 켜게 둔다
	}
	s.stamp = st
	return s, nil
}

func (r *relay) helloFailed(c net.Conn, err error, wait time.Duration) error {
	defer c.Close()
	var ne net.Error
	if errors.As(err, &ne) && ne.Timeout() {
		return &helloTimeout{peer: peerPID(c), wait: wait}
	}
	return &helloError{err}
}

// ── 연결 실패 뒤 할 일 (5-5절 3번) ─────────────────────────────

type dialAction int

const (
	actStart          dialAction = iota // 소켓 파일이 없다: 지울 것 없이 켠다
	actRemoveAndStart                   // 파일은 있는데 주인이 없다(죽음·상태 파일 없음·명령줄 다름): 낡은 파일을 지우고 켠다
	actWaitRetry                        // 확인된 주인이 살아 있다: 지우지 않고 기다렸다 다시 연결한다
)

// decideOnDialFailure: 살아 있는 공유 프로세스의 소켓 파일을 지우면 그 프로세스에 새 연결이 닿지 않고
// 프로세스가 둘이 된다. 그래서 「이 서버의 공유 프로세스로 확인된」 주인이 있으면 지우지 않는다.
func decideOnDialFailure(dialErr error, ownerVerified bool) dialAction {
	if errors.Is(dialErr, syscall.ENOENT) {
		return actStart
	}
	if ownerVerified {
		return actWaitRetry
	}
	return actRemoveAndStart
}

// ── 켜기 ─────────────────────────────────────────────────────

// sharedEnv: 공유 프로세스에 넘기는 환경. 세션마다 다른 값은 지운다 — 첫 세션의 값이 남아 다른
// 세션의 호출에 쓰이거나, 세션 전용 토큰(CLAUDE_CODE_MESSAGING_TOKEN)이 오래 사는 프로세스에
// 남지 않게 하려는 것이다. 그 밖의 값(PATH, HOME, 도구별 설정)은 그대로 넘긴다.
func sharedEnv(cfg *config, stamp string) []string {
	var env []string
	for _, kv := range os.Environ() {
		name, _, _ := strings.Cut(kv, "=")
		switch {
		case strings.HasPrefix(name, "CLAUDE_CODE_"), strings.HasPrefix(name, "CMUX_"), strings.HasPrefix(name, "CODEX_"),
			name == "CLAUDE_PID", name == "CLAUDECODE", name == "CLAUDE_PROJECT_DIR",
			strings.HasPrefix(name, "MCP_RELAY_"),
			name == "MCP_SHARED", name == "MCP_SHARED_SOCKET", name == "MCP_SHARED_STATE",
			name == "MCP_SHARED_CODE_STAMP", name == "MCP_SHARED_DIR":
			continue
		}
		env = append(env, kv)
	}
	return append(env,
		"CLAUDE_PROJECT_DIR="+cfg.projectDir,
		"MCP_SHARED=1",
		"MCP_SHARED_SOCKET="+cfg.socketPath,
		"MCP_SHARED_STATE="+cfg.statePath,
		"MCP_SHARED_CODE_STAMP="+stamp,
	)
}

// spawnShared: 공유 프로세스를 세션과 분리해 실행한다(server-mcp 의 spawnDetached 와 같은 꼴:
// 새 세션, 표준 입력 없음, 출력은 로그 파일에 이어 쓰기). 세션이 끝나도 공유 프로세스는 남는다.
func (r *relay) spawnShared(stamp string) (*exec.Cmd, chan struct{}, error) {
	if _, err := os.Stat(r.cfg.serverPath); err != nil {
		return nil, nil, fmt.Errorf("서버 파일이 없습니다: %s", r.cfg.serverPath)
	}
	node, err := exec.LookPath("node")
	if err != nil {
		return nil, nil, errors.New("node 명령을 찾을 수 없습니다")
	}
	logf, err := os.OpenFile(r.cfg.logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil, nil, fmt.Errorf("로그 파일을 열 수 없습니다: %v", err)
	}
	defer logf.Close()
	fmt.Fprintf(logf, "\n===== %s 켬: %s --shared (요청한 중계 pid=%d) =====\n",
		time.Now().Format(time.RFC3339), r.cfg.serverPath, os.Getpid())
	cmd := exec.Command(node, r.cfg.serverPath, "--shared")
	cmd.Dir = r.cfg.projectDir
	cmd.Env = sharedEnv(r.cfg, stamp)
	cmd.Stdout = logf
	cmd.Stderr = logf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		return nil, nil, fmt.Errorf("공유 프로세스를 실행하지 못했습니다: %v", err)
	}
	exited := make(chan struct{})
	// 이 중계가 살아 있는 동안 자식이 끝나면 거둬 준다(좀비가 남으면 pid 가 살아 있는 것처럼 보인다).
	go func() { _ = cmd.Wait(); close(exited) }()
	r.logf("공유 프로세스를 켭니다 (pid %d, 로그 %s)", cmd.Process.Pid, r.cfg.logPath)
	return cmd, exited, nil
}

// startUnderLock: 잠금을 쥔 채 켜고, 소켓이 연결을 받을 때까지 최대 15초 기다린다.
func (r *relay) startUnderLock() (*sconn, error) {
	cmd, exited, err := r.spawnShared(r.stamp)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		if s, err := r.dialHello(r.cfg.controlTimeout); err == nil {
			r.startReader(s)
			return s, nil
		}
		select {
		case <-exited:
			if s, err := r.dialHello(r.cfg.controlTimeout); err == nil { // 다른 쪽이 먼저 켰고 이쪽은 3으로 끝난 경우
				r.startReader(s)
				return s, nil
			}
			return nil, fmt.Errorf("공유 프로세스가 시작 직후 종료했습니다(종료 코드 %d). 로그: %s",
				cmd.ProcessState.ExitCode(), r.cfg.logPath)
		case <-time.After(50 * time.Millisecond):
		}
	}
	return nil, fmt.Errorf("공유 프로세스가 15초 안에 소켓을 열지 않았습니다. 로그: %s", r.cfg.logPath)
}

// ── 제어 줄 ──────────────────────────────────────────────────

var (
	errControlTimeout = errors.New("제어 줄의 답이 제한 시간 안에 없음")
	errControlClosed  = errors.New("제어 줄의 답을 기다리는 중에 연결이 끊김")
)

// controlRequest: 제어 줄을 보내고 want 의 답을 기다린다. 시간이 지나면 「늦게 올 답 하나」를 표시해 두어,
// 그 답이 나중에 와도 다음 제어 요청의 답으로 읽히지 않게 한다. 공유 프로세스는 한 연결의 제어 줄에
// 들어온 순서대로 답하므로 수를 세는 것으로 짝이 맞는다.
func (s *sconn) controlRequest(line []byte, want string, wait time.Duration) (map[string]json.RawMessage, error) {
	s.ctrlMu.Lock()
	defer s.ctrlMu.Unlock()
	if err := s.write(line); err != nil {
		return nil, errControlClosed
	}
	timeout := time.After(wait)
	for {
		select {
		case m := <-s.ctrl:
			var kind string
			_ = json.Unmarshal(m["relay"], &kind)
			if kind == want {
				return m, nil
			}
		case <-s.done:
			return nil, errControlClosed
		case <-timeout:
			s.mu.Lock()
			select {
			case m := <-s.ctrl: // 시간이 다 된 바로 그때 도착한 답
				s.mu.Unlock()
				return m, nil
			default:
				s.ctrlSkip++
			}
			s.mu.Unlock()
			return nil, errControlTimeout
		}
	}
}

// stopAndWait: stop 을 보내고 stop-ok 를 받거나 연결이 끊길 때까지 기다린다(최대 controlTimeout).
// stop-ok 는 받자마자 답하는 줄이라 grace_ms 만큼 기다릴 까닭이 없다. grace_ms 는 옛 프로세스가 처리 중
// 호출을 마무리하는 시간이고, 중계는 옛 프로세스의 종료를 기다리지 않는다(5-7절).
// stop-ok 를 받았으면 이 연결은 물러나는 연결이 된다.
func (r *relay) stopAndWait(s *sconn) error {
	line, _ := json.Marshal(map[string]any{"relay": "stop", "grace_ms": r.cfg.stopGrace.Milliseconds()})
	_, err := s.controlRequest(line, "stop-ok", r.cfg.controlTimeout)
	if err == nil || errors.Is(err, errControlClosed) {
		r.retire(s)
		return nil
	}
	return err
}

// ── 연결하고, 없으면 켜고, 응답이 없으면 끝내고 다시 켜기 ──────────

// connectOrStart: 연결하고, 없으면 잠금 안에서 켠다. 코드 시각이 다르면 잠금 안에서 교체한다.
// 여러 중계가 동시에 와도 잠금 안에서 한 번 더 연결해 보므로 켜는 것은 한 번뿐이다.
func (r *relay) connectOrStart() (*sconn, error) {
	r.stamp = codeStamp(r.cfg.toolDir, r.cfg.sharedMjs)
	s, err := r.dialHello(r.cfg.controlTimeout)
	if err == nil {
		if s.stamp == r.stamp {
			r.startReader(s)
			return s, nil
		}
		s.c.Close()
	} else if !r.triedOnce {
		r.logf("공유 프로세스에 연결되지 않아 켜기를 시도합니다")
	}
	r.triedOnce = true

	unlock, lerr := lockFile(r.cfg.lockPath)
	if lerr != nil {
		return nil, fmt.Errorf("잠금을 잡지 못했습니다: %v", lerr)
	}
	defer unlock()
	return r.connectLocked(err)
}

func (r *relay) connectLocked(prev error) (*sconn, error) {
	// 잠금 밖에서 인사 답을 못 받았으면, 잠금 안에서 다시 연결해 2초를 더 기다린다. 그 사이 다른 중계가
	// 이미 교체했으면 새 프로세스가 답한다(5-6절 2번).
	wait := r.cfg.controlTimeout
	var ht *helloTimeout
	if errors.As(prev, &ht) {
		wait = 2 * time.Second
	}
	s, derr := r.dialHello(wait)
	deadline := time.Now().Add(15 * time.Second)
	for {
		if derr == nil {
			r.startReader(s)
			if s.stamp == r.stamp {
				return s, nil
			}
			r.logf("도구 코드가 바뀌어 공유 프로세스(pid %d)를 교체합니다", s.pid)
			if err := r.stopAndWait(s); err != nil {
				// stop-ok 가 없고 연결은 열려 있음(5-6절 3번)
				return r.replaceUnderLock(s.pid, s, true)
			}
			// stop-ok 를 받았으면 소켓 경로는 이미 비어 있다.
			return r.startUnderLock()
		}
		if errors.As(derr, &ht) {
			return r.replaceUnderLock(ht.peer, nil, true)
		}
		var he *helloError
		if errors.As(derr, &he) {
			return nil, derr // 인사 전에 닫힘: ensure 가 처음부터 다시 시도한다
		}
		st, _ := readState(r.cfg.statePath)
		_, verr := r.verifyShared(st.Pid)
		switch decideOnDialFailure(derr, verr == nil) {
		case actStart:
			return r.startUnderLock()
		case actRemoveAndStart:
			_ = os.Remove(r.cfg.socketPath)
			return r.startUnderLock()
		case actWaitRetry:
			if time.Now().After(deadline) {
				// 확인된 공유 프로세스가 살아 있는데 15초 동안 연결을 거부함(5-6절 4번)
				return r.replaceUnderLock(st.Pid, nil, true)
			}
			time.Sleep(100 * time.Millisecond)
			s, derr = r.dialHello(r.cfg.controlTimeout)
		}
	}
}

// replaceUnderLock: 응답이 없는 공유 프로세스를 끝내고(restart 면) 다시 켠다. 잠금을 쥔 채 부른다.
// 종료 대상은 확인을 거친 pid 뿐이다. 그 프로세스에 걸려 있던 요청은 연결이 끊기면서 끊김 답을 받는다.
func (r *relay) replaceUnderLock(pid int, s *sconn, restart bool) (*sconn, error) {
	v, err := r.verifyShared(pid)
	if err != nil {
		return nil, fmt.Errorf("응답이 없는 공유 프로세스를 되살리지 못했습니다: 종료 대상을 확인하지 못했습니다(%v, pid %d). 로그: %s",
			err, pid, r.cfg.logPath)
	}
	r.logf("응답이 없는 공유 프로세스(pid %d)를 끝냅니다", pid)
	terminate(v)
	if s != nil {
		s.c.Close()
	}
	r.removeSocketOf(pid)
	if !restart {
		return nil, nil
	}
	return r.startUnderLock()
}

// removeSocketOf: 끝낸 프로세스가 남긴 소켓 파일만 지운다. 상태 파일이 다른 「확인된」 공유 프로세스의
// 것이거나 그 경로에서 누군가 연결을 받으면(이미 경로를 놓은 옛 프로세스를 끝낸 경우 등) 지우지 않는다.
// 상태 파일의 pid 가 무관한 프로세스(번호가 다시 쓰인 경우)면 주인이 없는 것으로 본다.
func (r *relay) removeSocketOf(pid int) {
	if st, ok := readState(r.cfg.statePath); ok && st.Pid != pid {
		if _, err := r.verifyShared(st.Pid); err == nil {
			return
		}
	}
	if c, err := net.DialTimeout("unix", r.cfg.socketPath, 500*time.Millisecond); err == nil {
		c.Close()
		return
	}
	_ = os.Remove(r.cfg.socketPath)
}
