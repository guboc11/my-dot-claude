// 이 파일: 버튼 도구 shared_process (맥락 1번 6절). 중계가 직접 처리하고 공유 프로세스로 넘기지 않는다.
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"syscall"
	"time"
)

const buttonName = "shared_process"

var buttonTool = map[string]any{
	"name": buttonName,
	"description": "이 도구의 공유 프로세스(맥북에 한 벌만 실행되어 모든 세션의 요청을 처리)를 확인하거나 다시 켜거나 끈다. " +
		"status: 켜져 있는지·pid·시작 시각·연결 수·처리 중 호출 수·소켓과 로그 경로. restart: 끄고 다시 켬. stop: 끔(다음 도구 호출 때 다시 켜짐).",
	"inputSchema": map[string]any{
		"type": "object",
		"properties": map[string]any{
			"action": map[string]any{"type": "string", "enum": []string{"status", "restart", "stop"},
				"description": "status · restart · stop 중 하나"},
		},
		"required":             []string{"action"},
		"additionalProperties": false,
	},
}

// withButton: tools/list 의 답 맨 뒤에 버튼을 더한다. 같은 이름의 도구가 이미 있으면 더하지 않고,
// 그 뒤로는 그 이름의 호출을 도구에 넘긴다.
func (r *relay) withButton(line []byte) []byte {
	var msg map[string]json.RawMessage
	if json.Unmarshal(line, &msg) != nil {
		return line
	}
	var result map[string]json.RawMessage
	if json.Unmarshal(msg["result"], &result) != nil {
		return line
	}
	var tools []json.RawMessage
	if json.Unmarshal(result["tools"], &tools) != nil {
		return line
	}
	for _, t := range tools {
		var head struct {
			Name string `json:"name"`
		}
		if json.Unmarshal(t, &head) == nil && head.Name == buttonName {
			r.stMu.Lock()
			r.serverHasButton = true
			r.stMu.Unlock()
			return line
		}
	}
	b, _ := json.Marshal(buttonTool)
	tools = append(tools, b)
	result["tools"], _ = json.Marshal(tools)
	msg["result"], _ = json.Marshal(result)
	out, err := json.Marshal(msg)
	if err != nil {
		return line
	}
	return out
}

func buttonAnswer(id json.RawMessage, text string, isErr bool) []byte {
	res := map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}}
	if isErr {
		res["isError"] = true
	}
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "result": res})
	return b
}

func (r *relay) handleButton(id json.RawMessage, rawArgs json.RawMessage) {
	var args struct {
		Action string `json:"action"`
	}
	_ = json.Unmarshal(rawArgs, &args)
	var text string
	var err error
	switch args.Action {
	case "status":
		text, err = r.buttonStatus()
	case "stop":
		text, err = r.buttonStop()
	case "restart":
		text, err = r.buttonRestart()
	default:
		r.writeOut(buttonAnswer(id, fmt.Sprintf("action 은 status · restart · stop 중 하나여야 합니다: %q", args.Action), true))
		return
	}
	if err != nil {
		r.writeOut(buttonAnswer(id, err.Error(), true))
		return
	}
	r.writeOut(buttonAnswer(id, text, false))
}

func (r *relay) paths() string {
	return fmt.Sprintf("소켓: %s\n로그: %s", r.cfg.socketPath, r.cfg.logPath)
}

func hungMsg(pid int, what string) error {
	return fmt.Errorf("공유 프로세스(pid %d)가 %s 응답하지 않습니다. 멈춘 것으로 보이면 shared_process 의 restart 로 끝내고 다시 켤 수 있습니다", pid, what)
}

// 상태 확인은 꺼져 있는 공유 프로세스를 켜지 않는다. 켜져 있으면 그 연결을 이 세션의 연결로 쓴다.
// 멈춘 프로세스여도 5초 안에 「응답 없음」과 pid 를 알린다(6절).
func (r *relay) buttonStatus() (string, error) {
	if r.cfg.err != nil {
		return "", r.cfg.err
	}
	r.connMu.Lock()
	s := r.current()
	if s != nil && !(s.usable() && pidAlive(s.pid)) {
		s = nil
	}
	if s == nil {
		r.stamp = codeStamp(r.cfg.toolDir, r.cfg.sharedMjs)
		ns, err := r.dialHello(4 * time.Second)
		var ht *helloTimeout
		switch {
		case err == nil:
			r.startReader(ns)
			r.adopt(ns)
			s = ns
		case errors.As(err, &ht):
			r.connMu.Unlock()
			return "", hungMsg(ht.peer, "4초 안에 인사에")
		default:
			r.connMu.Unlock()
			return fmt.Sprintf("공유 프로세스: 꺼져 있음 (다음 도구 호출 때 켜집니다)\n%s", r.paths()), nil
		}
	}
	r.connMu.Unlock()
	m, err := s.controlRequest([]byte(`{"relay":"status"}`), "status-ok", 5*time.Second)
	switch {
	case errors.Is(err, errControlTimeout):
		return "", hungMsg(s.pid, "5초 안에 상태를 묻는 줄에")
	case err != nil:
		return "", fmt.Errorf("상태를 묻는 중에 공유 프로세스(pid %d)와의 연결이 끊겼습니다", s.pid)
	}
	{
		var st struct {
			Pid         int    `json:"pid"`
			StartedAt   string `json:"started_at"`
			Connections int    `json:"connections"`
			Inflight    int    `json:"inflight"`
			CodeStamp   string `json:"code_stamp"`
		}
		b, _ := json.Marshal(m)
		_ = json.Unmarshal(b, &st)
		return strings.Join([]string{
			"공유 프로세스: 켜져 있음",
			fmt.Sprintf("pid: %d", st.Pid),
			fmt.Sprintf("시작 시각: %s", st.StartedAt),
			fmt.Sprintf("연결 수: %d", st.Connections),
			fmt.Sprintf("처리 중 호출 수: %d", st.Inflight),
			fmt.Sprintf("코드 시각: %s", st.CodeStamp),
			r.paths(),
		}, "\n"), nil
	}
}

