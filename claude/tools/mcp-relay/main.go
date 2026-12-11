// 이 파일: 세션 ↔ 공유 프로세스 사이에서 줄을 옮기고, 끊김·무응답을 처리한다 (맥락 1번 5-4, 5-6, 5-7).
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"sync"
	"time"
)

const disconnectMsg = "공유 프로세스가 종료되어 이 호출의 결과를 알 수 없습니다. 다시 호출하면 공유 프로세스를 다시 켭니다."

type relay struct {
	cfg   *config
	stamp string

	outMu sync.Mutex

	connMu    sync.Mutex // 연결·켜기·다시 켜기·끝내기를 한 줄로 세운다
	triedOnce bool

	stMu            sync.Mutex
	cur             *sconn
	conns           map[*sconn]struct{} // 읽기 중인 연결 전부(물러나는 연결 포함). 감시가 훑는다
	initLine        []byte              // 세션이 보낸 initialize 줄 (다시 연결하면 다시 보낸다)
	initNotif       []byte              // notifications/initialized
	serverHasButton bool                // 도구에 shared_process 가 이미 있으면 버튼을 더하지 않는다
	reinitSeq       int
}

func (r *relay) logf(format string, a ...any) {
	fmt.Fprintf(os.Stderr, "[mcp-relay %s] %s\n", r.cfg.toolName, fmt.Sprintf(format, a...))
}

func (r *relay) writeOut(line []byte) {
	r.outMu.Lock()
	defer r.outMu.Unlock()
	buf := make([]byte, 0, len(line)+1)
	buf = append(buf, line...)
	buf = append(buf, '\n')
	_, _ = os.Stdout.Write(buf)
}

// errorFor: 결과를 알 수 없는 요청에 돌려주는 답. tools/call 은 도구 결과의 isError 로, 그 밖의
// 메서드는 JSON-RPC 오류로 돌려준다 — 세션이 tools/call 의 오류 결과는 글로 보여 주기 때문이다.
func errorFor(id json.RawMessage, method, msg string) []byte {
	var v any
	if method == "tools/call" {
		v = map[string]any{"jsonrpc": "2.0", "id": id, "result": map[string]any{
			"content": []any{map[string]any{"type": "text", "text": msg}}, "isError": true}}
	} else {
		v = map[string]any{"jsonrpc": "2.0", "id": id, "error": map[string]any{"code": -32000, "message": msg}}
	}
	b, _ := json.Marshal(v)
	return b
}

func idKey(id json.RawMessage) string { return string(bytes.TrimSpace(id)) }

func hasID(id json.RawMessage) bool {
	k := idKey(id)
	return k != "" && k != "null"
}

func (r *relay) current() *sconn {
	r.stMu.Lock()
	defer r.stMu.Unlock()
	return r.cur
}

func (r *relay) setCurrent(s *sconn) {
	r.stMu.Lock()
	r.cur = s
	r.stMu.Unlock()
}

// ── 공유 프로세스 쪽 읽기 ──────────────────────────────────────

func (r *relay) startReader(s *sconn) {
	r.stMu.Lock()
	if r.conns == nil {
		r.conns = map[*sconn]struct{}{}
	}
	r.conns[s] = struct{}{}
	r.stMu.Unlock()
	go r.readLoop(s)
}

func (r *relay) readLoop(s *sconn) {
	for {
		line, err := s.br.ReadBytes('\n')
		if t := bytes.TrimSpace(line); len(t) > 0 {
			r.onServerLine(s, t)
		}
		if err != nil {
			break
		}
	}
	r.onClosed(s)
}

