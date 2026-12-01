# 会话中枢 (dsh-session-hub)

把所有 DSH 入口的会话放到一张列表里，并保留每个会话的上下文线索：最近对话、写过的文件、以及「把这句话发回那台设备继续跑」的入口。

## 数据从哪来

| 来源 | 用法 |
| --- | --- |
| 本机 | 官方 `sessionQuery`（`listSessions` / `readTitleSnapshots` / `readSession`）与 `sessions` 服务 |
| 其他设备 | `ds-harness-remote` 提供的 `dshRemoteClient`：`devices()` 列举在线主机，`discoverToolWorkspaces()` 取工作区，`runSessionTool('remote_list_sessions' / 'remote_read_session' / 'remote_send_message' / 'remote_download_file')` 读写会话 |

插件不持有账号密码、不复制会话日志、不建立第二条连接：跨设备部分完全复用 Remote 已有的账户授权、主机身份固定和加密通道。

## 入口

- 主入口：侧栏底部（设置齿轮旁）的「中枢」按钮 —— 在 DSH 窗口内浮出枢纽面板，**不打开新窗口**。桌面外壳对 `window.open` 一律 `deny`（http/https 会转给系统浏览器，而那里没有 Host 的登录 Cookie），所以插件内联渲染。
  - 面板左侧是设备 / 工作区分组，右侧是会话列表；顶部「刷新」重新读所有设备，「关闭」或 Esc 或点面板外空白处收起。
  - 点任一会话进入详情：最近消息、最近动作、产物（「拉取到本机」后提示本机路径）、底部输入框（远端会话可「发送并继续」）。
- 备用入口：`http://<Host 地址>/session-hub/app`，给**同一浏览器里已登录 DSH** 的场景（手机浏览器、或与 GUI 同一 Cookie 域的标签页）。没有 Cookie 的访问会被 401/403 拒绝，这是 Connection 准入，不是故障。

## 会话详情里能做什么

- 读最近消息（`detailMessages` 控制每页条数，最多 50；远端窗口里没有对话文本时会自动往前翻最多 4 页，仍没有就显示「最近动作」列表；长文本会截断）。
- 产物：从会话日志的写文件类工具调用（`write` / `edit` / `apply_patch` / `office_edit` 等）里还原文件路径，点「拉取」后：
  - 本机会话：从会话工作目录直接读，只允许该目录内的文件。
  - 远端会话：调用 `remote_download_file` 落到本机 `Downloads/dsh-remote-*`，再由枢纽给出 30 分钟有效的下载链接。
- 继续对话：远端会话走 `remote_send_message`（自动生成 16–128 位 `operationId`），回执是「已排队」，不是「已完成」；本机会话不代写日志，请在本机 DSH 自己的输入框里继续。
- **交接**（0.2.0）：详情里「交接到本机会话」→ 把最近 `handoffMessages` 条对话、最近动作、产物路径写成 `dsh-handoff/<标题>-<时间戳>.md`，再用 Host 自己的会话控制器新建一个本机会话（预设随默认），把摘要作为首条消息发进去。来源会话不被修改；新会话在侧栏直接可见，进去就能接着干。摘要是只读上下文，不做任何写入远端。

## 给 Agent 的四个工具

| 工具 | 作用 |
| --- | --- |
| `session_hub_list` | 跨设备会话清单（`query` 过滤、`deviceId` 限定、`limit` 1–100）。只读 |
| `session_hub_read` | 读某个会话的最近消息、最近动作与产物路径。只读 |
| `session_hub_continue` | 往远端会话追加一句话，返回排队回执。不可并行调用 |
| `session_hub_handoff` | 写交接摘要并在本机新建会话继续；`run: false` 只写摘要 |

这样在任何一台装了本插件的 DSH 里，Agent 也能替你做跨设备的事，例如「把云主机那个会话最近在干什么汇总一下」「在云主机那个会话里补一句跑一下测试」。

## 访问与授权

页面和 API 都复用 Host 的 Connection 准入：启动令牌换来的签名 Cookie 才认。所以

- 用 DSH 客户端里的「中枢」按钮、或在**已登录**的浏览器里打开 `http://<host>:<port>/session-hub/app` 才能用；
- `curl`、`web_fetch` 这类没有 Cookie 的请求会被拒绝（`{"error":"FORBIDDEN","reason":401}`），这是预期行为，不是坏了。

## 接口

| 方法与路径 | 作用 |
| --- | --- |
| `GET /session-hub/api/overview[?refresh=1]` | 设备 → 工作区 → 会话树；默认 10 秒内存缓存 |
| `GET /session-hub/api/session?hostId&workspaceId&sessionId` | 会话最近消息与产物清单 |
| `POST /session-hub/api/continue` | `{hostId, workspaceId, sessionId, message}` |
| `POST /session-hub/api/artifact` | `{hostId, workspaceId, sessionId, path}`，返回本机路径与临时下载链接 |
| `POST /session-hub/api/handoff` | `{hostId, workspaceId, sessionId, targetPath?, note?, run?}`，写摘要并在本机新建会话 |
| `GET /session-hub/api/raw?token=` | 30 分钟内有效的文件流 |

所有路由都先过 Host 的 Connection 准入（`requestRejection` / `admit`），与 `/api` 网关同一套判断；没有准入结论时默认关闭。

## 配置

```yaml
- id: session-hub
  name: dsh-session-hub
  config:
    includeLocal: true
    remoteSessionLimit: 20
    overviewTtlMs: 10000
    detailMessages: 24
    handoffMessages: 12
    pageTitle: 会话中枢
```

## 边界

- 移交会**新建本机会话并发送一条消息**，会消耗 token；摘要文件落在目标目录的 `dsh-handoff/`，不会删除、不会改写来源会话。
- 交接的目的地默认是**当前会话的工作目录**；给 `targetPath` 时必须是一个已存在的本机目录。
- 客户端嵌入：只在 DSH 自己的 Web / Desktop 客户端里有「中枢」按钮。手机端 `dsh-go` 是独立客户端，有自己的会话界面，本插件不往里注入 UI；但它的宿主机器上装了本插件后，枢纽页同样能列出它。
- 批准请求（approval）与提问仍然要在会话所在的设备上处理；枢纽只负责读取与排队消息。
- 远端会话读取上限 50 条记录、`remote_download_file` 上限 50 MiB，均为 Remote 自身限制。
- 只读缓存：进程重启后概览缓存与下载令牌都清空，需重新拉取。
