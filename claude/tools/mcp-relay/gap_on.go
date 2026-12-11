//go:build relaygap

// 시험 빌드 전용(빌드 태그 relaygap): 「연결을 고른 뒤 요청을 적기 전」의 틈을 넓혀, 그 틈에서 생기는
// 결함(맥락 1번 11절 1번)을 시험이 재현할 수 있게 한다. run.sh 가 만드는 실행 파일에는 들어가지 않는다.
package main

import "time"

// gapDelay 는 이 파일에만 있는 이름이다. 시험이 실행 파일의 기호 목록으로 「지연 코드가 들어갔는가」를 확인한다.
var gapDelay = 3 * time.Millisecond

func gapHook() { time.Sleep(gapDelay) }
