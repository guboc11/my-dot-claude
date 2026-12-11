// 묶음 2 판정(8번)의 reject 로 고친 결함 3건과 작은 것의 시험 (21번 태스크).
// 번호는 21번 태스크 spec 의 테스트 번호다. 멈춘 공유 프로세스는 SIGSTOP 으로 만들고, 신호를 보내는 대상은
// 이 시험이 띄운 프로세스(이 집의 공유 프로세스, 이 시험이 띄운 sleep)뿐이다.
package main

import (
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// statePath: 이 집의 상태 파일(실행 중 폴더에 하나뿐).
func (h *home) statePath() string {
	h.t.Helper()
	m, _ := filepath.Glob(filepath.Join(h.rt, "*.json"))
	if len(m) != 1 {
		h.t.Fatalf("상태 파일이 하나여야 함: %v", m)
	}
	return m[0]
}

func (h *home) socketPath() string {
	h.t.Helper()
	m, _ := filepath.Glob(filepath.Join(h.rt, "*.sock"))
	if len(m) != 1 {
		h.t.Fatalf("소켓 파일이 하나여야 함: %v", m)
	}
	return m[0]
}

// unrelatedProcess: 테스트가 띄우는 무관한 프로세스. 상태 파일의 pid 번호가 「다시 쓰인」 경우를 만든다.
func unrelatedProcess(t *testing.T) int {
	t.Helper()
	cmd := exec.Command("sleep", "300")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { _ = cmd.Wait() }()
	t.Cleanup(func() { _ = cmd.Process.Kill() })
	return cmd.Process.Pid
}

func rewriteStatePid(t *testing.T, path string, pid int) {
	t.Helper()
	var st map[string]any
	b, _ := os.ReadFile(path)
	_ = json.Unmarshal(b, &st)
	st["pid"] = pid
	nb, _ := json.Marshal(st)
	if err := os.WriteFile(path, nb, 0o600); err != nil {
		t.Fatal(err)
	}
}

// freeze: 공유 프로세스를 SIGSTOP 으로 멈추고, 멈췄음을 먼저 단언한다(다른 중계의 호출이 돌아오지 않음).
// 확인에 쓴 중계는 닫는다 — 답을 기다리는 호출을 가진 중계가 남으면 ping 의 길로 되살아나 시험이 엉뚱한 길을 본다.
func (h *home) freeze(t *testing.T, pid int) {
	t.Helper()
	if !containsInt(h.sharedPids(), pid) {
		t.Fatalf("멈출 대상이 이 집의 공유 프로세스가 아님: %d", pid)
	}
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	probe := h.start(nil)
	probe.send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	if _, ok := probe.awaitOK(1, 1500*time.Millisecond); ok {
		t.Fatal("조건: 공유 프로세스가 멈췄어야 함(다른 중계의 initialize 가 1.5초 안에 돌아옴)")
	}
	_ = probe.cmd.Process.Kill()
	<-probe.exited
}

func containsInt(xs []int, x int) bool {
	for _, v := range xs {
		if v == x {
			return true
		}
	}
	return false
}

// ── (25) 요청 기록과 연결 확인을 한 번에 (단위) ───────────────

func TestTrackRefusesRetiredOrClosed(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	r := &relay{cfg: &config{toolName: "t"}, conns: map[*sconn]struct{}{}}

	live := newSconn(a)
	if !live.track("1", "tools/call") {
		t.Fatal("조건: 쓸 수 있는 연결에는 적혀야 함")
	}
	if _, ok := live.pending["1"]; !ok {
		t.Fatal("조건: 적힌 요청이 목록에 있어야 함")
	}

	retired := newSconn(a)
	retired.pending["9"] = pendingReq{method: "tools/call"} // 남은 요청이 있어 retire 뒤에도 닫히지 않음
	r.retire(retired)
	if retired.track("2", "tools/call") {
		t.Fatal("물러난 연결에는 적히면 안 됨")
	}
	if _, ok := retired.pending["2"]; ok {
		t.Fatal("거절된 요청이 목록에 남으면 안 됨")
	}

	closed := newSconn(b)
	go func() { _, _ = drainConn(a) }()
	closed.c.Close()
	r.readLoop(closed) // 끊김 처리: closed 표시
	if closed.track("3", "tools/call") {
		t.Fatal("닫힌 연결에는 적히면 안 됨")
	}
	if len(closed.pending) != 0 {
		t.Fatal("거절된 요청이 목록에 남으면 안 됨")
	}
}

func drainConn(c net.Conn) (int64, error) {
	buf := make([]byte, 4096)
	var n int64
	for {
		k, err := c.Read(buf)
		n += int64(k)
		if err != nil {
			return n, err
		}
	}
}

// 제어 줄의 답을 기다리다 시간이 지난 뒤 늦게 온 답은 버리고, 그다음 요청의 답은 제대로 받는다.
func TestLateControlReplyIsDiscarded(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	go func() { _, _ = drainConn(b) }()
	r := &relay{cfg: &config{toolName: "t"}, conns: map[*sconn]struct{}{}}
	s := newSconn(a)
	if _, err := s.controlRequest([]byte(`{"relay":"status"}`), "status-ok", 50*time.Millisecond); !errors.Is(err, errControlTimeout) {
		t.Fatalf("조건: 시간이 지나야 함: %v", err)
	}
	r.onServerLine(s, []byte(`{"relay":"status-ok","pid":111}`)) // 첫 요청의 늦은 답
	done := make(chan map[string]json.RawMessage, 1)
	go func() {
		m, _ := s.controlRequest([]byte(`{"relay":"status"}`), "status-ok", 2*time.Second)
		done <- m
	}()
	time.Sleep(50 * time.Millisecond)
	r.onServerLine(s, []byte(`{"relay":"status-ok","pid":222}`)) // 둘째 요청의 답
	m := <-done
	if string(m["pid"]) != "222" {
		t.Fatalf("늦은 답이 다음 요청의 답으로 읽힘: %s", m["pid"])
	}
}

// ── (26) 요청을 적는 틈 (결함 1) ──────────────────────────────

func TestNoLostCallsWithGap(t *testing.T) {
	h := newHomeBin(t, relayGapBin, false)
	var relays []*relayProc
	for i := 0; i < 3; i++ {
		p := h.start(nil)
		p.initialize(1)
		relays = append(relays, p)
	}
	old := relays[0].whoami(2).Pid
	var mu sync.Mutex
	missing, errs, total := 0, 0, 0
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for ri, p := range relays {
		for g := 0; g < 3; g++ {
			wg.Add(1)
			go func(p *relayProc, base int) {
				defer wg.Done()
				for i := 0; ; i++ {
					select {
					case <-stop:
						return
					default:
					}
					id := base + i
					p.callAsync(id, "echo", map[string]any{"text": strconv.Itoa(id)})
					m, ok := p.awaitOK(id, 10*time.Second)
					mu.Lock()
					total++
					if !ok {
						missing++
					} else if isError(m) || textOf(m) != strconv.Itoa(id) {
						errs++
					}
					mu.Unlock()
				}
			}(p, 1_000_000*(ri+1)+100_000*g)
		}
	}
	for round := 0; round < 20; round++ {
		time.Sleep(60 * time.Millisecond)
		_ = os.WriteFile(filepath.Join(filepath.Dir(h.server), "CHANGE.md"), []byte(strconv.Itoa(round)), 0o644)
		c := h.start(nil)
		c.initialize(1)
		c.whoami(2)
		c.close()
	}
	time.Sleep(200 * time.Millisecond)
	close(stop)
	wg.Wait()
	if relays[0].whoami(9).Pid == old {
		t.Fatal("조건: 교체가 실제로 일어났어야 함")
	}
	t.Logf("틈 3ms 빌드, 중계 3개×3갈래, 교체 20번: 호출 %d번, 답 없음 %d건, 오류 결과 %d건", total, missing, errs)
	if missing != 0 || errs != 0 {
		t.Fatalf("답 없음 %d건, 오류 결과 %d건 (호출 %d번)", missing, errs, total)
	}
}

// 보통 빌드에는 틈 넓히기 코드가 들어가지 않는다(run.sh 가 만드는 실행 파일과 같은 빌드).
func TestGapCodeOnlyInTaggedBuild(t *testing.T) {
	nm := func(bin string) string {
		out, err := exec.Command("go", "tool", "nm", bin).CombinedOutput()
		if err != nil {
			t.Fatalf("go tool nm: %v %s", err, out)
		}
		return string(out)
	}
	if !strings.Contains(nm(relayGapBin), "main.gapDelay") {
		t.Fatal("조건: 태그 빌드에는 gapDelay 가 있어야 함")
	}
	if strings.Contains(nm(relayBin), "main.gapDelay") {
		t.Fatal("보통 빌드에 지연 코드가 들어감")
	}
}

// ── (19)~(22) 멈춘 공유 프로세스 되살리기 (결함 2) ─────────────

func TestHungRevivedByNewRelay(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil)
	a.initialize(1)
	pid := a.whoami(2).Pid
	a.close()
	<-a.exited
	h.freeze(t, pid)
	t0 := time.Now()
	n := h.start(nil) // 기본 설정(인사 답 10초)
	n.send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	m, ok := n.awaitOK(1, 30*time.Second)
	if !ok || m["error"] != nil {
		t.Fatalf("새 세션의 initialize 가 성공해야 함 (%v, %v) %v\n%s", ok, time.Since(t0), m, n.errText())
	}
	w := n.whoami(2)
	t.Logf("멈춘 공유 프로세스를 새 세션이 되살린 시간(기본 설정, initialize 답까지): %v", time.Since(t0).Round(time.Millisecond))
	if w.Pid == pid {
		t.Fatal("새 pid 여야 함")
	}
	waitUntil(t, "멈춘 프로세스 종료", 5*time.Second, func() bool { return !pidAlive(pid) })
	if k := len(h.sharedPids()); k != 1 {
		t.Fatalf("끝에 node 공유 프로세스 1개여야 함: %d", k)
	}
}

