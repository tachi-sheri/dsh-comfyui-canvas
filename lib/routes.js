/**
 * 面板用的同源 HTTP 入口（POST + 自定义头 + 同源校验）。
 * 面板和 agent 工具调用的是同一个 service，所以两边看到的状态永远一致。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { createReadStream } from 'node:fs'

export const API_PATH = '/comfyui-canvas/api'
export const FILE_PATH = '/comfyui-canvas/file'
export const VIEW_PATH = '/comfyui-canvas/view'
export const API_HEADER = 'x-comfyui-canvas'

const MAX_BODY = 8 * 1024 * 1024

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体超过 ' + limit + ' 字节'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      return new URL(origin).host === req.headers.host
    } catch (error) {
      return false
    }
  }
  return true
}

function messageOf(error) {
  return error && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
}

function runPayload(job) {
  if (!job) return null
  return {
    id: job.id,
    promptId: job.promptId,
    path: job.path,
    status: job.status,
    error: job.error || '',
    position: job.position,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    durationMs: job.durationMs,
    images: (job.images || []).map((file) => ({
      file: file.file,
      url: FILE_PATH + '?path=' + encodeURIComponent(file.file),
      mime: file.mime,
      filename: file.filename,
      width: file.width,
      height: file.height,
    })),
    files: (job.files || []).map((file) => ({ file: file.file, mime: file.mime, filename: file.filename, error: file.error })),
    warnings: job.warnings || [],
  }
}

export function createRoutes(service, comfy, getOutputDir, getUiConfig) {
  /** 面板真正要用的那一小撮配置，别把整份 config（含目录、超时）漏给浏览器。 */
  function uiConfig() {
    let raw = {}
    try {
      raw = (getUiConfig && getUiConfig()) || {}
    } catch (error) {
      raw = {}
    }
    return {
      defaultZoom: Number(raw.defaultZoom),
      nodeWidth: Number(raw.nodeWidth),
      typeColors: raw.typeColors && typeof raw.typeColors === 'object' ? raw.typeColors : {},
    }
  }
  async function readState(sessionId, rawPath, options) {
    const state = await service.read(sessionId, rawPath, options)
    return {
      ok: true,
      path: state.relativePath,
      absolute: state.absolute,
      exists: state.exists,
      revision: state.revision,
      readOnly: state.readOnly,
      defsReady: state.defsReady,
      missingTypes: state.missingTypes,
      executeErrors: state.executeErrors,
      warnings: state.warnings,
      view: state.view,
    }
  }

  async function handleApi(req, res) {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'POST only' })
      return
    }
    if (req.headers[API_HEADER] !== '1') {
      sendJson(res, 403, { ok: false, error: '缺少 ' + API_HEADER + ' 头' })
      return
    }
    if (!sameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
      return
    }
    let text
    try {
      text = await readBody(req, MAX_BODY)
    } catch (error) {
      sendJson(res, 413, { ok: false, error: messageOf(error) })
      return
    }
    let body
    try {
      body = JSON.parse(text)
    } catch (error) {
      sendJson(res, 400, { ok: false, error: '请求体不是 JSON' })
      return
    }
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { ok: false, error: '请求体必须是对象' })
      return
    }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
    try {
      switch (body.action) {
        case 'open':
        case 'read': {
          const payload = await readState(sessionId, body.path)
          sendJson(res, 200, payload)
          return
        }
        case 'apply': {
          const applied = await service.apply(sessionId, body.path, body.ops, { expectRevision: body.revision })
          const payload = await readState(sessionId, body.path)
          sendJson(res, 200, { ...payload, revision: applied.revision, result: applied.result, warnings: [...(payload.warnings || []), ...(applied.warnings || [])] })
          return
        }
        case 'create': {
          const created = await service.create(sessionId, body.path, body.template)
          const payload = await readState(sessionId, created.relative)
          sendJson(res, 200, { ...payload, created: true })
          return
        }
        case 'run': {
          const job = await service.run(sessionId, body.path, { overrides: body.overrides })
          sendJson(res, 200, { ok: true, run: runPayload(job) })
          return
        }
        case 'run-status': {
          const job = await service.runStatus(body.runId)
          sendJson(res, 200, { ok: true, run: runPayload(job) })
          return
        }
        case 'cancel': {
          const job = body.runId ? await service.cancel(body.runId) : null
          sendJson(res, 200, { ok: true, run: runPayload(job) })
          return
        }
        case 'status': {
          const status = await comfy.status()
          sendJson(res, 200, { ok: true, comfy: status, ui: uiConfig() })
          return
        }
        case 'node-types': {
          const nodes = await service.nodeTypes(body.query, Number(body.limit) || 40)
          sendJson(res, 200, { ok: true, nodes })
          return
        }
        case 'templates': {
          const templates = await service.listTemplates(sessionId)
          sendJson(res, 200, { ok: true, templates })
          return
        }
        case 'models': {
          const models = await service.models(body.folder)
          sendJson(res, 200, { ok: true, ...models })
          return
        }
        default:
          sendJson(res, 400, { ok: false, error: '未知 action：' + body.action })
      }
    } catch (error) {
      sendJson(res, 200, { ok: false, error: messageOf(error) })
    }
  }

  async function handleFile(req, res) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'GET only' })
      return
    }
    if (!sameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
      return
    }
    let relative
    let sessionId
    try {
      const params = new URL(req.url, 'http://localhost').searchParams
      relative = params.get('path') || ''
      sessionId = params.get('session') || undefined
    } catch (error) {
      sendJson(res, 400, { ok: false, error: 'bad url' })
      return
    }
    const root = service.workspaceRoot(sessionId)
    const outputRoot = path.resolve(root, getOutputDir ? getOutputDir() : '.comfyui/runs')
    const absolute = path.resolve(root, relative)
    const inside = (parent, child) => {
      const rel = path.relative(parent, child)
      return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
    }
    if (!inside(outputRoot, absolute)) {
      sendJson(res, 403, { ok: false, error: '只能读运行产物目录里的文件' })
      return
    }
    try {
      const info = await fs.stat(absolute)
      if (!info.isFile()) throw new Error('not a file')
      const ext = path.extname(absolute).toLowerCase()
      const types = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.mp4': 'video/mp4',
        '.webm': 'video/webm',
        '.mp3': 'audio/mpeg',
        '.wav': 'audio/wav',
        '.flac': 'audio/flac',
      }
      res.writeHead(200, {
        'content-type': types[ext] || 'application/octet-stream',
        'content-length': info.size,
        'cache-control': 'private, max-age=600',
        'x-content-type-options': 'nosniff',
      })
      const stream = createReadStream(absolute)
      stream.on('error', () => res.destroy())
      res.on('close', () => stream.destroy())
      stream.pipe(res)
    } catch (error) {
      sendJson(res, 404, { ok: false, error: '找不到这个文件' })
    }
  }

  async function handleView(req, res) {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: 'GET only' })
      return
    }
    if (!sameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: '跨站请求被拒绝' })
      return
    }
    const params = new URL(req.url, 'http://localhost').searchParams
    const type = params.get('type') || 'output'
    if (!['output', 'temp', 'input'].includes(type)) {
      sendJson(res, 400, { ok: false, error: 'bad type' })
      return
    }
    const entry = { filename: params.get('filename') || '', subfolder: params.get('subfolder') || '', type }
    if (entry.filename.length === 0 || entry.filename.includes('..') || entry.subfolder.includes('..')) {
      sendJson(res, 400, { ok: false, error: 'bad filename' })
      return
    }
    try {
      const { buffer, mime } = await comfy.fetchView(entry)
      res.writeHead(200, { 'content-type': mime, 'content-length': buffer.length, 'cache-control': 'private, max-age=120', 'x-content-type-options': 'nosniff' })
      res.end(buffer)
    } catch (error) {
      sendJson(res, 404, { ok: false, error: messageOf(error) })
    }
  }

  return { handleApi, handleFile, handleView }
}
