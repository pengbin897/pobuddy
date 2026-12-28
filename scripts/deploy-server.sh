#!/usr/bin/env bash
#
# 一键部署服务端代码到 Docker 主机（默认 ubuntu@122.51.41.66:/home/ubuntu/pobuddy）。
#
# 设计约束：
# - 只重建 control-plane / model-gateway 两个应用镜像；
#   `docker compose up -d --no-deps` 不会启动、停止或重建 mysql。
# - 不执行任何数据库命令，不删除容器/镜像/卷，不碰 .env 与命名卷中的数据。
# - 部署前要求工作区干净，只做 fast-forward 拉取；失败自动回滚到部署前镜像。
# - 健康检查全部只读（/healthz、/app/api/meta），不做登录、不写审计。
#
# 用法：
#   bash scripts/deploy-server.sh                       # 默认密钥 ~/tencloud.pem
#   DEPLOY_KEY=/path/to/key bash scripts/deploy-server.sh
#   DEPLOY_PASSWORD='***' bash scripts/deploy-server.sh # 非交互（需要 sshpass 或 expect）
#   DEPLOY_FORCE=1 bash scripts/deploy-server.sh        # 同版本也强制重建
#   DEPLOY_LOCAL=1 bash scripts/deploy-server.sh        # 已在服务器上时本地执行
#
# 可选环境变量：
#   DEPLOY_HOST / DEPLOY_USER / DEPLOY_DIR / DEPLOY_BRANCH
#   DEPLOY_KEY / DEPLOY_PASSWORD / DEPLOY_SUDO
#   DEPLOY_FORCE / DEPLOY_LOCAL / DEPLOY_STATE_FILE
#
set -Eeuo pipefail

DEPLOY_HOST="${DEPLOY_HOST:-122.51.41.66}"
DEPLOY_USER="${DEPLOY_USER:-ubuntu}"
DEPLOY_DIR="${DEPLOY_DIR:-/home/ubuntu/pobuddy}"
DEPLOY_BRANCH="${DEPLOY_BRANCH:-master}"
DEPLOY_KEY="${DEPLOY_KEY:-$HOME/tencloud.pem}"
DEPLOY_PASSWORD="${DEPLOY_PASSWORD:-}"
# 测试机 ubuntu 不在 docker 组，默认通过免密 sudo 调用 docker；已在 docker 组时设为 0。
DEPLOY_SUDO="${DEPLOY_SUDO:-1}"
DEPLOY_FORCE="${DEPLOY_FORCE:-0}"
DEPLOY_LOCAL="${DEPLOY_LOCAL:-0}"

# 只允许常规字符，避免拼接远程命令时被注入。
[[ "$DEPLOY_DIR" =~ ^/[A-Za-z0-9._/-]+$ ]] || {
  echo "DEPLOY_DIR 必须是绝对路径且只含字母、数字、._/-" >&2
  exit 2
}
[[ "$DEPLOY_BRANCH" =~ ^[A-Za-z0-9._/-]+$ ]] || {
  echo "DEPLOY_BRANCH 只允许字母、数字、._/-" >&2
  exit 2
}
[[ "$DEPLOY_FORCE" == "0" || "$DEPLOY_FORCE" == "1" ]] || {
  echo "DEPLOY_FORCE 只能是 0 或 1" >&2
  exit 2
}
[[ "$DEPLOY_LOCAL" == "0" || "$DEPLOY_LOCAL" == "1" ]] || {
  echo "DEPLOY_LOCAL 只能是 0 或 1" >&2
  exit 2
}
[[ "$DEPLOY_SUDO" == "0" || "$DEPLOY_SUDO" == "1" ]] || {
  echo "DEPLOY_SUDO 只能是 0 或 1" >&2
  exit 2
}
# 展开 ~，并只在远程部署时要求密钥存在（DEPLOY_LOCAL=1 不需要 SSH）。
DEPLOY_KEY="${DEPLOY_KEY/#\~/$HOME}"
if [[ "$DEPLOY_LOCAL" == "0" && -n "$DEPLOY_KEY" && ! -f "$DEPLOY_KEY" ]]; then
  echo "SSH 密钥不存在：$DEPLOY_KEY（可用 DEPLOY_KEY 覆盖）" >&2
  exit 2
