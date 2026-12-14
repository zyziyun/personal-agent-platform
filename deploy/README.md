# 部署：三层镜像与 Docker Compose

Personal Agent 分三层，各自一个镜像，可以放在同一台机器，也可以分开放：

| 层 | 镜像 | 端口 | 职责 |
| --- | --- | --- | --- |
| 界面 ui | `pa-ui-image` | 4991 | 控制台静态文件 + 把 `/api` 原样转给控制面（网页与 API 同源） |
| 控制 control | `pa-control-image` | 4992、网关 4996 | 账号、任务、智能体、伴随站（工作区 origin）、沙箱回连的成员网关；数据在命名卷 |
| 沙箱 sandbox | `pa-sandbox-image` | 4994 | sandboxd：唯一持有 Docker 的组件，管理本机的沙箱容器 |

公网入口：主站（控制台）指向 ui 的 4991，伴随站（工作区）指向 control 的 4992。

## 单机

```bash
cp deploy/pa.env.example deploy/pa.env       # 按需填写；控制面的 PA_* 设置写进 PA_CONTROL_ENV_FILE
node deploy/pa.mjs init                       # 生成节点令牌（控制面与 sandboxd 共用）
node deploy/pa.mjs build                      # 构建三个镜像，打上版本与协议号 label
node deploy/pa.mjs up                         # 先校验镜像兼容，再 compose up 并等待全部健康
node deploy/pa.mjs refresh [ui]               # 只替换指定服务（默认 ui）为当前镜像；控制面和其上的任务不受影响
node deploy/pa.mjs ps | logs control | down
```

三个 Dockerfile 不写 `# syntax=docker/dockerfile:1`，用 Docker 自带的前端：写了就每次构建都去 Docker Hub 解析前端镜像，本机 Docker Desktop 拉镜像会卡死（2026-11 起多次，一次占住构建锁两小时）。需要更新语法的特性时再加回，并先确认能拉到。

构建 ui 镜像时会带上正在运行的 ui 镜像（`pa-ui-1` 用的那个，或 `PA_UI_PREVIOUS` 指定的）里最近 5 次构建的 `assets/` 文件（`deploy/ui-keep-assets.mjs`，各次构建的清单在 `dist/ui/.builds/`）：部署前打开、尚未刷新的控制台按需加载图表、Mermaid 等文件时仍拿得到自己那一版。边缘服务对不存在的 `/assets/` 文件回 404（不再回首页），页面加载这类文件失败时自动刷新一次（5 分钟内至多一次）。

首次启动在数据卷里生成 owner 密码：`docker compose -p pa exec control cat /data/owner-secret.txt`。
管理员命令在容器里运行，例如 `docker compose -p pa exec control node bin/create-user.mjs <账号>`。

owner 的任务可以跑在 ChatGPT 模型或 Claude Code（`PA_SECRET_CLAUDE_CODE`）上。
ChatGPT 默认关闭：控制面镜像自带 Codex CLI（与沙箱同版本），先执行 `node deploy/pa.mjs codex-login`，按提示在浏览器打开
链接、输入一次性代码完成登录（设备码登录；ChatGPT 设置里需允许 Codex 设备码授权），再在 `pa.env` 设 `PA_COMPOSE_HOST_CODEX=on`
并重启。这是这套部署自己的登录，存在数据卷的 `/data/codex-home`，由容器里的 Codex 自行刷新；不要把别处的 `~/.codex`
挂进来或拷进来——两边共用一个会轮换的 refresh token，先刷新的一方会让另一方掉线。`codex-login status` 查看登录状态。
其他凭据以只读文件挂载，镜像里不含任何密钥。

Google 登录配置：在 `PA_CONTROL_ENV_FILE` 指向的文件中设置 `PA_GOOGLE_CLIENT_ID`，
并在 `pa.env` 设置 `PA_SECRET_GOOGLE_OAUTH` 指向私有 `0600` env 文件
（`PA_GOOGLE_CLIENT_SECRET=...`）。Compose 将其只读挂载到 `/run/secrets/google-oauth`。
不设置 client ID 时不读取空 secret，Google 登录关闭。首次注册在现有账户总数不足 30 时免邀请码，达到 30 后需要一次性邀请码，详见
[Google 登录](../docs/google-login.md)。变更后构建 control/ui 镜像，检查 `busy`，仅刷新所需层。

