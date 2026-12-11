package main

// terminate 의 방어(25번): 신호를 보내면 안 되는 pid 에는 어떤 신호도 보내지 않는다.
// 실제 신호를 보내지 않도록 sendSignal 을 기록만 하는 함수로 바꿔 끼워 시험한다.

import (
	"os"
	"os/exec"
	"syscall"
	"testing"
)

type sentSignal struct {
	pid int
	sig syscall.Signal
}

// recordSignals: 시험 동안 sendSignal 을 기록만 하는 함수로 바꾸고, 끝나면 되돌린다.
func recordSignals(t *testing.T) *[]sentSignal {
	t.Helper()
	sent := &[]sentSignal{}
	orig := sendSignal
	sendSignal = func(pid int, sig syscall.Signal) error {
		*sent = append(*sent, sentSignal{pid, sig})
		return nil
	}
	t.Cleanup(func() { sendSignal = orig })
	return sent
}

// deadPID: 이 시험이 켰다가 이미 끝난 프로세스의 pid. 살아 있는 남의 프로세스를 가리키지 않는다.
func deadPID(t *testing.T) int {
	t.Helper()
	cmd := exec.Command("true")
	if err := cmd.Run(); err != nil {
		t.Fatalf("true 실행 실패: %v", err)
	}
	return cmd.Process.Pid
}

func TestTerminateRefusesDangerousPIDs(t *testing.T) {
	sent := recordSignals(t)
	cases := []struct {
		name string
		v    verifiedPID
	}{
		{"빈 값(pid 0)", verifiedPID{}},
		{"pid 1", verifiedPID{1}},
		{"음수 pid", verifiedPID{-5}},
		{"자기 pid", verifiedPID{os.Getpid()}},
		{"부모 pid", verifiedPID{os.Getppid()}},
	}
	for _, c := range cases {
		before := len(*sent)
		terminate(c.v)
		if got := len(*sent) - before; got != 0 {
			t.Fatalf("%s: 신호 기록이 %d건 — 0건이어야 한다: %+v", c.name, got, (*sent)[before:])
		}
	}

	// 대조: 확인된 pid 꼴의 정상 값에는 SIGTERM 이 기록된다(이미 끝난 프로세스라 SIGKILL 까지 가지 않음)
	pid := deadPID(t)
	if signalRefusal(pid) != "" {
		t.Fatalf("조건: 대조용 pid %d 는 거절 대상이 아니어야 한다", pid)
	}
	terminate(verifiedPID{pid})
	if len(*sent) != 1 || (*sent)[0] != (sentSignal{pid, syscall.SIGTERM}) {
		t.Fatalf("정상 pid 에는 SIGTERM 한 건이 기록돼야 한다: %+v", *sent)
	}
}