// stopShared: 켜져 있으면 stop 을 보내 끈다. 응답이 없으면(stop-ok 가 제한 시간 안에 없음, 인사 답 없음,
// 확인된 주인이 연결을 거부함) 확인을 거친 pid 를 끝낸다. 꺼져 있는 것을 켜지는 않는다.
// 돌려주는 pid 는 끈(끝낸) 프로세스이고 없으면 0, forced 는 「응답이 없어 끝냈다」.
func (r *relay) stopShared() (pid int, forced bool, err error) {
	if r.cfg.err != nil {
		return 0, false, r.cfg.err
	}
	r.connMu.Lock()
	defer r.connMu.Unlock()
	r.stamp = codeStamp(r.cfg.toolDir, r.cfg.sharedMjs)
	s := r.current()
	if s != nil && !(s.usable() && pidAlive(s.pid)) {
		s = nil
	}
	var derr error
	if s == nil {
		if s, derr = r.dialHello(r.cfg.controlTimeout); derr == nil {
			r.startReader(s)
		}
	}
	unlock, lerr := lockFile(r.cfg.lockPath)
	if lerr != nil {
		return 0, false, fmt.Errorf("잠금을 잡지 못했습니다: %v", lerr)
	}
	defer unlock()
	if derr == nil {
		if err := r.stopAndWait(s); err != nil {
			_, rerr := r.replaceUnderLock(s.pid, s, false)
			return s.pid, true, rerr
		}
		return s.pid, false, nil
	}
	var ht *helloTimeout
	if errors.As(derr, &ht) {
		_, rerr := r.replaceUnderLock(ht.peer, nil, false)
		return ht.peer, true, rerr
	}
	if !errors.Is(derr, syscall.ENOENT) {
		st, _ := readState(r.cfg.statePath)
		if _, verr := r.verifyShared(st.Pid); verr == nil {
			_, rerr := r.replaceUnderLock(st.Pid, nil, false)
			return st.Pid, true, rerr
		}
	}
	return 0, false, nil
}

func (r *relay) buttonStop() (string, error) {
	pid, forced, err := r.stopShared()
	switch {
	case err != nil:
		return "", err
	case pid == 0:
		return fmt.Sprintf("공유 프로세스는 이미 꺼져 있습니다. 다음 도구 호출 때 다시 켜집니다.\n%s", r.paths()), nil
	case forced:
		return fmt.Sprintf("공유 프로세스(pid %d)가 응답하지 않아 끝냈습니다. 다음 도구 호출 때 다시 켜집니다.\n%s", pid, r.paths()), nil
	}
	return fmt.Sprintf("공유 프로세스(pid %d)를 껐습니다. 처리 중이던 호출은 최대 %v 동안 마무리합니다. 다음 도구 호출 때 다시 켜집니다.\n%s",
		pid, r.cfg.stopGrace, r.paths()), nil
}

func (r *relay) buttonRestart() (string, error) {
	old, forced, err := r.stopShared()
	if err != nil {
		return "", err
	}
	s, err := r.ensure(true)
	if err != nil {
		return "", fmt.Errorf("다시 켜지 못했습니다: %v", err)
	}
	switch {
	case old == 0:
		return fmt.Sprintf("공유 프로세스가 꺼져 있어 새로 켰습니다 (pid %d)\n%s", s.pid, r.paths()), nil
	case forced:
		return fmt.Sprintf("응답하지 않는 공유 프로세스를 끝내고 다시 켰습니다: pid %d → %d\n%s", old, s.pid, r.paths()), nil
	}
	return fmt.Sprintf("공유 프로세스를 다시 켰습니다: pid %d → %d\n%s", old, s.pid, r.paths()), nil
}
