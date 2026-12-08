# agyssh

**中文** · [English](README.en.md)

网页前端 + Node.js 网关，通过 **SSH** 连接到远端 Linux，用 **ACP（Agent Client Protocol）** 驱动远端**未修改的官方 `agy`**（Google Antigravity CLI）。

```
浏览器（opencode web 风格 UI）
   │  WebSocket（JSON）
   ▼
Gateway 网关（Node.js + ssh2）
   │  SSH 长连接，复用 exec channel
   ▼
远端 Linux：agy-runner（强制命令）
   └─ agy acp --stdio   ← 用远端已登录的会话，凭证不离开这台机器
```

**凭证从不出远端**：网关不读、不复制、不转发 Antigravity OAuth token，浏览器也接触不到。

> 合规依据与代码里的硬约束见 [`docs/COMPLIANCE.md`](docs/COMPLIANCE.md)。**部署前请读一遍。**

## 特性

- opencode web 风格的聊天界面：会话列表、流式输出、思考过程折叠、工具调用卡片（输入/输出/diff）、计划清单、权限确认弹窗、斜杠命令补全、模型 / 思考级别 / 模式切换。
- 断线重连：网关为每个会话保留事件环形缓冲，浏览器重连后按 `seq` 续传，未回答的权限请求会重发。
- **读历史不启动 agent**：点开已保存的对话只读网关自己的 transcript（秒开），发出第一条消息时才连接 `agy acp`。
- **活会话上限 `sessions.maxLive`（默认 3）**：超出时淘汰最久未用的 agent 进程（对话留在磁盘上，下次 `session/load` 恢复）；正在被浏览器 attach 或正在跑回合的不淘汰。
- 会话列表是 agent 自己 `/resume` 选择器的 1:1 复刻（只读 `CLI` 标签，顺序不重排）；改名走 agent 的 TUI（`/resume` → `title:` 过滤 → F2），删除走 `agy conversations clean`，配额走 `agy usage --json`。
- 右侧可拖拽的终端面板（当前对话的原生 `agy` TUI，SSH PTY）；终端进程随网关退出一起结束，不留孤儿。
- 登录页 + 24 小时会话：访问令牌只能用来登录，之后浏览器带的是 HMAC 签名的 HttpOnly cookie，过期自动失效。
- 远端 SSH key 被 `authorized_keys` 的 `command=` 锁死，只能启动 `agy acp`，拿不到 shell、不能转发端口。

## 快速开始

### 1. 装依赖

```bash
npm install
cp config.example.json config.json
```

### 2. 远端准备

远端机器需要已经装好 `agy` 并完成登录（`~/.gemini/antigravity-cli/antigravity-oauth-token` 存在）。

在**网关机**上生成专用密钥：

```bash
ssh-keygen -t ed25519 -f ./agyssh_key -N '' -C agyssh-gateway
```

把 `agyssh_key.pub` 拷到远端，然后在**远端**执行：

```bash
sudo ./remote/install-remote.sh /path/to/agyssh_key.pub agyweb /srv
```

它会创建用户、安装 `agy-runner`、并写入这样一行 `authorized_keys`：

```
restrict,pty,command="/opt/agy-web/agy-runner" ssh-ed25519 AAAA... agyweb
```

> 如果 `agy` 是在你自己的账号下登录的，直接用那个账号当 `agyweb`，不要新建用户——`agy` 的登录状态在 `~/.gemini/` 里。

### 3. 配置网关

```jsonc
{
  "server": {
    "host": "127.0.0.1",      // 只监听本机，配合 SSH 隧道访问
    "port": 8977,             // 换成一个空闲端口：ss -ltn | grep 8977
    "authToken": ""           // 监听非 loopback 地址时必填，否则拒绝启动
  },
  "ssh": {
    "mode": "ssh",
    "host": "203.0.113.10",
    "port": 22,
    "username": "agyweb",
    "privateKeyPath": "/etc/agyssh/agyssh_key",
    "hostFingerprint": "SHA256:...",   // 建议填，固定主机密钥
    "runner": "/opt/agy-web/agy-runner",
    "useRunner": true,
    "workdirRoot": "/srv",
    "defaultWorkdir": "/srv/work"
  },
  "acp": {
    "agentBinary": "agy",
    "authMethod": "oauth-personal"
  }
}
```