func TestHungButtonRestartAndStop(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil) // 기본 설정
	a.initialize(1)
	pid := a.whoami(2).Pid
	h.freeze(t, pid)

	t0 := time.Now()
	m := a.call(3, buttonName, map[string]any{"action": "status"})
	if d := time.Since(t0); d > 6*time.Second {
		t.Fatalf("status 는 5초 안에 알려야 함: %v", d)
	}
	if !isError(m) || !strings.Contains(textOf(m), strconv.Itoa(pid)) || !strings.Contains(textOf(m), "restart") {
		t.Fatalf("status 가 응답 없음·pid·restart 안내를 알려야 함: %s", textOf(m))
	}

	t0 = time.Now()
	m = a.call(4, buttonName, map[string]any{"action": "restart"})
	d := time.Since(t0)
	t.Logf("멈춘 공유 프로세스를 버튼 restart 로 되살린 시간(기본 설정): %v", d.Round(time.Millisecond))
	if isError(m) || d > 20*time.Second {
		t.Fatalf("restart 가 20초 안에 성공해야 함 (%v): %s", d, textOf(m))
	}
	waitUntil(t, "멈춘 프로세스 종료", 5*time.Second, func() bool { return !pidAlive(pid) })
	pid2 := a.whoami(5).Pid
	if pid2 == pid {
		t.Fatal("restart 뒤 새 pid 여야 함")
	}

	h.freeze(t, pid2)
	t0 = time.Now()
	m = a.call(6, buttonName, map[string]any{"action": "stop"})
	d = time.Since(t0)
	t.Logf("멈춘 공유 프로세스를 버튼 stop 으로 끈 시간(기본 설정): %v", d.Round(time.Millisecond))
	if isError(m) || d > 20*time.Second {
		t.Fatalf("stop 이 20초 안에 끝나야 함 (%v): %s", d, textOf(m))
	}
	waitUntil(t, "stop 으로 멈춘 프로세스 종료", 5*time.Second, func() bool { return !pidAlive(pid2) })
	if pid3 := a.whoami(7).Pid; pid3 == pid2 {
		t.Fatal("stop 뒤 다음 호출이 새로 켜야 함")
	}
	if k := len(h.sharedPids()); k != 1 {
		t.Fatalf("끝에 node 공유 프로세스 1개여야 함: %d", k)
	}
}

