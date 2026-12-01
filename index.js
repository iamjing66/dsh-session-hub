/**
 * dsh-session-hub — Host half.
 *
 * Reads the local installation's sessions and every online Remote Host's
 * workspaces/sessions, exposes them as one JSON overview plus a small set of
 * HTML/API routes, and forwards "continue" messages to the owning Host.
 *
 * Transport reuse: the `dshRemoteClient` service provided by `ds-harness-remote`
 * (account authorization, pinned host identities, encrypted transport) and the
 * official `sessionQuery` / `sessions` services of this installation. No second
 * connection stack, no copied credentials.
 */
import { createReadStream } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-session-hub'
export const inject = ['webServer']

const HERE = dirname(fileURLToPath(import.meta.url))
const PREFIX = '/session-hub'
const LOCAL_DEVICE_ID = 'self'

const DEFAULTS = {
  includeLocal: true,
  remoteSessionLimit: 20,
  overviewTtlMs: 10_000,
  detailMessages: 24,
  handoffMessages: 12,
  pageTitle: '会话中枢',
}

const CONTENT_TYPES = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
}

/** Tools whose arguments name a file the user may want back. */
const ARTIFACT_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'multi_edit',
  'str_replace_editor',
  'notebook_edit',
  'office_edit',
  'office_open',
  'office_convert',
  'create_skill',
])

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...(config ?? {}) }
  const log = ctx.logger ?? console
  const overviewCache = new Map()
  /** token -> { path, expires }, served by /api/raw; memory only, 30 minutes. */
  const served = new Map()

  const fence = createFence(ctx, log)

  const reply = (res, status, value, headers = {}) => {
    const body = Buffer.from(JSON.stringify(value), 'utf8')
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
      ...headers,
    })
    res.end(body)
  }

  const fail = (res, status, code, message, extra = {}) => reply(res, status, { error: code, message, ...extra })

  const route = (path, handler) =>
    ctx.effect(
      () =>
        ctx.webServer.register({
          kind: 'exact',
          path,
          handler: async (req, res) => {
            try {
              const verdict = fence(req)
              if (verdict.admitted === false) {
                fail(res, 403, 'FORBIDDEN', 'This request is not admitted for the session hub.', { reason: verdict.reason ?? null })
                return
              }
              await handler(req, res)
            } catch (error) {
              log.warn?.(`session hub route ${path} failed: ${error?.message ?? error}`)
              if (!res.headersSent) fail(res, 500, 'HUB_FAILED', String(error?.message ?? error))
              else res.end()
            }
          },
        }),
      `dsh-session-hub: ${path}`,
    )

  /* ---------------------------------------------------------------- overview */

  async function overview(signal) {
    const devices = []
    const errors = []
    if (settings.includeLocal) devices.push(await localDevice(signal))
    const remote = remoteClient()
    if (remote === undefined) {
      errors.push({ scope: 'remote', code: 'REMOTE_UNAVAILABLE', message: 'ds-harness-remote 未启用或未登录，只显示本机会话。' })
      return { devices, errors, remoteAvailable: false }
    }
    let hosts = []
    try {
      const list = await remote.devices(withTimeout(signal, 15_000))
      hosts = list
        .filter((device) => device.online)
        .map((device) => ({ hostId: device.deviceId, name: device.name, platform: device.platform }))
    } catch (error) {
      errors.push({ scope: 'remote', code: 'REMOTE_DISCOVERY_FAILED', message: String(error?.message ?? error) })
      return { devices, errors, remoteAvailable: false }
    }
    const settled = await Promise.allSettled(hosts.map((host) => remoteDevice(remote, host, signal)))
    for (const [index, result] of settled.entries()) {
      if (result.status === 'fulfilled') devices.push(result.value)
      else errors.push({ scope: hosts[index]?.name ?? 'remote', code: 'HOST_READ_FAILED', message: String(result.reason?.message ?? result.reason) })
    }
    return { devices, errors, remoteAvailable: true }
  }

  function remoteClient() {
    const client = ctx.get('dshRemoteClient')
    return client === undefined || client === null ? undefined : client
  }

  async function localDevice(signal) {
    const device = {
      deviceId: LOCAL_DEVICE_ID,
      name: hostname(),
      platform: process.platform,
      online: true,
      self: true,
      backend: 'harness',
      workspaces: [],
      error: undefined,
    }
    const query = ctx.get('sessionQuery')
    if (query === undefined) {
      device.error = 'SESSION_QUERY_UNAVAILABLE'
      return device
    }
    try {
      const records = await query.listSessions(signal)
      const titles = new Map()
      if (typeof query.readTitleSnapshots === 'function' && records.length > 0) {
        const observations = await query.readTitleSnapshots(records.map((record) => record.header.id), signal)
        for (const observation of observations) {
          if (observation.status === 'fulfilled') titles.set(observation.sessionId, observation.value)
        }
      }
      const live = ctx.get('sessions')
      const byCwd = new Map()
      for (const record of records) {
        const observation = titles.get(record.header.id)
        const title = observation?.title?.title ?? ''
        const cwd = record.header.cwd ?? ''
        const key = cwd === '' ? '(no directory)' : cwd
        if (!byCwd.has(key)) {
          byCwd.set(key, {
            workspaceId: `cwd:${key}`,
            path: cwd,
            title: cwd === '' ? '(no directory)' : basename(cwd) || cwd,
            sessions: [],
          })
        }
        byCwd.get(key).sessions.push({
          sessionId: record.header.id,
          title,
          agentPreset: record.header.agentPreset ?? '',
          running: false,
          live: live?.get?.(record.header.id) !== undefined,
          blank: title === '',
          updatedAt: observation?.title?.updatedAt ?? record.header.createdAt ?? 0,
          parentSession: record.header.parentSession ?? null,
        })
      }
      for (const workspace of byCwd.values()) {
        workspace.sessions.sort((a, b) => b.updatedAt - a.updatedAt)
        device.workspaces.push(workspace)
      }
      device.workspaces.sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0))
    } catch (error) {
      device.error = String(error?.message ?? error)
    }
    return device
  }

  async function remoteDevice(client, host, signal) {
    const device = { deviceId: host.hostId, name: host.name, platform: host.platform, online: true, self: false, backend: 'harness', workspaces: [] }
    const discovered = await client.discoverToolWorkspaces(host.hostId, withTimeout(signal, 20_000))
    const workspaces = (discovered?.workspaces ?? []).filter((workspace) => workspace.backend === 'harness')
    const settled = await Promise.allSettled(
      workspaces.map(async (workspace) => {
        const page = await client.runSessionTool(
          'remote_list_sessions',
          {
            hostId: host.hostId,
            backend: 'harness',
            workspaceId: workspace.workspaceId,
            offset: 0,
            limit: clamp(settings.remoteSessionLimit, 1, 100),
          },
          withTimeout(signal, 20_000),
        )
        return {
          workspaceId: workspace.workspaceId,
          path: workspace.path,
          title: workspace.title || basename(workspace.path) || workspace.workspaceId,
          sessions: (page?.sessions ?? []).map((session) => ({
            sessionId: session.sessionId,
            title: session.title ?? '',
            agentPreset: session.agentPreset ?? '',
            running: Boolean(session.running),
            blank: Boolean(session.blank),
            updatedAt: Number(session.updatedAt ?? 0),
            parentSession: null,
          })),
        }
      }),
    )
    for (const result of settled) if (result.status === 'fulfilled') device.workspaces.push(result.value)
    device.workspaces.sort((a, b) => (b.sessions[0]?.updatedAt ?? 0) - (a.sessions[0]?.updatedAt ?? 0))
    if (discovered?.unavailable?.length) device.unavailable = discovered.unavailable
    return device
  }

  /* ------------------------------------------------------------------ detail */

  async function detail(params, signal) {
    const { hostId, workspaceId, sessionId } = params
    if (hostId === LOCAL_DEVICE_ID) return localDetail(sessionId, signal)
    const client = remoteClient()
    if (client === undefined) throw new Error('REMOTE_UNAVAILABLE: ds-harness-remote 未启用或未登录。')
    // A narrow window often holds only lifecycle events, so walk backwards (bounded)
    // until the window actually contains a user or assistant message.
    const events = new Map()
    let cursor
    let page
    let warning
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        page = await client.runSessionTool(
          'remote_read_session',
          {
            hostId,
            backend: 'harness',
            workspaceId,
            sessionId,
            maxMessages: clamp(settings.detailMessages, 1, 50),
            ...(cursor === undefined ? {} : { cursor }),
          },
          withTimeout(signal, 30_000),
        )
      } catch (error) {
        warning = `REMOTE_READ_STOPPED: ${String(error?.message ?? error)}`
        break
      }
      for (const record of page?.records ?? []) {
        const parsed = parseEventJson(record?.json)
        if (parsed !== undefined && !events.has(parsed.seq)) events.set(parsed.seq, parsed)
      }
      if (hasConversation(events.values())) break
      if (page?.hasMore !== true || page?.nextCursor === undefined) break
      cursor = page.nextCursor
    }
    const ordered = [...events.values()].sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0))
    const summary = summarize(ordered)
    return {
      hostId,
      workspaceId,
      sessionId,
      agentPreset: page?.agentPreset ?? '',
      status: page?.status ?? 'unknown',
      hasMore: Boolean(page?.hasMore),
      ...(warning === undefined ? {} : { warning }),
      ...summary,
    }
  }

  async function localDetail(sessionId, signal) {
    const query = ctx.get('sessionQuery')
    if (query === undefined) throw new Error('SESSION_QUERY_UNAVAILABLE')
    const snapshot = await query.readSession(sessionId)
    const summary = summarize(snapshot.events ?? [])
    return {
      hostId: LOCAL_DEVICE_ID,
      sessionId,
      agentPreset: snapshot.session?.agentPreset ?? '',
      status: ctx.get('sessions')?.get?.(sessionId) !== undefined ? 'live' : 'persisted',
      hasMore: false,
      ...summary,
    }
  }

  /* ---------------------------------------------------------------- continue */

  async function continueSession(body, signal) {
    const { hostId, workspaceId, sessionId, message } = body
    if (typeof message !== 'string' || message.trim() === '') throw new Error('BAD_MESSAGE: 消息不能为空。')
    if (hostId === LOCAL_DEVICE_ID) {
      return {
        kind: 'local',
        accepted: false,
        message: '这是本机会话：请在本机 DSH 的会话列表里继续，枢纽不代你写入本机日志。',
      }
    }
    const client = remoteClient()
    if (client === undefined) throw new Error('REMOTE_UNAVAILABLE: ds-harness-remote 未启用或未登录。')
    const operationId = randomUUID().replace(/-/g, '')
    const receipt = await client.runSessionTool(
      'remote_send_message',
      { hostId, backend: 'harness', workspaceId, sessionId, operationId, message },
      withTimeout(signal, 60_000),
    )
    return { kind: 'remote', operationId, accepted: true, receipt }
  }

  /* ---------------------------------------------------------------- artifact */

  async function pullArtifact(body, signal) {
    const { hostId, workspaceId, sessionId, path } = body
    if (typeof path !== 'string' || path === '') throw new Error('BAD_PATH: 缺少文件路径。')
    let localPath
    if (hostId === LOCAL_DEVICE_ID) {
      localPath = await resolveLocalArtifact(sessionId, path, signal)
    } else {
      const client = remoteClient()
      if (client === undefined) throw new Error('REMOTE_UNAVAILABLE: ds-harness-remote 未启用或未登录。')
      const receipt = await client.runSessionTool(
        'remote_download_file',
        { hostId, backend: 'harness', workspaceId, sessionId, path },
        withTimeout(signal, 300_000),
      )
      localPath = receipt?.localPath
      if (typeof localPath !== 'string') throw new Error('DOWNLOAD_FAILED: 远端没有返回本地路径。')
    }
    const token = randomUUID().replace(/-/g, '')
    served.set(token, { path: localPath, expires: Date.now() + 30 * 60_000 })
    return {
      localPath,
      fileName: basename(localPath),
      url: `${PREFIX}/api/raw?token=${token}`,
      contentType: CONTENT_TYPES[extname(localPath).toLowerCase()] ?? 'application/octet-stream',
    }
  }

  async function resolveLocalArtifact(sessionId, path, signal) {
    const query = ctx.get('sessionQuery')
    if (query === undefined) throw new Error('SESSION_QUERY_UNAVAILABLE')
    const snapshot = await query.readSession(sessionId)
    const cwd = snapshot.session?.cwd
    if (typeof cwd !== 'string' || cwd === '') throw new Error('NO_WORKSPACE: 该会话没有工作目录。')
    const absolute = resolve(cwd, path)
    const root = resolve(cwd).endsWith(sep) ? resolve(cwd) : resolve(cwd) + sep
    if (!absolute.startsWith(root) && absolute !== resolve(cwd)) throw new Error('OUTSIDE_WORKSPACE: 该文件不在会话工作目录内。')
    const info = await stat(absolute, { signal })
    if (!info.isFile()) throw new Error('NOT_A_FILE: 目标不是普通文件。')
    return absolute
  }

  /* ----------------------------------------------------------------- handoff */

  /**
   * Write a session's recent context into a Markdown brief on THIS machine and,
   * unless `run` is false, create a local session seeded with that brief so the
   * work continues here. The source session is left untouched.
   */
  async function handoff(body, execSignal, callerAgent) {
    const { hostId, workspaceId, sessionId } = body
    if (typeof hostId !== 'string' || typeof sessionId !== 'string') throw new Error('BAD_REQUEST: hostId 与 sessionId 必填。')
    const run = body.run !== false
    const note = typeof body.note === 'string' ? body.note.trim() : ''
    const view = await cachedOverview()
    const row = findRow(view, hostId, sessionId)
    const detailValue = await detail({ hostId, workspaceId: String(workspaceId ?? row?.workspaceId ?? ''), sessionId }, execSignal)
    const targetDirectory = await resolveTargetDirectory(body.targetPath, callerAgent, execSignal)
    const messages = detailValue.messages.slice(-clamp(settings.handoffMessages, 1, 40))
    const brief = buildBrief({
      row,
      detail: detailValue,
      messages,
      note,
      source: { hostId, workspaceId: String(workspaceId ?? row?.workspaceId ?? ''), sessionId },
      targetDirectory,
    })
    const slug = sanitizeSegment(row?.title || row?.sessionId || sessionId)
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '')
    const directory = join(targetDirectory, 'dsh-handoff')
    await mkdir(directory, { recursive: true })
    const briefPath = join(directory, `${slug}-${stamp}.md`)
    await writeFile(briefPath, brief, 'utf8')

    const result = {
      briefPath,
      targetDirectory,
      messageCount: messages.length,
      artifactCount: detailValue.artifacts.length,
      created: false,
    }
    if (!run) {
      result.prompt = brief
      return result
    }
    // Use the same Host path the UI uses to start a conversation: the session
    // controller owns preset mounting, blank-session reuse, and prompt admission.
    const controller = ctx.get('sessionController')
    if (controller === undefined || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
      result.warning = 'SESSION_CONTROLLER_UNAVAILABLE: 本机没有 sessionController，摘要已写入但未新建会话。'
      result.prompt = brief
      return result
    }
    const targetWorkspaceId = await resolveWorkspaceId(targetDirectory)
    const created = await controller.create(targetWorkspaceId === undefined ? { cwd: targetDirectory } : { workspaceId: targetWorkspaceId })
    const newSessionId = created?.sessionId
    if (typeof newSessionId !== 'string') throw new Error('HANDOFF_CREATE_FAILED: 没能拿到新会话 id。')
    await controller.prompt(
      {
        requestId: randomUUID(),
        sessionId: newSessionId,
        mode: 'queue',
        content: [{ type: 'text', text: brief }],
      },
      execSignal ?? new AbortController().signal,
    )
    result.created = true
    result.sessionId = newSessionId
    result.agentPreset = created?.agentPreset
    result.cwd = targetDirectory
    return result
  }

  async function resolveWorkspaceId(directory) {
    const registry = ctx.get('workspaceRegistry')
    if (registry === undefined || typeof registry.resolveByPath !== 'function') return undefined
    try {
      const found = await registry.resolveByPath(directory)
      const id = found?.id ?? found?.workspaceId
      return typeof id === 'string' ? id : undefined
    } catch {
      return undefined
    }
  }

  async function resolveTargetDirectory(requested, callerAgent, signal) {
    if (typeof requested === 'string' && requested.trim() !== '') {
      const absolute = resolve(requested.trim())
      const info = await stat(absolute, { signal })
      if (!info.isDirectory()) throw new Error('BAD_TARGET: 目标不是目录。')
      return absolute
    }
    const workingDirectory = ctx.get('workingDirectory')
    if (callerAgent !== undefined && workingDirectory !== undefined) {
      const session = ctx.get('sessions')?.get?.(callerAgent.id)
      if (session !== undefined) {
        const own = workingDirectory.get(session)
        if (typeof own === 'string' && own !== '') return resolve(own)
      }
    }
    const fallback = workingDirectory?.defaultDirectory ?? process.cwd()
    return resolve(fallback)
  }

  function findRow(view, hostId, sessionId) {
    for (const device of view.devices ?? []) {
      if (device.deviceId !== hostId) continue
      for (const workspace of device.workspaces ?? []) {
        for (const session of workspace.sessions ?? []) {
          if (session.sessionId !== sessionId) continue
          return {
            deviceId: device.deviceId,
            deviceName: device.name,
            self: Boolean(device.self),
            workspaceId: workspace.workspaceId,
            workspaceTitle: workspace.title,
            workspacePath: workspace.path,
            sessionId: session.sessionId,
            title: session.title,
            agentPreset: session.agentPreset,
            running: session.running,
            updatedAt: session.updatedAt,
          }
        }
      }
    }
    return undefined
  }

  function buildBrief({ row, detail: current, messages, note, source, targetDirectory }) {
    const when = (ms) => (ms ? new Date(Number(ms)).toISOString().replace('T', ' ').replace(/\..*$/, '') : '未知时间')
    const lines = []
    lines.push(`# 会话交接：${row?.title || source.sessionId}`)
    lines.push('')
    lines.push('| 项 | 值 |')
    lines.push('| --- | --- |')
    lines.push(`| 来源设备 | ${row?.deviceName ?? source.hostId}${row?.self ? '（本机）' : ''} |`)
    lines.push(`| 来源工作区 | ${row?.workspacePath ?? '未知'} |`)
    lines.push(`| 来源会话 | ${source.sessionId} |`)
    lines.push(`| 预设 / 状态 | ${current.agentPreset || '未知'} / ${current.status || '未知'} |`)
    lines.push(`| 交接时间 | ${when(Date.now())} |`)
    lines.push(`| 目标目录 | ${targetDirectory} |`)
    lines.push('')
    if (note !== '') {
      lines.push('## 交接备注')
      lines.push('')
      lines.push(note)
      lines.push('')
    }
    lines.push(`## 最近对话（${messages.length} 条）`)
    lines.push('')
    if (messages.length === 0) lines.push('_该窗口内没有可显示的对话文本。_', '')
    for (const message of messages) {
      lines.push(`**${message.role === 'user' ? '用户' : '助手'}** · ${when(message.time)}`)
      lines.push('')
      lines.push(message.text)
      lines.push('')
    }
    if (current.activity.length > 0) {
      lines.push('## 最近动作')
      lines.push('')
      for (const action of current.activity.slice(0, 10)) lines.push(`- \`${action.name}\` · ${when(action.time)}`)
      lines.push('')
    }
    if (current.artifacts.length > 0) {
      lines.push(`## 产物（${current.artifacts.length} 个，位于来源设备）`)
      lines.push('')
      for (const artifact of current.artifacts.slice(0, 40)) lines.push(`- \`${artifact.path}\`（${artifact.tool}）`)
      lines.push('')
    }
    lines.push('---')
    lines.push('')
    lines.push('上面是从另一台设备/另一个会话带过来的上下文。请先用几句话说明你读到了什么、有哪些尚未完成的事，然后等我的下一步指示；不要主动执行工具。')
    const text = lines.join('\n')
    return text.length > 24_000 ? `${text.slice(0, 24_000)}\n\n…（摘要过长已截断）` : text
  }

  function sanitizeSegment(text) {
    const cleaned = String(text ?? '')
      .trim()
      .replace(/[\\/:*?"<>|\s]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
    return cleaned === '' ? 'session' : cleaned.slice(0, 60)
  }

  /* ------------------------------------------------------------------ routes */

  route(`${PREFIX}/app`, async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end()
      return
    }
    const template = await readFile(PAGE_FILE, 'utf8')
    const html = template
      .replaceAll('{{TITLE}}', escapeHtml(settings.pageTitle))
      .replaceAll('{{BASE}}', PREFIX)
    const body = Buffer.from(html, 'utf8')
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store',
    })
    res.end(body)
  })

  route(`${PREFIX}/api/overview`, async (req, res) => {
    if (req.method !== 'GET') {
      fail(res, 405, 'METHOD', 'GET only.')
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const refresh = url.searchParams.get('refresh') === '1'
    const key = `${settings.includeLocal}:${settings.remoteSessionLimit}`
    const cached = overviewCache.get(key)
    const now = Date.now()
    if (!refresh && cached !== undefined && now - cached.at < settings.overviewTtlMs) {
      reply(res, 200, { ...cached.value, cached: true, generatedAt: cached.at })
      return
    }
    const value = await overview(undefined)
    overviewCache.set(key, { at: Date.now(), value })
    reply(res, 200, { ...value, cached: false, generatedAt: Date.now() })
  })

  route(`${PREFIX}/api/session`, async (req, res) => {
    if (req.method !== 'GET') {
      fail(res, 405, 'METHOD', 'GET only.')
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const params = {
      hostId: url.searchParams.get('hostId') ?? '',
      workspaceId: url.searchParams.get('workspaceId') ?? '',
      sessionId: url.searchParams.get('sessionId') ?? '',
    }
    if (params.hostId === '' || params.sessionId === '') {
      fail(res, 400, 'BAD_REQUEST', 'hostId 与 sessionId 必填。')
      return
    }
    reply(res, 200, await detail(params, undefined))
  })

  route(`${PREFIX}/api/continue`, async (req, res) => {
    if (req.method !== 'POST') {
      fail(res, 405, 'METHOD', 'POST only.')
      return
    }
    const body = await readJson(req)
    reply(res, 200, await continueSession(body, undefined))
  })

  route(`${PREFIX}/api/artifact`, async (req, res) => {
    if (req.method !== 'POST') {
      fail(res, 405, 'METHOD', 'POST only.')
      return
    }
    const body = await readJson(req)
    reply(res, 200, await pullArtifact(body, undefined))
  })

  route(`${PREFIX}/api/handoff`, async (req, res) => {
    if (req.method !== 'POST') {
      fail(res, 405, 'METHOD', 'POST only.')
      return
    }
    const body = await readJson(req)
    reply(res, 200, await handoff(body, undefined, undefined))
  })

  route(`${PREFIX}/api/raw`, async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      fail(res, 405, 'METHOD', 'GET only.')
      return
    }
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const token = url.searchParams.get('token') ?? ''
    const entry = served.get(token)
    if (entry === undefined || entry.expires < Date.now()) {
      served.delete(token)
      fail(res, 404, 'TOKEN_UNKNOWN', '该下载链接已失效，请重新拉取。')
      return
    }
    const info = await stat(entry.path)
    res.writeHead(200, {
      'content-type': CONTENT_TYPES[extname(entry.path).toLowerCase()] ?? 'application/octet-stream',
      'content-length': String(info.size),
      'content-disposition': `inline; filename*=UTF-8''${encodeURIComponent(basename(entry.path))}`,
    })
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    createReadStream(entry.path).pipe(res)
  })

  log.info?.(`session hub mounted at ${PREFIX}/app`)

  /* ------------------------------------------------------------------- tools */

  ctx.inject(['tools'], (toolCtx) => {
    const tools = toolCtx.tools
    const text = (value) => [{ type: 'text', text: JSON.stringify(value) }]
    const definitions = [
      {
        name: 'session_hub_list',
        description:
          'List sessions across this DSH installation and every online Remote Host, newest first. Read-only. Use the returned hostId, workspaceId and sessionId with session_hub_read or session_hub_continue.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Optional case-insensitive filter over session title, workspace path and agent preset.' },
            deviceId: { type: 'string', description: 'Optional deviceId (or "self") from a previous result to limit the list to one device.' },
            limit: { type: 'integer', description: 'Maximum rows to return, 1-100 (default 40).' },
          },
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => text(value) },
        execute: async (args, exec) => {
          const view = await cachedOverview()
          const limit = clamp(args?.limit ?? 40, 1, 100)
          const deviceId = typeof args?.deviceId === 'string' && args.deviceId !== '' ? args.deviceId : undefined
          const query = typeof args?.query === 'string' ? args.query.trim().toLowerCase() : ''
          const rows = []
          for (const device of view.devices) {
            if (deviceId !== undefined && device.deviceId !== deviceId) continue
            for (const workspace of device.workspaces ?? []) {
              for (const session of workspace.sessions ?? []) {
                if (query !== '') {
                  const haystack = `${session.title} ${workspace.path} ${workspace.title} ${session.agentPreset} ${device.name}`.toLowerCase()
                  if (!haystack.includes(query)) continue
                }
                rows.push({
                  hostId: device.deviceId,
                  deviceName: device.name,
                  self: Boolean(device.self),
                  workspaceId: workspace.workspaceId,
                  workspacePath: workspace.path,
                  sessionId: session.sessionId,
                  title: session.title,
                  agentPreset: session.agentPreset,
                  running: session.running,
                  updatedAt: session.updatedAt,
                })
              }
            }
          }
          rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          exec.signal?.throwIfAborted?.()
          return {
            remoteAvailable: view.remoteAvailable,
            total: rows.length,
            sessions: rows.slice(0, limit),
            devices: view.devices.map((device) => ({ deviceId: device.deviceId, name: device.name, platform: device.platform, self: Boolean(device.self), workspaces: (device.workspaces ?? []).length })),
            errors: view.errors,
          }
        },
        timeoutMs: 120_000,
        isConcurrencySafe: () => true,
      },
      {
        name: 'session_hub_read',
        description:
          'Read the recent messages and the file artifacts of one session, on this installation or on an online Remote Host. Read-only.',
        parameters: {
          type: 'object',
          properties: {
            hostId: { type: 'string', description: 'hostId from session_hub_list ("self" for this installation).' },
            workspaceId: { type: 'string', description: 'workspaceId from session_hub_list.' },
            sessionId: { type: 'string', description: 'sessionId from session_hub_list.' },
          },
          required: ['hostId', 'workspaceId', 'sessionId'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => text(value) },
        execute: async (args, exec) =>
          detail(
            { hostId: String(args.hostId), workspaceId: String(args.workspaceId), sessionId: String(args.sessionId) },
            exec.signal,
          ),
        timeoutMs: 120_000,
        isConcurrencySafe: () => true,
      },
      {
        name: 'session_hub_continue',
        description:
          'Queue one message on a session that lives on an online Remote Host, so that Host continues the conversation under its own permissions. The receipt means queued, not completed. Local sessions of this installation are not written by this tool.',
        parameters: {
          type: 'object',
          properties: {
            hostId: { type: 'string', description: 'Remote hostId from session_hub_list (not "self").' },
            workspaceId: { type: 'string', description: 'workspaceId from session_hub_list.' },
            sessionId: { type: 'string', description: 'sessionId from session_hub_list.' },
            message: { type: 'string', description: 'The text to append to that session.' },
          },
          required: ['hostId', 'workspaceId', 'sessionId', 'message'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => text(value) },
        execute: async (args, exec) =>
          continueSession(
            { hostId: String(args.hostId), workspaceId: String(args.workspaceId), sessionId: String(args.sessionId), message: String(args.message) },
            exec.signal,
          ),
        timeoutMs: 180_000,
        isConcurrencySafe: () => false,
      },
      {
        name: 'session_hub_handoff',
        description:
          'Write the recent context of a session (on this installation or on an online Remote Host) into a Markdown brief on this machine, and unless run is false create a new local session seeded with that brief so the work continues here. The source session is not modified. run:true sends a message to the new agent and consumes tokens; default is to only prepare the brief.',
        parameters: {
          type: 'object',
          properties: {
            hostId: { type: 'string', description: 'hostId from session_hub_list ("self" for this installation).' },
            workspaceId: { type: 'string', description: 'workspaceId from session_hub_list.' },
            sessionId: { type: 'string', description: 'sessionId from session_hub_list.' },
            targetPath: { type: 'string', description: 'Existing local directory that receives dsh-handoff/<brief>.md and the new session. Default: the calling session workspace.' },
            note: { type: 'string', description: 'Optional instruction carried into the brief.' },
            run: { type: 'boolean', description: 'false prepares the brief only. Default true: also create the local session and send the brief as its first message.' },
          },
          required: ['hostId', 'workspaceId', 'sessionId'],
          additionalProperties: false,
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => text(value) },
        execute: async (args, exec) =>
          handoff(
            {
              hostId: String(args.hostId),
              workspaceId: String(args.workspaceId),
              sessionId: String(args.sessionId),
              targetPath: typeof args.targetPath === 'string' ? args.targetPath : undefined,
              note: typeof args.note === 'string' ? args.note : undefined,
              run: args.run !== false,
            },
            exec.signal,
            exec.agent,
          ),
        timeoutMs: 180_000,
        isConcurrencySafe: () => false,
      },
    ]
    for (const definition of definitions) toolCtx.effect(() => tools.register(definition))
  })

  async function cachedOverview() {
    const cached = overviewCache.get('tools')
    if (cached !== undefined && Date.now() - cached.at < settings.overviewTtlMs) return cached.value
    const value = await overview(undefined)
    overviewCache.set('tools', { at: Date.now(), value })
    return value
  }
}

