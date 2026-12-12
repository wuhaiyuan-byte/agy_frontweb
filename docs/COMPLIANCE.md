# 合规说明

本项目把浏览器接到**远端 Linux 上未修改的官方 `agy`**（Antigravity CLI），通过 Agent Client Protocol（ACP）驱动它。

> 原文核对日期：**2026-12-06**（<https://antigravity.google/terms>、<https://antigravity.google/docs/faq>）。
> 条款在 2026 年下半年改过一次，以后还可能再改。上线前请重新核对。

## 结论先说

**ACP 是条款里被点名允许的接口，不是灰色地带。** 本项目的架构落在「允许」那一段：
一个第三方 UI（网页）通过 ACP 包装未修改的 `agy`，由人在浏览器里逐条驱动。

## 依据一：Google Antigravity Additional Terms §6（现行原文）

禁止的部分：

> Do not abuse, harm, interfere with, or disrupt the Service. This includes, but is not limited to:
> (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within third-party software, tools, or services outside the official Antigravity runtime;
> (b) modifying or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend; or
> (c) sharing, pooling, or reselling individual entitlements across multiple users.

允许的部分（**ACP 在第一个例子**）：

> However, running the unmodified Antigravity harness through its supported interfaces—such as **wrapping it with a third-party user interface (e.g., via agent client protocol)**, calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms (such as custom agents, MCP servers, skills, rules, hooks, plugins, or supported prompt extensions)—**is permitted**. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement.

## 依据二：官方 FAQ（现行原文）

问题标题里直接点名了 OpenCode：

> **Can I use third-party software (such as Claude Code, OpenClaw, or OpenCode) with my Antigravity account?**
>
> Running the unmodified Antigravity harness through its supported interfaces is permitted—including **wrapping it with a third-party UI (for example, via Agent Client Protocol)**, calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode, or configuring it through supported customization and extension mechanisms…

## 依据三：Google collaborator 的逐条答复

[issue #1493](https://github.com/google-antigravity/antigravity-cli/issues/1493)（2026-11-12，官方 collaborator `manirajc`）：

> agy acp is not restricted to a fixed list of code editors. **Any interactive ACP v1 client**, including editors like Zed, JetBrains IDEs, and Xcode as well as **custom or non-editor interactive ACP UIs**, may launch the unmodified agy acp binary **when a human user is directly driving the session**. What is not permitted under consumer sign-in (oauth-personal) is using agy acp as a backend worker inside a third-party coding agent, autonomous agent harness, or background orchestrator.

> The boundary on consumer plans is defined by **how the session is driven**, not by whether the UI is a traditional text editor or whether you manually approve every individual tool call.

> unauthorized third-party harness or **automated agent traffic** on consumer OAuth is subject to **automated abuse enforcement, rate limiting, or account suspension** under Section 6.

### 由此得出的三条硬边界

| # | 边界 | 本项目 |
|---|---|---|
| 1 | **必须是人直接驱动**：prompt 由人在 UI 里写、会话由人监督 | prompt 只能从已鉴权的浏览器 WebSocket 进入；没有定时任务、任务队列、批量接口或脚本 API |
| 2 | **不能是后台 worker**：不得让另一个 agent / 自动循环 / 后台队列替你生成 prompt | 网关不生成任何 prompt；`PromptGuard` 限速 + 审计 |
| 3 | **不能像自动化**：一个人不会同时开十几个 agent 会话 | `sessions.maxLive = 3` 硬上限（见下） |

## 代码里对应的硬约束

| 条款 | 约束 | 落地位置 |
|---|---|---|
| §6(a) 不直接使用凭证 | 网关**从不**读取、复制、转发 Antigravity OAuth token；`agy` 在远端用自己已登录的会话。UI 的文件读写代理有凭证路径黑名单，防止有人借 UI 把 token 捞出来 | `gateway/compliance.js` `assertNotCredentialPath()` |
| §6(b) 不改 runtime、不做裸模型代理 | 只启动官方 `agy` 二进制；**不**提供任何 `/v1/chat/completions` 之类的模型 API；**不**注入或覆盖 system prompt；prompt 原样透传 | `gateway/sessions.js` `#spawnAgent()`；`gateway/index.js` 里没有任何 HTTP 发消息接口 |
| §6(c) 不共享额度 | 单用户设计：无注册、无多用户、无邀请。未配置 `server.authToken` 时**拒绝**监听非 loopback 地址；WebSocket 强制同源校验；同时在线浏览器上限 `compliance.maxConcurrentClients` | `gateway/config.js` `loadConfig()`；`gateway/index.js` `authorized()` 与 upgrade 处理 |
| **登录即会话** | 访问令牌**只能用来登录**（`POST /api/login`）。登录后浏览器拿到的是 HMAC 签名的 `agyssh_session` cookie（HttpOnly、SameSite=Strict），有效期 `server.sessionTtlHours`（默认 **24 小时**）；过期后 API/WS 一律 401，页面跳回 `/login.html`。令牌本身不再直接鉴权 API/WS，所以泄漏的 cookie 会自己失效。`?token=` 老链接和旧版遗留的 `agyssh_token` cookie 会被换成一次会话，然后从 URL 里去掉。登录成功 / 失败 / 退出都写审计（`auth_login` / `auth_failed` / `auth_logout`） | `gateway/auth.js` `issueSession()` / `verifySession()` / `matchesToken()`；`gateway/index.js` `/api/login` `/api/logout` `/api/auth` 与页面跳转；`web/login.html` + `web/login.js`；`web/auth.js` `apiFetch()` |
| **边界 1** 人类直接驱动 | **打开页面不启动任何 agent**：会话由用户发出的第一条消息创建（`state.pendingPrompt`），页面加载、刷新、切换都不产生进程 | `web/app.js` `submit()` / `connect()` |
| **免审批** 是会话级的、默认关 | 输入框右侧的「免审批」开关只作用于当前会话（默认关），由人显式打开；打开后网关用 agent 自己给的 `allow_once` 选项应答授权请求，并继续写审计（`auto_approve_on/off`、`permission_auto_approved scope=session`）和 transcript（`⚡ 免审批自动放行：…`）。依据：官方 collaborator 明确说明「在自己发起并监督的会话里不必每个工具调用都手动批准，accept-edits / auto 模式 / 权限规则都是支持的」。全局开关 `acp.autoApprove` 仍然存在但默认关闭 | `gateway/sessions.js` `AgentSession.autoApprove` / `#onPermissionRequest()`；`gateway/index.js` `case "autoApprove"`；`web/app.js` `setAutoApprove()` |
| **作用域** 只碰 CLI 自己存储里的会话 | 数据源只有两个：`/resume` 的 **CLI** 标签（`gateway/resume.js`，全程不发 `Tab`，抓到带工作区列的行直接报错）和 `agy conversations list` 的 id（`gateway/conversations.js`）。Antigravity 客户端（App / IDE / hub）在其它工作区创建的会话（`/resume` 的 **Other** 标签，实测 26 条，与 CLI 存储零重叠）**一概不显示、不改名、不删除**；`agy conversations clean --yes <id>` 的 id 只来自 CLI 列表，物理上碰不到它们 | `gateway/resume.js` `scrapeResume()` 的工作区护栏；`gateway/renamer.js` 只在 CLI 标签里 `title:` 过滤；`gateway/conversations.js` `deleteConversation()` |
| **边界 1** 读历史也不算「在用 agent」 | **点开已保存的对话只读网关自己的 transcript，不起 agent 进程**（`ViewSession`）；只有真的发消息时才升级成活会话（`upgrade()`，同 id、同 transcript，agent 的 replay 被丢弃所以历史不重复）。顺带把切换对话从 ~4s 降到 ~10ms | `gateway/sessions.js` `ViewSession` / `viewConversation()` / `upgrade()`；`gateway/index.js` `case "viewConversation"` / `case "prompt"` |
| **边界 2** 不做后台 worker | 每个会话每分钟 prompt 硬上限；连接建立/断开、每次 prompt、每次权限决定、取消都写审计日志 | `gateway/compliance.js` `PromptGuard`；`data/audit.log` |
| **边界 3** 不像自动化 | **同时存活的 `agy acp` 进程 ≤ `sessions.maxLive`（默认 3）**：超出时淘汰最久未用的进程（对话本身留在磁盘上，下次 `session/load` 恢复）；正在被浏览器 attach 或正在跑回合的会话不淘汰 | `gateway/sessions.js` `SessionManager.#evict()` / `pin()` / `unpin()`；`gateway/config.js` `sessions.maxLive`；审计事件 `session_evicted` |
| PTY 不留孤儿 | 终端 PTY 桥在网关退出时立即自杀并带走 `agy`，避免网关重启后留下无人值守的 agent 进程 | `tools/pty-bridge.py` `PR_SET_PDEATHSIG` + `die_with_parent()` |
| 可审计 | 所有上述事件写入 `data/audit.log`，用于在自动化风控误判时自证是交互式人类使用 | `gateway/compliance.js` `PromptGuard.#audit()` |

## 认证方式与风险

`acp.authMethod` 可选：

- `oauth-personal` — 消费者订阅登录（Free / AI Plus / AI Pro / AI Ultra）。
  §6 与 FAQ 明确允许第三方 UI 通过 ACP 包装它，前提是**人直接驱动**。
  风险在 collaborator 的警告：消费者 OAuth 上的第三方 harness 流量会触发
  automated abuse enforcement，可能被限速或误判暂停 —— 这也是
  `sessions.maxLive` 存在的原因。
- `gemini-api-key` — Google AI Studio API key。
- `agent-platform` — Vertex AI（Application Default Credentials）。

后两种走 Gemini API / Google Cloud 条款，**不属于消费者订阅 OAuth**，是官方
collaborator 明确推荐的「个人 harness 合规路径」。如果你要拿这个网关做
任何超出「自己一个人交互式使用」的事，请务必换成这两种之一。

## 自检

三项都是可重复跑的命令。当前 `config.json` 的实际值：`maxPromptsPerMinute=12`、
`maxConcurrentClients=8`、`sessions.maxLive=3`。

```bash
# ① 单用户锁（§6(c)）：超过 cap 的浏览器连接被 429 拒绝
#    host / token / cap 都从 config.json 读，连接数要 > cap 才压得到
node tools/test-single-user.mjs 8977 12
#    实测：cap=8 → open=7 refused429=5 → PASS
#    （open 比 cap 少 1，是因为你自己的浏览器标签页已经占了一个）

# ② 并发上限（边界 3）：点开 8 个不同对话，OS 层面的 agy acp 进程峰值 <= 3
pgrep -fc "agy acp --stdio"
#    实测：采样 82 次，峰值 3，终值 3
#    淘汰记录：grep session_evicted data/audit.log

# ③ 打开页面不启动 agent（边界 1）：连续刷新 5 次，进程数与对话数都不变
#    实测：进程数不变，agy conversations list 总数不变
#    反例（修复前）：每刷新一次 +1 个 agy 进程 +1 个 416KB 空对话

# ④ 登录与会话：未登录 401 / 页面跳登录页；过期、篡改、别的令牌签的 cookie 都被拒
curl -s -o /dev/null -w '%{http_code}\n' http://192.0.2.10:8977/api/health          # 401
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' http://192.0.2.10:8977/    # 302 → /login.html
curl -s -c jar -X POST -H 'content-type: application/json' \
  -d '{"token":"<server.authToken>"}' http://192.0.2.10:8977/api/login               # 200 + 24h cookie
curl -s -b jar http://192.0.2.10:8977/api/auth                                       # authenticated=true

# ⑤ 读历史不启动 agent：点开 6 个不同会话，ready 帧应在 10ms 内，活进程数不变
#    实测：ready 4–11ms，末帧 9–106ms，活进程数不变
#    发第一条消息时才升级：用户消息 +206ms 立刻回显，agent 就绪 +3.7s
#    反例（修复前）：每次切换 ~4s（spawn + session/load 3.9s），且点开就起进程
```

凭证路径黑名单（§6(a)）在 `gateway/compliance.js` `assertNotCredentialPath()`：
`~/.gemini/**`、`conversation_summaries.db`、`conversations/*.db` 等路径一律拒绝，
UI 的文件读写代理拿不到它们。

## 明确不要做的事

- 不要把网关暴露给第二个人用（§6(c)）。
- 不要写脚本/定时任务/另一个 agent 去自动喂 prompt（边界 1、2）。
- 不要为了让「并发更高」去调大 `sessions.maxLive`（边界 3）—— 那正是风控眼中的自动化。
- 不要让任何代码读取 `~/.gemini/antigravity-cli/antigravity-oauth-token` 或其他凭证。
- 不要修改、patch 或替换 `agy` 二进制。
- 不要把这个网关包装成通用的模型 API 卖给别的程序用（§6(b)）。
