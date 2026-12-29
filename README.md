# Personal Agent

Personal Agent 是一个自托管的个人智能体控制台。每个账号拥有独立的
[agent-infra/sandbox](https://github.com/agent-infra/sandbox) 容器与常驻的 Codex 智能体：你在一个主会话里提出请求，
智能体在沙箱中使用终端、文件、浏览器、编辑器与笔记本完成任务，并把结果回报到对话中。桌面与手机功能对等。

它面向个人或受信任的小团队，部署在自己的机器上、通过自己的域名访问，不提供公共 demo。

## 课程版说明

这个仓库是 AI system design 课程的教学平台，课上用它讲 control plane、sandbox node、member model gateway、多租户隔离与 agent 执行模型。代码与测试完整可跑，默认配置只面向本机开发。

### 默认端口

| 组件 | 环境变量 | 默认值 |
| --- | --- | --- |
| UI edge 控制台 | `PA_UI_PORT`，edge 自身用 `PA_EDGE_PORT` | 4991 |
| control plane 与 workspace origin | `PA_PORT` | 4992 |
| sandboxd | `PA_SANDBOXD_PORT` | 4994 |
| member model gateway | `PA_MEMBER_MODEL_PORT`，sandboxd 中继用 `PA_SANDBOXD_GATEWAY_PORT` | 4996 |
| keyboard bridge，可选 | `PA_KEYBOARD_BRIDGE_PORT` | 4997 |
| TTS 服务示例，可选 | `deploy/tts/deploy.sh` | 4998 |
| owner sandbox 容器发布端口 | `PA_SANDBOX_PORT` | 19081，成员容器依次用 19082 起 |

Docker 资源名：owner 容器 `pa-sandbox`，成员容器 `pa-user-<散列>`，命名卷 `pa-workspace`、`pa-codex`、`pa-browser`，管理标签 `pa.managed=1`，compose 项目 `pa`，网络 `pa-net`，镜像 `pa-ui-image`、`pa-control-image`、`pa-sandbox-image`。

### 安装与启动

前置条件：Node.js 24 或更高版本、Docker Desktop、Python 3。

```bash
cd personal_agent_platform
npm ci
npm run typecheck && npm test     # 测试自带 fake sandbox 和 fake node，不需要 Docker
cp .env.example .env
npm run build
mkdir -p var && printf 'PA_SANDBOX_NODE_TOKEN=%s\n' "$(openssl rand -hex 32)" > var/sandbox-node.env && chmod 600 var/sandbox-node.env

PA_SANDBOXD_TOKEN_FILE=var/sandbox-node.env node dist/sandbox/index.js &   # sandboxd :4994
node --env-file=.env dist/control/index.js &                                # control :4992
node src/ui/edge.mjs                                                        # UI edge :4991
```

打开 <http://localhost:4991>，owner 密码在 `var/owner-secret.txt`。sandbox 镜像固定为 `ghcr.io/agent-infra/sandbox:1.11.0`，可以提前 `docker pull`。也可以走 Docker Compose：`cp deploy/pa.env.example deploy/pa.env`，再依次运行 `node deploy/pa.mjs init`、`build`、`up`。

### 需要外部账号的功能

- 模型凭据，必需其一：已登录的 Codex CLI，即 ChatGPT 账号，或者 Claude Code 的 `CLAUDE_CODE_OAUTH_TOKEN` 或 Anthropic API key。只用 Claude Code 时设置 `PA_HOST_CODEX=off`。
- 邮箱注册验证码：Resend API key，`PA_RESEND_API_KEY`，发件域名要在 Resend 验证。
- Google 登录：Google Cloud OAuth client，`PA_GOOGLE_CLIENT_ID`、`PA_GOOGLE_CLIENT_SECRET`、`PA_GOOGLE_REDIRECT_URI`。Apple 登录：Apple Developer 账号与 `PA_APPLE_CLIENT_ID`。
- 地图卡片：Google Maps Platform key，缺省时用 OpenStreetMap。GIF 出图：OpenAI API key。Jev 决策：Typesafe API key。
- iOS 推送：Apple Developer 的 APNs key。Home Assistant、知识库 MCP、网络打印机都要各自的服务地址与 token。
- 公网访问：两个自己的域名，填进 `PA_PRIMARY_HOST` 和 `PA_WORKSPACE_HOST`，以及 Cloudflare Tunnel 之类的反向代理。

### 占位值

域名与 bundle id 都是中性占位，自己部署或打包 native app 前要换成自己的值：

- 域名：`agent.personalagent.example`、`agent-workspace.personalagent.example`，邮箱 `noreply@personalagent.example`、`feedback@personalagent.example`。
- iOS、Android、macOS bundle id 与 APNs topic：`dev.personalagent.example`，由 bundle id 生成的 Keychain service `dev.personalagent.example.device-tools`，Android 包名 `dev.personalagent.example`。
- 原生登录回调 scheme：`personalagent://auth`。
- Apple Developer team：`YOURTEAMID`，位于 `src/ui/tauri/src-tauri/tauri.conf.json` 与 Xcode project。

## 特性

- **五种界面语言**：简体中文、英文、西班牙文、繁体中文与日文；所有账号的配置页可切换，服务器写给人看的文字同样支持这五种。
- **一个主会话，多个任务**：请求自动派发为并行执行的任务，相关补充追加到原任务；支持追问、引用、停止与断线续传。
- **独立沙箱**：每个账号一个容器、独立数据卷与浏览器；沙箱不挂载宿主目录或 Docker socket，成员网络与资源受限。
- **人机协作的浏览器**：标签页按任务归属，可随时接管；登录、支付等关键步骤交还给人，密码器代填凭据且不暴露给模型。
- **多执行器**：默认 Codex（ChatGPT 登录），可切换 Claude Code；成员使用管理员分配的模型，凭据只留在宿主侧。
- **丰富的结果呈现**：图文混排、商品与地图卡片、SVG / Mermaid 图、Office 与 PDF 预览、公开分享网页。
- **自动化**：定时与循环任务、每日推送、手机通知（Web Push）、语音输入与语音配件。
- **可选集成**：知识库 MCP、Home Assistant、邮件、Jev 决策、AI 出图。
- **三层可分离部署**：界面、控制、沙箱各自一个镜像，可同机或分机运行，上线前与运行时都校验版本兼容。

完整行为说明见 [功能说明](docs/FEATURES.md)。

## 架构

```
Browser ── console host ──> ui (:4991) ── /api ──┐
Browser ── workspace host ───────────────────────┴─> control (:4992, gateway :4996)
                                                        │  node protocol + token
                                                        v
                                                     sandboxd (:4994) ── Docker
                                                        │
                                                        v
                                                     per-account sandbox container
                                                     (Codex / Claude Code, browser, terminal, editor, notebook)
```

| 层 | 代码 | 职责 |
| --- | --- | --- |
| 界面 | `src/ui` | React 中文控制台；`edge.mjs` 提供静态文件并把 `/api` 原样转给控制层 |
| 控制 | `src/control` | 账号与鉴权、任务与派单、智能体会话、工作区代理、成员模型网关；不直接访问 Docker |
| 沙箱 | `src/sandbox` | sandboxd：按校验过的参数管理沙箱容器，只提供固定操作，每个请求都需节点令牌 |
| 共享 | `src/common` | 节点协议、兼容版本号、日志与密钥读取 |

控制台与工作区是两个不同 origin，都要求登录；AI 生成的内容只出现在工作区 origin。设计细节见 [架构与安全边界](docs/ARCHITECTURE.md)。

### 交互式架构图

[`docs/architecture-atlas.html`](docs/architecture-atlas.html) 把平台画成七页可交互的图，帮助学员对照架构读源码：
先在图上看清一个模块的位置和它的输入输出，再直接读到实现它的那段代码。七页依次是整体架构、请求流、浏览器接管、
浏览器生命周期、沙箱、网络规则，以及延伸阅读（模型网关、工具与 Skills、两个 origin）。

打开方式：GitHub 只显示 HTML 源码，请克隆仓库或下载这个文件，再用浏览器打开，不需要安装依赖或启动服务；
也可以直接看[在线版](https://wangqian2149185.github.io/pages/agent-platform.html)。

| 操作 | 效果 |
| --- | --- |
| 指向方块或箭头 | 代码窗口显示说明、文件路径与对应源码 |
| 点击方块或箭头 | 固定当前内容，方便滚动阅读；按 Esc 取消 |
| 点击图上方的编号或左右箭头 | 沿主流程一步步看 |
| 点击代码窗口里的文件标签 | 切换同一模块的不同源码片段，可复制或在 GitHub 上打开 |
| 右上角按钮 | 切换左右或上下布局、中文或英文；分隔条可拖动 |

图中源码是提交 `b9a02aa` 的快照，不随仓库自动更新；与当前代码不一致时以仓库为准。

## 快速开始

### Docker Compose（推荐）

只需要 Docker。三个镜像一条命令起齐：

```bash
cd personal_agent_platform
cp deploy/pa.env.example deploy/pa.env      # 填写域名等设置
node deploy/pa.mjs init                      # 生成节点令牌
node deploy/pa.mjs build                     # 构建三个镜像
node deploy/pa.mjs up                        # 校验兼容后启动，等待全部健康
```

模型登录、多机部署、升级与备份见 [部署文档](deploy/README.md)。

### 宿主机进程

前置条件：Node.js ≥ 24、Docker，以及模型凭据——已登录的 Codex CLI（`codex login`），或 Claude Code 凭据
（`PA_CLAUDE_CODE_SECRETS_FILE`）并设置 `PA_HOST_CODEX=off`。

```bash
cd personal_agent_platform
npm ci
cp .env.example .env
npm run build
mkdir -p var && printf 'PA_SANDBOX_NODE_TOKEN=%s\n' "$(openssl rand -hex 32)" > var/sandbox-node.env && chmod 600 var/sandbox-node.env

PA_SANDBOXD_TOKEN_FILE=var/sandbox-node.env node dist/sandbox/index.js &   # 沙箱层 :4994
node --env-file=.env dist/control/index.js &                                # 控制层 :4992
node src/ui/edge.mjs                                                        # 界面层 :4991
```

首次启动会把 owner 密码写入 `var/owner-secret.txt`（0600）。本机访问：

- 控制台：<http://localhost:4991>
- 工作区：<http://127.0.0.1:4992>

```bash
curl -s http://127.0.0.1:4992/healthz   # 控制层（compatible 表示能驱动沙箱节点）
curl -s http://127.0.0.1:4991/healthz   # 界面层
```

公网部署时，必须把 `PA_PRIMARY_HOST` / `PA_WORKSPACE_HOST` 设为自己的两个域名（`.env.example` 中为占位值）。

## 账号

- 一个 owner 负责配置；member 由管理员用 `bin/create-user.mjs` 创建，或用邮箱（或 Google）自行注册：现有账户总数（含 owner）不足 30 时无需邀请码，达到 30 后需使用 owner 生成的一次性邀请码。
- 每个账号的任务、对话、沙箱、浏览器与数据库相互隔离；member 固定使用管理员分配的模型（`bin/set-user-model.mjs`），看不到配置与模型信息。
- 地址按账号区分：控制台 `/u/<用户名>`，工作区 `<工作区域名>/u/<用户名>/`。

详见 [功能说明 · 账号与权限](docs/FEATURES.md#3-账号与权限)。

## 安全模型

- 运行用户代码的沙箱从不挂载宿主 home、workspace 或 `docker.sock`；只有不运行用户代码的 sandboxd 持有 Docker，并只以固定参数调用。
- 模型凭据留在宿主：控制面只向沙箱提供访问 token 或按账号的网关能力地址，refresh token 与 owner 凭据不进入沙箱。
- 沙箱内 Codex 关闭 Apps、插件与远程插件，MCP 只允许受管策略中的精确地址。
- 控制台与工作区分属不同 origin，cookie 独立；所有写操作校验 Origin 与 CSRF，未登录请求一律 401（公开分享页除外）。
- 容器共享宿主内核，这不是虚拟机级隔离。

## 开发

```bash
npm run typecheck && npm test   # 提交前必跑；测试自带假沙箱，无需 Docker
npm run build                   # 修改前端或服务端后重新构建
```

开发模式、测试分层与验收要求见 [开发与测试](docs/DEVELOPMENT.md)。

## 文档

| 文档 | 内容 |
| --- | --- |
| [功能说明](docs/FEATURES.md) | 各功能的产品行为与实现要点 |
| [配置参考](docs/CONFIGURATION.md) | 全部环境变量与默认值 |
| [部署](deploy/README.md) | 三层镜像、Docker Compose、多机、版本兼容、数据卷 |
| [架构与安全边界](docs/ARCHITECTURE.md) | 两个 origin、会话与 CSRF、执行模型、token 边界 |
| [交互式架构图](docs/architecture-atlas.html) | 七页中英文架构图，指向方块或箭头即可看到对应的文件路径与源码（`b9a02aa` 的快照）；下载后用浏览器打开 |
| [运行手册](docs/RUNBOOK.md) | 部署后的启停、健康检查、凭据、故障处理 |
| [开发与测试](docs/DEVELOPMENT.md) | 本地开发、测试分层、验收要求 |
| [沙箱能力清单](docs/SANDBOX-CAPABILITIES.md) | 固定沙箱镜像的接口与原生界面 |
| [移动端 App](src/ui/tauri/README.md) | iOS / Android 外壳（Tauri 2） |
| [项目规范](AGENTS.md) | 贡献与维护约束 |

## 已知限制

- 只在 macOS + Docker Desktop 上完整验证；Linux 需要额外网络设置（见部署文档）。
- 控制面为单实例。
- 沙箱镜像固定为 `ghcr.io/agent-infra/sandbox:1.11.0`，不自动升级；沙箱内 Codex CLI 是持久卷中的固定版本，升级步骤见运行手册。
- JupyterLab 首次加载会出现第三方 widget 的前端告警，内核执行不受影响。

## 运行时标识

容器名 `pa-sandbox`（成员为 `pa-user-<散列>`）、命名卷 `pa-workspace` / `-codex` / `-browser`、Docker 标签 `pa.managed=1`、
compose 项目 `pa`（网络 `pa-net`、卷 `pa-control-data`）、数据库文件 `personal-agent.sqlite`、cookie 前缀 `pa_` 与环境变量前缀 `PA_`。
部署后再改这些名字会丢数据或中断服务。