func (r *relay) onServerLine(s *sconn, line []byte) {
	var head struct {
		Relay *string         `json:"relay"`
		ID    json.RawMessage `json:"id"`
	}
	if json.Unmarshal(line, &head) != nil {
		r.writeOut(line) // 해석하지 못하는 줄도 내용을 바꾸지 않고 넘긴다
		return
	}
	if head.Relay != nil {
		switch *head.Relay {
		case "pong":
			s.mu.Lock()
			s.pingSince = time.Time{}
			s.mu.Unlock()
		case "bye":
			// 공유 프로세스가 물러난다(다른 중계가 교체를 시작함). 이 연결로는 새 요청을 보내지 않고,
			// 남은 답만 받은 뒤 닫는다. 새 요청은 새로 연결해 보낸다(5-7절).
			r.retire(s)
		case "status-ok", "stop-ok":
			var m map[string]json.RawMessage
			if json.Unmarshal(line, &m) == nil {
				s.mu.Lock()
				if s.ctrlSkip > 0 {
					s.ctrlSkip-- // 기다리다 시간이 지난 요청의 늦은 답: 다음 요청의 답으로 읽히지 않게 버린다
				} else {
					select {
					case s.ctrl <- m:
					default:
					}
				}
				s.mu.Unlock()
			}
		}
		return
	}
	if !hasID(head.ID) {
		r.writeOut(line) // 서버가 먼저 보내는 알림
		return
	}
	k := idKey(head.ID)
	s.mu.Lock()
	if s.drop[k] {
		delete(s.drop, k)
		s.mu.Unlock()
		return
	}
	p, ok := s.pending[k]
	delete(s.pending, k)
	closeNow := s.draining && len(s.pending) == 0
	s.mu.Unlock()
	if ok && p.method == "tools/list" {
		line = r.withButton(line)
	}
	r.writeOut(line)
	if closeNow {
		s.c.Close()
	}
}

// onClosed: 연결이 끊기면 답을 받지 못한 요청마다 답한다. 스스로 다시 보내지 않는다 — 쓰기 호출이
// 두 번 실행될 수 있기 때문이다. closed 표시와 목록 교체가 track 과 같은 잠금 안이므로, 이 뒤에는
// 이 연결에 요청이 적히지 않는다.
func (r *relay) onClosed(s *sconn) {
	s.mu.Lock()
	s.closed = true
	pend := s.pending
	s.pending = map[string]pendingReq{}
	s.mu.Unlock()
	close(s.done)
	s.c.Close()
	r.stMu.Lock()
	if r.cur == s {
		r.cur = nil
	}
	delete(r.conns, s)
	r.stMu.Unlock()
	for k, p := range pend {
		r.writeOut(errorFor(json.RawMessage(k), p.method, disconnectMsg))
	}
}

// retire: 연결을 「물러나는 연결」로 바꾼다. 지금 연결이었으면 내려놓아 다음 요청이 새로 연결하게 하고,
// 답을 기다리는 요청이 없으면 바로 닫는다. draining 표시와 「남은 것이 없다」의 판단이 track 과 같은
// 잠금 안이므로, 판단한 뒤에 이 연결에 요청이 적히는 일은 없다. 잠시 연결 두 개를 함께 가질 수 있다.
func (r *relay) retire(s *sconn) {
	s.mu.Lock()
	s.draining = true
	empty := len(s.pending) == 0
	s.mu.Unlock()
	r.stMu.Lock()
	if r.cur == s {
		r.cur = nil
	}
	r.stMu.Unlock()
	if empty {
		s.c.Close()
	}
}

// ── 연결 보장 ────────────────────────────────────────────────

// ensure: 지금 연결을 돌려주고, 없거나 물러났거나 상대가 죽었으면 다시 연결(allowStart 면 필요할 때 켜기)한다.
// 다시 연결하면 인사 뒤에 세션의 initialize 와 notifications/initialized 를 다시 보낸다.
func (r *relay) ensure(allowStart bool) (*sconn, error) {
	if r.cfg.err != nil {
		return nil, r.cfg.err
	}
	r.connMu.Lock()
	defer r.connMu.Unlock()
	return r.ensureLocked(allowStart)
}

func (r *relay) ensureLocked(allowStart bool) (*sconn, error) {
	if s := r.current(); s != nil {
		// 상대가 이미 끝났는데 끊김을 아직 읽지 못한 경우, 그 연결에 쓰면 답이 영영 오지 않는다.
		if s.usable() && pidAlive(s.pid) {
			return s, nil
		}
		if s.usable() {
			s.c.Close()
		}
		r.setCurrent(nil)
	}
	var s *sconn
	var err error
	// 인사 답을 받기 전에 연결이 닫히는 경우(공유 프로세스가 스스로 끄기 직전에 닿음 등)는 연결 실패로
	// 보고 처음부터 다시 시도한다. 그 연결로는 아직 아무 요청도 보내지 않았다(5-7절).
	for range 3 {
		if allowStart {
			s, err = r.connectOrStart()
		} else {
			r.stamp = codeStamp(r.cfg.toolDir, r.cfg.sharedMjs)
			s, err = r.dialHello(r.cfg.controlTimeout)
			if err == nil {
				r.startReader(s)
			}
		}
		var he *helloError
		if err == nil || !errors.As(err, &he) {
			break
		}
	}
	if err != nil {
		return nil, err
	}
	r.adopt(s)
	return s, nil
}