fi
[[ "$DEPLOY_HOST" =~ ^[A-Za-z0-9._-]+$ ]] || {
  echo "DEPLOY_HOST 只允许字母、数字、._-" >&2
  exit 2
}
[[ "$DEPLOY_USER" =~ ^[A-Za-z0-9._-]+$ ]] || {
  echo "DEPLOY_USER 只允许字母、数字、._-" >&2
  exit 2
}

REMOTE_SCRIPT=$(cat <<'REMOTE'
set -Eeuo pipefail

: "${DEPLOY_DIR:?DEPLOY_DIR is required}"
: "${DEPLOY_BRANCH:?DEPLOY_BRANCH is required}"
cd "$DEPLOY_DIR"

log() { printf '[deploy] %s\n' "$*"; }
fail() { printf '[deploy] ERROR: %s\n' "$*" >&2; exit 1; }

command -v git >/dev/null 2>&1 || fail "未找到 git"
command -v docker >/dev/null 2>&1 || fail "未找到 docker"
if [[ "${DEPLOY_SUDO:-0}" == "1" ]]; then
  command -v sudo >/dev/null 2>&1 || fail "DEPLOY_SUDO=1 但未找到 sudo"
  sudo -n true >/dev/null 2>&1 || fail "DEPLOY_SUDO=1 但 sudo 需要密码；请配置免密 sudo 或设 DEPLOY_SUDO=0"
  DOCKER=(sudo -n docker)
else
  DOCKER=(docker)
fi
"${DOCKER[@]}" compose version >/dev/null 2>&1 || fail "未找到 docker compose v2"
[[ -d .git ]] || fail "$DEPLOY_DIR 不是 git 仓库"
[[ -f docker-compose.yml ]] || fail "$DEPLOY_DIR 缺少 docker-compose.yml"

# 工作区有未提交改动时中止，避免覆盖服务器上的手工修改。
if [[ -n "$(git status --porcelain)" ]]; then
  git status --short >&2
  fail "工作区有未提交改动，部署中止"
fi

# 部署前确认 mysql 已健康运行；本脚本不会启动/停止/重建它。
MYSQL_CID=$("${DOCKER[@]}" compose ps -q mysql 2>/dev/null || true)
[[ -n "$MYSQL_CID" ]] || fail "mysql 服务未运行，部署中止"
MYSQL_STATUS=$("${DOCKER[@]}" inspect -f '{{.State.Health.Status}}' "$MYSQL_CID" 2>/dev/null || echo unknown)
[[ "$MYSQL_STATUS" == "healthy" ]] || fail "mysql 不健康（$MYSQL_STATUS），部署中止"
MYSQL_STARTED=$("${DOCKER[@]}" inspect -f '{{.State.StartedAt}}' "$MYSQL_CID")

BEFORE_COMMIT=$(git rev-parse HEAD)
# 状态文件必须放在部署用户可写的位置；测试机默认 /home/ubuntu/.local/state。
STATE_FILE="${DEPLOY_STATE_FILE:-$HOME/.local/state/pobuddy-deploy/last-deploy}"
CP_CID=$("${DOCKER[@]}" compose ps -q control-plane 2>/dev/null || true)
GW_CID=$("${DOCKER[@]}" compose ps -q model-gateway 2>/dev/null || true)
CP_OLD=$("${DOCKER[@]}" inspect -f '{{.Image}}' "$CP_CID" 2>/dev/null || true)
GW_OLD=$("${DOCKER[@]}" inspect -f '{{.Image}}' "$GW_CID" 2>/dev/null || true)

git fetch --prune origin "$DEPLOY_BRANCH" >/dev/null 2>&1 || fail "git fetch 失败"
TARGET_COMMIT=$(git rev-parse "origin/$DEPLOY_BRANCH")

STATE_COMMIT=""
STATE_CP=""
STATE_GW=""
if [[ -f "$STATE_FILE" ]]; then
  read -r STATE_COMMIT STATE_CP STATE_GW < "$STATE_FILE" || true
fi

# 代码、已部署标记、运行镜像三者一致才跳过，避免“代码新、镜像旧”。
if [[ "$BEFORE_COMMIT" == "$TARGET_COMMIT" \
   && "$STATE_COMMIT" == "$TARGET_COMMIT" \
   && "$STATE_CP" == "$CP_OLD" \
   && "$STATE_GW" == "$GW_OLD" \
   && "${DEPLOY_FORCE:-0}" != "1" ]]; then
  log "已是最新且镜像一致（$TARGET_COMMIT），无需部署；强制重建用 DEPLOY_FORCE=1"
  exit 0
fi

log "拉取代码：$BEFORE_COMMIT -> $TARGET_COMMIT"
git merge --ff-only "origin/$DEPLOY_BRANCH" >/dev/null
AFTER_COMMIT=$(git rev-parse HEAD)

# 旧镜像打 rollback 标签，健康检查失败时回滚。
STAMP=$(date +%Y%m%d-%H%M%S)
if [[ -n "$CP_OLD" ]]; then "${DOCKER[@]}" tag "$CP_OLD" "pobuddy-control-plane:rollback-$STAMP"; fi
if [[ -n "$GW_OLD" ]]; then "${DOCKER[@]}" tag "$GW_OLD" "pobuddy-model-gateway:rollback-$STAMP"; fi

log "构建应用镜像（control-plane + model-gateway）"
"${DOCKER[@]}" compose build control-plane model-gateway

log "重建应用容器（--no-deps，不会重启 mysql）"
"${DOCKER[@]}" compose up -d --no-deps control-plane model-gateway

wait_healthy() {
  local service=$1 i cid status
  for i in $(seq 1 40); do
    cid=$("${DOCKER[@]}" compose ps -q "$service" 2>/dev/null || true)
    if [[ -n "$cid" ]]; then
      status=$("${DOCKER[@]}" inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$cid" 2>/dev/null || echo missing)
      [[ "$status" == "healthy" ]] && return 0
      [[ "$status" == "exited" || "$status" == "missing" ]] && return 1
    fi
    sleep 3
  done
  return 1
}

rollback() {
  log "健康检查失败，回滚到部署前镜像"
  if [[ -n "$CP_OLD" ]]; then "${DOCKER[@]}" tag "$CP_OLD" pobuddy-control-plane:latest; fi
  if [[ -n "$GW_OLD" ]]; then "${DOCKER[@]}" tag "$GW_OLD" pobuddy-model-gateway:latest; fi
  "${DOCKER[@]}" compose up -d --no-deps --force-recreate control-plane model-gateway || true
  fail "部署失败，已回滚到部署前镜像；代码目录停留在 $AFTER_COMMIT"
}

wait_healthy control-plane || rollback
wait_healthy model-gateway || rollback

CP_PORT=$("${DOCKER[@]}" compose port control-plane 8787 2>/dev/null | head -n1 || true)
CP_PORT=${CP_PORT##*:}
[[ -n "$CP_PORT" ]] || CP_PORT=8787
GW_PORT=$("${DOCKER[@]}" compose port model-gateway 8788 2>/dev/null | head -n1 || true)
GW_PORT=${GW_PORT##*:}
[[ -n "$GW_PORT" ]] || GW_PORT=8788

curl -fsS -m 5 "http://127.0.0.1:${CP_PORT}/healthz" >/dev/null || rollback
curl -fsS -m 5 "http://127.0.0.1:${CP_PORT}/app/api/meta" >/dev/null || rollback
curl -fsS -m 5 "http://127.0.0.1:${GW_PORT}/healthz" >/dev/null || rollback

MYSQL_STARTED_AFTER=$("${DOCKER[@]}" inspect -f '{{.State.StartedAt}}' "$MYSQL_CID" 2>/dev/null || true)
if [[ "$MYSQL_STARTED" != "$MYSQL_STARTED_AFTER" ]]; then
  log "WARN: mysql 容器启动时间发生变化（$MYSQL_STARTED -> $MYSQL_STARTED_AFTER），请确认没有被意外重启"
fi

CP_NEW=$("${DOCKER[@]}" inspect -f '{{.Image}}' "$("${DOCKER[@]}" compose ps -q control-plane)")
GW_NEW=$("${DOCKER[@]}" inspect -f '{{.Image}}' "$("${DOCKER[@]}" compose ps -q model-gateway)")
mkdir -p "$(dirname "$STATE_FILE")"
printf '%s %s %s\n' "$AFTER_COMMIT" "$CP_NEW" "$GW_NEW" > "$STATE_FILE"

log "部署完成：$AFTER_COMMIT（mysql 与数据卷未改动）"
REMOTE
)

if [[ "$DEPLOY_LOCAL" == "1" ]]; then
  DEPLOY_DIR="$DEPLOY_DIR" \
    DEPLOY_BRANCH="$DEPLOY_BRANCH" \
    DEPLOY_FORCE="$DEPLOY_FORCE" \
    DEPLOY_SUDO="$DEPLOY_SUDO" \
    DEPLOY_STATE_FILE="${DEPLOY_STATE_FILE:-}" \
    bash -c "$REMOTE_SCRIPT"
  exit $?
fi

REMOTE_PATH="/tmp/pobuddy-deploy-$(date +%s)-$$.sh"
REMOTE_B64=$(printf '%s' "$REMOTE_SCRIPT" | base64 | tr -d '\n')
REMOTE_CMD="printf '%s' '$REMOTE_B64' | base64 -d > '$REMOTE_PATH' && DEPLOY_DIR='$DEPLOY_DIR' DEPLOY_BRANCH='$DEPLOY_BRANCH' DEPLOY_FORCE='$DEPLOY_FORCE' DEPLOY_SUDO='$DEPLOY_SUDO' DEPLOY_STATE_FILE='${DEPLOY_STATE_FILE:-}' bash '$REMOTE_PATH'; rc=\$?; rm -f '$REMOTE_PATH'; exit \$rc"

SSH_OPTS=(
  -o StrictHostKeyChecking=accept-new
  -o ConnectTimeout=10
  -o ServerAliveInterval=30
  -o ServerAliveCountMax=6
)
SSH_KEY_OPTS=()
if [[ -n "$DEPLOY_KEY" ]]; then
  SSH_KEY_OPTS=(-i "$DEPLOY_KEY")
fi
TARGET="${DEPLOY_USER}@${DEPLOY_HOST}"

if [[ -n "$DEPLOY_PASSWORD" ]]; then
  if command -v sshpass >/dev/null 2>&1; then
    sshpass -p "$DEPLOY_PASSWORD" ssh "${SSH_KEY_OPTS[@]}" "${SSH_OPTS[@]}" "$TARGET" "$REMOTE_CMD"
    exit $?
  fi
  if command -v expect >/dev/null 2>&1; then
    RTARGET="$TARGET" RCMD="$REMOTE_CMD" RPASS="$DEPLOY_PASSWORD" RKEY="$DEPLOY_KEY" expect -c '
      set timeout 1800
      set keyargs {}
      if {$env(RKEY) ne ""} { set keyargs [list -i $env(RKEY)] }
      set cmd [concat [list ssh] $keyargs [list -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 -o ServerAliveInterval=30 -o ServerAliveCountMax=6 $env(RTARGET) $env(RCMD)]]
      log_user 0
      eval spawn $cmd
      log_user 1
      expect {
        -re "(?i)password:" { send "$env(RPASS)\r"; exp_continue }
        eof {}
      }
      catch wait result
      exit [lindex $result 3]
    '
    exit $?
  fi
  echo "已设置 DEPLOY_PASSWORD，但本机没有 sshpass 或 expect；请安装其一，或改用 SSH 密钥。" >&2
  exit 2
fi

ssh "${SSH_KEY_OPTS[@]}" "${SSH_OPTS[@]}" "$TARGET" "$REMOTE_CMD"