func TestHungThenCodeChange(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil)
	a.initialize(1)
	pid := a.whoami(2).Pid
	a.close()
	<-a.exited
	h.freeze(t, pid)
	_ = os.WriteFile(filepath.Join(filepath.Dir(h.server), "CHANGE.md"), []byte("x"), 0o644)
	n := h.start(map[string]string{"MCP_RELAY_CONTROL_TIMEOUT_MS": "2000"})
	n.send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	if m, ok := n.awaitOK(1, 20*time.Second); !ok || m["error"] != nil {
		t.Fatalf("initialize 성공해야 함: %v %v\n%s", ok, m, n.errText())
	}
	if n.whoami(2).Pid == pid {
		t.Fatal("새 pid 여야 함")
	}
	waitUntil(t, "멈춘 프로세스 종료", 5*time.Second, func() bool { return !pidAlive(pid) })
}

func TestSlowHelloWithinLimitIsNotKilled(t *testing.T) {
	h := newHome(t, true, false)
	env := map[string]string{"MCP_RELAY_CONTROL_TIMEOUT_MS": "5000"}
	a := h.start(env)
	a.initialize(1)
	pid := a.whoami(2).Pid
	a.callAsync(3, "block_sync", map[string]any{"ms": 1500})
	time.Sleep(150 * time.Millisecond)
	t0 := time.Now()
	n := h.start(env)
	n.initialize(1)
	// 조건: n 의 인사가 실제로 늦었어야 한다(block_sync 가 프로세스를 멈춘 동안 연결함). A 의 줄이 아직 처리되지
	// 않아 인사가 곧바로 답을 받았다면 아래의 「끝내지 않았다」는 아무것도 확인하지 않은 것이다.
	if d := time.Since(t0); d < 800*time.Millisecond {
		t.Fatalf("조건: n 의 인사가 block_sync 동안 늦어졌어야 함 (걸린 시간 %v)", d)
	}
	if w := n.whoami(2); w.Pid != pid {
		t.Fatalf("제한 시간 안에 늦게 답한 프로세스는 그대로여야 함: %d != %d", w.Pid, pid)
	}
	if m := a.await(3, 10*time.Second); isError(m) {
		t.Fatalf("block_sync 는 정상 답이어야 함: %s", textOf(m))
	}
}