/* -------------------------------------------------------------------- helpers */

function createFence(ctx, log) {
  const admitted = (verdict) => !(verdict !== null && typeof verdict === 'object' && 'rejection' in verdict)
  let warned = false
  return (req) => {
    const connection = ctx.get('connection')
    if (connection === undefined || connection === null) return { admitted: true }
    const requestRejection = connection.requestRejection
    if (typeof requestRejection === 'function') {
      const rejection = requestRejection.call(connection, req)
      return rejection === undefined ? { admitted: true } : { admitted: false, reason: rejection }
    }
    const admit = connection.admit
    if (typeof admit === 'function') {
      const verdict = admit.call(connection, req)
      return admitted(verdict) ? { admitted: true } : { admitted: false, reason: verdict }
    }
    if (!warned) {
      warned = true
      log.warn?.('session hub: connection exposes neither requestRejection nor admit; hub routes stay closed')
    }
    return { admitted: false, reason: 'no-admission-api' }
  }
}

function withTimeout(signal, ms) {
  return signal === undefined ? AbortSignal.timeout(ms) : AbortSignal.any([signal, AbortSignal.timeout(ms)])
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || min))
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char])
}

function parseEventJson(json) {  if (typeof json !== 'string') return undefined
  try {
    const parsed = JSON.parse(json)
    if (parsed?.type === 'event' && parsed.event !== undefined) return parsed.event
    if (typeof parsed?.type === 'string') return parsed
    return undefined
  } catch {
    return undefined
  }
}