拿主机指纹：`ssh-keyscan -p 22 203.0.113.10 | ssh-keygen -lf -`

### 4. 启动

```bash
npm start
# 打开 http://127.0.0.1:8977
```

从别的机器访问（推荐做法，保持 loopback 监听）：

```bash
ssh -N -L 8977:127.0.0.1:8977 you@gateway-host
```

## 局域网直接访问

默认只监听 `127.0.0.1`，局域网访问不到。要让局域网其他设备直接连，需要两件事：

**① 换端口**（先确认空闲）：

```bash
ss -ltn | grep 8977     # 没输出 = 空闲
```

**② 绑局域网 + 必须设访问令牌**。Antigravity ToS §6(c) 禁止把额度共享给别人，所以网关在「非 loopback 且没有 authToken」时会**拒绝启动**：

```bash
openssl rand -base64 32     # 生成一个令牌
```

```jsonc
{
  "server": {
    "host": "192.0.2.10",          // 本机局域网 IP；写 "0.0.0.0" 则监听所有网卡
    "port": 8977,
    "authToken": "把上面生成的令牌粘进来"
  }
}
```

```bash
ip -4 addr show | grep -oP '(?<=inet\s)\d+(\.\d+){3}' | grep -v '^127\.'   # 查本机局域网 IP
npm start
```

然后在局域网其他设备上打开 `http://192.0.2.10:8977/`，会跳到登录页，粘贴 `server.authToken` 即可。

登录后浏览器拿到一个 HttpOnly 的会话 cookie，有效期 `server.sessionTtlHours`（默认 24 小时），过期后页面自动跳回登录页；顶栏「退出」会清掉它。

老链接 `/?token=你的令牌` 仍然可用：网关会把它换成一次会话，然后把 token 从地址栏里去掉。

> 建议把 `host` 写成具体的局域网 IP 而不是 `0.0.0.0`——这样不会意外暴露到其他网卡（比如公司 VPN、容器桥接）。
> 令牌用完记得 `chmod 600 config.json`，别提交进 git（已在 `.gitignore` 里）。

## 配置项

| 键 | 说明 |
|---|---|
| `server.host` / `port` | 监听地址。**非 loopback 且没有 `authToken` 时网关拒绝启动**（§6(c) 不允许共享额度） |
| `server.authToken` | 访问令牌，**只能用来登录**（`POST /api/login`）。不填且监听非 loopback 时网关拒绝启动 |
| `server.sessionTtlHours` | 登录会话有效期（默认 24）。会话是 HMAC 签名的 cookie，过期后 API / WebSocket 一律 401 |
| `sessions.maxLive` | 同时存活的 `agy acp` 进程上限（默认 3）。调大等于更像自动化流量，**不建议**（见 `docs/COMPLIANCE.md`） |
| `acp.defaultThoughtLevel` | 新会话的思考强度（默认 `medium`）。已保存的会话保留它自己的值 |
| `ssh.mode` | `ssh`（生产）或 `local`（本机直接跑 agy，开发用） |
| `ssh.hostFingerprint` | 固定远端主机密钥（SHA256 base64，可带 `SHA256:` 前缀） |
| `ssh.useRunner` | `true` 用远端强制命令脚本；`false` 直接 `cd <workdir> && agy acp --stdio` |
| `ssh.workdirRoot` | 允许传给 agent 的工作目录根路径，之外的路径一律拒绝 |
| `acp.authMethod` | `oauth-personal` / `gemini-api-key` / `agent-platform` |
| `acp.env` | 传给 agent 的环境变量（仅 runner 允许的名字，且值必须匹配安全字符集） |
| `acp.autoApprove` | 自动批准工具权限。**默认 false**，建议保持——人类应该自己批准 |
| `compliance.maxPromptsPerMinute` | 每会话每分钟 prompt 上限，防止被当成无人值守的自动化驱动 |
| `compliance.auditLog` | 审计日志路径（默认 `data/audit.log`） |

## 换认证方式（更稳）

被封过的话，官方 collaborator 明确推荐的「个人 harness 合规路径」是 API key 或 Vertex：

```jsonc
"acp": {
  "authMethod": "gemini-api-key",
  "env": { "GEMINI_API_KEY": "AIza..." }
}
```