// ── (23)(24) 종료 대상과 「살아 있다」를 pid 번호만으로 정하지 않음 (결함 3) ──

func TestStaleStateWithUnrelatedPid(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil)
	a.initialize(1)
	pid := a.whoami(2).Pid
	a.close()
	<-a.exited
	sock, state := h.socketPath(), h.statePath()
	_ = syscall.Kill(pid, syscall.SIGKILL)
	waitUntil(t, "공유 프로세스 종료", 5*time.Second, func() bool { return !pidAlive(pid) })
	other := unrelatedProcess(t)
	rewriteStatePid(t, state, other)
	if _, err := os.Stat(sock); err != nil {
		t.Fatal("조건: 소켓 파일이 남아 있어야 함")
	}
	if !pidAlive(other) {
		t.Fatal("조건: 무관한 프로세스가 살아 있어야 함")
	}
	n := h.start(nil)
	t0 := time.Now()
	n.send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	if m, ok := n.awaitOK(1, 20*time.Second); !ok || m["error"] != nil {
		t.Fatalf("새로 켜고 성공해야 함: %v %v\n%s", ok, m, n.errText())
	}
	if w := n.whoami(2); w.Pid == pid || w.Pid == other {
		t.Fatalf("새 공유 프로세스여야 함: %d", w.Pid)
	}
	t.Logf("낡은 상태 파일(무관한 pid)에서 initialize 까지 %v", time.Since(t0).Round(time.Millisecond))
	if !pidAlive(other) {
		t.Fatal("무관한 프로세스가 신호를 받으면 안 됨")
	}
}

func TestHungWithUnrelatedPidInState(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil)
	a.initialize(1)
	pid := a.whoami(2).Pid
	a.close()
	<-a.exited
	state := h.statePath()
	h.freeze(t, pid)
	other := unrelatedProcess(t)
	rewriteStatePid(t, state, other)
	n := h.start(map[string]string{"MCP_RELAY_CONTROL_TIMEOUT_MS": "2000"})
	n.send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	if m, ok := n.awaitOK(1, 20*time.Second); !ok || m["error"] != nil {
		t.Fatalf("새로 켜고 성공해야 함: %v %v\n%s", ok, m, n.errText())
	}
	waitUntil(t, "멈춘 진짜 공유 프로세스 종료", 5*time.Second, func() bool { return !pidAlive(pid) })
	if !pidAlive(other) {
		t.Fatal("무관한 프로세스가 신호를 받으면 안 됨")
	}
	if w := n.whoami(2); w.Pid == pid || w.Pid == other {
		t.Fatalf("새 공유 프로세스여야 함: %d", w.Pid)
	}
}