// adopt: 새 연결을 이 세션의 지금 연결로 삼고 initialize 를 다시 보낸다.
func (r *relay) adopt(s *sconn) {
	r.setCurrent(s)
	r.stMu.Lock()
	initLine, initNotif := r.initLine, r.initNotif
	r.reinitSeq++
	seq := r.reinitSeq
	r.stMu.Unlock()
	if initLine != nil {
		var m map[string]json.RawMessage
		if json.Unmarshal(initLine, &m) == nil {
			// 세션이 쓰는 번호와 겹치지 않는 중계 전용 번호로 다시 보내고, 그 답은 세션에 넘기지 않는다.
			// 세션의 요청이 아니므로 답이 오지 않아도 기다리는 세션이 없다(track 을 거치지 않는다).
			id := fmt.Sprintf("%q", fmt.Sprintf("mcp-relay-reinit-%d", seq))
			m["id"] = json.RawMessage(id)
			line, _ := json.Marshal(m)
			s.mu.Lock()
			s.drop[id] = true
			s.mu.Unlock()
			_ = s.write(line)
		}
	}
	if initNotif != nil {
		_ = s.write(initNotif)
	}
}

// ── 세션 쪽 읽기 ─────────────────────────────────────────────

func (r *relay) onSessionLine(line []byte) {
	var m struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Params struct {
			Name      string          `json:"name"`
			Arguments json.RawMessage `json:"arguments"`
		} `json:"params"`
	}
	_ = json.Unmarshal(line, &m)
	withID := hasID(m.ID)

	r.stMu.Lock()
	button := !r.serverHasButton
	r.stMu.Unlock()
	if m.Method == "tools/call" && m.Params.Name == buttonName && button && withID {
		id := append(json.RawMessage(nil), m.ID...)
		args := append(json.RawMessage(nil), m.Params.Arguments...)
		go r.handleButton(id, args)
		return
	}

	// 연결을 고른 뒤 요청을 적기 전에 그 연결이 물러나거나 끊길 수 있다. 「물러나는 중·닫힘」 확인과
	// 기록을 track 이 한 잠금 안에서 하고, 걸리면 새 연결로 다시 한다(5-6절).
	var s *sconn
	for attempt := 0; ; attempt++ {
		var err error
		s, err = r.ensure(true)
		if err != nil {
			if withID {
				r.writeOut(errorFor(m.ID, m.Method, "공유 프로세스를 켤 수 없습니다: "+err.Error()))
			}
			return
		}
		gapHook() // 시험 빌드(relaygap)에서만 이 틈을 넓힌다
		if withID {
			if s.track(idKey(m.ID), m.Method) {
				break
			}
		} else if s.usable() {
			break
		}
		if attempt >= 4 {
			if withID {
				r.writeOut(errorFor(m.ID, m.Method, disconnectMsg))
			}
			return
		}
	}
	if err := s.write(line); err != nil {
		s.c.Close() // 적은 뒤의 쓰기 실패: 끊김 처리가 이 요청까지 답한다
	}
	switch m.Method {
	case "initialize":
		r.stMu.Lock()
		r.initLine = append([]byte(nil), line...)
		r.stMu.Unlock()
	case "notifications/initialized":
		r.stMu.Lock()
		r.initNotif = append([]byte(nil), line...)
		r.stMu.Unlock()
	}
}

// ── 무응답 감시 (5-6절 1번) ───────────────────────────────────

// 답을 오래 기다리는 요청이 있는 연결마다(물러나는 연결 포함) ping 을 보낸다. 공유 프로세스는 다른 요청을
// 처리하는 중에도 pong 을 바로 돌려주므로, pong 이 오지 않는다는 것은 프로세스가 통째로 멈췄다는 뜻이다.
func (r *relay) watchdog() {
	t := time.NewTicker(200 * time.Millisecond)
	defer t.Stop()
	for range t.C {
		r.stMu.Lock()
		conns := make([]*sconn, 0, len(r.conns))
		for s := range r.conns {
			conns = append(conns, s)
		}
		r.stMu.Unlock()
		for _, s := range conns {
			r.watchOne(s)
		}
	}
}

