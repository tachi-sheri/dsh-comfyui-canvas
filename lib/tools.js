/**
 * agent 工具。每个工具都调 canvas-service 的同一个方法 —— 面板上的按钮走的是同一条路。
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { defineTool } from './tool-def.js'
import { describeWorkflow, listRefs } from './workflow.js'

function sessionIdOf(exec) {
  try {
    const id = exec && exec.agent ? exec.agent.id : undefined
    return typeof id === 'string' && id.length > 0 ? id : undefined
  } catch (error) {
    return undefined
  }
}

function messageOf(error) {
  return error && typeof error === 'object' && typeof error.message === 'string' ? error.message : String(error)
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '?'
  if (bytes > 1073741824) return (bytes / 1073741824).toFixed(1) + ' GB'
  if (bytes > 1048576) return Math.round(bytes / 1048576) + ' MB'
  return Math.round(bytes / 1024) + ' KB'
}

/**
 * 图片引用必须完全由附件存储返回：attachmentId/mediaType/bytes/width/height 缺一不可。
 * 手拼或残缺的引用（比如用源文件字节数、不给宽高）会在下一次请求读附件时被
 * readImageFile 的元数据比对判成 ATTACHMENT_CORRUPT，再被 LLM 适配器兜底翻译成
 * "DeepSeek Messages transport failed"，整个会话从此每轮必失败。
 */
function isCanonicalImageRef(value) {
  if (!value || typeof value !== 'object') return false
  return typeof value.attachmentId === 'string' && value.attachmentId.length > 0
    && typeof value.mediaType === 'string' && value.mediaType.length > 0
    && Number.isFinite(value.bytes)
    && Number.isFinite(value.width) && Number.isFinite(value.height)
}

