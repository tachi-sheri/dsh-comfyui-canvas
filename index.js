/**
 * dsh-comfyui-canvas —— 把本机 ComfyUI 的工作流搬到 DSH 里：右侧栏画布 + agent 工具。
 *
 * 设计上的三条线：
 *   1. 工作流文件就是真相（ComfyUI 自己的 UI 工作流 JSON），面板和 agent 改的是同一个文件，
 *      所以没有"两套状态"，同一个工作流在 ComfyUI 网页里也能直接打开。
 *   2. 不绑定任何一条固定管线：节点表从本机 /object_info 实时取，工作流可以是任意图；
 *      模板只是可替换的起点，创建时会按本机实际模型自动适配。
 *   3. 只连 127.0.0.1 的 ComfyUI，不经过任何外部服务，不需要 API Key。
 */
import { createComfyClient } from './lib/comfy.js'
import { createCanvasService } from './lib/canvas-service.js'
import { createRoutes, API_PATH, FILE_PATH, VIEW_PATH } from './lib/routes.js'
import { createTools } from './lib/tools.js'

const DEFAULTS = {
  comfyUrl: 'http://127.0.0.1:8188',
  requestTimeoutMs: 20000,
  runTimeoutMs: 900000,
  workflowDir: '.comfyui/workflows',
  outputDir: '.comfyui/runs',
  templateDir: '.comfyui/templates',
}

export const inject = ['tools', 'webServer', 'sessions', 'sandboxPolicy']

function makeLog(ctx) {
  let logger = null
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger('comfyui-canvas') : null
  } catch (error) {
    logger = null
  }
  const write = (level, text) => {
    try {
      if (logger && typeof logger[level] === 'function') logger[level](text)
      else console.error('[comfyui-canvas] ' + text)
    } catch (error) {
      // 日志失败不影响功能
    }
  }
  return { info: (text) => write('info', text), warn: (text) => write('warn', text), error: (text) => write('error', text) }
}

export function apply(ctx, rawConfig) {
  const config = { ...DEFAULTS, ...(rawConfig && typeof rawConfig === 'object' ? rawConfig : {}) }
  if (typeof config.comfyUrl !== 'string' || !/^https?:\/\//.test(config.comfyUrl)) {
    config.comfyUrl = DEFAULTS.comfyUrl
  }
  config.comfyUrl = config.comfyUrl.replace(/\/+$/, '')
  const log = makeLog(ctx)

  const comfy = createComfyClient(() => config)
  const service = createCanvasService({ ctx, config: () => config, comfy, log })
  const routes = createRoutes(service, comfy, () => config.outputDir || DEFAULTS.outputDir)
  const tools = createTools({
    service,
    comfy,
    config: () => config,
    attachmentsOf: () => {
      try {
        return typeof ctx.get === 'function' ? ctx.get('attachments') : undefined
      } catch (error) {
        return undefined
      }
    },
  })

  ctx.effect(() => () => service.dispose())

  for (const [path, handler] of [
    [API_PATH, routes.handleApi],
    [FILE_PATH, routes.handleFile],
    [VIEW_PATH, routes.handleView],
  ]) {
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path, handler }), 'comfyui-canvas: ' + path)
  }

  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), 'comfyui-canvas: ' + tool.name)
  }

  log.info('已就绪：ComfyUI=' + config.comfyUrl + '，工具 ' + tools.map((tool) => tool.name).join('/'))
}
