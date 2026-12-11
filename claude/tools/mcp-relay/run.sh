#!/bin/sh
# run.sh — 레포 도구 MCP 의 등록 진입점. 사용: sh .claude/tools/mcp-relay/run.sh <server.mjs 경로>
#
# 중계 실행 파일(bin/mcp-relay)이 없거나 Go 소스보다 낡았으면 빌드하고, exec 로 실행 파일로 바뀐다
# (셸 프로세스가 남지 않는다). go 가 없거나 빌드가 실패하면 exec node <server.mjs> 로 지금 방식(세션마다
# 실행)으로 돌아간다 — 도구는 어떤 경우에도 쓸 수 있어야 한다.
# 규칙의 원천: 태스크 그룹 2026-12-09-mcp-shared-structure-relay 맥락 1번 5-3절.

SERVER="$1"
if [ -z "$SERVER" ]; then
  echo "[mcp-relay run.sh] 사용: sh run.sh <server.mjs 경로>" >&2
  exit 2
fi
DIR=$(cd "$(dirname "$0")" && pwd)
BIN="$DIR/bin/mcp-relay"
LOCK="$DIR/bin/.build.lock"

fallback() {
  echo "[mcp-relay run.sh] $1 — node 로 직접 실행합니다(세션마다 실행하는 지금 방식)." >&2
  exec node "$SERVER"
}

# 실행 파일이 없거나, Go 소스·go.mod 가운데 실행 파일보다 새것이 있으면 낡았다.
stale() {
  [ ! -x "$BIN" ] && return 0
  [ -n "$(find "$DIR" -maxdepth 1 \( -name '*.go' -o -name go.mod \) -newer "$BIN" 2>/dev/null | head -n 1)" ]
}

# 빌드 잠금은 폴더 만들기(mkdir 은 원자적)로 한다. macOS 에는 flock 명령이 기본으로 없다.
# 잡은 쪽이 죽어 잠금이 남으면 영영 기다리게 되므로, 적힌 pid 가 죽었거나 잠금이 120초를 넘으면 낡은 것으로 보고 지운다.
lock_is_stale() {
  owner=$(cat "$LOCK/pid" 2>/dev/null)
  if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then return 0; fi
  [ -n "$(find "$LOCK" -maxdepth 0 -mmin +2 2>/dev/null)" ]
}

if stale; then
  command -v go >/dev/null 2>&1 || fallback "go 명령이 없어 중계를 빌드할 수 없습니다"
  mkdir -p "$DIR/bin"
  waited=0
  until mkdir "$LOCK" 2>/dev/null; do
    if lock_is_stale; then rm -rf "$LOCK"; continue; fi
    sleep 0.1
    waited=$((waited + 1))
    [ "$waited" -gt 1800 ] && fallback "빌드 잠금을 3분 동안 기다렸지만 풀리지 않았습니다"
  done
  echo $$ > "$LOCK/pid"
  # 잠금을 기다리는 동안 다른 쪽이 빌드했을 수 있다.
  if stale; then
    echo "[mcp-relay run.sh] 중계를 빌드합니다: $BIN" >&2
    TMP="$BIN.tmp.$$"
    # 임시 이름으로 빌드한 뒤 이름을 바꿔, 빌드 도중의 파일이 실행되지 않게 한다.
    # 레포 루트의 go.work 에는 이 모듈이 없으므로 GOWORK=off 로 빌드한다(go.work 는 고치지 않는다).
    if (cd "$DIR" && GOWORK=off go build -o "$TMP" .) >&2; then
      mv -f "$TMP" "$BIN"
    else
      rm -f "$TMP"
      rm -rf "$LOCK"
      fallback "중계 빌드가 실패했습니다"
    fi
  fi
  rm -rf "$LOCK"
fi

exec "$BIN" "$SERVER"