// 확인된 공유 프로세스가 살아 있는데 연결을 거부하는 경우(5-6절 4번). 멈춘 프로세스의 접속 대기열을
// 이 시험이 연결 128개로 채워 거부를 만든다(macOS kern.ipc.somaxconn=128 에서 128번째부터 ECONNREFUSED, 실측).
func TestVerifiedOwnerRefusingIsReplacedAfterWait(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(nil)
	a.initialize(1)
	pid := a.whoami(2).Pid
	a.close()
	<-a.exited
	sock := h.socketPath()
	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	var held []net.Conn
	defer func() {
		for _, c := range held {
			c.Close()
		}
	}()
	for i := 0; i < 1000; i++ {
		c, err := net.DialTimeout("unix", sock, time.Second)
		if err != nil {
			if !errors.Is(err, syscall.ECONNREFUSED) {
				t.Fatalf("조건: 연결 거부여야 함: %v", err)
			}
			break
		}
		held = append(held, c)
	}
	if _, err := net.DialTimeout("unix", sock, time.Second); !errors.Is(err, syscall.ECONNREFUSED) {
		t.Fatalf("조건: 대기열이 차서 거부되어야 함: %v", err)
	}
	if !pidAlive(pid) {
		t.Fatal("조건: 확인된 공유 프로세스가 살아 있어야 함")
	}
	t0 := time.Now()
	n := h.start(nil)
	n.send(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": map[string]any{}})
	m, ok := n.awaitOK(1, 40*time.Second)
	if !ok || m["error"] != nil {
		t.Fatalf("15초 기다린 뒤 끝내고 다시 켜야 함: %v %v\n%s", ok, m, n.errText())
	}
	d := time.Since(t0)
	if d < 14*time.Second {
		t.Fatalf("살아 있는 확인된 프로세스면 15초는 기다려야 함: %v", d)
	}
	waitUntil(t, "거부하던 프로세스 종료", 5*time.Second, func() bool { return !pidAlive(pid) })
	if w := n.whoami(2); w.Pid == pid {
		t.Fatal("새 pid 여야 함")
	}
	t.Logf("확인된 프로세스가 거부할 때 initialize 까지 %v (연결 %d개로 대기열을 채움)", d.Round(time.Millisecond), len(held))
}

// ── (27) 물러나는 연결의 상대가 멈춤 ──────────────────────────

func TestRetiredConnHungIsKilledWithoutTouchingNew(t *testing.T) {
	h := newHome(t, true, false)
	a := h.start(map[string]string{"MCP_RELAY_PING_AFTER_MS": "300", "MCP_RELAY_PONG_TIMEOUT_MS": "1500"})
	a.initialize(1)
	old := a.whoami(2).Pid
	a.callAsync(10, "sleep_async", map[string]any{"ms": 30000})
	waitUntil(t, "A 의 호출이 처리 중", 5*time.Second, func() bool {
		_, _, n, _ := a.status(200 + int(time.Now().UnixNano()%1000))
		return n >= 1
	})
	_ = os.WriteFile(filepath.Join(filepath.Dir(h.server), "CHANGE.md"), []byte("x"), 0o644)
	b := h.start(nil)
	b.initialize(1)
	neu := b.whoami(2).Pid
	if neu == old {
		t.Fatal("조건: 교체가 일어났어야 함")
	}
	// A 의 연결이 bye 를 받아 물러나는 연결이 될 틈을 준다(받기 전에 멈추면 A 에게는 지금 연결이다).
	time.Sleep(300 * time.Millisecond)
	if err := syscall.Kill(old, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	m := a.await(10, 15*time.Second)
	if !isError(m) || textOf(m) != disconnectMsg {
		t.Fatalf("물러나는 연결의 남은 요청은 끊김 답을 받아야 함: %v", m)
	}
	waitUntil(t, "멈춘 옛 프로세스 종료", 10*time.Second, func() bool { return !pidAlive(old) })
	if !pidAlive(neu) {
		t.Fatal("새 프로세스는 그대로여야 함")
	}
	if _, err := os.Stat(h.socketPath()); err != nil {
		t.Fatal("새 프로세스의 소켓 파일이 남아 있어야 함")
	}
	if st, _ := readState(h.statePath()); st.Pid != neu {
		t.Fatalf("상태 파일은 새 프로세스의 것이어야 함: %d", st.Pid)
	}
	if w := b.whoami(3); w.Pid != neu {
		t.Fatal("새 프로세스가 계속 답해야 함")
	}
	if w := a.whoami(11); w.Pid != neu {
		t.Fatalf("A 의 다음 호출은 새 프로세스로: %d", w.Pid)
	}
}