或 Vertex：

```jsonc
"acp": {
  "authMethod": "agent-platform",
  "env": { "GOOGLE_CLOUD_PROJECT": "my-project", "GOOGLE_CLOUD_LOCATION": "us-central1" }
}
```

> 通过 runner 传 API key 会走 `SSH_ORIGINAL_COMMAND`（不会进远端进程列表），但它会以明文出现在网关的 `config.json` 里——请确保该文件权限是 `0600`。

## 本地开发

```bash
# 本机直接跑 agy（不经过 SSH）
cat > config.json <<'EOF'
{
  "server": { "host": "127.0.0.1", "port": 8977 },
  "ssh": { "mode": "local", "workdirRoot": "/tmp/agywork", "defaultWorkdir": "/tmp/agywork" },
  "acp": { "agentBinary": "agy" }
}
EOF
mkdir -p /tmp/agywork && npm start

# 端到端冒烟测试（模拟浏览器走 WebSocket）
node tools/e2e.mjs 8977 "reply with exactly: PONG"
node tools/e2e.mjs 8977 "hi" "model=gemini-4-carbon"
```

`tools/fake-agent.mjs` 是一个假 ACP agent，用来确定性地触发真实 `agy` 不一定触发的路径（权限请求、凭证路径拒绝）。

## 远端 runner 的安全边界

`remote/agy-runner` 只接受 `workdir=` / `auth=` / `env_<NAME>=` 三种参数，值必须匹配 `^[A-Za-z0-9._/@:+=-]+$`。实测拒绝：

| 输入 | 结果 |
|---|---|
| `workdir=/etc` | `workdir must live under /srv` |
| `workdir=/srv/work;id` | `unsafe workdir` |
| `workdir=/srv/work/../../etc` | `workdir must not contain ..` |
| `workdir=/srv/work shell=bash` | `unsupported argument: shell=bash` |
| `env_LD_PRELOAD=/tmp/x.so` | `env var not allowed: LD_PRELOAD` |

## 已知限制

- 没有实现 ACP 的 `terminal` 能力（不 advertise），所以 `agy` 用自己的原生工具在远端执行命令——这是想要的行为。
- 活会话由 `sessions.maxLive` 的 LRU 池管着，但没有按空闲时间回收；`acp.idleTimeoutMs` 还没接入。
- 网关自己的 transcript 是权威历史：agent 侧重放的上下文会被丢弃，所以在别处（比如远端 TUI）继续过的对话，网页里看不到新增的那部分。
- 只支持文本 prompt；ACP 的图片 / 音频 / embedded context 还没接。
- `session/list`、`session/resume`、`session/fork` 等 agy 已声明的能力尚未在 UI 里暴露。

## 目录

```
gateway/
  index.js       HTTP + WebSocket + 静态文件 + 鉴权
  sessions.js    会话管理、agent 进程拉起、ACP 请求处理
  acp.js         ACP JSON-RPC 客户端
  ssh.js         ssh2 连接管理 + 远端文件读写
  compliance.js  凭证路径黑名单、限速、审计
  config.js      配置加载与启动校验
  store.js       会话记录持久化
web/             前端（无构建步骤，原生 ES module）
remote/          agy-runner + 远端安装脚本
tools/           e2e 冒烟测试、假 agent、协议探针
docs/            合规说明
```

## 许可

本项目 [MIT](LICENSE)。仓库里直接带的第三方资源保留它们各自的许可（见下）。

## 第三方资源

仓库里直接带了这些（都有各自的宽松许可，发布时保留原许可文本）：

| 路径 | 来源 | 许可 |
|---|---|---|
| `web/vendor/xterm.js`、`xterm.css` | [xterm.js](https://xtermjs.org/) 5.5 | MIT |
| `web/vendor/addon-canvas.js` | `@xterm/addon-canvas` 0.7 | MIT |
| `web/fonts/Inter.ttf` | [Inter](https://rsms.me/inter/) | SIL OFL 1.1 |

运行时依赖只有 `ssh2` 和 `ws`（`npm install` 装）。**注意**：`ssh2` 带原生模块，换 Node 大版本后要 `npm rebuild ssh2 cpu-features`，否则启动时会段错误。