export function createTools(options) {
  const { service, comfy, config, attachmentsOf } = options

  function requirePath(sessionId, requested) {
    const path = typeof requested === 'string' && requested.trim().length > 0 ? requested.trim() : service.focusedPath(sessionId)
    if (!path) throw new Error('没指定工作流文件，当前会话也还没打开画布。传 path（例如 runs/qwen.comfy.json），或先在右侧栏打开一个 .comfy.json。')
    if (!service.isWorkflowPath(path)) throw new Error('工作流文件要用 .comfy.json 结尾（面板靠这个后缀认出画布）：' + path)
    return path
  }

  const statusTool = defineTool({
    name: 'comfy_status',
    description:
      '看本机 ComfyUI 和当前画布的状态：服务在不在、队列几个任务、显存占用、当前工作流能不能执行、缺哪些节点类型。' +
      '改图或跑图之前先调它，能立刻区分"ComfyUI 没启动"和"工作流本身有问题"。',
    parameters: {
      path: { type: 'string', description: '工作流文件（工作区相对路径）；不传 = 当前画布。' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const status = await comfy.status()
      const lines = []
      lines.push(status.online ? 'ComfyUI 在线：' + status.url + (status.version ? '（' + status.version + '）' : '') : 'ComfyUI 离线：' + (status.error || status.url))
      if (status.online) {
        lines.push('队列：运行中 ' + status.queue.running + ' / 排队 ' + status.queue.pending)
        if (status.vram) lines.push('显存：空闲 ' + formatBytes(status.vram.free) + ' / 共 ' + formatBytes(status.vram.total) + '（' + status.vram.name + '）')
      }
      const requested = typeof args.path === 'string' && args.path.trim().length > 0 ? args.path : service.focusedPath(sessionId)
      if (requested) {
        try {
          const state = await service.read(sessionId, requested, { remember: false })
          lines.push('')
          lines.push('当前工作流：' + state.relativePath + '（revision ' + (state.revision || '未创建') + '，' + state.view.nodes.length + ' 节点 / ' + state.view.links.length + ' 连线）')
          if (state.missingTypes.length > 0) lines.push('⚠ 缺节点类型：' + state.missingTypes.join(', ') + '（ComfyUI 里没装这些节点）')
          if (state.executeErrors.length > 0) lines.push('⚠ 还不能执行：' + state.executeErrors.join('；'))
          else if (state.exists) lines.push('✓ 可以执行')
          if (state.readOnly) lines.push('（当前会话只读，AI 不能改文件）')
        } catch (error) {
          lines.push('')
          lines.push('读工作流失败：' + messageOf(error))
        }
      } else {
        const templates = await service.listTemplates(sessionId)
        lines.push('')
        lines.push('当前会话没有打开工作流。可用模板：' + (templates.length ? templates.map((item) => item.name).join(', ') : '（无）'))
      }
      return lines.join('\n')
    },
  })

  const nodesTool = defineTool({
    name: 'comfy_nodes',
    description:
      '查本机 ComfyUI 真实的节点表（来自 /object_info，包含你自己装的自定义节点）。' +
      'action=search 按关键词找节点；action=info 看某个节点的输入/输出/控件默认值 —— 拼工作流前先查，别凭记忆写节点名和参数。',
    parameters: {
      action: { type: 'string', enum: ['search', 'info'], required: true, description: 'search 找节点；info 看一个节点的完整定义' },
      query: { type: 'string', description: 'search：关键词（中英文、类别都行，如 "save image"、"qwen"、"latent"）' },
      type: { type: 'string', description: 'info：节点类型名（如 "KSampler"）' },
      limit: { type: 'number', description: 'search 最多返回几条，默认 20' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) {
      if (args.action === 'info') {
        if (!args.type) throw new Error('info 需要 type')
        const info = await comfy.nodeInfo([args.type])
        const def = info[args.type]
        if (!def) throw new Error('本机 ComfyUI 没有节点类型 "' + args.type + '"')
        const lines = ['## ' + args.type + '（' + (def.display_name || args.type) + '，' + (def.category || '') + '）']
        if (def.description) lines.push(def.description)
        for (const group of ['required', 'optional']) {
          const spec = def.input && def.input[group]
          if (!spec) continue
          for (const [name, entry] of Object.entries(spec)) {
            const rawType = Array.isArray(entry) ? entry[0] : entry
            const opts = Array.isArray(entry) && entry[1] ? entry[1] : {}
            const kind = Array.isArray(rawType) ? 'COMBO' : String(rawType)
            const bits = []
            if (opts.default !== undefined) bits.push('默认 ' + JSON.stringify(opts.default))
            if (opts.min !== undefined) bits.push('最小 ' + opts.min)
            if (opts.max !== undefined) bits.push('最大 ' + opts.max)
            if (Array.isArray(rawType)) bits.push('可选 ' + rawType.length + ' 项' + (rawType.length <= 12 ? '：' + rawType.join(' | ') : ''))
            if (opts.forceInput === true) bits.push('只能连线')
            lines.push('- ' + (group === 'required' ? '*' : '') + name + ': ' + kind + (bits.length ? '（' + bits.join('，') + '）' : ''))
          }
        }
        lines.push('输出：' + (def.output || []).map((type, index) => (def.output_name && def.output_name[index] ? def.output_name[index] + ':' : '') + type).join(', '))
        return lines.join('\n')
      }
      const rows = await service.nodeTypes(args.query || '', Number(args.limit) || 20)
      if (rows.length === 0) return '没找到匹配的节点。换个关键词，或先 comfy_status 确认 ComfyUI 在线。'
      return rows.map((row) => row.name + '  —— ' + row.display + '（' + row.category + '）→ ' + (row.output || []).join('/')).join('\n')
    },
  })

  const readTool = defineTool({
    name: 'comfy_workflow_read',
    description:
      '读工作区里的 ComfyUI 工作流（ComfyUI 自己的 UI 工作流 JSON）。返回 revision、每个节点的类型/别名/控件值/连线和一份紧凑摘要。' +
      '改之前先读；写 op 时用 #id 或别名指代节点。不传 path = 用户当前在画布上打开的那个。',
    parameters: {
      path: { type: 'string', description: '工作区相对路径或绝对路径（.comfy.json）。不传 = 当前画布。' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string', required: true },
          revision: { type: 'string', required: true },
          summary: { type: 'string', required: true },
          nodes: { type: 'array', items: { type: 'object' } },
          links: { type: 'array', items: { type: 'object' } },
          errors: { type: 'array', items: { type: 'string' } },
          missingTypes: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const target = requirePath(sessionId, args.path)
      const state = await service.read(sessionId, target)
      const all = await comfy.objectInfo().catch(() => null)
      const defs = {}
      if (all) for (const type of new Set(state.doc.nodes.map((node) => node.type))) if (all[type]) defs[type] = all[type]
      const summary = state.exists
        ? describeWorkflow(state.doc, defs)
        : '（文件还不存在：' + state.relativePath + ' —— 用 comfy_workflow_apply 的 addNode 从空开始，或 comfy_templates create 复制一个模板）'
      const lines = ['路径：' + state.relativePath + '（revision ' + (state.revision || '未创建') + '）']
      if (state.readOnly) lines.push('（当前会话只读）')
      if (state.missingTypes.length > 0) lines.push('⚠ 缺节点类型：' + state.missingTypes.join(', '))
      if (state.executeErrors.length > 0) lines.push('⚠ 执行前还要修：' + state.executeErrors.join('；'))
      return {
        path: state.relativePath,
        revision: state.revision,
        summary: lines.join('\n') + '\n\n' + summary,
        nodes: state.view.nodes,
        links: state.view.links,
        errors: state.executeErrors,
        missingTypes: state.missingTypes,
      }
    },
  })

  const applyTool = defineTool({
    name: 'comfy_workflow_apply',
    description:
      '在一个 ComfyUI 工作流上做结构化修改（和面板上的拖动/连线/改值走同一套 op）。op 形式：\n' +
      '{op:"addNode", type:"KSampler", as:"sampler", x?, y?, title?, widgets:{steps:8, seed:1}}\n' +
      '{op:"connect", from:"#3"|"alias", fromSlot?, to:"sampler", input:"model"}\n' +
      '{op:"disconnect", to:"sampler", input:"model"} 或 {op:"disconnect", id:<连线id>}\n' +
      '{op:"setWidget", id:"sampler", name:"steps", value:12}\n' +
      '{op:"setTitle", id, title} / {op:"setMode", id, mode:0|2|4}（0 正常 / 2 静音 / 4 旁路；旁路会自动把上游按类型直通下去）\n' +
      '{op:"move", ids:[...], dx?, dy?, x?, y?} / {op:"remove", ids:[...]} / {op:"duplicate", id, dx?, dy?} / {op:"layout"} / {op:"highlight", ids:[...]}\n' +
      '节点用 #id 或创建时给的 as 别名指代。第一次改一个陌生工作流，先 comfy_workflow_read。',
    parameters: {
      path: { type: 'string', description: '工作区相对路径；不传 = 当前画布' },
      revision: { type: 'string', description: '上次读到的 revision（乐观锁）：文件在这期间被改过就拒绝，先重读' },
      ops: { type: 'array', items: { type: 'object' }, required: true, description: '要做的修改，按顺序执行' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string', required: true },
          revision: { type: 'string', required: true },
          created: { type: 'array', items: { type: 'number' } },
          changed: { type: 'array', items: { type: 'number' } },
          removed: { type: 'array', items: { type: 'number' } },
          summary: { type: 'string', required: true },
          warnings: { type: 'array', items: { type: 'string' } },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.summary }],
    },
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const target = requirePath(sessionId, args.path)
      const applied = await service.apply(sessionId, target, args.ops, { expectRevision: args.revision })
      const all = await comfy.objectInfo().catch(() => null)
      const state = await service.read(sessionId, target, { remember: false })
      const defs = {}
      if (all) for (const type of new Set(state.doc.nodes.map((node) => node.type))) if (all[type]) defs[type] = all[type]
      const lines = []
      lines.push('已改 ' + state.relativePath + '（revision ' + applied.revision + '）')
      if (applied.result.created.length) lines.push('新建节点：' + applied.result.created.map((id) => '#' + id).join(' '))
      if (applied.result.changed.length) lines.push('改动节点：' + applied.result.changed.map((id) => '#' + id).join(' '))
      if (applied.result.removed.length) lines.push('删除节点：' + applied.result.removed.map((id) => '#' + id).join(' '))
      if (applied.warnings.length) lines.push('注意：' + applied.warnings.join('；'))
      if (state.executeErrors.length > 0) lines.push('⚠ 还不能执行：' + state.executeErrors.join('；'))
      else lines.push('✓ 可以执行（用 comfy_run）')
      lines.push('')
      lines.push(describeWorkflow(state.doc, defs))
      return {
        path: state.relativePath,
        revision: applied.revision,
        created: applied.result.created,
        changed: applied.result.changed,
        removed: applied.result.removed,
        warnings: applied.warnings,
        summary: lines.join('\n'),
      }
    },
  })

  const runTool = defineTool({
    name: 'comfy_run',
    description:
      '把工作流提交给本机 ComfyUI 并等结果。默认等它跑完（最多约 15 分钟），返回状态、耗时和产出的图片/视频文件（已存进工作区）。' +
      'overrides 可以在不改文件的前提下临时改控件值（同 setWidget 的 op），适合"同一个工作流换提示词/换种子再跑一张"。' +
      'ComfyUI 没启动会明确报错；跑失败会把 ComfyUI 的 node_errors 原样带回来。',
    parameters: {
      path: { type: 'string', description: '工作区相对路径；不传 = 当前画布' },
      overrides: { type: 'array', items: { type: 'object' }, description: '临时覆盖，不写回文件：例如 [{op:"setWidget", id:"prompt", name:"prompt", value:"a cat"}]' },
      wait: { type: 'boolean', description: '是否等结果，默认 true；false 则立刻返回 runId，用 comfy_status 或面板看进度' },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          path: { type: 'string', required: true },
          status: { type: 'string', required: true },
          runId: { type: 'string', required: true },
          error: { type: 'string' },
          durationMs: { type: 'number' },
          images: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                file: { type: 'string', required: true },
                attachmentId: { type: 'string' },
                mediaType: { type: 'string' },
                bytes: { type: 'number' },
                width: { type: 'number' },
                height: { type: 'number' },
                name: { type: 'string' },
              },
            },
          },
          files: { type: 'array', items: { type: 'string' } },
          text: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [
        { type: 'text', text: value.text },
        ...(value.images || []).filter(isCanonicalImageRef).map((image) => ({
          type: 'image',
          attachment: {
            attachmentId: image.attachmentId,
            mediaType: image.mediaType,
            bytes: image.bytes,
            width: image.width,
            height: image.height,
            ...(typeof image.name === 'string' && image.name ? { name: image.name } : {}),
          },
        })),
      ],
    },
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const target = requirePath(sessionId, args.path)
      const job = await service.run(sessionId, target, { overrides: args.overrides })
      if (args.wait === false) {
        return {
          path: job.path,
          status: job.status,
          runId: job.id,
          text: '已提交到 ComfyUI（runId ' + job.id + '，prompt_id ' + job.promptId + '）。进度在右侧画布面板看。',
          images: [],
          files: [],
        }
      }
      const timeout = (config() && config().runTimeoutMs) || 900000
      const started = Date.now()
      let latest = job
      while (latest && (latest.status === 'queued' || latest.status === 'running')) {
        if (Date.now() - started > timeout + 5000) break
        await new Promise((resolve) => setTimeout(resolve, 800))
        latest = (await service.runStatus(job.id)) || latest
      }
      const images = []
      const files = []
      for (const file of latest.files || []) {
        const relative = file.file
        if (!relative) continue
        files.push(relative)
        if (!/^image\//.test(file.mime || '')) continue
        const image = { file: relative, mediaType: file.mime, name: path.basename(relative), bytes: file.bytes }
        try {
          const attachments = attachmentsOf ? attachmentsOf() : undefined
          if (attachments && typeof attachments.saveImage === 'function') {
            const absolute = path.resolve(service.workspaceRoot(sessionId), relative)
            const data = await fs.readFile(absolute)
            const ref = await attachments.saveImage({ data: new Uint8Array(data), mediaType: file.mime || 'image/png', name: path.basename(relative) })
            if (isCanonicalImageRef(ref)) {
              // bytes/width/height 是归一化之后的真实值，不能沿用源文件字段
              image.attachmentId = ref.attachmentId
              image.mediaType = ref.mediaType
              image.bytes = ref.bytes
              image.width = ref.width
              image.height = ref.height
              if (typeof ref.name === 'string' && ref.name) image.name = ref.name
            }
          }
        } catch (error) {
          // 附件服务不可用不影响落盘结果
        }
        images.push(image)
      }
      const seconds = latest.durationMs ? Math.round(latest.durationMs / 100) / 10 : null
      const lines = []
      if (latest.status === 'done') {
        lines.push('跑完了' + (seconds !== null ? '（' + seconds + ' 秒）' : '') + '：')
        for (const file of files) lines.push('- ' + file)
      } else if (latest.status === 'error') {
        lines.push('执行失败：' + (latest.error || '未知错误'))
      } else {
        lines.push('还在跑（状态 ' + latest.status + '），稍后用 comfy_status 或看面板。')
      }
      if (latest.warnings && latest.warnings.length > 0) lines.push('注意：' + latest.warnings.join('；'))
      return {
        path: latest.path,
        status: latest.status,
        runId: latest.id,
        error: latest.error || undefined,
        durationMs: latest.durationMs,
        images,
        files,
        text: lines.join('\n'),
      }
    },
  })

  const templatesTool = defineTool({
    name: 'comfy_templates',
    description:
      '工作流模板库（可扩展的设备无关起点）：action=list 列出模板；action=create 从模板新建一个工作流文件；' +
      'action=import 把任意 ComfyUI 工作流 JSON（UI 格式或 API 格式都行）导入成画布文件；action=save 把当前画布存成模板，下次可复用。' +
      '模板里的模型文件名在创建时会自动换成本机实际存在的模型，所以模板不绑定某一台机器。',
    parameters: {
      action: { type: 'string', enum: ['list', 'create', 'import', 'save'], required: true },
      template: { type: 'string', description: 'create/save：模板名' },
      path: { type: 'string', description: 'create/import/save：目标或源文件路径' },
      from: { type: 'string', description: 'import：已有的 ComfyUI 工作流 JSON 路径' },
      title: { type: 'string', description: 'save：模板标题' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      if (args.action === 'list') {
        const rows = await service.listTemplates(sessionId)
        if (rows.length === 0) return '没有模板。用 comfy_workflow_apply 从空画布开始搭，或 action=save 把当前工作流存成模板。'
        return rows.map((row) => row.name + '  —— ' + row.title + '（' + row.source + '）').join('\n')
      }
      if (args.action === 'create') {
        const name = String(args.template || '').trim()
        if (!name) throw new Error('create 需要 template；先 action=list 看有哪些')
        const target = typeof args.path === 'string' && args.path.trim().length > 0 ? args.path : path.posix.join(config().workflowDir || '.comfyui/workflows', name + '.comfy.json')
        const created = await service.create(sessionId, target, name, { adapt: true })
        return '已从模板 ' + name + ' 创建工作流：' + created.relative + '（revision ' + created.revision + '）。' + (created.notes && created.notes.length ? '\n适配说明：' + created.notes.join('；') : '')
      }
      if (args.action === 'import') {
        const from = String(args.from || args.path || '').trim()
        if (!from) throw new Error('import 需要 from（源工作流 JSON 路径）')
        const target = typeof args.path === 'string' && args.path !== from ? args.path : path.posix.join(config().workflowDir || '.comfyui/workflows', path.basename(from).replace(/\.json$/i, '') + '.comfy.json')
        const imported = await service.importWorkflow(sessionId, from, target)
        return '已导入：' + imported.relative + '（' + imported.relative + '，revision ' + imported.revision + '，' + imported.notes.join('；') + '）'
      }
      if (args.action === 'save') {
        const target = requirePath(sessionId, args.path)
        const name = String(args.template || path.basename(target).replace(/\.json$/i, '')).trim()
        const saved = await service.saveTemplate(sessionId, target, name, args.title)
        return '已存成模板 ' + name + '：' + saved.file
      }
      throw new Error('未知 action')
    },
  })

  const modelsTool = defineTool({
    name: 'comfy_models',
    description:
      '列本机 ComfyUI 能用的模型文件（按文件夹分，包含你通过 extra_model_paths 挂的外置目录）。' +
      '拼工作流要写 unet_name / clip_name / vae_name / lora_name 时，先从这儿抄真实文件名，别猜。',
    parameters: {
      folder: { type: 'string', description: '文件夹名（diffusion_models / checkpoints / text_encoders / vae / loras …）；不传 = 列出所有文件夹' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) {
      const data = await service.models(args.folder)
      if (!args.folder) {
        const interesting = (data.folders || []).filter((folder) => !['custom_nodes', 'datasets', 'configs'].includes(folder))
        return '模型文件夹：' + interesting.join(', ') + '\n（用 comfy_models 带 folder 看具体文件）'
      }
      return (data.files || []).join('\n') || '（这个文件夹是空的）'
    },
  })

  return [statusTool, nodesTool, readTool, applyTool, runTool, templatesTool, modelsTool]
}
