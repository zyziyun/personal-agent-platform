# 两台机器部署：远程沙箱节点

把界面层与控制层放在一台机器，把 sandboxd 和全部用户沙箱放在另一台机器。下文把前者叫控制机，后者叫沙箱机。
两台机器之间走私网，例如 Tailscale 或 WireGuard，sandboxd 不对公网开放。

## 拓扑

| 位置 | 服务与数据 |
| --- | --- |
| 控制机 `<control-ip>` | UI :4991、control :4992、member gateway :4996、卷 `pa-control-data`、模型凭据、公网 tunnel |
| 沙箱机 `<sandbox-ip>` | sandboxd :4994、gateway relay :4996、owner 与成员的沙箱容器和它们的卷 |

所有宿主进程都只监听 loopback，再由私网代理转出去：控制机把 :4996 暴露给沙箱机，沙箱机把 :4994 暴露给控制机。
用 Tailscale 时可以用 `tailscale serve`，只在 tailnet 内可达，不要开 Funnel。

## 控制机

`var/deploy/pa.env`：

```dotenv
PA_LAYERS=ui,control
PA_COMPOSE_SANDBOX_NODES=local=http://<sandbox-ip>:4994
PA_COMPOSE_HOST_CODEX=on
```

节点名会写进数据库里的账号分配，上线后不要随意改名或清空；换机器时只改它的 URL。
节点令牌用 SSH 复制到沙箱机，权限 0600；模型长效凭据只留在控制机。
成员在自己的容器里访问 `host.docker.internal:4996`，由沙箱机的 relay 转回控制机的 gateway，gateway 再按账号附加凭据。
用户容器不挂宿主目录，也不挂 Docker socket。

## 沙箱机

装好 Node.js 24 与 Docker Desktop，检出同一个仓库并 `npm run build:server`。sandboxd 只依赖 `ws`。
`var/remote-node/sandbox.env`：

```dotenv
PA_SANDBOXD_BIND=127.0.0.1
PA_SANDBOXD_PORT=4994
PA_SANDBOXD_TOKEN_FILE=<repo>/var/remote-node/node-token.env
PA_SANDBOXD_DATA_DIR=<repo>/var/remote-node
PA_SANDBOXD_CONTAINER_HOST=127.0.0.1
PA_SANDBOXD_GATEWAY_BACKEND=http://<control-ip>:4996
PA_SANDBOXD_GATEWAY_BIND=127.0.0.1
PA_SANDBOXD_GATEWAY_PORT=4996
PA_SANDBOXD_IMAGES=ghcr.io/agent-infra/sandbox:1.11.0
PA_SANDBOXD_MEMORY=4g
```

在 macOS 上用一个 LaunchAgent 跑 sandboxd，例如标签 `ai.pa.sandboxd`，登录后自动启动并由 launchd 保活。
Docker Desktop 设为开机启动，并按用户数给 VM 分配内存与 CPU。笔记本要接电、开盖，可用 `caffeinate -s` 防止空闲休眠。
重启后要有人登录 macOS，Docker Desktop 与私网客户端启动后节点才可用。

只更新 sandboxd 时：在控制机的干净 worktree 里 `tsc -p tsconfig.server.json`，先备份沙箱机的 `dist/sandbox` 与 `dist/common`，
拷入新版本后 `launchctl kickstart -k gui/<uid>/ai.pa.sandboxd`。重启 sandboxd 不会重启用户容器，
但会让 gateway relay 和工作区连接断开几秒，先确认没有任务在跑。

## 资源限制

成员默认限定 2 CPU、1024 PID，使用独立 bridge 网络，禁用 NET_RAW，并由 `pa-network-guard` 设置内网隔离。
`PA_SANDBOXD_MEMORY` 决定新建容器的内存上限，改它要重启 sandboxd，只影响之后新建的容器。
已有容器在沙箱机上用 `docker update` 在线修改，再核对 `HostConfig.Memory`：

```bash
docker update --memory 4g --memory-swap 4g <精确容器名>
docker inspect --format '{{.Name}} {{.HostConfig.Memory}} {{.HostConfig.MemorySwap}}' <精确容器名>
```

## Intel 沙箱机与浏览器版本

基础镜像固定为 1.11.0，在 Intel 机器上用它的 amd64 平台。镜像自带的 Chromium 比控制面下发的新版浏览器旧；
`PA_BROWSER_BUILD_ARCH` 默认只给 aarch64 下发新版。把 ARM 机器上用过的浏览器资料迁到 Intel 机器前，
要先在容器里准备同版本的 amd64 Chromium，不能让旧资料直接在旧版浏览器下启动。
放进容器的程序目录必须归 root，不允许 `gem` 修改；包装器只设置库路径并执行 Chromium。

控制面核对运行中的浏览器时，会识别包装器实际 `exec` 的 Chromium 路径；`alignBrowserIdentity` 只解析 root
拥有且不可被组或其他用户写入的简单包装器。验收：在同一个真实沙箱连续运行两次身份核对，都应返回 `same`，
Chromium PID 与 starttime 不变。

迁移用户卷时，固定版 Codex、Claude Code 与文档工具要按新架构重新安装；工作区里用户自装的原生依赖要按项目重新构建。
迁入的浏览器卷只清理 `SingletonLock`、`SingletonSocket`、`SingletonCookie` 三个锁文件，再启动新浏览器。

## 检查

```bash
docker info --format '{{.NCPU}} {{.MemTotal}}'
docker ps -a --filter label=pa.managed=1
launchctl print gui/<uid>/ai.pa.sandboxd
curl -s http://127.0.0.1:4994/healthz
```

用户日志用 `docker logs <精确容器名>`。健康检查之外，还要实际验证账号登录、真实任务、终端 WebSocket、
浏览器与桌面、文件、编辑器和 Jupyter。

## 备份与回退

迁移前停掉控制面和所有执行，导出每个沙箱卷与 `pa-control-data` 的停止态 tar 和 SHA-256 清单，目录 0700、归档 0600。
目标机恢复前逐一核对 SHA-256。原机的容器和卷先保留为停止状态。

回退时先停控制面与远程执行，避免双写；远程已经产生的新文件和会话要先导出，不能直接丢弃。
把控制机的 `PA_LAYERS` 改回 `ui,control,sandbox`、节点地址改回本机，保留现有控制数据库，再重启接管旧容器。

## 验收清单

- 控制面 `/healthz` 的 ready 与 compatible 都是 true。
- 每个账号完成同名文件写读与清理、自己的终端 WebSocket；跨账号路径一律被拒绝；成员到 owner 与宿主私网、owner 到成员端口都被阻断。
- 文档工具 ready，能把一份临时 Word 转成 PDF。
- 对公网入口跑 `npm run smoke`。
- 真实浏览器检查桌面 1440 宽与手机 390、360 宽。