func (r *relay) watchOne(s *sconn) {
	now := time.Now()
	s.mu.Lock()
	var oldest time.Time
	for _, p := range s.pending {
		if oldest.IsZero() || p.since.Before(oldest) {
			oldest = p.since
		}
	}
	sendPing, hung := false, false
	if !oldest.IsZero() && now.Sub(oldest) > r.cfg.pingAfter && !s.killing && !s.closed {
		if s.pingSince.IsZero() {
			if now.Sub(s.lastPing) > time.Second {
				s.pingSince, s.lastPing, sendPing = now, now, true
			}
		} else if now.Sub(s.pingSince) > r.cfg.pongTimeout {
			s.killing, hung = true, true
		}
	}
	draining := s.draining
	s.mu.Unlock()
	if sendPing {
		_ = s.write([]byte(`{"relay":"ping"}`))
	}
	if hung {
		if draining {
			go r.endRetired(s)
		} else {
			go r.reviveHung(s)
		}
	}
}

// reviveHung: 지금 연결의 공유 프로세스가 pong 을 보내지 않음 → 잠금 안에서 끝내고 다시 켠다.
func (r *relay) reviveHung(s *sconn) {
	r.logf("공유 프로세스(pid %d)가 %v 동안 pong 을 보내지 않습니다", s.pid, r.cfg.pongTimeout)
	r.connMu.Lock()
	defer r.connMu.Unlock()
	unlock, err := lockFile(r.cfg.lockPath)
	if err != nil {
		s.c.Close()
		return
	}
	r.stamp = codeStamp(r.cfg.toolDir, r.cfg.sharedMjs)
	ns, err := r.replaceUnderLock(s.pid, s, true)
	unlock()
	if err != nil {
		r.logf("%v", err)
		s.c.Close() // 되살리지 못해도 걸려 있던 요청은 끊김 답을 받는다
		return
	}
	if r.current() == s || r.current() == nil {
		r.adopt(ns)
	} else {
		ns.c.Close()
	}
}

// endRetired: 물러나는 연결의 상대(이미 경로를 놓은 옛 프로세스)가 멈춤 → 그 pid 를 확인한 뒤 끝낸다.
// 경로의 소켓 파일·상태 파일은 새 프로세스의 것이므로 건드리지 않고, 새로 켜지도 않는다(5-6절).
func (r *relay) endRetired(s *sconn) {
	r.logf("물러나는 공유 프로세스(pid %d)가 %v 동안 pong 을 보내지 않아 끝냅니다", s.pid, r.cfg.pongTimeout)
	if v, err := r.verifyShared(s.pid); err == nil {
		terminate(v)
	} else {
		r.logf("물러나는 공유 프로세스를 끝내지 못했습니다(%v, pid %d). 로그: %s", err, s.pid, r.cfg.logPath)
	}
	s.c.Close() // 남은 요청은 끊김 답을 받는다
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "사용: mcp-relay <server.mjs 경로>")
		os.Exit(2)
	}
	r := &relay{cfg: loadConfig(os.Args[1]), conns: map[*sconn]struct{}{}}
	if r.cfg.err != nil {
		r.logf("%v", r.cfg.err)
	}
	// 세션이 시작하자마자 연결해 둔다. 첫 요청이 오면 이 연결(또는 켜는 중인 일)을 기다린다.
	go func() {
		if _, err := r.ensure(true); err != nil && r.cfg.err == nil {
			r.logf("%v", err)
		}
	}()
	go r.watchdog()

	in := bufio.NewReaderSize(os.Stdin, 64*1024)
	for {
		line, err := in.ReadBytes('\n')
		if t := bytes.TrimSpace(line); len(t) > 0 {
			r.onSessionLine(t)
		}
		if err != nil {
			break
		}
	}
	// 세션이 끝났다. 연결만 닫고 공유 프로세스는 남긴다(다른 세션이 쓰고 있을 수 있다).
	if s := r.current(); s != nil {
		s.c.Close()
	}
	os.Exit(0)
}
