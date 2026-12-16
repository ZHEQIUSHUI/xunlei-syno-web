#!/usr/bin/env bash
set -euo pipefail

# 群晖迅雷独立 Web 管理端（xunlei-syno-web）一键安装 / 更新脚本
# 用法：
#   首次安装（可自定义端口和密码）：
#     PORT=2345 APP_PASSWORD='你的强密码' bash update.sh
#   日常一键更新（自动沿用已有容器的端口、数据目录和配置）：
#     bash update.sh
#   国内网络如访问 GitHub 较慢，可指定加速前缀：
#     GH_PROXY='https://ghfast.top/' bash update.sh

REPO="${REPO:-ZHEQIUSHUI/xunlei-syno-web}"
TAG="${TAG:-latest}"
CONTAINER_NAME="${CONTAINER_NAME:-xunlei-syno-web}"
IMAGE_NAME="${IMAGE_NAME:-xunlei-syno-web:latest}"
GH_PROXY="${GH_PROXY:-}"

if [ "$(id -u)" -ne 0 ]; then
  echo "[ERROR] 请使用 root 或 sudo 运行此脚本，例如：sudo bash update.sh"
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  echo "[ERROR] 未找到 docker 命令，请先在群晖套件中心安装 Container Manager。"
  exit 1
fi

# 1. 自动识别架构
UNAME_ARCH="$(uname -m)"
case "${UNAME_ARCH}" in
  x86_64|amd64)  ARCH="amd64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *)
    echo "[ERROR] 不支持的 CPU 架构: ${UNAME_ARCH}"
    exit 1
    ;;
esac

# 2. 如果已有旧容器，自动继承其端口、数据目录和环境变量
EXISTING_PORT=""
EXISTING_DATA_DIR=""
EXISTING_PASSWORD=""
if docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1; then
  EXISTING_PORT="$(docker inspect -f '{{range $p, $conf := .HostConfig.PortBindings}}{{if $conf}}{{(index $conf 0).HostPort}}{{end}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null | head -n 1 || true)"
  EXISTING_DATA_DIR="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/app/data"}}{{.Source}}{{end}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null || true)"
  EXISTING_PASSWORD="$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "${CONTAINER_NAME}" 2>/dev/null | sed -n 's/^APP_PASSWORD=//p' | head -n 1 || true)"
fi

PORT="${PORT:-${EXISTING_PORT:-2345}}"
DATA_DIR="${DATA_DIR:-${EXISTING_DATA_DIR:-/volume1/docker/xunlei-syno-web/data}}"
APP_PASSWORD="${APP_PASSWORD:-${EXISTING_PASSWORD:-}}"

if [ -z "${APP_PASSWORD}" ] && [ ! -f "${DATA_DIR}/state.json" ]; then
  echo "[WARN] 未指定 APP_PASSWORD，首次启动将使用默认密码 admin（建议通过 APP_PASSWORD='你的密码' 指定，或在登录后立即修改）"
  APP_PASSWORD="admin"
fi

# 3. 检查群晖官方迅雷 Socket 目录
SYNO_VAR_LINK="/var/packages/pan-xunlei-com/target/var"
if [ -e "${SYNO_VAR_LINK}" ]; then
  SOCK_DIR="$(readlink -f "${SYNO_VAR_LINK}")"
else
  echo "[WARN] 未检测到 ${SYNO_VAR_LINK}，请确认群晖官方迅雷套件已安装并运行。"
  SOCK_DIR="${SOCK_DIR:-/var/packages/pan-xunlei-com/target/var}"
fi

# 4. 下载最新镜像包并校验 SHA256
TAR_FILE="xunlei-syno-web-${ARCH}.tar"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
if [ -n "${GH_PROXY}" ]; then
  GH_PROXY="${GH_PROXY%/}/"
fi
TAR_URL="${GH_PROXY}${BASE_URL}/${TAR_FILE}"
SUM_URL="${GH_PROXY}${BASE_URL}/SHA256SUMS.txt"

TMP_DIR="$(mktemp -d /tmp/xunlei-syno-web-XXXXXX)"
trap 'rm -rf "${TMP_DIR}"' EXIT

echo "==> [1/4] 下载最新镜像 (${ARCH}): ${TAR_URL}"
curl -fL --retry 3 --connect-timeout 15 -o "${TMP_DIR}/${TAR_FILE}" "${TAR_URL}"

echo "==> [2/4] 校验 SHA256..."
if curl -fsSL --retry 2 --connect-timeout 10 -o "${TMP_DIR}/SHA256SUMS.txt" "${SUM_URL}"; then
  EXPECTED_SHA="$(awk -v f="${TAR_FILE}" '$2 == f {print $1}' "${TMP_DIR}/SHA256SUMS.txt")"
  if [ -n "${EXPECTED_SHA}" ]; then
    ACTUAL_SHA="$(sha256sum "${TMP_DIR}/${TAR_FILE}" | awk '{print $1}')"
    if [ "${EXPECTED_SHA}" != "${ACTUAL_SHA}" ]; then
      echo "[ERROR] SHA256 校验失败！预期 ${EXPECTED_SHA}，实际 ${ACTUAL_SHA}"
      exit 1
    fi
    echo "    SHA256 校验通过: ${ACTUAL_SHA}"
  fi
else
  echo "    [WARN] 未获取到 SHA256SUMS.txt，跳过校验"
fi

echo "==> [3/4] 导入 Docker 镜像..."
docker load -i "${TMP_DIR}/${TAR_FILE}"

echo "==> [4/4] 重建并启动容器 ${CONTAINER_NAME}..."
mkdir -p "${DATA_DIR}"
if docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1; then
  docker rm -f "${CONTAINER_NAME}" >/dev/null
fi

RUN_ARGS=(
  -d
  --name "${CONTAINER_NAME}"
  --restart unless-stopped
  -p "${PORT}:${PORT}"
  -e "PORT=${PORT}"
  -e "XUNLEI_SOCK=/run/xunlei/pan-xunlei-com.sock"
  -e "DATA_DIR=/app/data"
  -e "TZ=Asia/Shanghai"
  -v "${SOCK_DIR}:/run/xunlei"
  -v "${DATA_DIR}:/app/data"
)
if [ -n "${APP_PASSWORD}" ]; then
  RUN_ARGS+=(-e "APP_PASSWORD=${APP_PASSWORD}")
fi

docker run "${RUN_ARGS[@]}" "${IMAGE_NAME}" >/dev/null

sleep 1
echo ""
echo "================ 启动日志 ================"
docker logs "${CONTAINER_NAME}" 2>&1 || true
echo "=========================================="

NAS_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo '你的群晖IP')"
echo ""
echo "[OK] 更新完成！访问地址: http://${NAS_IP}:${PORT}"
