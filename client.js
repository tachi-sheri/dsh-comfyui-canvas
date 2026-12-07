/* dsh-comfyui-canvas 的浏览器半边：右侧栏里的 ComfyUI 工作流画布。
 *
 * 面板不自己算工作流语义：读、改、跑都走宿主的 /comfyui-canvas/api，
 * 和 agent 工具是同一条路。这里只负责画、拖、连、改控件。
 */
window.__ModuleLoader__.load({
  id: 'dsh-comfyui-canvas',
  factory(require) {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    const h = React.createElement

    const API_PATH = '/comfyui-canvas/api'
    const FILE_PATH = '/comfyui-canvas/file'
    const VIEW_PATH = '/comfyui-canvas/view'
    const HEADER = 'x-comfyui-canvas'
    const TAB_ID = 'dsh-comfyui-canvas'
    const TAB_KIND = 'comfyui-workflow'

    /* ------------------------------------------------------------ helpers ---- */

    function basename(address) {
      if (typeof address !== 'string') return ''
      const clean = address.split('?')[0].split('#')[0]
      const parts = clean.split(/[\\/]/)
      return parts.length ? parts[parts.length - 1] : ''
    }

    function pathFromAddress(address) {
      if (typeof address !== 'string') return undefined
      const raw = address.split('?')[0].split('#')[0].trim()
      if (raw.length === 0) return undefined
      let candidate = null
      if (raw.startsWith('dsh-resource://')) {
        const parts = raw.slice('dsh-resource://'.length).split('/')
        if (parts.length === 0) return undefined
        let tail = parts
        if (parts[0] === 'file') {
          if (parts[1] === 'session' && parts.length > 3) tail = parts.slice(3)
          else tail = parts.slice(1)
        }
        const joined = tail.join('/')
        candidate = joined.length === 0 ? null : joined
      } else if (raw.startsWith('file://')) {
        let rest = raw.slice('file://'.length)
        if (rest.indexOf('/') > 0) rest = rest.slice(rest.indexOf('/'))
        candidate = rest
      } else {
        if (/^[A-Za-z][A-Za-z\d+.-]*:\/\//.test(raw)) return undefined
        candidate = raw
      }
      if (candidate === null) return undefined
      if (candidate.indexOf('%') >= 0) {
        try {
          candidate = decodeURIComponent(candidate)
        } catch (error) {
          // 保留原串
        }
      }
      let out = candidate.replace(/\\/g, '/').trim()
      if (/^\/[A-Za-z]:\//.test(out)) out = out.slice(1)
      if (out.startsWith('//')) return undefined
      return out.length === 0 ? undefined : out
    }

    /** 视口是本地 UI 状态：存 localStorage。写进工作流文件会抬高 revision，把 AI 的乐观锁撞掉。 */
    const VIEW_PREFIX = 'dsh-comfyui-canvas.view:'

    function viewKey(sessionId, path) {
      return VIEW_PREFIX + (sessionId || '') + ':' + (path || '')
    }

    function loadView(sessionId, path) {
      try {
        const raw = window.localStorage.getItem(viewKey(sessionId, path))
        if (raw === null) return null
        const value = JSON.parse(raw)
        if (typeof value.x === 'number' && typeof value.y === 'number' && typeof value.k === 'number') return value
      } catch (error) {
        // 读不到就当没存过
      }
      return null
    }

    function storeView(sessionId, path, view) {
      try {
        window.localStorage.setItem(viewKey(sessionId, path), JSON.stringify(view))
      } catch (error) {
        // 存不下不影响画布
      }
    }

    async function api(payload, signal) {
      const response = await fetch(API_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [HEADER]: '1' },
        body: JSON.stringify(payload),
        signal,
      })
      let json = null
      try {
        json = await response.json()
      } catch (error) {
        throw new Error('HTTP ' + response.status)
      }
      if (json && json.ok === false) throw new Error(json.error || '请求失败')
      return json
    }

    function clamp(value, min, max) {
      return Math.min(max, Math.max(min, value))
    }

    function shortType(type) {
      const text = String(type || '')
      if (text.length <= 10) return text
      return text
        .split('_')
        .map((part) => part.slice(0, 2))
        .join('')
        .slice(0, 8)
    }

    const TYPE_COLORS = {
      MODEL: '#b07cd6',
      CLIP: '#d6a35c',
      VAE: '#5ca8d6',
      CONDITIONING: '#d67c9c',
      LATENT: '#7cd6a3',
      IMAGE: '#5cc9a8',
      MASK: '#8f9bd6',
      CONTROL_NET: '#d65c5c',
      AUDIO: '#c9c95c',
      VIDEO: '#d68a5c',
    }

    /**
     * 插件配置里能改的那几项展示参数，由宿主在 /comfyui-canvas/api 的 status 里下发。
     * 配置不常变，所以只在上面的值第一次到达时应用一次，之后一直用这份。
     */
    const UI = {
      zoom: 0.9,
      nodeWidth: 300,
      typeColors: { ...TYPE_COLORS },
    }
    let uiApplied = false

    function applyUIConfig(raw) {
      if (uiApplied || !raw || typeof raw !== 'object') return false
      uiApplied = true
      if (Number.isFinite(raw.defaultZoom) && raw.defaultZoom > 0) UI.zoom = raw.defaultZoom
      if (Number.isFinite(raw.nodeWidth)) UI.nodeWidth = raw.nodeWidth
      if (raw.typeColors && typeof raw.typeColors === 'object') {
        for (const [type, color] of Object.entries(raw.typeColors)) {
          if (typeof color === 'string' && color.length > 0) UI.typeColors[type] = color
        }
      }
      return true
    }

    function typeColor(type) {
      return UI.typeColors[String(type || '').split(',')[0]] || '#8b95a5'
    }

    const HEADER_H = 34
    const ROW_H = 20
    const WIDGET_H = 26

    /** 画布上的几何：端口位置、控件起点、节点高度都从节点数据算，不依赖 ComfyUI 存里的 size。 */
    function geometry(node) {
      const inputs = node.inputs || []
      const outputs = node.outputs || []
      const widgets = node.widgets || []
      const portRows = Math.max(inputs.length, outputs.length)
      const widgetTop = HEADER_H + portRows * ROW_H + 8
      let height = widgetTop + 8
      for (const widget of widgets) {
        height += widget.kind === 'string' && widget.multiline ? WIDGET_H * 3 + 6 : WIDGET_H + 4
      }
      const width = clamp(Number(node.size && node.size[0]) || UI.nodeWidth, 240, 420)
      const ports = { inputs: [], outputs: [] }
      inputs.forEach((input, index) => ports.inputs.push({ x: 0, y: HEADER_H + index * ROW_H + ROW_H / 2 }))
      outputs.forEach((output, index) => ports.outputs.push({ x: width, y: HEADER_H + index * ROW_H + ROW_H / 2 }))
      return { width, height: Math.max(height, 90), ports, widgetTop }
    }

    function linkPath(from, to) {
      const dx = Math.max(40, Math.abs(to.x - from.x) * 0.5)
      return 'M ' + from.x + ' ' + from.y + ' C ' + (from.x + dx) + ' ' + from.y + ', ' + (to.x - dx) + ' ' + to.y + ', ' + to.x + ' ' + to.y
    }

    /* --------------------------------------------------------------- styles ---- */

    const CSS = `
      .ccf-root { position: relative; display: flex; flex-direction: column; height: 100%; min-height: 0; font-size: 12px;
        color: var(--dsw-alias-label-primary, #1f2329); background: var(--dsw-alias-bg-base, #fff); }
      .ccf-bar { display: flex; align-items: center; gap: 6px; padding: 6px 8px; border-bottom: 1px solid var(--dsw-alias-border-l1, #e5e6eb);
        flex: none; flex-wrap: wrap; }
      .ccf-title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1 1 80px; min-width: 60px; }
      .ccf-btn { border: 1px solid var(--dsw-alias-border-l1, #e5e6eb); background: var(--dsw-alias-bg-layer-2, #f7f8fa);
        color: inherit; border-radius: 6px; padding: 3px 8px; font-size: 12px; cursor: pointer; line-height: 18px; }
      .ccf-btn:hover { background: var(--dsw-alias-bg-hover, #eef0f3); }
      .ccf-btn[disabled] { opacity: .45; cursor: default; }
      .ccf-btn-primary { background: var(--dsw-alias-brand-primary, #247bbf); border-color: transparent; color: #fff; }
      .ccf-btn-primary:hover { filter: brightness(1.05); background: var(--dsw-alias-brand-primary, #247bbf); }
      .ccf-dot { width: 8px; height: 8px; border-radius: 50%; background: #c9ccd1; flex: none; }
      .ccf-dot.on { background: #2fb36b; }
      .ccf-dot.busy { background: #e0a83b; }
      .ccf-dot.off { background: #d05555; }
      .ccf-hint { color: var(--dsw-alias-label-secondary, #6b7280); }
      .ccf-canvas { position: relative; flex: 1; min-height: 0; overflow: hidden; cursor: grab;
        background-image: radial-gradient(circle, var(--dsw-alias-border-l2, #d7dbe0) 1px, transparent 1px); background-size: 20px 20px; }
      .ccf-canvas.panning { cursor: grabbing; }
      .ccf-world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
      .ccf-links { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
      .ccf-link { fill: none; stroke: var(--dsw-alias-label-secondary, #98a2b3); stroke-width: 2; }
      .ccf-link.sel { stroke: var(--dsw-alias-brand-primary, #247bbf); stroke-width: 3; }
      .ccf-link-hit { fill: none; stroke: transparent; stroke-width: 14; pointer-events: stroke; cursor: pointer; }
      .ccf-node { position: absolute; border-radius: 8px; background: var(--dsw-alias-bg-layer-1, #fff);
        border: 1px solid var(--dsw-alias-border-l2, #d7dbe0); box-shadow: 0 1px 3px rgba(16, 24, 40, .08);
        display: flex; flex-direction: column; user-select: none; }
      .ccf-node.sel { border-color: var(--dsw-alias-brand-primary, #247bbf); box-shadow: 0 0 0 1px var(--dsw-alias-brand-primary, #247bbf); }
      .ccf-node.missing { border-style: dashed; border-color: #d05555; }
      .ccf-node.bypass { opacity: .55; }
      .ccf-node.muted { opacity: .35; }
      .ccf-node.hl { border-color: #e0a83b; box-shadow: 0 0 0 3px rgba(224, 168, 59, .35); }
      .ccf-node-head { display: flex; align-items: center; gap: 6px; height: ${HEADER_H}px; padding: 0 8px; cursor: move;
        border-bottom: 1px solid var(--dsw-alias-border-l1, #e5e6eb); border-radius: 8px 8px 0 0;
        background: var(--dsw-alias-bg-layer-2, #f7f8fa); }
      .ccf-node-title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1; }
      .ccf-node-type { color: var(--dsw-alias-label-secondary, #6b7280); font-size: 10px; white-space: nowrap; }
      .ccf-node-del { border: none; background: none; color: var(--dsw-alias-label-secondary, #6b7280); cursor: pointer;
        font-size: 14px; line-height: 1; padding: 0 2px; opacity: 0; border-radius: 4px; }
      .ccf-node:hover .ccf-node-del, .ccf-node.sel .ccf-node-del { opacity: 1; }
      .ccf-node-del:hover { color: var(--dsw-alias-state-error-primary, #b42318); }
      .ccf-node-mode { border: none; background: none; color: var(--dsw-alias-label-secondary, #6b7280); cursor: pointer;
        font-size: 10px; line-height: 1; padding: 2px 4px; opacity: 0; border-radius: 4px; white-space: nowrap; }
      .ccf-node:hover .ccf-node-mode, .ccf-node.sel .ccf-node-mode { opacity: .8; }
      .ccf-node-mode:hover { background: var(--dsw-alias-bg-hover, #eef0f3); opacity: 1; }
      .ccf-node-mode.on { opacity: 1; color: #d68a5c; font-weight: 600; }
      .ccf-rows { position: relative; }
      .ccf-port { width: 10px; height: 10px; border-radius: 50%; position: absolute; border: 2px solid #fff;
        box-sizing: border-box; cursor: crosshair; }
      .ccf-port.in { left: -5px; }
      .ccf-port.out { right: -5px; }
      .ccf-port:hover { transform: scale(1.25); }
      .ccf-rowlabel { position: absolute; font-size: 10px; color: var(--dsw-alias-label-secondary, #6b7280); white-space: nowrap;
        max-width: 120px; overflow: hidden; text-overflow: ellipsis; }
      .ccf-rowlabel.in { left: 10px; }
      .ccf-rowlabel.out { right: 10px; text-align: right; }
      .ccf-widgets { display: flex; flex-direction: column; gap: 4px; padding: 6px 8px 8px; }
      .ccf-widget { display: flex; flex-direction: column; gap: 2px; }
      .ccf-widget-label { font-size: 10px; color: var(--dsw-alias-label-secondary, #6b7280); }
      .ccf-input, .ccf-select, .ccf-area { width: 100%; box-sizing: border-box; font: inherit; font-size: 11px; padding: 3px 5px;
        border: 1px solid var(--dsw-alias-border-l1, #e5e6eb); border-radius: 5px;
        background: var(--dsw-alias-bg-base, #fff); color: inherit; }
      .ccf-area { resize: vertical; min-height: 46px; line-height: 1.35; }
      .ccf-check { display: flex; align-items: center; gap: 6px; }
      .ccf-pending { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
        color: var(--dsw-alias-label-secondary, #6b7280); pointer-events: none; }
      .ccf-foot { flex: none; border-top: 1px solid var(--dsw-alias-border-l1, #e5e6eb); padding: 6px 8px; display: flex;
        flex-direction: column; gap: 6px; max-height: 42%; overflow: auto; }
      .ccf-strip { display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px; }
      .ccf-thumb { width: 96px; height: 96px; object-fit: cover; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l1, #e5e6eb);
        cursor: zoom-in; background: #0001; flex: none; }
      .ccf-banner { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 6px;
        background: var(--dsw-alias-bg-layer-2, #f7f8fa); border: 1px solid var(--dsw-alias-border-l1, #e5e6eb); }
      .ccf-banner.error { border-color: var(--dsw-alias-state-error-primary, #d05555); color: var(--dsw-alias-state-error-primary, #b42318); }
      .ccf-progress { height: 4px; border-radius: 2px; background: var(--dsw-alias-border-l1, #e5e6eb); overflow: hidden; flex: 1; }
      .ccf-progress > i { display: block; height: 100%; background: var(--dsw-alias-brand-primary, #247bbf); transition: width .25s; }
      .ccf-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
        gap: 10px; padding: 24px; text-align: center; cursor: default; }
      .ccf-empty input { max-width: 260px; }
      .ccf-menu { position: absolute; z-index: 20; top: 44px; right: 8px; min-width: 220px; max-height: 320px; overflow: auto;
        background: var(--dsw-alias-bg-overlay, #fff); border: 1px solid var(--dsw-alias-border-l1, #e5e6eb); border-radius: 8px;
        box-shadow: 0 8px 24px rgba(16, 24, 40, .16); padding: 4px; }
      .ccf-menu button { display: block; width: 100%; text-align: left; border: none; background: none; color: inherit;
        padding: 6px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; }
      .ccf-menu button:hover { background: var(--dsw-alias-bg-hover, #eef0f3); }
      .ccf-menu .ccf-menu-title { font-size: 11px; color: var(--dsw-alias-label-secondary, #6b7280); padding: 4px 8px; }
      .ccf-menu input { width: calc(100% - 16px); margin: 4px 8px; }
      .ccf-menu.pick { top: 76px; min-width: 300px; max-height: 55%; }
      .ccf-menu-hint { float: right; font-size: 10px; color: var(--dsw-alias-label-secondary, #6b7280); margin-left: 12px; }
    `

    const STYLE_FLAG = 'data-dsh-comfyui-canvas'

    function ensureStyle() {
      if (document.querySelector('style[' + STYLE_FLAG + ']')) return null
      const element = document.createElement('style')
      element.setAttribute(STYLE_FLAG, '1')
      element.textContent = CSS
      document.head.appendChild(element)
      return element
    }

    /* ---------------------------------------------------------------- panel ---- */

    function Panel(props) {
      const sessionId = props.sessionId
      const path = props.path
      const visible = props.visible !== false

      const [state, setState] = React.useState({ kind: 'loading' })
      const [status, setStatus] = React.useState(null)
      const [run, setRun] = React.useState(null)
      const [selected, setSelected] = React.useState(null)
      const [error, setError] = React.useState('')
      const [notice, setNotice] = React.useState('')
      const [menu, setMenu] = React.useState(null)
      const [templates, setTemplates] = React.useState([])
      const [viewport, setViewport] = React.useState({ x: 40, y: 40, k: UI.zoom })
      const [uiVersion, setUiVersion] = React.useState(0)
      const [panning, setPanning] = React.useState(false)
      const [progress, setProgress] = React.useState(0)
      const [pendingNode, setPendingNode] = React.useState(null)
      const [linkDraft, setLinkDraft] = React.useState(null)
      const [selectedLink, setSelectedLink] = React.useState(null)
      const [newPath, setNewPath] = React.useState('')
      const [picker, setPicker] = React.useState(null)

      const rootRef = React.useRef(null)
      const revisionRef = React.useRef('')
      const viewportRef = React.useRef(viewport)
      viewportRef.current = viewport
      const saveViewTimer = React.useRef(null)
      const pickerTimer = React.useRef(null)
      const dragRef = React.useRef(null)
      const wsRef = React.useRef(null)

      const refresh = React.useCallback(async () => {
        if (!path) {
          setState({ kind: 'empty' })
          return
        }
        try {
          const payload = await api({ action: 'open', sessionId, path })
          revisionRef.current = payload.revision || ''
          setState({ kind: 'ready', payload })
          setError('')
        } catch (failure) {
          setError(failure.message)
          setState((current) => (current && current.kind === 'ready' ? current : { kind: 'failed' }))
        }
      }, [path, sessionId])

      React.useEffect(() => {
        if (!path) return
        const saved = loadView(sessionId, path)
        setViewport(saved !== null ? saved : { x: 40, y: 40, k: UI.zoom })
      }, [sessionId, path, uiVersion])

      // 打开时读一次；之后每 2.5 秒对齐一次（AI 也会改同一个文件）
      React.useEffect(() => {
        if (!visible) return undefined
        let alive = true
        refresh()
        const timer = setInterval(() => {
          if (alive && !document.hidden && dragRef.current === null) refresh()
        }, 2500)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [refresh, visible])

      // ComfyUI 状态（5 秒一次）；顺带把宿主下发的展示配置应用一次
      React.useEffect(() => {
        if (!visible) return undefined
        let alive = true
        const tick = async () => {
          try {
            const payload = await api({ action: 'status' })
            if (!alive) return
            setStatus(payload.comfy)
            if (applyUIConfig(payload.ui)) setUiVersion((value) => value + 1)
          } catch (failure) {
            if (alive) setStatus({ online: false, error: failure.message })
          }
        }
        tick()
        const timer = setInterval(tick, 5000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [visible])

      React.useEffect(() => {
        if (!visible) return undefined
        api({ action: 'templates', sessionId }).then((payload) => setTemplates(payload.templates || [])).catch(() => undefined)
        return undefined
      }, [visible, sessionId])

      // 运行时：轮询宿主 + 听 ComfyUI 的 websocket 进度
      const runId = run ? run.id : null
      const runActive = run !== null && (run.status === 'queued' || run.status === 'running')
      React.useEffect(() => {
        if (!runActive || runId === null) return undefined
        let alive = true
        const timer = setInterval(async () => {
          try {
            const payload = await api({ action: 'run-status', runId })
            if (!alive) return
            if (payload.run) setRun(payload.run)
            if (payload.run && payload.run.status === 'done') setProgress(100)
          } catch (failure) {
            if (alive) setError(failure.message)
          }
        }, 900)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [runId, runActive])

      React.useEffect(() => {
        if (!run || !run.promptId) return undefined
        if (typeof WebSocket !== 'function' || status === null || status.online !== true) return undefined
        let socket = null
        try {
          const base = String(status.url || 'http://127.0.0.1:8188').replace(/^http/, 'ws')
          socket = new WebSocket(base + '/ws?clientId=dsh-comfyui-canvas-panel')
        } catch (failure) {
          return undefined
        }
        wsRef.current = socket
        socket.onmessage = (event) => {
          let message = null
          try {
            message = JSON.parse(event.data)
          } catch (failure) {
            return
          }
          if (!message || message.data === undefined) return
          const data = message.data
          if (message.type === 'progress' && data.prompt_id === run.promptId) {
            const value = Number(data.value) || 0
            const max = Number(data.max) || 0
            if (max > 0) setProgress(Math.round((value / max) * 100))
          } else if (message.type === 'executing' && data.prompt_id === run.promptId && data.node === null) {
            setProgress(100)
          }
        }
        socket.onerror = () => undefined
        return () => {
          try {
            socket.close()
          } catch (failure) {
            // ignore
          }
          wsRef.current = null
        }
      }, [run && run.promptId, status && status.online])

      const mutate = React.useCallback(
        async (ops) => {
          if (!path) return
          try {
            const payload = await api({ action: 'apply', sessionId, path, revision: revisionRef.current, ops })
            revisionRef.current = payload.revision || ''
            setState({ kind: 'ready', payload })
            setError('')
            if (payload.warnings && payload.warnings.length > 0) setNotice(payload.warnings.join('；'))
          } catch (failure) {
            setError(failure.message)
            refresh()
          }
        },
        [path, sessionId, refresh],
      )

      const graph = state.kind === 'ready' ? state.payload.view : null
      const nodesById = React.useMemo(() => {
        const map = new Map()
        if (graph) for (const node of graph.nodes) map.set(node.id, node)
        return map
      }, [graph])

      // AI 用 {op:'highlight'} 说"看这几个"：画布上标出来，并提示一次
      const highlight = React.useMemo(() => (graph && Array.isArray(graph.highlight) ? graph.highlight : []), [graph])
      const highlightKey = highlight.join(',')
      const lastHighlight = React.useRef('')
      React.useEffect(() => {
        if (highlightKey.length === 0 || highlightKey === lastHighlight.current) return
        lastHighlight.current = highlightKey
        setNotice('AI 选中了 ' + highlight.length + ' 个节点')
      }, [highlightKey, highlight.length])

      // 视口
      const toGraph = React.useCallback((clientX, clientY) => {
        const element = rootRef.current
        if (!element) return { x: 0, y: 0 }
        const box = element.getBoundingClientRect()
        const view = viewportRef.current
        return { x: (clientX - box.left - view.x) / view.k, y: (clientY - box.top - view.y) / view.k }
      }, [])

      const onWheel = (event) => {
        const element = rootRef.current
        if (!element) return
        event.preventDefault()
        const box = element.getBoundingClientRect()
        const view = viewportRef.current
        const factor = event.deltaY > 0 ? 0.9 : 1.1
        const nextK = clamp(view.k * factor, 0.25, 2)
        const px = event.clientX - box.left
        const py = event.clientY - box.top
        const next = { k: nextK, x: px - ((px - view.x) * nextK) / view.k, y: py - ((py - view.y) * nextK) / view.k }
        setViewport(next)
        persistView(next)
      }

      // React 的 onWheel 在部分环境里是 passive 的，preventDefault 会被忽略 → 缩放手感变成"页面在滚"
      const onWheelRef = React.useRef(onWheel)
      onWheelRef.current = onWheel
      React.useEffect(() => {
        const element = rootRef.current
        if (!element) return undefined
        const handler = (event) => onWheelRef.current(event)
        element.addEventListener('wheel', handler, { passive: false })
        return () => element.removeEventListener('wheel', handler)
      }, [state.kind])

      const persistView = React.useCallback(
        (view) => {
          if (!path) return
          if (saveViewTimer.current) clearTimeout(saveViewTimer.current)
          saveViewTimer.current = setTimeout(() => storeView(sessionId, path, view), 400)
        },
        [path, sessionId],
      )

      // 加节点：节点表来自本机 ComfyUI 的 /object_info，搜索由宿主做
      const loadNodeTypes = async (query) => {
        setPicker({ query, rows: [], loading: true, error: '' })
        try {
          const payload = await api({ action: 'node-types', query, limit: 30 })
          setPicker({ query, rows: payload.nodes || [], loading: false, error: '' })
        } catch (failure) {
          setPicker({ query, rows: [], loading: false, error: failure.message })
        }
      }

      const onPickerQuery = (value) => {
        setPicker((current) => (current ? { ...current, query: value } : current))
        if (pickerTimer.current) clearTimeout(pickerTimer.current)
        pickerTimer.current = setTimeout(() => loadNodeTypes(value), 250)
      }

      const addNodeFromPicker = (type) => {
        const element = rootRef.current
        let x
        let y
        if (element) {
          const box = element.getBoundingClientRect()
          const center = toGraph(box.left + box.width / 2, box.top + box.height / 2)
          x = Math.round(center.x - 150)
          y = Math.round(center.y - 60)
        }
        setPicker(null)
        mutate([{ op: 'addNode', type, x, y }])
      }

      const onPointerDownCanvas = (event) => {
        if (event.button !== 0 && event.button !== 1) return
        const target = event.target
        if (target && target.closest && target.closest('.ccf-node')) return
        const element = rootRef.current
        if (element && typeof element.focus === 'function') element.focus()
        const start = { x: event.clientX, y: event.clientY, view: viewportRef.current }
        setPanning(true)
        setSelected(null)
        setSelectedLink(null)
        const move = (moveEvent) => {
          const dx = moveEvent.clientX - start.x
          const dy = moveEvent.clientY - start.y
          const next = { ...start.view, x: start.view.x + dx, y: start.view.y + dy }
          setViewport(next)
        }
        const up = () => {
          setPanning(false)
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          persistView(viewportRef.current)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const onNodePointerDown = (event, node) => {
        if (event.button !== 0) return
        const target = event.target
        if (target && target.closest && target.closest('input, select, textarea, .ccf-port')) return
        event.stopPropagation()
        setSelected(node.id)
        const start = toGraph(event.clientX, event.clientY)
        const origin = { x: node.pos[0], y: node.pos[1] }
        dragRef.current = { id: node.id, x: 0, y: 0 }
        const move = (moveEvent) => {
          const now = toGraph(moveEvent.clientX, moveEvent.clientY)
          const dx = Math.round(now.x - start.x)
          const dy = Math.round(now.y - start.y)
          dragRef.current = { id: node.id, x: dx, y: dy }
          setPendingNode({ id: node.id, x: dx, y: dy })
        }
        const up = () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          const delta = dragRef.current
          dragRef.current = null
          setPendingNode(null)
          if (delta && (delta.x !== 0 || delta.y !== 0)) {
            mutate([{ op: 'move', id: delta.id, x: origin.x + delta.x, y: origin.y + delta.y }])
          }
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const onPortPointerDown = (event, node, slot, direction) => {
        if (direction !== 'out') return
        event.stopPropagation()
        const start = toGraph(event.clientX, event.clientY)
        setLinkDraft({ from: node.id, fromSlot: slot, type: node.outputs[slot] ? node.outputs[slot].type : '*', x: start.x, y: start.y })
        const move = (moveEvent) => {
          const now = toGraph(moveEvent.clientX, moveEvent.clientY)
          setLinkDraft((current) => (current ? { ...current, x: now.x, y: now.y } : current))
        }
        const up = (upEvent) => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          const element = document.elementFromPoint(upEvent.clientX, upEvent.clientY)
          const holder = element && element.closest ? element.closest('[data-input-node]') : null
          setLinkDraft(null)
          if (holder) {
            const to = Number(holder.getAttribute('data-input-node'))
            const input = holder.getAttribute('data-input-name')
            if (Number.isFinite(to) && input) mutate([{ op: 'connect', from: node.id, fromSlot: slot, to, input }])
          }
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const onKeyDown = (event) => {
        if (event.key !== 'Delete' && event.key !== 'Backspace') return
        const tag = event.target && event.target.tagName ? event.target.tagName.toLowerCase() : ''
        if (tag === 'input' || tag === 'textarea' || tag === 'select') return
        if (selectedLink !== null) {
          event.preventDefault()
          mutate([{ op: 'disconnect', id: selectedLink }])
          setSelectedLink(null)
          return
        }
        if (selected === null) return
        event.preventDefault()
        mutate([{ op: 'remove', id: selected }])
        setSelected(null)
      }

      const fitView = () => {
        const element = rootRef.current
        if (!element || !graph || graph.nodes.length === 0) return
        let minX = Infinity
        let minY = Infinity
        let maxX = -Infinity
        let maxY = -Infinity
        for (const node of graph.nodes) {
          const box = geometry(node)
          minX = Math.min(minX, node.pos[0])
          minY = Math.min(minY, node.pos[1])
          maxX = Math.max(maxX, node.pos[0] + box.width)
          maxY = Math.max(maxY, node.pos[1] + box.height)
        }
        const width = element.clientWidth
        const height = element.clientHeight
        const k = clamp(Math.min(width / (maxX - minX + 80), height / (maxY - minY + 80)), 0.2, 1.4)
        const next = { k, x: 40 - (minX - 0) * k, y: 40 - (minY - 0) * k }
        setViewport(next)
        persistView(next)
      }

      const startRun = async () => {
        if (!path) return
        setError('')
        setProgress(0)
        try {
          const payload = await api({ action: 'run', sessionId, path })
          setRun(payload.run)
        } catch (failure) {
          setError(failure.message)
        }
      }

      const cancelRun = async () => {
        if (!run) return
        try {
          await api({ action: 'cancel', sessionId, runId: run.id })
        } catch (failure) {
          setError(failure.message)
        }
      }

      const createFromTemplate = async (template) => {
        const target = (newPath || '').trim() || defaultWorkflowPath(template)
        try {
          const payload = await api({ action: 'create', sessionId, path: target, template })
          setMenu(null)
          setNewPath('')
          setState({ kind: 'ready', payload })
          revisionRef.current = payload.revision || ''
        } catch (failure) {
          setError(failure.message)
        }
      }

      const chooseExisting = () => {
        const target = (newPath || '').trim()
        if (!target) {
          setError('先填一个工作区里的路径')
          return
        }
        setMenu(null)
        if (props.onOpenPath) props.onOpenPath(target)
      }

      const topBanner = error
        ? h('div', { className: 'ccf-banner error' }, h('span', null, error), h('button', { className: 'ccf-btn', onClick: () => setError('') }, '知道了'))
        : notice
          ? h('div', { className: 'ccf-banner' }, h('span', null, notice), h('button', { className: 'ccf-btn', onClick: () => setNotice('') }, '知道了'))
          : null

      const running = run && (run.status === 'running' || run.status === 'queued')
      const payload = state.kind === 'ready' ? state.payload : null

      return h(
        'div',
        { className: 'ccf-root', 'data-comfy-canvas': '1' },
        h(
          'div',
          { className: 'ccf-bar' },
          h('span', { className: 'ccf-dot ' + (status === null ? '' : status.online ? (running ? 'busy' : 'on') : 'off'), title: status ? (status.online ? 'ComfyUI 在线' : status.error || 'ComfyUI 离线') : '探测中' }),
          h('span', { className: 'ccf-title', title: path || '' }, path ? basename(path) : 'ComfyUI 工作流'),
          h(
            'button',
            { className: 'ccf-btn ccf-btn-primary', disabled: !path || running || !payload || !payload.exists, onClick: running ? cancelRun : startRun, title: running ? '中断这次执行' : '提交给本机 ComfyUI 执行' },
            running ? '中断' : '运行',
          ),
          h('button', { className: 'ccf-btn', disabled: !payload || !payload.exists, onClick: () => mutate([{ op: 'layout' }]), title: '按依赖重新排布' }, '排布'),
          h(
            'button',
            {
              className: 'ccf-btn',
              disabled: !payload || !payload.exists,
              onClick: () => (picker === null ? loadNodeTypes('') : setPicker(null)),
              title: '从本机 ComfyUI 的节点表里挑一个节点加进画布',
            },
            '+ 节点',
          ),
          h('button', { className: 'ccf-btn', onClick: fitView, title: '缩放到看全整张图' }, '适配'),
          h('button', { className: 'ccf-btn', onClick: () => setMenu(menu === 'new' ? null : 'new'), title: '新建或打开工作流' }, '打开'),
        ),
        topBanner,
        h(
          'div',
          { className: 'ccf-canvas' + (panning ? ' panning' : ''), ref: rootRef, onPointerDown: onPointerDownCanvas, onKeyDown, tabIndex: 0 },
          payload && payload.exists
            ? h(
                'div',
                { className: 'ccf-world', style: { transform: 'translate(' + viewport.x + 'px,' + viewport.y + 'px) scale(' + viewport.k + ')' } },
                h(Links, { graph, nodesById, viewport, linkDraft, pendingNode, selectedLink, onSelectLink: (id) => { setSelectedLink(id); setSelected(null) } }),
                graph.nodes.map((node) =>
                  h(NodeCard, {
                    key: node.id,
                    node,
                    selected: selected === node.id,
                    highlighted: highlight.includes(node.id),
                    offset: pendingNode && pendingNode.id === node.id ? pendingNode : null,
                    onPointerDown: onNodePointerDown,
                    onPortDown: onPortPointerDown,
                    onWidget: (name, value) => mutate([{ op: 'setWidget', id: node.id, name, value }]),
                    onToggleMode: () => mutate([{ op: 'setMode', id: node.id, mode: node.mode === 4 ? 0 : 4 }]),
                    onRemove: () => mutate([{ op: 'remove', id: node.id }]),
                  }),
                ),
              )
            : h(EmptyStage, {
                hasPath: Boolean(path),
                exists: payload ? payload.exists : false,
                templates,
                status,
                newPath,
                setNewPath,
                onCreate: createFromTemplate,
                onOpen: chooseExisting,
              }),
        ),
        h(
          'div',
          { className: 'ccf-foot' },
          running
            ? h(
                'div',
                { className: 'ccf-banner' },
                h('span', null, run.status === 'queued' ? '排队中' + (run.position ? ' #' + run.position : '') : '执行中'),
                h('div', { className: 'ccf-progress' }, h('i', { style: { width: Math.max(4, progress) + '%' } })),
                h('span', { className: 'ccf-hint' }, progress + '%'),
              )
            : null,
          run && run.status === 'error' ? h('div', { className: 'ccf-banner error' }, h('span', null, run.error || '执行失败')) : null,
          run && run.images && run.images.length > 0
            ? h(
                'div',
                { className: 'ccf-strip' },
                run.images.map((image) =>
                  h('img', {
                    key: image.file,
                    className: 'ccf-thumb',
                    src: image.url + '&session=' + encodeURIComponent(sessionId || ''),
                    alt: image.filename,
                    title: image.file + '（点击在新标签打开）',
                    onClick: () => window.open(image.url + '&session=' + encodeURIComponent(sessionId || ''), '_blank'),
                  }),
                ),
              )
            : null,
          h(
            'div',
            { className: 'ccf-hint' },
            status === null
              ? '正在探测 ComfyUI…'
              : status.online
                ? 'ComfyUI ' + (status.version || '') + ' · 队列 ' + status.queue.running + '/' + status.queue.pending + (status.vram ? ' · 显存空闲 ' + Math.round(status.vram.free / 1048576) + 'MB' : '')
                : 'ComfyUI 离线：' + (status.error || '') + '（启动后这里会自动连上）',
          ),
        ),
        menu === 'new'
          ? h(
              'div',
              { className: 'ccf-menu' },
              h('div', { className: 'ccf-menu-title' }, '新建到工作区（路径）'),
              h('input', { className: 'ccf-input', value: newPath, placeholder: '.comfyui/workflows/untitled.comfy.json', onChange: (event) => setNewPath(event.target.value) }),
              h('div', { className: 'ccf-menu-title' }, '从模板新建'),
              templates.length === 0
                ? h('div', { className: 'ccf-menu-title' }, '（还没有模板）')
                : templates.map((template) => h('button', { key: template.name, onClick: () => createFromTemplate(template.name) }, template.title + '  ·  ' + template.name)),
              h('div', { className: 'ccf-menu-title' }, '打开已有的 .comfy.json'),
              h('button', { onClick: chooseExisting }, newPath ? '打开 ' + basename(newPath) : '（先在上面填路径）'),
            )
          : null,
        picker !== null
          ? h(
              'div',
              { className: 'ccf-menu pick' },
              h('input', {
                className: 'ccf-input',
                value: picker.query,
                placeholder: '找节点：sampler / lora / save image …',
                autoFocus: true,
                onChange: (event) => onPickerQuery(event.target.value),
              }),
              picker.loading ? h('div', { className: 'ccf-menu-title' }, '正在查本机节点表…') : null,
              picker.error ? h('div', { className: 'ccf-menu-title' }, picker.error) : null,
              !picker.loading && !picker.error && picker.rows.length === 0 ? h('div', { className: 'ccf-menu-title' }, '没匹配的节点') : null,
              picker.rows.map((row) =>
                h(
                  'button',
                  {
                    key: row.name,
                    onClick: () => addNodeFromPicker(row.name),
                    title: row.name + (row.output && row.output.length ? ' → ' + row.output.join('/') : ''),
                  },
                  row.display || row.name,
                  h('span', { className: 'ccf-menu-hint' }, row.category || ''),
                ),
              ),
            )
          : null,
      )
    }

    function defaultWorkflowPath(template) {
      return '.comfyui/workflows/' + String(template || 'workflow').replace(/[^\w.-]+/g, '-') + '.comfy.json'
    }

    /* ---------------------------------------------------------------- links ---- */

    function Links(props) {
      const { graph, nodesById, linkDraft, pendingNode, selectedLink, onSelectLink } = props
      if (!graph) return null
      const offsetOf = (id) => (pendingNode && pendingNode.id === id ? pendingNode : { x: 0, y: 0 })
      const paths = []
      for (const link of graph.links) {
        const from = nodesById.get(link.from)
        const to = nodesById.get(link.to)
        if (!from || !to) continue
        const fromBox = geometry(from)
        const toBox = geometry(to)
        const fromOffset = offsetOf(from.id)
        const toOffset = offsetOf(to.id)
        const start = { x: from.pos[0] + fromOffset.x + fromBox.ports.outputs[link.fromSlot].x, y: from.pos[1] + fromOffset.y + fromBox.ports.outputs[link.fromSlot].y }
        const end = { x: to.pos[0] + toOffset.x + toBox.ports.inputs[link.toSlot].x, y: to.pos[1] + toOffset.y + toBox.ports.inputs[link.toSlot].y }
        const d = linkPath(start, end)
        const active = selectedLink === link.id
        paths.push(h(LinkPath, { key: 'l' + link.id, d, color: typeColor(link.type), selected: active }))
        paths.push(
          h('path', {
            key: 'h' + link.id,
            className: 'ccf-link-hit',
            d,
            onPointerDown: (event) => {
              event.stopPropagation()
              if (onSelectLink) onSelectLink(link.id)
            },
          }),
        )
      }
      if (linkDraft) {
        const from = nodesById.get(linkDraft.from)
        if (from) {
          const box = geometry(from)
          const offset = offsetOf(from.id)
          const start = { x: from.pos[0] + offset.x + box.ports.outputs[linkDraft.fromSlot].x, y: from.pos[1] + offset.y + box.ports.outputs[linkDraft.fromSlot].y }
          paths.push(h(LinkPath, { key: 'draft', d: linkPath(start, { x: linkDraft.x, y: linkDraft.y }), color: typeColor(linkDraft.type), dashed: true }))
        }
      }
      return h('svg', { className: 'ccf-links', width: 4000, height: 4000 }, paths)
    }

    function LinkPath(props) {
      return h('path', { className: 'ccf-link' + (props.selected ? ' sel' : ''), d: props.d, style: { stroke: props.color || undefined, strokeDasharray: props.dashed ? '6 4' : undefined } })
    }

    /* ----------------------------------------------------------------- node ---- */

    function NodeCard(props) {
      const { node, selected, highlighted, offset } = props
      const box = geometry(node)
      const left = node.pos[0] + (offset ? offset.x : 0)
      const top = node.pos[1] + (offset ? offset.y : 0)
      const rows = []
      for (let index = 0; index < Math.max(node.inputs.length, node.outputs.length); index += 1) {
        const input = node.inputs[index]
        const output = node.outputs[index]
        if (input) {
          rows.push(
            h('span', { key: 'il' + index, className: 'ccf-rowlabel in', style: { top: HEADER_H + index * ROW_H + 4 }, title: input.name + ' : ' + input.type }, input.name),
            h('span', {
              key: 'ip' + index,
              className: 'ccf-port in',
              'data-input-node': node.id,
              'data-input-name': input.name,
              style: { top: HEADER_H + index * ROW_H + 5, background: typeColor(input.type), opacity: input.linked ? 1 : 0.55 },
              title: input.name + ' : ' + input.type,
            }),
          )
        }
        if (output) {
          rows.push(
            h('span', { key: 'ol' + index, className: 'ccf-rowlabel out', style: { top: HEADER_H + index * ROW_H + 4 }, title: output.name + ' : ' + output.type }, output.name),
            h('span', {
              key: 'op' + index,
              className: 'ccf-port out',
              style: { top: HEADER_H + index * ROW_H + 5, background: typeColor(output.type), opacity: output.linked ? 1 : 0.55 },
              title: output.name + ' : ' + output.type + '（从这里拖到输入口可连线）',
              onPointerDown: (event) => props.onPortDown(event, node, index, 'out'),
            }),
          )
        }
      }
      return h(
        'div',
        {
          className:
            'ccf-node' +
            (selected ? ' sel' : '') +
            (highlighted ? ' hl' : '') +
            (node.missing ? ' missing' : '') +
            (node.mode === 4 ? ' bypass' : '') +
            (node.mode === 2 ? ' muted' : ''),
          style: { left, top, width: box.width, minHeight: box.height },
          onPointerDown: (event) => props.onPointerDown(event, node),
          title: node.missing ? '本机 ComfyUI 没有这个节点类型' : node.type,
        },
        h(
          'div',
          { className: 'ccf-node-head' },
          h('span', { className: 'ccf-node-title' }, node.title || node.type),
          h('span', { className: 'ccf-node-type' }, node.missing ? '缺节点' : shortType(node.type)),
          h(
            'button',
            {
              className: 'ccf-node-mode' + (node.mode === 4 ? ' on' : ''),
              title: node.mode === 4 ? '已旁路：上游按类型直通。点一下恢复正常' : '旁路这个节点（执行时跳过它，上游直通）',
              onPointerDown: (event) => event.stopPropagation(),
              onClick: (event) => {
                event.stopPropagation()
                props.onToggleMode()
              },
            },
            '旁路',
          ),
          h(
            'button',
            {
              className: 'ccf-node-del',
              title: '删除这个节点',
              onPointerDown: (event) => event.stopPropagation(),
              onClick: (event) => {
                event.stopPropagation()
                props.onRemove()
              },
            },
            '×',
          ),
        ),
        h('div', { className: 'ccf-rows', style: { height: Math.max(node.inputs.length, node.outputs.length) * ROW_H } }, rows),
        h(
          'div',
          { className: 'ccf-widgets' },
          (node.widgets || []).map((widget) =>
            h(WidgetRow, {
              key: widget.name,
              node,
              widget,
              onChange: (value) => props.onWidget(widget.name, value),
            }),
          ),
        ),
      )
    }

    function WidgetRow(props) {
      const { widget, node } = props
      const [draft, setDraft] = React.useState(null)
      const value = draft === null ? widget.value : draft
      const commit = (next) => {
        setDraft(null)
        if (next !== widget.value) props.onChange(next)
      }
      if (widget.kind === 'combo') {
        return h(
          'label',
          { className: 'ccf-widget' },
          h('span', { className: 'ccf-widget-label' }, widget.name),
          h(
            'select',
            { className: 'ccf-select', value: value === undefined ? '' : String(value), onChange: (event) => commit(event.target.value) },
            (widget.options || []).map((option) => h('option', { key: option, value: option }, option)),
            widget.options && !widget.options.includes(value) ? h('option', { key: '__current', value: String(value) }, String(value) + '（不在本机列表）') : null,
          ),
        )
      }
      if (widget.kind === 'boolean') {
        return h(
          'label',
          { className: 'ccf-widget ccf-check' },
          h('input', { type: 'checkbox', checked: value === true, onChange: (event) => commit(event.target.checked) }),
          h('span', { className: 'ccf-widget-label' }, widget.name),
        )
      }
      if (widget.kind === 'int' || widget.kind === 'float') {
        return h(
          'label',
          { className: 'ccf-widget' },
          h('span', { className: 'ccf-widget-label' }, widget.name),
          h('input', {
            className: 'ccf-input',
            type: 'number',
            value: value === undefined ? '' : value,
            min: widget.min,
            max: widget.max,
            step: widget.step,
            onChange: (event) => setDraft(event.target.value),
            onBlur: (event) => commit(Number(event.target.value)),
            onKeyDown: (event) => {
              if (event.key === 'Enter') commit(Number(event.target.value))
            },
          }),
        )
      }
      if (widget.multiline) {
        return h(
          'label',
          { className: 'ccf-widget' },
          h('span', { className: 'ccf-widget-label' }, widget.name),
          h('textarea', {
            className: 'ccf-area',
            value: value === undefined ? '' : String(value),
            onChange: (event) => setDraft(event.target.value),
            onBlur: (event) => commit(event.target.value),
          }),
        )
      }
      return h(
        'label',
        { className: 'ccf-widget' },
        h('span', { className: 'ccf-widget-label' }, widget.name),
        h('input', {
          className: 'ccf-input',
          value: value === undefined ? '' : String(value),
          onChange: (event) => setDraft(event.target.value),
          onBlur: (event) => commit(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') commit(event.target.value)
          },
        }),
      )
    }

    /* ----------------------------------------------------------------- empty ---- */

    function EmptyStage(props) {
      if (!props.hasPath) {
        return h(
          'div',
          { className: 'ccf-empty' },
          h('div', null, '这个标签页还没绑定工作流文件。'),
          h('div', { className: 'ccf-hint' }, '在工作区里打开一个 .comfy.json，或从模板新建一个。'),
          props.templates.length > 0
            ? h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 6, width: '100%', maxWidth: 260 } },
                props.templates.slice(0, 6).map((template) =>
                  h(
                    'button',
                    { key: template.name, className: 'ccf-btn', onClick: () => props.onCreate(template.name) },
                    '从模板新建：' + template.title,
                  ),
                ),
              )
            : null,
          h('input', { className: 'ccf-input', placeholder: '.comfyui/workflows/untitled.comfy.json', value: props.newPath, onChange: (event) => props.setNewPath(event.target.value) }),
          h('button', { className: 'ccf-btn', onClick: props.onOpen }, '打开这个路径'),
        )
      }
      return h(
        'div',
        { className: 'ccf-empty' },
        h('div', null, '文件还不存在：' + basename(props.path || '')),
        h('div', { className: 'ccf-hint' }, '从模板新建，或让 AI 用 comfy_workflow_apply 直接搭一张图。'),
        props.templates.length > 0
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, width: '100%', maxWidth: 280 } },
              props.templates.slice(0, 6).map((template) =>
                h('button', { key: template.name, className: 'ccf-btn', onClick: () => props.onCreate(template.name) }, '用模板 ' + template.title + ' 填进来'),
              ),
            )
          : null,
      )
    }

    /* ---------------------------------------------------------------- wiring ---- */

    function CanvasBody(props) {
      const sessionId = props ? props.sessionId : undefined
      const hook = props ? props.useTabInfo : undefined
      return h(Stage, { sessionId, useTabInfo: hook })
    }

    function Stage(props) {
      return h(
        Boundary,
        null,
        h(Inner, { sessionId: props.sessionId, useTabInfo: props.useTabInfo }),
      )
    }

    function Inner(props) {
      let info = null
      try {
        info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      } catch (error) {
        info = null
      }
      const address = info && info.tab && info.tab.navigation ? info.tab.navigation.address : undefined
      const path = pathFromAddress(address)
      const visible = info && info.tab ? info.tab.visible !== false : true
      const onOpenPath = (next) => {
        const controller = client && client.sidebarRight ? client.sidebarRight : null
        if (controller && typeof controller.openResource === 'function') {
          controller.openResource('dsh-resource://file/' + next.split('/').map(encodeURIComponent).join('/'), { kind: TAB_KIND })
        }
      }
      return h(Panel, { sessionId: props.sessionId, path, visible, onOpenPath })
    }

    function Title(props) {
      let info = null
      try {
        info = typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      } catch (error) {
        info = null
      }
      const address = info && info.tab && info.tab.navigation ? info.tab.navigation.address : undefined
      const name = basename(address)
      return h('span', null, 'ComfyUI 工作流' + (name ? '：' + name : ''))
    }

    class Boundary extends React.Component {
      constructor(propsValue) {
        super(propsValue)
        this.state = { error: null }
      }
      static getDerivedStateFromError(error) {
        return { error }
      }
      componentDidCatch(error) {
        console.error('[comfyui-canvas] 面板出错：', error)
      }
      render() {
        if (this.state.error) {
          return h('div', { className: 'ccf-empty' }, h('div', null, '画布面板出错了：' + String(this.state.error && this.state.error.message)))
        }
        return this.props.children
      }
    }

    let client = null

    function apply(ctx) {
      client = ctx
      const styleElement = ensureStyle()
      if (styleElement) ctx.effect(() => () => styleElement.parentNode && styleElement.parentNode.removeChild(styleElement))

      ctx.effect(() =>
        ctx.sidebarRightTabs.register({
          id: TAB_ID,
          kind: TAB_KIND,
          patterns: ['**/*.comfy.json', '**/*.comfyui.json'],
          title: (address) => {
            const name = basename(address)
            return name.length > 0 && /\.json$/i.test(name) ? name : 'ComfyUI 工作流'
          },
          guide: [
            {
              order: 40,
              title: () => 'ComfyUI 工作流',
              description: () => '在本机 ComfyUI 上跑的工作流画布；AI 和你改的是同一个文件',
            },
          ],
        }),
      )

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, CanvasBody)))
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, Title)))
    }

    exports.name = 'comfyui-canvas'
    exports.inject = ['slots', 'sidebarRightTabs', 'sidebarRight']
    exports.apply = apply

    return module.exports
  },
})
