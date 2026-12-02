# dsh-session-hub · 会话中枢

把本机与所有在线 DSH 远端的会话合到一处：看最近对话、看每个会话写过的文件、把一句话发回会话所在的那台设备继续跑，并把一段会话的上下文**交接**到本机新建的会话里。

依赖 `ds-harness-remote`（账号与加密通道由它提供）。没有它也能用，只是列表里只有本机。

## 安装

### 方式一：本地目录（推荐，改代码立即生效）

```sh
# 复制目录到目标机器后，在该机器上执行（profile 名按实际：desktop / web / …）
dsh plugin --profile desktop add -w /path/to/dsh-session-hub
```

也可以走 GUI：**插件 → 添加插件 → 本地目录**，选 `dsh-session-hub` 目录。

### 方式二：从打好的 tarball 安装（不依赖目录路径）

```sh
dsh plugin --profile desktop add -w /path/to/dsh-session-hub-0.2.0.tgz
```

### 安装后

1. 重启该机器的 `dsh`（客户端界面代码在启动时装配）。
2. 浏览器窗口刷新一次（`Ctrl+R`），侧栏底部设置齿轮旁出现「**中枢**」。
3. 每台机器都装一次，任意一台都能看到全部设备。

多端示例（每台机器各装一次，把 `/path/to/dsh-session-hub` 换成本机实际的插件目录）：

```sh
# 本机（Windows 写法）
dsh plugin --profile desktop add -w D:/path/to/dsh-session-hub
# 另一台机器（macOS / Linux 写法）
dsh plugin --profile desktop add -w /path/to/dsh-session-hub
# 云主机（profile 一般是 web）
dsh plugin --profile web add -w /path/to/dsh-session-hub
```

## 用法

- **面板**：点侧栏「中枢」→ 窗口内浮出原生 `<dialog>` 模态浮层（背景压暗；点面板外、按 `Esc` 或点「关闭」收起，焦点回到「中枢」按钮；不开新窗口，桌面外壳禁止 `window.open`）。左列设备/工作区分组，右列会话列表（搜索、时间倒序、本机/运行中/预设标签）。
- **详情**：最近消息、最近动作、产物。产物「拉取到本机」后给出本机路径（远端文件落在 `Downloads/dsh-remote-*`）。
- **继续对话**：远端会话底部输入框 → 「发送并继续」，回执是“已排队”；本机会话不代写日志。
- **交接**（0.2.0 新增）：详情里「交接到本机会话」→ 生成摘要文件写入本机目标目录，并新建一个本机会话，把摘要作为首条消息；你在本机侧栏就能接着干。

## 给 Agent 的工具

| 工具 | 作用 |
| --- | --- |
| `session_hub_list` | 跨设备会话清单（`query` / `deviceId` / `limit`）。只读 |
| `session_hub_read` | 某会话的最近消息、最近动作、产物路径。只读 |
| `session_hub_continue` | 往远端会话追加一句话（排队回执） |
| `session_hub_handoff` | 把某会话的最近上下文写成摘要文件，可选在本机新建会话继续（`run: true`） |

## 配置

```yaml
- id: session-hub
  name: dsh-session-hub
  config:
    includeLocal: true          # 关掉就只看远端
    remoteSessionLimit: 20      # 每个远端工作区最多拉多少会话（1–100）
    overviewTtlMs: 10000        # 概览内存缓存
    detailMessages: 24          # 每页事件条数（≤50）
    handoffMessages: 12         # 交接摘要里带多少条消息
    pageTitle: 会话中枢
```

## 协议与边界

- `GET /session-hub/api/overview` · `GET /session-hub/api/session` · `POST /session-hub/api/continue` · `POST /session-hub/api/artifact` · `POST /session-hub/api/handoff` · `GET /session-hub/api/raw?token=` · 页面 `GET /session-hub/app`
- 所有路由走 Host Connection 准入（签名 Cookie）。没有 Cookie 的 `curl` 会得到 401/403，属预期。
- 远端只读副本：读取上限 50 条事件/次、下载上限 50 MiB，均为 Remote 自身限制。
- 批准请求与提问必须在会话所在设备处理。
- 交接会把上下文写入磁盘（默认 `dsh-handoff/`），并对新建会话发一条消息——会消耗 token。

## 开发

改动 `index.js` / `client.js` 后：Host 侧需重载插件（插件管理器里关再开，或重启 DSH）；客户端侧刷新页面即可（除非 `pnpm run dev:web` 在跑，那会自动热更新）。

打包：

```sh
pnpm pack --pack-destination dist
```

## License

MIT © 2026 iamjing66 — 见 [LICENSE](LICENSE)。
