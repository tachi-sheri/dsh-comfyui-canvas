/**
 * 本机 ComfyUI 的 HTTP 客户端。只连 127.0.0.1，不经过任何外部服务。
 */

const DEFAULT_TIMEOUT = 20000

export class ComfyError extends Error {
  constructor(message, details) {
    super(message)
    this.name = 'ComfyError'
    this.details = details
  }
}

function joinUrl(base, path) {
  return String(base || '').replace(/\/+$/, '') + path
}

async function request(config, path, options = {}) {
  const url = joinUrl(config.comfyUrl, path)
  const timeout = options.timeoutMs || config.requestTimeoutMs || DEFAULT_TIMEOUT
  let response
  try {
    response = await fetch(url, {
      method: options.method || 'GET',
      headers: options.headers,
      body: options.body,
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    })
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw new ComfyError('连接 ComfyUI 超时（' + url + '）', { url, cause: String(error) })
    }
    throw new ComfyError('连不上 ComfyUI（' + url + '）。请先启动 ComfyUI：ComfyUI 目录下跑 main.py --listen 127.0.0.1 --port 8188。', { url, cause: String(error) })
  }
  const text = options.raw ? null : await response.text()
  if (!response.ok) {
    let detail = text || ''
    try {
      const parsed = JSON.parse(text)
      detail = formatComfyError(parsed) || detail
    } catch (error) {
      // 保留原始文本
    }
    throw new ComfyError('ComfyUI 返回 ' + response.status + '：' + String(detail).slice(0, 800), { status: response.status, body: text })
  }
  if (options.raw) return response
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new ComfyError('ComfyUI 返回了非 JSON 内容：' + text.slice(0, 200))
  }
}

/** /prompt 的 400 里，node_errors 才是能照做的那部分。 */
export function formatComfyError(payload) {
  if (!payload || typeof payload !== 'object') return ''
  const parts = []
  if (payload.error) {
    parts.push(typeof payload.error === 'string' ? payload.error : payload.error.message || payload.error.type || JSON.stringify(payload.error))
  }
  for (const [nodeId, info] of Object.entries(payload.node_errors || {})) {
    const list = Array.isArray(info.errors) ? info.errors : []
    for (const item of list) {
      parts.push('#' + nodeId + ' ' + info.class_type + '：' + (item.message || item.type || '') + (item.details ? '（' + item.details + '）' : ''))
    }
  }
  return parts.filter((part) => part.length > 0).join('；')
}

export function createComfyClient(getConfig) {
  const config = () => getConfig() || {}
  let infoCache = { at: 0, data: null, inflight: null }

  function base() {
    const cfg = config()
    return { comfyUrl: cfg.comfyUrl || 'http://127.0.0.1:8188', requestTimeoutMs: cfg.requestTimeoutMs || DEFAULT_TIMEOUT, runTimeoutMs: cfg.runTimeoutMs || 900000 }
  }

  return {
    base,

    async systemStats() {
      return request(base(), '/system_stats')
    },

    async queue() {
      return request(base(), '/queue')
    },

    async status() {
      const cfg = base()
      const out = { url: cfg.comfyUrl, online: false, version: '', vram: null, ram: null, queue: { running: 0, pending: 0 }, error: '' }
      try {
        const stats = await request(cfg, '/system_stats')
        out.online = true
        out.version = stats?.system?.comfyui_version || ''
        const device = (stats?.devices || [])[0]
        if (device) out.vram = { total: device.vram_total, free: device.vram_free, name: device.name }
        if (stats?.system) out.ram = { total: stats.system.ram_total, free: stats.system.ram_free }
      } catch (error) {
        out.error = error.message
        return out
      }
      try {
        const queue = await request(cfg, '/queue')
        out.queue.running = Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0
        out.queue.pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0
        out.queue.runningIds = (queue?.queue_running || []).map((item) => item[1])
      } catch (error) {
        // 队列读不到不影响"在线"
      }
      return out
    },

    async objectInfo(options = {}) {
      const cfg = base()
      const ttl = options.ttlMs === undefined ? 300000 : options.ttlMs
      if (!options.fresh && infoCache.data && Date.now() - infoCache.at < ttl) return infoCache.data
      if (infoCache.inflight) return infoCache.inflight
      infoCache.inflight = request(cfg, '/object_info', { timeoutMs: 60000 })
        .then((data) => {
          infoCache = { at: Date.now(), data, inflight: null }
          return data
        })
        .catch((error) => {
          infoCache.inflight = null
          throw error
        })
      return infoCache.inflight
    },

    /** 节点表可能要 10 MB；只取需要的那几个类型。 */
    async nodeInfo(types) {
      const wanted = new Set(types.filter((type) => typeof type === 'string' && type.length > 0))
      const out = {}
      if (wanted.size === 0) return out
      const all = await this.objectInfo()
      for (const type of wanted) if (all[type]) out[type] = all[type]
      return out
    },

    async modelFolders() {
      return request(base(), '/models')
    },

    async models(folder) {
      return request(base(), '/models/' + encodeURIComponent(folder))
    },

    async submit(prompt, clientId) {
      return request(base(), '/prompt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ prompt, client_id: clientId }),
      })
    },

    async history(promptId) {
      return request(base(), '/history/' + encodeURIComponent(promptId))
    },

    async interrupt(promptId) {
      return request(base(), '/interrupt', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(promptId ? { prompt_id: promptId } : {}),
      })
    },

    async free() {
      return request(base(), '/free', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ unload_models: true, free_memory: true }) })
    },

    viewUrl(entry) {
      const query = new URLSearchParams({ filename: entry.filename, subfolder: entry.subfolder || '', type: entry.type || 'output' })
      return joinUrl(base().comfyUrl, '/view?' + query.toString())
    },

    async fetchView(entry) {
      const response = await request(base(), '/view?' + new URLSearchParams({ filename: entry.filename, subfolder: entry.subfolder || '', type: entry.type || 'output' }).toString(), { raw: true, timeoutMs: 120000 })
      const buffer = Buffer.from(await response.arrayBuffer())
      return { buffer, mime: response.headers.get('content-type') || 'application/octet-stream' }
    },
  }
}
