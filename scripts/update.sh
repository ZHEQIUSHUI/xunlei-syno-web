#!/usr/bin/env bash
set -euo pipefail

# 群晖迅雷独立 Web 管理端（xunlei-syno-web）一键安装 / 更新脚本
# 用法：
#   首次安装（可自定义端口和密码）：
#     PORT=2345 APP_PASSWORD='你的强密码' bash update.sh
#   日常一键更新（自动测速选择最快的 GitHub 加速源，并沿用已有容器配置）：
#     bash update.sh
#   手动指定加速源或强制直连：
#     GH_PROXY='https://ghfast.top/' bash update.sh
#     GH_PROXY='direct' bash update.sh

REPO="${REPO:-ZHEQIUSHUI/xunlei-syno-web}"
TAG="${TAG:-latest}"
CONTAINER_NAME="${CONTAINER_NAME:-xunlei-syno-web}"
IMAGE_NAME="${IMAGE_NAME:-xunlei-syno-web:latest}"
GH_PROXY="${GH_PROXY:-auto}"

# 内置 GitHub 加速源候选列表（空字符串代表 GitHub 直连）
MIRROR_CANDIDATES=(
  ""
  "https://ghfast.top/"
  "https://gh-proxy.com/"
  "https://ghproxy.net/"
  "https://gh.llkk.cc/"
  "https://ghproxy.cn/"
  "https://mirror.ghproxy.com/"
  "https://hub.gitmirror.com/"
)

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

# 4. 自动并发测速选择最快的可用 GitHub 线路
TAR_FILE="xunlei-syno-web-${ARCH}.tar"
BASE_URL="https://github.com/${REPO}/releases/download/${TAG}"
SUM_ORIGIN_URL="${BASE_URL}/SHA256SUMS.txt"
TAR_ORIGIN_URL="${BASE_URL}/${TAR_FILE}"

TMP_DIR="$(mktemp -d /tmp/xunlei-syno-web-XXXXXX)"
trap 'rm -rf "${TMP_DIR}"' EXIT

normalize_proxy() {
  local p="$1"
  if [ -z "${p}" ] || [ "${p}" = "direct" ]; then
    echo ""
  else
    echo "${p%/}/"
  fi
}

ORDERED_PROXIES=()

if [ "${GH_PROXY}" != "auto" ]; then
  norm="$(normalize_proxy "${GH_PROXY}")"
  ORDERED_PROXIES=("${norm}")
  if [ -z "${norm}" ]; then
    echo "==> [0/4] 使用指定线路: GitHub 直连"
  else
    echo "==> [0/4] 使用指定加速源: ${norm}"
  fi
else
  echo "==> [0/4] 正在并发测速 GitHub 直连与加速源..."
  PROBE_DIR="${TMP_DIR}/probe"
  mkdir -p "${PROBE_DIR}"

  idx=0
  for cand in "${MIRROR_CANDIDATES[@]}"; do
    idx=$((idx + 1))
    (
      prefix="$(normalize_proxy "${cand}")"
      test_url="${prefix}${SUM_ORIGIN_URL}"
      body_file="${PROBE_DIR}/body_${idx}"
      out="$(curl -fsSL --connect-timeout 4 --max-time 6 -o "${body_file}" -w '%{http_code} %{time_total}' "${test_url}" 2>/dev/null || echo '000 99')"
      code="$(echo "${out}" | awk '{print $1}')"
      tsec="$(echo "${out}" | awk '{print $2}')"
      if [ "${code}" = "200" ] && grep -q "xunlei-syno-web-" "${body_file}" 2>/dev/null; then
        ms="$(awk -v t="${tsec}" 'BEGIN { printf "%d", t * 1000 }')"
        label="${prefix:-DIRECT}"
        printf "%06d %s\n" "${ms}" "${label}" > "${PROBE_DIR}/res_${idx}"
      fi
    ) &
  done
  wait

  if ls "${PROBE_DIR}"/res_* >/dev/null 2>&1; then
    while read -r ms label; do
      ms_num=$((10#${ms}))
      if [ "${label}" = "DIRECT" ]; then
        ORDERED_PROXIES+=("")
        echo "    [可用] GitHub 直连 (${ms_num}ms)"
      else
        ORDERED_PROXIES+=("${label}")
        echo "    [可用] ${label} (${ms_num}ms)"
      fi
    done < <(cat "${PROBE_DIR}"/res_* | sort -n)
  else
    echo "    [WARN] 所有测速节点均未在 6 秒内响应，将依次尝试候选线路"
    for cand in "${MIRROR_CANDIDATES[@]}"; do
      ORDERED_PROXIES+=("$(normalize_proxy "${cand}")")
    done
  fi
fi

# 5. 按测速由快到慢依次尝试下载并校验 SHA256（失败自动切换下一个节点）
DOWNLOADED_OK=0
USED_PROXY=""
for prefix in "${ORDERED_PROXIES[@]}"; do
  tar_url="${prefix}${TAR_ORIGIN_URL}"
  sum_url="${prefix}${SUM_ORIGIN_URL}"
  display_name="${prefix:-GitHub 直连}"

  echo "==> [1/4] 从 ${display_name} 下载镜像 (${ARCH})..."
  rm -f "${TMP_DIR}/${TAR_FILE}" "${TMP_DIR}/SHA256SUMS.txt"

  if ! curl -fL --connect-timeout 15 --speed-limit 10240 --speed-time 20 -o "${TMP_DIR}/${TAR_FILE}" "${tar_url}"; then
    echo "    [WARN] ${display_name} 下载失败或过慢，切换下一个线路..."
    continue
  fi

  echo "==> [2/4] 校验 SHA256..."
  if curl -fsSL --connect-timeout 10 --max-time 15 -o "${TMP_DIR}/SHA256SUMS.txt" "${sum_url}"; then
    EXPECTED_SHA="$(awk -v f="${TAR_FILE}" '$2 == f {print $1}' "${TMP_DIR}/SHA256SUMS.txt")"
    if [ -n "${EXPECTED_SHA}" ]; then
      ACTUAL_SHA="$(sha256sum "${TMP_DIR}/${TAR_FILE}" | awk '{print $1}')"
      if [ "${EXPECTED_SHA}" != "${ACTUAL_SHA}" ]; then
        echo "    [WARN] ${display_name} SHA256 校验不匹配（预期 ${EXPECTED_SHA}，实际 ${ACTUAL_SHA}），切换下一个线路..."
        continue
      fi
      echo "    SHA256 校验通过: ${ACTUAL_SHA}"
    fi
  else
    echo "    [WARN] 未获取到 SHA256SUMS.txt，跳过校验"
  fi

  DOWNLOADED_OK=1
  USED_PROXY="${display_name}"
  break
done

if [ "${DOWNLOADED_OK}" -ne 1 ]; then
  echo "[ERROR] 所有线路均下载失败，请检查网络或手动指定可用的 GH_PROXY='https://你的加速源/' 后重试。"
  exit 1
fi

echo "==> [3/4] 导入 Docker 镜像（来源: ${USED_PROXY}）..."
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
