/**
 * 画布服务：文件即真相（工作区里的 .comfy.json），UI 和工具都走这里，
 * 所以"用户点一下"和"AI 发一次 op"改的是同一份文档、同一套校验。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { normalizeDocument, toPrompt, applyOps, nodeView, describeWorkflow, revisionOf, metaOf, ensureUiDoc, emptyDoc, widgetsOf, writeWidget } from './workflow.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const BUILTIN_TEMPLATES = path.join(HERE, '..', 'templates')
const WORKFLOW_SUFFIX = /\.(?:comfy|comfyui|workflow)\.json$/i

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
}

export function isWorkflowPath(value) {
  return typeof value === 'string' && WORKFLOW_SUFFIX.test(value)
}

function inside(root, target) {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel))
}

function messageOf(error) {
  return error && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
}

export function createCanvasService(options) {
  const { ctx, config, comfy, log } = options
  const locks = new Map()
  const runs = new Map()
  const activePath = new Map()
  const clientId = 'dsh-comfyui-canvas-' + process.pid
  const runListeners = new Set()
  const changeListeners = new Set()

  /** 监听者出错不能影响写盘/轮询本身，所以吞掉异常只记日志。 */
  function emit(listeners, payload) {
    for (const listener of [...listeners]) {
      try {
        listener(payload)
      } catch (error) {
        if (log && log.warn) log.warn('事件监听者抛错：' + messageOf(error))
      }
    }
  }

  function onRun(listener) {
    if (typeof listener !== 'function') throw new Error('onRun 需要函数')
    runListeners.add(listener)
    return () => runListeners.delete(listener)
  }

  function onChange(listener) {
    if (typeof listener !== 'function') throw new Error('onChange 需要函数')
    changeListeners.add(listener)
    return () => changeListeners.delete(listener)
  }

  /** 轮询结束时的统一出口：先落 run.json，再通知监听者。 */
  async function finishRun(job) {
    await writeRunManifest(job)
    emit(runListeners, {
      id: job.id,
      promptId: job.promptId,
      sessionId: job.sessionId,
      path: job.path,
      status: job.status,
      error: job.error || '',
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.durationMs,
      files: (job.files || []).map((file) => file.file),
      images: (job.files || []).filter((file) => /^image\//.test(file.mime || '')).map((file) => file.file),
    })
  }

  function cfg() {
    return config() || {}
  }

  function workspaceRoot(sessionId) {
    try {
      const session = sessionId ? ctx.sessions.get(sessionId) : undefined
      const policy = session ? ctx.sandboxPolicy.resolve({ session }) : ctx.sandboxPolicy.resolve()
      const root = policy && typeof policy.workspaceRoot === 'string' ? policy.workspaceRoot : ''
      return root.length > 0 ? root : process.cwd()
    } catch (error) {
      return process.cwd()
    }
  }

  function isReadOnly(sessionId) {
    try {
      const session = sessionId ? ctx.sessions.get(sessionId) : undefined
      const policy = session ? ctx.sandboxPolicy.resolve({ session }) : ctx.sandboxPolicy.resolve()
      return policy && policy.mode === 'read-only'
    } catch (error) {
      return false
    }
  }

  function resolvePath(sessionId, rawPath, fallbackRelative) {
    const root = workspaceRoot(sessionId)
    const raw = typeof rawPath === 'string' && rawPath.trim().length > 0 ? rawPath.trim() : fallbackRelative
    if (typeof raw !== 'string' || raw.trim().length === 0) throw new Error('缺少工作流文件路径（.comfy.json）')
    const absolute = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root, raw)
    if (!inside(path.normalize(root), absolute)) throw new Error('路径不在工作区里：' + raw)
    return { absolute, root, relative: path.relative(root, absolute).replaceAll('\\', '/') }
  }

  function withLock(key, task) {
    const previous = locks.get(key) || Promise.resolve()
    const next = previous.then(task, task)
    locks.set(key, next.catch(() => undefined))
    return next
  }

  function remember(sessionId, relative) {
    if (typeof sessionId === 'string' && sessionId.length > 0) activePath.set(sessionId, relative)
  }

  function focusedPath(sessionId) {
    return sessionId ? activePath.get(sessionId) : undefined
  }

  async function readText(absolute) {
    try {
      return await fs.readFile(absolute, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return null
      throw error
    }
  }

  async function writeAtomic(absolute, text) {
    await fs.mkdir(path.dirname(absolute), { recursive: true })
    const temp = absolute + '.' + process.pid + '.tmp'
    await fs.writeFile(temp, text, 'utf8')
    await fs.rename(temp, absolute)
  }

  async function loadRaw(sessionId, rawPath, options = {}) {
    const target = resolvePath(sessionId, rawPath, options.fallback)
    const text = await readText(target.absolute)
    if (text === null) return { ...target, exists: false, text: null, revision: '', doc: emptyDoc(), warnings: [], kind: 'empty' }
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(target.relative + ' 不是合法 JSON：' + messageOf(error))
    }
    const defs = await safeDefs()
    const normalized = normalizeDocument(parsed, defs)
    return { ...target, exists: true, text, revision: revisionOf(text), doc: normalized.doc, warnings: normalized.warnings, kind: normalized.kind }
  }

  async function safeDefs() {
    try {
      return await comfy.objectInfo()
    } catch (error) {
      return null
    }
  }

  function defsFor(doc, allDefs) {
    if (!allDefs) return { defs: null, missing: [] }
    const defs = {}
    const missing = []
    for (const node of doc.nodes) {
      if (allDefs[node.type]) defs[node.type] = allDefs[node.type]
      else missing.push(node.type)
    }
    return { defs, missing: [...new Set(missing)] }
  }

  async function read(sessionId, rawPath, options = {}) {
    const loaded = await loadRaw(sessionId, rawPath, options)
    if (options.remember !== false) remember(sessionId, loaded.relative)
    const allDefs = await safeDefs()
    const { defs, missing } = defsFor(loaded.doc, allDefs)
    const view = nodeView(loaded.doc, defs)
    const prompt = loaded.exists ? toPrompt(loaded.doc, defs) : { errors: [], prompt: {} }
    return {
      ...loaded,
      path: loaded.absolute,
      relativePath: loaded.relative,
      view,
      missingTypes: missing,
      executeErrors: prompt.errors,
      defsReady: allDefs !== null,
      readOnly: isReadOnly(sessionId),
    }
  }

  async function save(sessionId, rawPath, doc, options = {}) {
    if (isReadOnly(sessionId)) throw new Error('当前会话是只读模式，不能写工作流')
    const target = resolvePath(sessionId, rawPath, options.fallback)
    ensureUiDoc(doc)
    const text = JSON.stringify(doc, null, 2) + '\n'
    await writeAtomic(target.absolute, text)
    remember(sessionId, target.relative)
    const saved = { revision: revisionOf(text), absolute: target.absolute, relative: target.relative }
    emit(changeListeners, { ...saved, sessionId, reason: options.reason || 'save' })
    return saved
  }

  /** 读 → 应用 ops → 写。revision 不匹配 = 文件被别人改过，拒绝而不是覆盖。 */
  async function apply(sessionId, rawPath, ops, options = {}) {
    if (!Array.isArray(ops) || ops.length === 0) throw new Error('ops 不能为空')
    const target = resolvePath(sessionId, rawPath, options.fallback)
    return withLock(target.absolute, async () => {
      const loaded = await loadRaw(sessionId, rawPath, options)
      if (options.expectRevision && loaded.revision && loaded.revision !== options.expectRevision) {
        throw new Error('工作流已被改动（revision ' + loaded.revision + ' ≠ ' + options.expectRevision + '），先读一次再改')
      }
      const allDefs = await safeDefs()
      const { defs } = defsFor(loaded.doc, allDefs)
      const result = applyOps(loaded.doc, ops, { defs: defs || {} })
      const saved = await save(sessionId, rawPath, loaded.doc, options)
      return { ...saved, result, doc: loaded.doc, warnings: result.warnings }
    })
  }

  async function create(sessionId, rawPath, templateName, options = {}) {
    const target = resolvePath(sessionId, rawPath)
    const existing = await readText(target.absolute)
    if (existing !== null) throw new Error('文件已存在：' + target.relative)
    let doc = emptyDoc()
    const notes = []
    if (templateName) {
      const template = await loadTemplate(templateName)
      const defs = await safeDefs()
      doc = normalizeDocument(template, defs).doc
      if (options.adapt !== false) notes.push(...adaptToMachine(doc, defs))
      const meta = metaOf(doc)
      if (!meta.title) meta.title = String(templateName)
    }
    const saved = await save(sessionId, rawPath, doc)
    return { ...saved, notes }
  }

  /**
   * 模板不绑定机器：模板里写的模型文件如果本机没有，就换成本机同目录下的候选。
   * 换过什么会写进 notes，不让"静默换模型"变成惊喜。
   */
  function adaptToMachine(doc, defs) {
    const notes = []
    if (!defs) return notes
    for (const node of doc.nodes) {
      const def = defs[node.type]
      if (!def) continue
      const widgets = widgetsOf(node, def)
      for (const widget of widgets) {
        if (widget.kind !== 'combo' || !Array.isArray(widget.options) || widget.options.length === 0) continue
        if (widget.options.includes(widget.value)) continue
        const replacement = bestOption(widget.options, widget.value)
        if (replacement === undefined || replacement === widget.value) continue
        writeWidget(node, def, widget.name, replacement)
        notes.push('#' + node.id + ' ' + widget.name + '：' + String(widget.value) + ' → ' + replacement)
      }
    }
    return notes
  }

  function bestOption(options, value) {
    const wanted = String(value ?? '')
    if (wanted.length === 0) return options[0]
    const lower = wanted.toLowerCase()
    const exact = options.find((option) => option === wanted)
    if (exact) return exact
    const caseFree = options.find((option) => option.toLowerCase() === lower)
    if (caseFree) return caseFree
    const base = lower.split(/[\\/]/).pop()
    const byName = options.find((option) => String(option).toLowerCase().split(/[\\/]/).pop() === base)
    if (byName) return byName
    const partial = options.find((option) => option.toLowerCase().includes(lower) || lower.includes(option.toLowerCase()))
    return partial !== undefined ? partial : options[0]
  }

  function missingCombos(doc, defs) {
    const missing = []
    if (!defs) return missing
    for (const node of doc.nodes) {
      const def = defs[node.type]
      if (!def) continue
      for (const widget of widgetsOf(node, def)) {
        if (widget.kind !== 'combo' || !Array.isArray(widget.options) || widget.options.length === 0) continue
        if (!widget.options.includes(widget.value)) missing.push('#' + node.id + ' ' + widget.name + '=' + String(widget.value))
      }
    }
    return missing
  }

  async function importWorkflow(sessionId, from, to) {
    const source = resolvePath(sessionId, from)
    const text = await readText(source.absolute)
    if (text === null) throw new Error('找不到要导入的文件：' + source.relative)
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      throw new Error(source.relative + ' 不是合法 JSON')
    }
    const defs = await safeDefs()
    const normalized = normalizeDocument(parsed, defs)
    const notes = []
    notes.push(normalized.kind === 'api' ? '按 API 格式导入，已自动排布' : '按 ComfyUI 工作流格式导入')
    if (normalized.warnings.length > 0) notes.push(...normalized.warnings.slice(0, 3))
    // 导入的是用户自己的图：不替它换模型，只把本机缺的指出来
    const missing = missingCombos(normalized.doc, defs)
    if (missing.length > 0) notes.push('本机缺 ' + missing.length + ' 个模型文件（' + missing.slice(0, 4).join('，') + '），导入后可在画布上改')
    const meta = metaOf(normalized.doc)
    if (!meta.title) meta.title = path.basename(source.relative).replace(/\.json$/i, '')
    const target = typeof to === 'string' && to.length > 0 ? to : path.posix.join(cfg().workflowDir || '.comfyui/workflows', path.basename(source.relative).replace(/\.json$/i, '') + '.comfy.json')
    const saved = await save(sessionId, target, normalized.doc)
    return { ...saved, notes }
  }

  async function saveTemplate(sessionId, rawPath, name, title) {
    const loaded = await loadRaw(sessionId, rawPath)
    if (!loaded.exists) throw new Error('工作流文件不存在：' + loaded.relative)
    const meta = metaOf(loaded.doc)
    meta.title = String(title || meta.title || name)
    const dir = path.resolve(workspaceRoot(sessionId), cfg().templateDir || '.comfyui/templates')
    await fs.mkdir(dir, { recursive: true })
    const file = path.join(dir, String(name).replace(/[\\/:*?"<>|]/g, '_') + '.json')
    await fs.writeFile(file, JSON.stringify(loaded.doc, null, 2) + '\n', 'utf8')
    return { file: path.relative(workspaceRoot(sessionId), file).replaceAll('\\', '/'), name }
  }

  /* ------------------------------------------------------------- templates ---- */

  async function templateDirs(sessionId) {
    const dirs = []
    const custom = cfg().templateDir ? path.resolve(workspaceRoot(sessionId), cfg().templateDir) : null
    if (custom) dirs.push({ dir: custom, source: 'workspace' })
    dirs.push({ dir: BUILTIN_TEMPLATES, source: 'builtin' })
    return dirs
  }

  async function listTemplates(sessionId) {
    const seen = new Map()
    for (const entry of await templateDirs(sessionId)) {
      let names = []
      try {
        names = await fs.readdir(entry.dir)
      } catch (error) {
        continue
      }
      for (const name of names) {
        if (!name.toLowerCase().endsWith('.json')) continue
        const key = name.replace(/\.json$/i, '')
        if (seen.has(key) && entry.source === 'builtin') continue
        let title = key
        try {
          const parsed = JSON.parse(await fs.readFile(path.join(entry.dir, name), 'utf8'))
          title = parsed?.extra?.dsh_comfy?.title || parsed?.extra?.dsh_comfy?.name || key
        } catch (error) {
          // 模板坏了就别宣称它有标题
        }
        seen.set(key, { name: key, title, source: entry.source, file: path.join(entry.dir, name) })
      }
    }
    return [...seen.values()]
  }

  async function loadTemplate(name) {
    const key = String(name || '').replace(/\.json$/i, '')
    for (const entry of await templateDirs()) {
      const file = path.join(entry.dir, key + '.json')
      try {
        return JSON.parse(await fs.readFile(file, 'utf8'))
      } catch (error) {
        continue
      }
    }
    throw new Error('没有叫 "' + name + '" 的模板。可用：' + (await listTemplates()).map((item) => item.name).join(', '))
  }

  /* ------------------------------------------------------------------ runs ---- */

  function assetEntries(entry) {
    const assets = []
    for (const [nodeId, output] of Object.entries(entry?.outputs || {})) {
      for (const value of Object.values(output || {})) {
        if (!Array.isArray(value)) continue
        for (const item of value) {
          if (item && typeof item === 'object' && typeof item.filename === 'string') {
            assets.push({ nodeId: Number(nodeId), filename: item.filename, subfolder: item.subfolder || '', type: item.type || 'output', animated: item.animated === true })
          }
        }
      }
    }
    return assets
  }

  function runOutputDir(sessionId, runId) {
    const base = cfg().outputDir || '.comfyui/runs'
    return path.resolve(workspaceRoot(sessionId), base, runId)
  }

  async function downloadAssets(sessionId, runId, assets) {
    const dir = runOutputDir(sessionId, runId)
    await fs.mkdir(dir, { recursive: true })
    const files = []
    for (const asset of assets) {
      try {
        const { buffer } = await comfy.fetchView(asset)
        const safeName = asset.filename.replace(/[\\/:*?"<>|]/g, '_')
        const absolute = path.join(dir, safeName)
        await fs.writeFile(absolute, buffer)
        files.push({
          ...asset,
          file: path.relative(workspaceRoot(sessionId), absolute).replaceAll('\\', '/'),
          mime: MIME[path.extname(safeName).toLowerCase()] || 'application/octet-stream',
          bytes: buffer.length,
        })
      } catch (error) {
        files.push({ ...asset, error: messageOf(error) })
      }
    }
    return files
  }

  async function pollRun(job) {
    const started = Date.now()
    const timeout = cfg().runTimeoutMs || 900000
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, job.status === 'queued' ? 700 : 1000))
      if (job.cancelled) {
        job.status = 'cancelled'
        job.finishedAt = Date.now()
        job.durationMs = job.finishedAt - job.startedAt
        await finishRun(job)
        return
      }
      let history = null
      try {
        history = await comfy.history(job.promptId)
      } catch (error) {
        job.lastError = messageOf(error)
      }
      const entry = history && history[job.promptId]
      if (entry) {
        const status = entry.status || {}
        if (status.status_str === 'error') {
          const failed = (status.messages || []).find((item) => Array.isArray(item) && item[0] === 'execution_error')
          const detail = failed ? failed[1] : null
          job.status = 'error'
          job.error = detail ? (detail.exception_message || detail.exception_type || 'ComfyUI 执行失败') : 'ComfyUI 执行失败'
          job.nodeErrors = detail ? { node: detail.node_id, type: detail.node_type } : undefined
          job.finishedAt = Date.now()
          job.durationMs = job.finishedAt - job.startedAt
          await writeRunManifest(job)
          return
        }
        const assets = assetEntries(entry)
        job.status = 'done'
        job.finishedAt = Date.now()
        job.durationMs = job.finishedAt - job.startedAt
        job.assets = assets
        job.files = await downloadAssets(job.sessionId, job.id, assets)
        job.images = job.files.filter((file) => /^image\//.test(file.mime || ''))
        job.outputs = entry.outputs || {}
        await finishRun(job)
        return
      }
      try {
        const queue = await comfy.queue()
        const pending = (queue?.queue_pending || []).map((item) => item[1])
        const running = (queue?.queue_running || []).map((item) => item[1])
        if (running.includes(job.promptId)) job.status = 'running'
        else if (pending.includes(job.promptId)) {
          job.status = 'queued'
          job.position = pending.indexOf(job.promptId) + 1
        }
      } catch (error) {
        // 队列读不到就继续等 history
      }
      if (Date.now() - started > timeout) {
        job.status = 'error'
        job.error = '等了 ' + Math.round(timeout / 1000) + ' 秒还没出结果（ComfyUI 可能卡在加载模型）'
        job.finishedAt = Date.now()
        job.durationMs = job.finishedAt - job.startedAt
        await finishRun(job)
        return
      }
    }
  }

  async function run(sessionId, rawPath, options = {}) {
    const loaded = await read(sessionId, rawPath, options)
    if (!loaded.exists) throw new Error('工作流文件不存在：' + loaded.relativePath)
    const allDefs = await safeDefs()
    const { defs } = defsFor(loaded.doc, allDefs)
    if (!allDefs) {
      const status = await comfy.status()
      throw new Error(status.online ? '读不到 ComfyUI 的节点表' : 'ComfyUI 没在运行：' + status.url)
    }
    const doc = options.overrides && options.overrides.length > 0 ? applyOverrides(loaded.doc, options.overrides, defs) : loaded.doc
    const prompt = toPrompt(doc, defs)
    if (prompt.errors.length > 0) throw new Error('工作流还不能执行：' + prompt.errors.join('；'))
    const accepted = await comfy.submit(prompt.prompt, clientId)
    const runId = randomUUID()
    const job = {
      id: runId,
      promptId: accepted.prompt_id,
      sessionId,
      path: loaded.relativePath,
      status: 'queued',
      startedAt: Date.now(),
      assets: [],
      files: [],
      images: [],
      warnings: prompt.warnings,
      error: '',
    }
    runs.set(runId, job)
    pollRun(job).catch((error) => {
      job.status = 'error'
      job.error = messageOf(error)
      job.finishedAt = Date.now()
      job.durationMs = job.finishedAt - job.startedAt
      finishRun(job).catch(() => {})
    })
    return job
  }

  function applyOverrides(doc, overrides, defs) {
    const clone = JSON.parse(JSON.stringify(doc))
    applyOps(clone, overrides, { defs: defs || {} })
    return clone
  }

  /**
   * 运行记录写在产物目录里（run.json），不写回工作流文件 ——
   * 工作流文件的 revision 只该随真正的编辑变化，否则 AI 的乐观锁会被跑图本身撞掉。
   */
  async function writeRunManifest(job) {
    try {
      const dir = runOutputDir(job.sessionId, job.id)
      await fs.mkdir(dir, { recursive: true })
      const manifest = {
        id: job.id,
        promptId: job.promptId,
        workflow: job.path,
        status: job.status,
        error: job.error || '',
        startedAt: new Date(job.startedAt).toISOString(),
        durationMs: job.durationMs,
        files: (job.files || []).map((file) => ({ file: path.basename(file.file || ''), mime: file.mime, bytes: file.bytes })),
      }
      await fs.writeFile(path.join(dir, 'run.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    } catch (error) {
      if (log && log.warn) log.warn('写运行记录失败：' + messageOf(error))
    }
  }

  async function runStatus(runId) {
    const job = runs.get(runId)
    if (!job) return null
    return {
      id: job.id,
      promptId: job.promptId,
      path: job.path,
      status: job.status,
      error: job.error,
      position: job.position,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.durationMs,
      images: job.images,
      files: job.files,
      assets: job.assets,
      warnings: job.warnings || [],
    }
  }

  async function cancel(runId) {
    const job = runs.get(runId)
    if (!job) throw new Error('没有这个运行记录')
    job.cancelled = true
    try {
      await comfy.interrupt(job.promptId)
    } catch (error) {
      // 已经跑完或 ComfyUI 拒绝了：状态由轮询决定
    }
    return runStatus(runId)
  }

  /** 只保留最近一小时的运行记录，避免内存里越攒越多。 */
  function sweepRuns() {
    const now = Date.now()
    for (const [id, job] of runs) {
      if (job.finishedAt && now - job.finishedAt > 3600000) runs.delete(id)
    }
  }
  const sweeper = setInterval(sweepRuns, 300000)
  if (typeof sweeper.unref === 'function') sweeper.unref()

  async function nodeTypes(query, limit = 40) {
    const all = await comfy.objectInfo()
    const text = String(query || '').trim().toLowerCase()
    const rows = []
    for (const [name, def] of Object.entries(all)) {
      const display = def.display_name || name
      const category = def.category || ''
      const haystack = (name + ' ' + display + ' ' + category).toLowerCase()
      if (text.length > 0 && !haystack.includes(text)) continue
      rows.push({ name, display, category, output: def.output || [], outputNode: !!def.output_node })
      if (rows.length >= limit * 4) break
    }
    rows.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name))
    return rows.slice(0, limit)
  }

  async function models(folder) {
    const folders = await comfy.modelFolders()
    if (!folder) return { folders }
    return { folder, files: await comfy.models(folder) }
  }

  function dispose() {
    clearInterval(sweeper)
    for (const job of runs.values()) job.cancelled = true
    runs.clear()
    locks.clear()
    activePath.clear()
  }

  return {
    workspaceRoot,
    isReadOnly,
    resolvePath,
    focusedPath,
    remember,
    read,
    save,
    apply,
    create,
    importWorkflow,
    saveTemplate,
    listTemplates,
    loadTemplate,
    run,
    runStatus,
    cancel,
    nodeTypes,
    models,
    describe: describeWorkflow,
    dispose,
    onRun,
    onChange,
    clientId,
    RUN_SUFFIX: WORKFLOW_SUFFIX,
    isWorkflowPath,
    metaOf,
    sha1: (value) => createHash('sha1').update(String(value)).digest('hex').slice(0, 12),
  }
}
