# 群晖官方迅雷独立 Web 管理端（xunlei-web）

在保留群晖 DSM 7 官方迅雷套件（`pan-xunlei-com`）的前提下，通过挂载本地 Unix Socket 提供独立端口、密码保护、批量新增（链接 + `.torrent`）、批量管理以及隐藏任务（二级菜单找回）的轻量 Docker Web 管理面板。

## 功能特性

- **独立访问与密码门禁**：通过 `http://群晖IP:2345` 直接访问，无需先开群晖桌面；进入网页需密码验证（防爆破限流 + `HttpOnly` Cookie + 支持网页内改密）。
- **批量新增任务**：支持多行粘贴链接（`magnet:` / `thunder://` / `http(s)://` / `ed2k://` / `ftp://`）以及批量拖拽上传 `.torrent` 种子文件，支持解析预览、下载目录及子目录选择、创建后直接隐藏。
- **批量管理任务**：支持全选、反选、一键选已完成/失败，批量开始、暂停、重试、隐藏、删除（可选「同时删除群晖本地文件」）。
- **任务隐藏与二级菜单找回**：仅在 Web 端逻辑隐藏（持久化保存于 `./data/state.json`），底层迅雷继续正常下载；主列表与顶部统计自动屏蔽隐藏任务，可在「更多 → 隐藏任务」中随时查看、管理或取消隐藏。
- **原生迅雷兜底入口**：在「更多 → 原生迅雷界面」提供受同一密码保护的反向代理入口（`/native/`），方便偶尔扫码重新登录或修改迅雷限速/设置。

## 快速部署（群晖 DSM 7）

### 1. 获取镜像并启动

#### 方式 A：群晖 SSH 一键安装 / 一键更新（最推荐）

脚本内置 **GitHub 直连 + `ghfast.top` / `gh-proxy.com` / `ghproxy.net` / `gh.llkk.cc` / `ghproxy.cn` 等多个加速源并发测速**，自动选最快节点下载（掉速或失败自动切换下一个节点），并校验 `SHA256`。

首次安装：

```bash
curl -fsSL https://ghfast.top/https://raw.githubusercontent.com/ZHEQIUSHUI/xunlei-syno-web/main/scripts/update.sh | sudo PORT=2345 APP_PASSWORD='你的强密码' bash
```

以后一键更新（自动沿用已有容器的端口、密码与数据目录，不会丢失隐藏任务）：

```bash
curl -fsSL https://ghfast.top/https://raw.githubusercontent.com/ZHEQIUSHUI/xunlei-syno-web/main/scripts/update.sh | sudo bash
```

> 也可以先把脚本保存到群晖本地（如 `/volume1/docker/xunlei-syno-web/update.sh`），以后只需 `sudo bash /volume1/docker/xunlei-syno-web/update.sh`；如需手动指定节点或强制直连，可传 `GH_PROXY='https://你的加速源/'` 或 `GH_PROXY='direct'`。

#### 方式 B：手动从 GitHub Release 下载最新镜像

每次代码推送到 `main` 分支，GitHub Actions 会自动编译测试并覆盖更新 [`latest` Release](https://github.com/ZHEQIUSHUI/xunlei-syno-web/releases/tag/latest)：

1. 下载对应架构的镜像包（群晖常见 x86 机型选 `xunlei-syno-web-amd64.tar`，ARM64 机型选 `xunlei-syno-web-arm64.tar`）；
2. 在群晖 **Container Manager → 映像 → 新增 → 从文件添加** 导入 `.tar`（或通过 SSH 执行 `docker load -i xunlei-syno-web-amd64.tar`）；
3. 修改 `docker-compose.yml` 中的 `APP_PASSWORD` 后启动：

```bash
docker compose up -d --no-build
```

#### 方式 C：本地自行构建

编辑 `docker-compose.yml`，将 `APP_PASSWORD` 改为你的访问密码，然后在项目目录运行：

```bash
docker compose up -d --build
```

> 如果你的群晖网络拉取 Docker Hub 较慢，可以在构建时指定国内镜像源：
> ```bash
> docker build \
>   --build-arg GO_IMAGE=docker.m.daocloud.io/library/golang:1.22-alpine \
>   -t xunlei-syno-web:latest .
> docker compose up -d --no-build
> ```

### 2. 访问管理端

浏览器直接打开：

```text
http://你的群晖IP:2345
```

### 3. 挂载说明

`docker-compose.yml` 挂载的是官方迅雷 Socket 的**所在目录**：

```yaml
- /var/packages/pan-xunlei-com/target/var:/run/xunlei
```

这样可以避免官方迅雷套件重启或升级重建 `pan-xunlei-com.sock` 后出现断连，无需重启本容器。

### 4. 常见问题排查

- **提示「Socket 未就绪」**：确认群晖套件中心里的「迅雷」处于运行中，且 `ls -la /var/packages/pan-xunlei-com/target/var/pan-xunlei-com.sock` 存在。
- **提示「迅雷未扫码」**：点击右上角「更多 → 原生迅雷界面」，直接用手机迅雷扫码绑定账号，完成后返回管理端刷新即可。
- **忘记自建网页密码**：删除挂载数据目录中的 `state.json`（或编辑将 `"password_custom": false`）后重启容器，即重新生效 `APP_PASSWORD` 环境变量。