/** True when the window already carries at least one conversational turn. */
function hasConversation(events) {
  for (const event of events) {
    if (event?.type === 'user/message' || event?.type === 'assistant/message') return true
  }
  return false
}

/** Fold raw session events into display messages plus the files they touched. */
function summarize(events) {
  const messages = []
  const artifacts = new Map()
  const activity = []
  for (const event of events) {
    if (event === undefined || typeof event.type !== 'string') continue
    const data = event.data ?? {}
    if (event.type === 'user/message' || event.type === 'assistant/message') {
      const text = textOf(data.message?.content)
      if (text !== '') {
        messages.push({
          role: event.type === 'user/message' ? 'user' : 'assistant',
          time: Number(event.time ?? 0),
          text: truncate(text, 1600),
        })
      }
      continue
    }
    if (event.type === 'tool/call') {
      const tool = String(data.name ?? '')
      if (tool !== '') activity.push({ name: tool, time: Number(event.time ?? 0) })
      if (!ARTIFACT_TOOLS.has(tool)) continue
      for (const path of artifactPaths(tool, data.arguments)) {
        artifacts.set(path, { path, tool, time: Number(event.time ?? 0) })
      }
    }
  }
  return {
    messages: messages.slice(-40),
    activity: activity.slice(-12).reverse(),
    artifacts: [...artifacts.values()].sort((a, b) => b.time - a.time).slice(0, 60),
  }
}

function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim()
}

function artifactPaths(tool, rawArguments) {
  let args
  try {
    args = typeof rawArguments === 'string' ? JSON.parse(rawArguments) : rawArguments
  } catch {
    return []
  }
  if (args === null || typeof args !== 'object') return []
  const found = []
  for (const key of ['path', 'file_path', 'notebook_path', 'target_file', 'filePath']) {
    if (typeof args[key] === 'string') found.push(args[key])
  }
  if (typeof args.patch === 'string') {
    for (const match of args.patch.matchAll(/\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)/g)) {
      found.push(match[1].trim())
    }
  }
  if (typeof args.from === 'string' && tool === 'move') found.push(args.from)
  return [...new Set(found.filter((path) => path !== ''))].slice(0, 20)
}

function truncate(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…（已截断）`
}

async function readJson(req, limit = 1 << 20) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('BODY_TOO_LARGE: 请求体超过 1 MiB。')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('BAD_JSON: 请求体不是合法 JSON。')
  }
}
