/**
 * dsh-session-hub — Client half.
 *
 * Two registrations that share one in-module store:
 *   - `sidebar.footer.action`  → the 「中枢」button that opens the panel
 *   - `shell.overlay`          → the panel itself, rendered inside the DSH window
 *
 * No window.open: the Desktop shell denies new windows and hands `http:` URLs to
 * the system browser, where the Host's session cookie does not exist. Data comes
 * from the Host routes with a same-origin fetch, exactly like other plugin panels.
 */
window.__ModuleLoader__.load({
  id: 'dsh-session-hub',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const API = '/session-hub/api'

    const T = {
      bg: 'var(--dsw-alias-bg-base)',
      layer1: 'var(--dsw-alias-bg-layer-1)',
      layer2: 'var(--dsw-alias-bg-layer-2)',
      overlay: 'var(--dsw-alias-bg-overlay)',
      border1: 'var(--dsw-alias-border-l1)',
      border2: 'var(--dsw-alias-border-l2)',
      brand: 'var(--dsw-alias-brand-primary)',
      text: 'var(--dsw-alias-label-primary)',
      text2: 'var(--dsw-alias-label-secondary)',
      err: 'var(--dsw-alias-state-error-primary)',
      ok: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
    }

    /* ------------------------------------------------------------------ store */

    const initial = {
      open: false,
      loading: false,
      data: null,
      error: null,
      scope: { kind: 'all' },
      query: '',
      detail: null,
      detailLoading: false,
      detailError: null,
      notice: null,
      sending: false,
      pulling: '',
    }
    let state = initial
    const listeners = new Set()
    const set = (patch) => {
      state = { ...state, ...patch }
      for (const listener of listeners) listener(state)
    }
    const subscribe = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    const useStore = () => {
      const [snapshot, setSnapshot] = React.useState(state)
      React.useEffect(() => {
        setSnapshot(state)
        return subscribe(setSnapshot)
      }, [])
      return snapshot
    }

    const api = async (path, options) => {
      const response = await fetch(API + path, { credentials: 'same-origin', ...options })
      const text = await response.text()
      let payload
      try {
        payload = text === '' ? {} : JSON.parse(text)
      } catch {
        throw new Error('返回内容不是 JSON：' + text.slice(0, 200))
      }
      if (!response.ok) {
        if (response.status === 403) throw new Error('Host 拒绝了这个请求（403）：需要从 DSH 已登录的窗口里访问。')
        throw new Error(payload.message || payload.error || 'HTTP ' + response.status)
      }
      return payload
    }

    async function load(force) {
      set({ loading: true, error: null })
      try {
        const data = await api('/overview' + (force ? '?refresh=1' : ''))
        set({ data, loading: false })
      } catch (error) {
        set({ loading: false, error: String(error.message || error) })
      }
    }

    async function openSession(entry) {
      set({ detail: { entry }, detailLoading: true, detailError: null, notice: null })
      const params = new URLSearchParams({
        hostId: entry.deviceId,
        workspaceId: entry.workspaceId,
        sessionId: entry.sessionId,
      })
      try {
        const detail = await api('/session?' + params.toString())
        set({ detail: { entry, value: detail }, detailLoading: false })
      } catch (error) {
        set({ detailLoading: false, detailError: String(error.message || error) })
      }
    }

    async function continueSession(entry, message) {
      set({ sending: true, notice: null })
      try {
        const result = await api('/continue', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            hostId: entry.deviceId,
            workspaceId: entry.workspaceId,
            sessionId: entry.sessionId,
            message,
          }),
        })
        set({
          sending: false,
          notice: result.kind === 'local' ? result.message : '已排队（operationId ' + result.operationId + '），刷新列表可看是否变成运行中。',
        })
      } catch (error) {
        set({ sending: false, notice: '发送失败：' + String(error.message || error) })
      }
    }

    async function handoffSession(entry) {
      set({ notice: '正在整理交接摘要…' })
      try {
        const result = await api('/handoff', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            hostId: entry.deviceId,
            workspaceId: entry.workspaceId,
            sessionId: entry.sessionId,
            // Same machine: keep the new session in the source workspace.
            // Remote source: its path may not exist here, so let the Host default.
            ...(entry.self && entry.workspacePath ? { targetPath: entry.workspacePath } : {}),
            run: true,
          }),
        })
        set({
          notice: result.created
            ? '已在本机新建会话 ' + result.sessionId + '，摘要：' + result.briefPath + '（侧栏可见，进去就能接着干）'
            : '已生成摘要：' + result.briefPath,
        })
      } catch (error) {
        set({ notice: '交接失败：' + String(error.message || error) })
      }
    }

    async function pullArtifact(entry, artifact) {
      set({ pulling: artifact.path, notice: null })
      try {
        const result = await api('/artifact', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            hostId: entry.deviceId,
            workspaceId: entry.workspaceId,
            sessionId: entry.sessionId,
            path: artifact.path,
          }),
        })
        set({ pulling: '', notice: '已取到本机：' + result.localPath })
      } catch (error) {
        set({ pulling: '', notice: '拉取失败：' + String(error.message || error) })
      }
    }

    /* ------------------------------------------------------------- utilities */

    const timeAgo = (ms) => {
      if (!ms) return '未知时间'
      const delta = Date.now() - Number(ms)
      if (delta < 60_000) return '刚刚'
      const minutes = Math.floor(delta / 60_000)
      if (minutes < 60) return minutes + ' 分钟前'
      const hours = Math.floor(minutes / 60)
      if (hours < 24) return hours + ' 小时前'
      const days = Math.floor(hours / 24)
      if (days < 30) return days + ' 天前'
      return new Date(Number(ms)).toLocaleDateString()
    }

    const flatten = (data) => {
      const rows = []
      for (const device of data?.devices ?? []) {
        for (const workspace of device.workspaces ?? []) {
          for (const session of workspace.sessions ?? []) {
            rows.push({
              deviceId: device.deviceId,
              deviceName: device.name,
              self: Boolean(device.self),
              workspaceId: workspace.workspaceId,
              workspaceTitle: workspace.title || workspace.path || workspace.workspaceId,
              workspacePath: workspace.path,
              sessionId: session.sessionId,
              title: session.title || '',
              agentPreset: session.agentPreset || '',
              running: Boolean(session.running),
              updatedAt: Number(session.updatedAt || 0),
            })
          }
        }
      }
      return rows
    }

    const visibleRows = (snapshot) => {
      let rows = flatten(snapshot.data)
      const scope = snapshot.scope
      if (scope.kind === 'device') rows = rows.filter((row) => row.deviceId === scope.deviceId)
      if (scope.kind === 'workspace') {
        rows = rows.filter((row) => row.deviceId === scope.deviceId && row.workspaceId === scope.workspaceId)
      }
      const query = snapshot.query.trim().toLowerCase()
      if (query !== '') {
        rows = rows.filter((row) =>
          [row.title, row.workspacePath, row.workspaceTitle, row.agentPreset, row.deviceName].join(' ').toLowerCase().includes(query),
        )
      }
      return rows.sort((a, b) => b.updatedAt - a.updatedAt)
    }

    const btn = (label, onClick, extra) =>
      h(
        'button',
        {
          type: 'button',
          onClick,
          style: {
            font: 'inherit',
            fontSize: '12px',
            color: T.text,
            background: T.layer2,
            border: '1px solid ' + T.border1,
            borderRadius: '7px',
            padding: '4px 10px',
            cursor: 'pointer',
            ...extra,
          },
        },
        label,
      )

    const pill = (label, color) =>
      h(
        'span',
        {
          style: {
            fontSize: '11px',
            lineHeight: '16px',
            padding: '0 7px',
            borderRadius: '999px',
            border: '1px solid ' + (color || T.border1),
            color: color || T.text2,
            whiteSpace: 'nowrap',
          },
        },
        label,
      )

    /* ---------------------------------------------------------------- styles */

    function ensureStyles() {
      if (document.getElementById('dsh-session-hub-style') !== null) return
      const style = document.createElement('style')
      style.id = 'dsh-session-hub-style'
      style.textContent = [
        /* The shell may reparent the panel after mount, which drops a modal dialog out of the
           top layer while it stays open. So the dialog itself is the full-viewport scrim and the
           card is a child: the layout is fixed to the viewport with or without the top layer. */
        '.dsh-session-hub-dialog {',
        '  position: fixed;',
        '  inset: 0;',
        '  box-sizing: border-box;',
        '  margin: 0;',
        '  width: 100vw;',
        '  height: 100dvh;',
        '  max-width: none;',
        '  max-height: none;',
        '  padding: 0;',
        '  border: 0;',
        '  background: rgba(8, 11, 17, 0.42);',
        '  color: inherit;',
        '  overflow: auto;',
        '  z-index: 2147483000;',
        '}',
        '.dsh-session-hub-dialog[open] {',
        '  display: flex;',
        '  align-items: center;',
        '  justify-content: center;',
        '}',
        '.dsh-session-hub-dialog::backdrop {',
        '  background: transparent;',
        '}',
        '.dsh-session-hub-dialog:modal {',
        '  overscroll-behavior: contain;',
        '}',
        '.dsh-session-hub-card {',
        '  width: min(1060px, 94vw);',
        '  height: min(740px, 88vh);',
        '  display: flex;',
        '  flex-direction: column;',
        '  overflow: hidden;',
        '  border-radius: 12px;',
        '  overscroll-behavior: contain;',
        '}',
        '@media (max-width: 720px), (max-height: 560px) {',
        '  .dsh-session-hub-card {',
        '    width: 100vw;',
        '    height: 100dvh;',
        '    border-radius: 0;',
        '  }',
        '}',
      ].join('\n')
      document.head.append(style)
    }

    /* ---------------------------------------------------------- footer button */

    function HubAction(props) {
      const wide = props === undefined || props === null ? true : props.wide !== false
      const snapshot = useStore()
      return h(
        'button',
        {
          type: 'button',
          title: '会话中枢：本机与所有在线设备的会话和产物',
          'aria-label': '打开会话中枢',
          onClick: () => {
            const next = !state.open
            set({ open: next, ...(next ? {} : { detail: null }) })
          },
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            gap: wide ? '6px' : '0',
            padding: '4px 8px',
            font: 'inherit',
            fontSize: '12px',
            color: snapshot.open ? T.brand : 'inherit',
            background: snapshot.open ? T.layer2 : 'transparent',
            border: '1px solid ' + (snapshot.open ? T.border2 : 'transparent'),
            borderRadius: '6px',
            cursor: 'pointer',
          },
        },
        h(
          'svg',
          { width: 14, height: 14, viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4 },
          h('circle', { cx: 8, cy: 8, r: 2.2 }),
          h('circle', { cx: 3, cy: 3.2, r: 1.5 }),
          h('circle', { cx: 13, cy: 3.2, r: 1.5 }),
          h('circle', { cx: 8, cy: 13.6, r: 1.5 }),
          h('path', { d: 'M4.2 4.3 6.6 6.6M11.8 4.3 9.4 6.6M8 10.2v1.9' }),
        ),
        wide ? h('span', null, '中枢') : null,
      )
    }

    /* ----------------------------------------------------------------- panel */

    function DeviceList({ snapshot, rows, data }) {
      const items = []
      items.push(
        h(
          'div',
          {
            key: 'all',
            onClick: () => set({ scope: { kind: 'all' } }),
            style: {
              cursor: 'pointer',
              padding: '5px 8px',
              borderRadius: '7px',
              fontSize: '13px',
              color: T.text,
              background: snapshot.scope.kind === 'all' ? T.layer2 : 'transparent',
            },
          },
          '全部最近（' + rows.length + '）',
        ),
      )
      for (const device of data?.devices ?? []) {
        const active = snapshot.scope.kind === 'device' && snapshot.scope.deviceId === device.deviceId
        items.push(
          h(
            'div',
            {
              key: 'd:' + device.deviceId,
              onClick: () => set({ scope: { kind: 'device', deviceId: device.deviceId } }),
              title: device.platform,
              style: {
                cursor: 'pointer',
                padding: '5px 8px',
                borderRadius: '7px',
                fontSize: '13px',
                fontWeight: 600,
                color: T.text,
                background: active ? T.layer2 : 'transparent',
                marginTop: '4px',
              },
            },
            (device.self ? '● ' : '○ ') + device.name + (device.self ? '（本机）' : ''),
          ),
        )
        for (const workspace of device.workspaces ?? []) {
          const wsActive =
            snapshot.scope.kind === 'workspace' &&
            snapshot.scope.deviceId === device.deviceId &&
            snapshot.scope.workspaceId === workspace.workspaceId
          items.push(
            h(
              'div',
              {
                key: 'w:' + device.deviceId + ':' + workspace.workspaceId,
                onClick: () =>
                  set({
                    scope: {
                      kind: 'workspace',
                      deviceId: device.deviceId,
                      workspaceId: workspace.workspaceId,
                      title: workspace.title || workspace.path,
                    },
                  }),
                title: workspace.path,
                style: {
                  cursor: 'pointer',
                  padding: '4px 8px 4px 20px',
                  borderRadius: '7px',
                  fontSize: '12px',
                  color: T.text2,
                  background: wsActive ? T.layer2 : 'transparent',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                },
              },
              (workspace.title || workspace.path || workspace.workspaceId) + ' · ' + (workspace.sessions?.length ?? 0),
            ),
          )
        }
      }
      return h('div', { style: { padding: '10px', overflow: 'auto', width: '232px', flex: '0 0 auto', borderRight: '1px solid ' + T.border1 } }, items)
    }

    function SessionRow({ row, onOpen }) {
      return h(
        'div',
        {
          onClick: onOpen,
          style: {
            display: 'flex',
            gap: '10px',
            alignItems: 'flex-start',
            padding: '9px 11px',
            marginBottom: '7px',
            border: '1px solid ' + T.border1,
            borderRadius: '9px',
            background: T.layer1,
            cursor: 'pointer',
          },
        },
        h(
          'div',
          { style: { flex: 1, minWidth: 0 } },
          h(
            'div',
            {
              style: {
                fontWeight: 600,
                fontSize: '13px',
                color: row.title ? T.text : T.text2,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              },
            },
            row.title || '（未命名会话）',
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '3px', fontSize: '11px', color: T.text2 } },
            h('span', null, timeAgo(row.updatedAt)),
            h('span', null, row.workspaceTitle),
            row.self ? pill('本机', T.brand) : pill(row.deviceName),
            row.running ? pill('运行中', T.ok) : null,
            row.agentPreset ? pill(row.agentPreset) : null,
          ),
        ),
      )
    }

    function Detail({ snapshot, entry, value, loading, error }) {
      const notice = snapshot.notice
      const [draft, setDraft] = React.useState('')
      return h(
        'div',
        { style: { padding: '14px 16px', overflow: 'auto', flex: 1, minWidth: 0 } },
        h(
          'div',
          { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '10px' } },
          btn('← 返回列表', () => set({ detail: null, notice: null })),
          btn('交接到本机会话', () => void handoffSession(entry)),
          h(
            'div',
            { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: '13px', fontWeight: 650, color: T.text } }, entry.title || '（未命名会话）'),
            h(
              'div',
              { style: { fontSize: '11px', color: T.text2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
              entry.deviceName + ' · ' + entry.workspaceTitle + ' · ' + entry.sessionId,
            ),
          ),
        ),
        error ? h('div', { style: { color: T.err, fontSize: '12px', marginBottom: '10px' } }, error) : null,
        loading && !value ? h('div', { style: { color: T.text2, fontSize: '12px' } }, '读取中…') : null,
        value
          ? h(
              'div',
              null,
              value.warning ? h('div', { style: { color: T.warn, fontSize: '12px', marginBottom: '10px' } }, value.warning) : null,
              value.messages.length === 0
                ? h('div', { style: { color: T.text2, fontSize: '12px', marginBottom: '10px' } }, '这段窗口里没有对话文本（可能只有工具调用与生命周期事件）。')
                : null,
              ...value.messages.map((message, index) =>
                h(
                  'div',
                  {
                    key: 'm' + index,
                    style: {
                      marginBottom: '9px',
                      marginLeft: message.role === 'user' ? '48px' : '0',
                      marginRight: message.role === 'user' ? '0' : '48px',
                      padding: '8px 11px',
                      borderRadius: '9px',
                      background: message.role === 'user' ? T.layer2 : T.layer1,
                      border: '1px solid ' + T.border1,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      fontSize: '12.5px',
                      color: T.text,
                    },
                  },
                  h('div', { style: { fontSize: '11px', color: T.text2, marginBottom: '3px' } }, (message.role === 'user' ? '你' : '助手') + ' · ' + timeAgo(message.time)),
                  message.text,
                ),
              ),
              value.activity.length > 0 && value.messages.length === 0
                ? h(
                    'div',
                    { style: { marginTop: '6px' } },
                    h('div', { style: { fontSize: '11px', color: T.text2, marginBottom: '4px' } }, '最近动作'),
                    ...value.activity.map((action, index) =>
                      h(
                        'div',
                        { key: 'a' + index, style: { fontSize: '12px', color: T.text, fontFamily: 'ui-monospace, monospace' } },
                        action.name + '  ·  ' + timeAgo(action.time),
                      ),
                    ),
                  )
                : null,
              h('div', { style: { fontSize: '11px', color: T.text2, margin: '14px 0 6px' } }, '产物 · ' + value.artifacts.length),
              value.artifacts.length === 0
                ? h('div', { style: { fontSize: '12px', color: T.text2 } }, '这个会话没有记录到写文件动作。')
                : null,
              ...value.artifacts.map((artifact) =>
                h(
                  'div',
                  {
                    key: 'f:' + artifact.path,
                    style: { display: 'flex', gap: '8px', alignItems: 'center', padding: '3px 0' },
                  },
                  h(
                    'code',
                    {
                      title: artifact.path,
                      style: { flex: 1, minWidth: 0, fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: T.text },
                    },
                    artifact.path,
                  ),
                  btn(snapshot.pulling === artifact.path ? '拉取中…' : '拉取到本机', () => void pullArtifact(entry, artifact)),
                ),
              ),
              h(
                'div',
                { style: { marginTop: '14px' } },
                h(
                  'textarea',
                  {
                    value: draft,
                    onChange: (event) => setDraft(event.target.value),
                    placeholder: entry.self ? '本机会话请在 DSH 自己的输入框里继续' : '给这台设备上的这个会话追加一句话…',
                    disabled: entry.self,
                    rows: 3,
                    style: {
                      width: '100%',
                      boxSizing: 'border-box',
                      font: 'inherit',
                      fontSize: '12.5px',
                      color: T.text,
                      background: T.layer1,
                      border: '1px solid ' + T.border1,
                      borderRadius: '8px',
                      padding: '7px 9px',
                      resize: 'vertical',
                    },
                  },
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '7px' } },
                  h(
                    'span',
                    { style: { fontSize: '11px', color: T.text2, flex: 1 } },
                    entry.self ? '本机会话由本机 DSH 持有，这里不代写。' : '按远端 Host 现有权限执行；批准请求仍需在那台设备处理。',
                  ),
                  entry.self
                    ? null
                    : btn(
                        snapshot.sending ? '发送中…' : '发送并继续',
                        () => {
                          const text = draft.trim()
                          if (text === '') return
                          void continueSession(entry, text)
                          setDraft('')
                        },
                        { background: T.brand, borderColor: T.brand, color: '#fff' },
                      ),
                ),
              ),
            )
          : null,
        notice ? h('div', { style: { marginTop: '10px', fontSize: '12px', color: T.text2, borderTop: '1px solid ' + T.border1, paddingTop: '8px' } }, notice) : null,
      )
    }

    function HubPanel() {
      const snapshot = useStore()
      const dialogRef = React.useRef(null)

      // Native <dialog>: showModal() brings the top layer, inert page, focus containment,
      // Esc/back-gesture dismissal and focus return. No hand-rolled key handler, mask or trap.
      React.useEffect(() => {
        const dialog = dialogRef.current
        if (!snapshot.open || dialog === null || dialog.open) return undefined
        dialog.showModal()
        // Initial focus on the primary control; the browser still returns focus to the invoker on close.
        const primary = dialog.querySelector('input[type="search"]')
        if (primary !== null) primary.focus()

        return () => {
          if (dialog.open) dialog.close()
        }
      }, [snapshot.open])

      // Only when the top layer is lost (host reparent): the dialog stays open but Esc no longer
      // reaches it. While modal, the browser owns Esc — no handler is attached for that path.
      React.useEffect(() => {
        if (!snapshot.open) return undefined
        const onKey = (event) => {
          if (event.key !== 'Escape') return
          const dialog = dialogRef.current
          if (dialog !== null && dialog.open && !dialog.matches(':modal')) dialog.close()
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [snapshot.open])

      React.useEffect(() => {
        if (snapshot.open && snapshot.data === null && snapshot.loading === false && snapshot.error === null) void load(false)
      }, [snapshot.open])

      if (!snapshot.open) return null

      const rows = visibleRows(snapshot)
      const detailEntry = snapshot.detail === null ? null : snapshot.detail.entry
      const noticeFromHub = snapshot.notice

      return h(
        'dialog',
        {
          ref: dialogRef,
          class: 'dsh-session-hub-dialog',
          'aria-labelledby': 'dsh-session-hub-title',
          onClose: () => {
            if (state.open) set({ open: false, detail: null })
          },
          onMouseDown: (event) => {
            if (event.target === event.currentTarget) set({ open: false, detail: null })
          },
          style: { color: T.text, font: '13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif' },
        },
        h(
          'div',
          {
            class: 'dsh-session-hub-card',
            style: {
              background: T.layer1,
              color: T.text,
              border: '1px solid ' + T.border2,
              boxShadow: '0 18px 48px rgba(0,0,0,0.35)',
              font: '13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif',
            },
          },
          h(
            'div',
            {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                padding: '10px 14px',
                borderBottom: '1px solid ' + T.border1,
                flex: '0 0 auto',
              },
            },
            h('h1', { id: 'dsh-session-hub-title', style: { fontWeight: 650, fontSize: '13px', margin: 0 } }, '会话中枢'),
            h(
              'span',
              { style: { fontSize: '11px', color: T.text2 } },
              snapshot.loading
                ? '读取中…'
                : snapshot.data
                  ? (snapshot.data.devices?.length ?? 0) + ' 台设备 · ' + rows.length + ' 个会话' + (snapshot.data.remoteAvailable === false ? ' · 只有本机' : '')
                  : '',
            ),
            h('span', { style: { flex: 1 } }),
            btn('刷新', () => void load(true)),
            btn('关闭', () => set({ open: false, detail: null })),
          ),
          snapshot.error
            ? h('div', { style: { padding: '8px 14px', color: T.err, fontSize: '12px', borderBottom: '1px solid ' + T.border1 } }, snapshot.error)
            : null,
          (snapshot.data?.errors ?? []).length > 0
            ? h(
                'div',
                { style: { padding: '8px 14px', color: T.warn, fontSize: '12px', borderBottom: '1px solid ' + T.border1 } },
                snapshot.data.errors.map((error) => (error.scope || 'remote') + '：' + error.message).join('；'),
              )
            : null,
          h(
            'div',
            { style: { flex: 1, display: 'flex', minHeight: 0 } },
            h(DeviceList, { snapshot, rows, data: snapshot.data }),
            detailEntry
              ? h(Detail, {
                  snapshot,
                  entry: detailEntry,
                  value: snapshot.detail?.value,
                  loading: snapshot.detailLoading,
                  error: snapshot.detailError,
                })
              : h(
                  'div',
                  { style: { flex: 1, padding: '12px 14px', overflow: 'auto', minWidth: 0 } },
                  h(
                    'div',
                    { style: { display: 'flex', gap: '8px', alignItems: 'center', marginBottom: '10px' } },
                    h('input', {
                      type: 'search',
                      value: snapshot.query,
                      placeholder: '搜索标题、路径、预设…',
                      onChange: (event) => set({ query: event.target.value }),
                      style: {
                        flex: 1,
                        font: 'inherit',
                        fontSize: '12.5px',
                        color: T.text,
                        background: T.bg,
                        border: '1px solid ' + T.border1,
                        borderRadius: '7px',
                        padding: '5px 9px',
                      },
                    }),
                  ),
                  rows.length === 0
                    ? h('div', { style: { color: T.text2, fontSize: '12px', padding: '24px 0', textAlign: 'center' } }, snapshot.loading ? '读取中…' : '没有匹配的会话')
                    : null,
                  ...rows.map((row) =>
                    h(SessionRow, {
                      key: row.deviceId + ':' + row.sessionId,
                      row,
                      onOpen: () => void openSession(row),
                    }),
                  ),
                  noticeFromHub
                    ? h('div', { style: { marginTop: '10px', fontSize: '12px', color: T.text2 } }, noticeFromHub)
                    : null,
                ),
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ensureStyles()
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register({ name: 'sidebar.footer.action', id: 'session-hub', order: 60, label: '会话中枢' }, HubAction),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'session-hub-panel', order: 40, label: '会话中枢' }, HubPanel),
        )
      },
    }
  },
})