Google 地图（可选）：在 `pa.env` 设置 `PA_SECRET_GOOGLE_MAPS` 指向私有 `0600` env 文件
（`PA_GOOGLE_MAPS_API_KEY=...`，Google Cloud 中开通 Maps Static API 与 Geocoding API，key 限制为这两项），
Compose 将其只读挂载到 `/run/secrets/google-maps`；不设置时地图卡片用 OpenStreetMap。

注册邮箱验证码（可选）：在 `pa.env` 设置 `PA_SECRET_RESEND` 指向私有 `0600` env 文件（`PA_RESEND_API_KEY=re_...`），
Compose 将其只读挂载到 `/run/secrets/resend`；发件地址 `PA_MAIL_FROM` 写在 `PA_CONTROL_ENV_FILE` 指向的文件里，
域名须先在 Resend 验证。不设置时邮箱注册不发验证码（控制面启动日志警告一次）。改后重建并刷新 control 与 ui。

## 多机

每台机器只跑自己那一层，`PA_LAYERS` 指定：

- **沙箱机**：`PA_LAYERS=sandbox`。sandboxd 的 4994 只应发布到控制面可达的私网地址（如 Tailscale/WireGuard），
  跨公网时放在 TLS 反向代理后面（控制面支持 `https://` 节点地址）。控制面不在这台机器上时，设
  `PA_SANDBOXD_GATEWAY_BACKEND`（控制面网关地址）并发布中继端口，让本机沙箱照旧通过
  `host.docker.internal:<网关端口>` 回连控制面。
- **控制机**：`PA_LAYERS=control`，`PA_COMPOSE_SANDBOX_NODES=local=http://<节点1>:4994,big=http://<节点2>:4994`。
  已有账号留在第一个节点（卷在那里），新账号放到剩余内存最多的节点；分配记录在根库 `meta` 的
  `sandbox_node:<账号>`，节点从配置中消失时该账号直接报错，不会在别处重建。
- **界面机**：`PA_LAYERS=ui`，`PA_CONTROL_URL=http://<控制机>:4992`。

所有机器使用同一个节点令牌文件（`PA_SECRET_NODE_TOKEN`）。控制面只有一个实例。

## 版本兼容

兼容契约在 `src/common/version.ts`：控制面提供的 API 版本（和仍兼容的最低版本）、sandboxd 讲的节点协议、
控制面能驱动的协议范围。每个镜像都带这些 label：

- `node deploy/pa.mjs check`（`up` 前自动执行）读本机要跑的镜像 label，组合不兼容就拒绝启动；
- 运行时再握手一次：控制面拒绝协议不在范围内的节点（`/healthz` 的 `compatible`），ui edge 只在控制面
  提供它需要的 API 时健康，网页在版本不匹配时顶部提示刷新或更新；
- 因此 `up --wait` 会在任何一层不兼容时失败，而不是半可用。

升级不兼容的协议时，先让新控制面同时支持新旧两个版本（放宽范围），再逐台升级沙箱节点，最后收窄范围。

## 数据卷

```bash
node deploy/pa.mjs export-data /path/to/backup   # 控制面停止时，把数据卷拷出（备份、回退、换机器）
node deploy/pa.mjs import-data /path/to/var      # 控制面停止时，把一个数据目录拷进数据卷
```

从宿主进程部署迁过来时，设 `PA_SEED_DATA_FROM=var`：`run`（`bin/serve` 的 compose 模式）在数据卷还没有数据库时，
先在什么都没运行的时刻把这个目录拷进卷，再启动；卷里已有数据库就不会再动它。

## 已知限制

- 只在 macOS + Docker Desktop 上验证过。Linux 机器需要 `PA_COMPOSE_SANDBOXD_ADD_HOST_GATEWAY=1`，且 sandboxd
  需要能连到沙箱发布在本机回环上的端口（`network_mode: host` 或相应网络设置），尚未实测。
- 控制面是单实例；按账号分片的多实例尚未实现。
- 打包成原生 App（Tauri）还需要：App 内的 token 登录、实时事件与图片链接的鉴权、工作区在原生窗口打开、原生通知。
