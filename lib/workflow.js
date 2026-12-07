/**
 * ComfyUI 工作流文档模型（纯函数，不碰网络和磁盘）。
 *
 * 磁盘格式就是 ComfyUI 自己的 UI 工作流 JSON（nodes / links / widgets_values），
 * 所以文件在 ComfyUI 网页里可以直接打开；执行用的 API 格式
 * （{ id: { class_type, inputs } }）由 toPrompt 现算，不落盘。
 *
 * 插件自己的元数据只放 extra.dsh_comfy（别名、视图、运行记录），
 * 节点的写法保持 ComfyUI 原生 —— 两个方向都读得懂。
 */
import { createHash } from 'node:crypto'

const SCALAR_WIDGETS = new Set(['STRING', 'INT', 'FLOAT', 'BOOLEAN'])

/* ------------------------------------------------------------------ helpers ---- */

export function revisionOf(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 12)
}

function asPair(value, fallback) {
  if (Array.isArray(value) && value.length >= 2) return [Number(value[0]) || 0, Number(value[1]) || 0]
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value)
    if (keys.length >= 2) return [Number(value[0] ?? value[keys[0]]) || 0, Number(value[1] ?? value[keys[1]]) || 0]
  }
  return [fallback[0], fallback[1]]
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

export function ensureUiDoc(doc) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('工作流不是一个 JSON 对象')
  if (!Array.isArray(doc.nodes)) throw new Error('缺 nodes 数组，这不是 ComfyUI 的 UI 工作流')
  doc.links = Array.isArray(doc.links) ? doc.links : []
  doc.groups = Array.isArray(doc.groups) ? doc.groups : []
  doc.config = doc.config && typeof doc.config === 'object' ? doc.config : {}
  doc.extra = doc.extra && typeof doc.extra === 'object' ? doc.extra : {}
  if (doc.extra.dsh_comfy === undefined) doc.extra.dsh_comfy = {}
  if (typeof doc.extra.dsh_comfy !== 'object' || doc.extra.dsh_comfy === null) doc.extra.dsh_comfy = {}
  doc.version = doc.version ?? 0.4
  return doc
}

export function metaOf(doc) {
  ensureUiDoc(doc)
  if (typeof doc.extra.dsh_comfy.aliases !== 'object' || doc.extra.dsh_comfy.aliases === null) doc.extra.dsh_comfy.aliases = {}
  return doc.extra.dsh_comfy
}

export function nextNodeId(doc) {
  let max = 0
  for (const node of doc.nodes) {
    const id = Number(node.id)
    if (Number.isFinite(id) && id > max) max = id
  }
  for (const link of doc.links) {
    const from = Number(link[1])
    const to = Number(link[3])
    if (Number.isFinite(from) && from > max) max = from
    if (Number.isFinite(to) && to > max) max = to
  }
  doc.last_node_id = Math.max(Number(doc.last_node_id) || 0, max + 1)
  return max + 1
}

export function nextLinkId(doc) {
  let max = 0
  for (const link of doc.links) {
    const id = Number(link[0])
    if (Number.isFinite(id) && id > max) max = id
  }
  doc.last_link_id = Math.max(Number(doc.last_link_id) || 0, max + 1)
  return max + 1
}

/* --------------------------------------------------------------- node defs ---- */

/** 节点类型定义里，哪些输入是"控件"（在 widgets_values 里按顺序存）。 */
export function widgetPlan(def) {
  const plan = []
  if (!def || typeof def !== 'object' || !def.input) return plan
  for (const group of ['required', 'optional']) {
    const spec = def.input[group]
    if (!spec || typeof spec !== 'object') continue
    const order = (def.input_order && def.input_order[group]) || Object.keys(spec)
    for (const name of order) {
      const entry = spec[name]
      if (!Array.isArray(entry) || entry.length === 0) continue
      const rawType = entry[0]
      const opts = entry[1] && typeof entry[1] === 'object' ? entry[1] : {}
      if (opts.forceInput === true) continue
      const isCombo = Array.isArray(rawType)
      if (!isCombo && !SCALAR_WIDGETS.has(rawType)) continue
      plan.push({
        name,
        kind: isCombo ? 'combo' : String(rawType).toLowerCase(),
        options: isCombo ? rawType.slice() : undefined,
        default: opts.default,
        min: opts.min,
        max: opts.max,
        step: opts.step,
        multiline: opts.multiline === true,
        controlAfterGenerate: opts.control_after_generate === true,
      })
    }
  }
  return plan
}

/** 节点定义里可以接线的输入（非控件）。 */
export function socketInputs(def) {
  const sockets = []
  if (!def || typeof def !== 'object' || !def.input) return sockets
  for (const group of ['required', 'optional']) {
    const spec = def.input[group]
    if (!spec || typeof spec !== 'object') continue
    const order = (def.input_order && def.input_order[group]) || Object.keys(spec)
    for (const name of order) {
      const entry = spec[name]
      if (!Array.isArray(entry) || entry.length === 0) continue
      const rawType = entry[0]
      const opts = entry[1] && typeof entry[1] === 'object' ? entry[1] : {}
      if (opts.forceInput !== true && (Array.isArray(rawType) || SCALAR_WIDGETS.has(rawType))) continue
      const type = String(rawType)
      sockets.push({
        name,
        type,
        autogrow: type.startsWith('COMFY_AUTOGROW'),
        dynamic: type.startsWith('COMFY_DYNAMICCOMBO'),
        optional: group === 'optional',
      })
    }
  }
  return sockets
}

function autogrowParents(def) {
  return socketInputs(def).filter((input) => input.autogrow).map((input) => input.name)
}

/** API 里 autogrow 子项写成 "父名.子名"（例如 images.image_1）。 */
function apiInputName(def, socketName) {
  if (socketName.includes('.')) return socketName
  for (const parent of autogrowParents(def)) {
    if (new RegExp('^' + parent + '_\\d+$').test(socketName)) return parent + '.' + socketName
  }
  return socketName
}

function widgetValues(node, plan) {
  const raw = node.widgets_values
  const out = []
  if (Array.isArray(raw)) {
    let index = 0
    for (const widget of plan) {
      const value = raw[index]
      index += 1
      if (widget.controlAfterGenerate) index += 1
      out.push({ ...widget, value: value === undefined ? widget.default : value })
    }
    return out
  }
  if (raw && typeof raw === 'object') {
    for (const widget of plan) {
      const value = raw[widget.name]
      out.push({ ...widget, value: value === undefined ? widget.default : value })
    }
    return out
  }
  return plan.map((widget) => ({ ...widget, value: widget.default }))
}

export function widgetsOf(node, def) {
  return widgetValues(node, widgetPlan(def))
}

/** 控件值写回 widgets_values，索引要跳过 seed 后面那个控制值。 */
export function writeWidget(node, def, name, value) {
  const plan = widgetPlan(def)
  const widget = plan.find((item) => item.name === name)
  if (!widget) return false
  // 对象形式（ComfyUI 离线时导入 API 格式留下的）：按名字写，不能改写成数组后只剩一个值
  if (!Array.isArray(node.widgets_values) && node.widgets_values !== null && typeof node.widgets_values === 'object') {
    node.widgets_values[name] = coerceWidget(widget, value)
    return true
  }
  let index = 0
  for (const item of plan) {
    if (item.name === name) {
      if (!Array.isArray(node.widgets_values)) node.widgets_values = []
      node.widgets_values[index] = coerceWidget(widget, value)
      return true
    }
    index += 1
    if (item.controlAfterGenerate) index += 1
  }
  return false
}

function coerceWidget(widget, value) {
  if (widget.kind === 'int') {
    const number = Number(value)
    return Number.isFinite(number) ? Math.round(number) : widget.default ?? 0
  }
  if (widget.kind === 'float') {
    const number = Number(value)
    return Number.isFinite(number) ? number : widget.default ?? 0
  }
  if (widget.kind === 'boolean') return value === true || value === 'true' || value === 1
  if (widget.kind === 'combo') {
    if (widget.options && !widget.options.includes(value)) {
      const asText = String(value)
      if (widget.options.includes(asText)) return asText
    }
    return value
  }
  return value === undefined || value === null ? '' : String(value)
}

/* -------------------------------------------------------------- normalize ---- */

export function looksLikeApiPrompt(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  if (Array.isArray(raw.nodes)) return false
  const source = raw.prompt && typeof raw.prompt === 'object' && !Array.isArray(raw.prompt) ? raw.prompt : raw
  const values = Object.values(source)
  if (values.length === 0) return false
  return values.every((value) => value && typeof value === 'object' && typeof value.class_type === 'string')
}

export function normalizeDocument(raw, defs) {
  const warnings = []
  let doc
  let kind
  if (looksLikeApiPrompt(raw)) {
    const source = raw.prompt && typeof raw.prompt === 'object' ? raw.prompt : raw
    doc = emptyDoc()
    kind = 'api'
    fromPromptInto(doc, source, defs, warnings)
  } else {
    if (!raw || typeof raw !== 'object') throw new Error('工作流文件内容不是一个 JSON 对象')
    doc = raw
    ensureUiDoc(doc)
    kind = 'ui'
    normalizeNodes(doc, warnings)
    normalizeLinks(doc, warnings)
    metaOf(doc)
  }
  return { doc, kind, warnings }
}

export function emptyDoc() {
  return {
    last_node_id: 0,
    last_link_id: 0,
    nodes: [],
    links: [],
    groups: [],
    config: {},
    extra: { dsh_comfy: { aliases: {} } },
    version: 0.4,
  }
}

function normalizeNodes(doc, warnings) {
  for (let index = 0; index < doc.nodes.length; index += 1) {
    const node = doc.nodes[index]
    if (!node || typeof node !== 'object') continue
    node.id = Number.isFinite(Number(node.id)) ? Number(node.id) : index + 1
    node.type = typeof node.type === 'string' ? node.type : 'Unknown'
    node.pos = asPair(node.pos, [80 + (index % 4) * 340, 80 + Math.floor(index / 4) * 260])
    node.size = asPair(node.size, [300, 120])
    node.flags = node.flags && typeof node.flags === 'object' ? node.flags : {}
    node.order = Number.isFinite(Number(node.order)) ? Number(node.order) : index
    node.mode = Number.isFinite(Number(node.mode)) ? Number(node.mode) : 0
    node.inputs = Array.isArray(node.inputs) ? node.inputs : []
    node.outputs = Array.isArray(node.outputs) ? node.outputs : []
    node.properties = node.properties && typeof node.properties === 'object' ? node.properties : {}
    if (!Array.isArray(node.widgets_values)) {
      if (node.widgets_values && typeof node.widgets_values === 'object') {
        // 保持对象形式，widgetValues() 认它
      } else {
        node.widgets_values = []
      }
    }
  }
}

function normalizeLinks(doc, warnings) {
  const clean = []
  for (const link of doc.links) {
    let entry = link
    if (link && typeof link === 'object' && !Array.isArray(link)) {
      entry = [link.id, link.origin_id, link.origin_slot, link.target_id, link.target_slot, link.type]
    }
    if (!Array.isArray(entry) || entry.length < 5) {
      warnings.push('忽略了一条看不懂的连线')
      continue
    }
    clean.push([
      Number(entry[0]),
      Number(entry[1]),
      Number(entry[2]) || 0,
      Number(entry[3]),
      Number(entry[4]) || 0,
      entry[5] === undefined ? '*' : String(entry[5]),
    ])
  }
  doc.links = clean
  const byId = new Map()
  for (const node of doc.nodes) byId.set(node.id, node)
  const kept = []
  for (const link of doc.links) {
    const from = byId.get(link[1])
    const to = byId.get(link[3])
    if (!from || !to) {
      warnings.push('丢弃了指向不存在节点的连线 #' + link[0])
      continue
    }
    const output = from.outputs[link[2]]
    if (output) {
      if (!Array.isArray(output.links)) output.links = []
      if (!output.links.includes(link[0])) output.links.push(link[0])
    }
    const input = to.inputs[link[4]]
    if (input) input.link = link[0]
    kept.push(link)
  }
  doc.links = kept
}

/* ------------------------------------------------------------- API ↔ UI ---- */

function fromPromptInto(doc, prompt, defs, warnings, options = {}) {
  const depth = options.depthOf || defaultDepth(prompt)
  const layers = new Map()
  const ids = Object.keys(prompt)
  const sorted = ids.slice().sort((a, b) => (depth.get(a) ?? 0) - (depth.get(b) ?? 0) || String(a).localeCompare(String(b)))
  const maxDepth = Math.max(0, ...sorted.map((id) => depth.get(id) ?? 0))
  for (const key of sorted) {
    const entry = prompt[key]
    if (!entry || typeof entry !== 'object') continue
    const type = String(entry.class_type || 'Unknown')
    const def = defs ? defs[type] : undefined
    const numericId = Number.isFinite(Number(key)) ? Number(key) : nextNodeId(doc)
    const layer = depth.get(key) ?? 0
    const row = layers.get(layer) ?? 0
    layers.set(layer, row + 1)
    const plan = widgetPlan(def)
    const sockets = socketInputs(def)
    const inputs = []
    const widgets = []
    const deferredLinks = []
    for (const [inputName, value] of Object.entries(entry.inputs || {})) {
      if (Array.isArray(value) && value.length === 2 && (typeof value[0] === 'string' || typeof value[0] === 'number') && Number.isFinite(Number(value[1]))) {
        deferredLinks.push({ inputName, origin: String(value[0]), originSlot: Number(value[1]) })
      } else {
        widgets.push({ inputName, value })
      }
    }
    const widgetSlot = (name) => {
      let index = 0
      for (const widget of plan) {
        if (widget.name === name) return index
        index += 1
        if (widget.controlAfterGenerate) index += 1
      }
      return -1
    }
    const widgetsValues = []
    for (const widget of plan) {
      const found = widgets.find((item) => item.inputName === widget.name)
      if (found) widgetsValues.push(coerceWidget(widget, found.value))
      else widgetsValues.push(widget.default ?? (widget.kind === 'combo' ? widget.options?.[0] : widget.kind === 'string' ? '' : 0))
      if (widget.controlAfterGenerate) widgetsValues.push('randomize')
    }
    // 没有节点定义时按名字存成对象形式，值一个都不丢（toPrompt 认对象形式）
    const rawValues = def ? widgetsValues : Object.fromEntries(widgets.filter((item) => !item.extra).map((item) => [item.inputName, item.value]))
    // API 里出现、定义里没有的输入：当作附加 socket，保留而不是丢掉
    for (const item of widgets) {
      if (widgetSlot(item.inputName) >= 0) continue
      deferredLinks.push({ inputName: item.inputName, value: item.value, extra: true })
    }
    for (const socket of sockets) {
      if (deferredLinks.some((item) => item.inputName === socket.name || item.inputName === apiInputName(def, socket.name))) {
        inputs.push({ name: socket.name, type: socket.type, link: null })
      }
    }
    const outputs = []
    const outputTypes = (def && def.output) || []
    const outputNames = (def && def.output_name) || outputTypes
    for (let index = 0; index < Math.max(outputTypes.length, 1); index += 1) {
      outputs.push({
        name: outputNames[index] || outputTypes[index] || 'out' + index,
        type: outputTypes[index] || '*',
        links: [],
      })
    }
    const node = {
      id: numericId,
      type,
      pos: [80 + layer * 340, 80 + row * 220],
      size: [320, 90 + plan.length * 24 + inputs.length * 22],
      flags: {},
      order: doc.nodes.length,
      mode: 0,
      inputs,
      outputs,
      properties: { 'Node name for S&R': type },
      widgets_values: rawValues,
    }
    if (!def) warnings.push('节点类型 ' + type + ' 不在 ComfyUI 的节点表里（ComfyUI 未启动或缺少自定义节点）')
    node.__deferred = deferredLinks
    doc.nodes.push(node)
  }
  // 第二遍：连线
  for (const node of doc.nodes) {
    const deferred = node.__deferred || []
    delete node.__deferred
    for (const item of deferred) {
      if (item.extra) {
        node.inputs.push({ name: item.inputName, type: '*', link: null, value: item.value })
        continue
      }
      const origin = doc.nodes.find((candidate) => String(candidate.id) === item.origin)
      if (!origin) {
        warnings.push('连线指向不存在的节点 ' + item.origin)
        continue
      }
      const type = origin.outputs[item.originSlot]?.type || '*'
      let target = node.inputs.find((input) => input.name === item.inputName)
      if (!target) {
        target = { name: item.inputName, type, link: null }
        node.inputs.push(target)
      }
      const linkId = nextLinkId(doc)
      const targetSlot = node.inputs.indexOf(target)
      doc.links.push([linkId, origin.id, item.originSlot, node.id, targetSlot, type])
      target.link = linkId
      if (!Array.isArray(origin.outputs[item.originSlot].links)) origin.outputs[item.originSlot].links = []
      origin.outputs[item.originSlot].links.push(linkId)
    }
    if (node.size[1] > 600) node.size[1] = 600
  }
}

function defaultDepth(prompt) {
  const depth = new Map()
  const visiting = new Set()
  function walk(id) {
    if (depth.has(id)) return depth.get(id)
    if (visiting.has(id)) return 0
    visiting.add(id)
    const entry = prompt[id]
    let value = 0
    for (const input of Object.values(entry?.inputs || {})) {
      if (Array.isArray(input) && input.length === 2 && prompt[String(input[0])]) {
        value = Math.max(value, walk(String(input[0])) + 1)
      }
    }
    visiting.delete(id)
    depth.set(id, value)
    return value
  }
  for (const id of Object.keys(prompt)) walk(id)
  return depth
}

/** 静音(2)/旁路(4)的节点不能出现在 prompt 里；旁路还要把上游按类型直通下去。 */
const SKIPPED_MODES = new Set([2, 4])

function typeCompatible(left, right) {
  const a = String(left ?? '')
  const b = String(right ?? '')
  if (a === '' || a === '*' || b === '' || b === '*') return true
  if (a === b) return true
  const split = (value) => value.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
  const leftSet = split(a)
  const rightSet = split(b)
  if (leftSet.length > 1 || rightSet.length > 1) return leftSet.some((item) => rightSet.includes(item))
  return false
}

/** 旁路节点：给这个输出挑一个能直通的输入。规则照抄 ComfyUI 前端的 _getBypassSlotIndex。 */
function bypassInputSlot(node, outputSlot, expectedType) {
  const inputs = node.inputs || []
  if (inputs.length === 0) return -1
  const outputType = node.outputs && node.outputs[outputSlot] ? node.outputs[outputSlot].type : '*'
  if (expectedType === undefined || expectedType === '*' || expectedType === '') {
    return inputs.length > outputSlot ? outputSlot : 0
  }
  const sameSlot = inputs[outputSlot]
  if (sameSlot && typeCompatible(sameSlot.type, outputType) && typeCompatible(sameSlot.type, expectedType)) return outputSlot
  const exact = inputs.findIndex((input) => input.type === expectedType)
  if (exact >= 0) return exact
  return inputs.findIndex((input) => typeCompatible(input.type, outputType) && typeCompatible(input.type, expectedType))
}

/** 顺着连线往上游找真正的来源，穿过被旁路的节点。找不到（静音/无同类输入）就返回 null。 */
function findSource(byId, links, originId, originSlot, expectedType, depth) {
  if (depth > 64) return null
  const node = byId.get(Number(originId))
  if (!node || node.mode === 2) return null
  if (node.mode !== 4) return { id: node.id, slot: originSlot }
  const slot = bypassInputSlot(node, originSlot, expectedType)
  if (slot < 0) return null
  const input = (node.inputs || [])[slot]
  if (!input || input.link === null || input.link === undefined) return null
  const upstream = links.get(input.link)
  if (!upstream) return null
  return findSource(byId, links, upstream[1], upstream[2], expectedType, depth + 1)
}

/** UI 文档 → /prompt 的 API 格式。 */
export function toPrompt(doc, defs) {
  ensureUiDoc(doc)
  const byId = new Map()
  for (const node of doc.nodes) byId.set(node.id, node)
  const links = new Map()
  for (const link of doc.links) links.set(link[0], link)
  const prompt = {}
  const errors = []
  const warnings = []
  for (const node of doc.nodes) {
    if (SKIPPED_MODES.has(node.mode)) continue
    const def = defs ? defs[node.type] : undefined
    const inputs = {}
    for (const input of node.inputs || []) {
      const apiName = apiInputName(def, input.name)
      if (input.link === null || input.link === undefined) {
        if (input.value !== undefined) inputs[apiName] = input.value
        continue
      }
      const link = links.get(input.link)
      if (!link) continue
      const source = findSource(byId, links, link[1], link[2], input.type, 0)
      if (source === null) {
        warnings.push('#' + node.id + ' ' + input.name + ' 的来源被静音/旁路且没有可直通的输入，这条连线已断开')
        continue
      }
      inputs[apiName] = [String(source.id), source.slot]
    }
    const widgets = widgetsOf(node, def)
    for (const widget of widgets) {
      const apiName = apiInputName(def, widget.name)
      if (apiName in inputs) continue
      if (widget.value === undefined) continue
      inputs[apiName] = widget.value
    }
    if (!def) {
      const known = Object.keys(defs || {}).length > 0
      errors.push('#' + node.id + ' ' + node.type + (known ? ' 不在 ComfyUI 节点表里（缺自定义节点或拼错）' : ' 无法校验：拿不到 ComfyUI 的节点表'))
    }
    prompt[String(node.id)] = { class_type: node.type, inputs, _meta: { title: node.title || node.type } }
  }
  if (doc.nodes.length === 0) errors.push('工作流里没有节点')
  else if (Object.keys(prompt).length === 0) errors.push('所有节点都被静音或旁路了，没有可执行的节点')
  return { prompt, errors, warnings }
}

/* ------------------------------------------------------------------- ops ---- */

export function findNode(doc, ref) {
  if (ref === undefined || ref === null) throw new Error('缺少节点引用')
  const clean = typeof ref === 'string' ? ref.trim().replace(/^#/, '') : ref
  if (typeof clean === 'number' || /^\d+$/.test(String(clean))) {
    const id = Number(clean)
    const found = doc.nodes.find((node) => node.id === id)
    if (found) return found
  }
  const aliases = metaOf(doc).aliases || {}
  for (const [id, alias] of Object.entries(aliases)) {
    if (alias === String(clean)) {
      const found = doc.nodes.find((node) => node.id === Number(id))
      if (found) return found
    }
  }
  throw new Error('找不到节点 "' + ref + '"。可用：' + listRefs(doc))
}

export function listRefs(doc) {
  const aliases = metaOf(doc).aliases || {}
  return doc.nodes
    .map((node) => {
      const alias = aliases[node.id]
      return '#' + node.id + (alias ? '(' + alias + ')' : '') + ' ' + node.type
    })
    .join('；')
}

export function aliasOf(doc, node) {
  const aliases = metaOf(doc).aliases || {}
  for (const [id, alias] of Object.entries(aliases)) if (Number(id) === node.id) return alias
  return undefined
}

function nodeBoxHeight(node, def) {
  const plan = widgetPlan(def)
  return Math.max(70, 52 + plan.length * 26 + (node.inputs || []).length * 18)
}

export function applyOps(doc, ops, options = {}) {
  ensureUiDoc(doc)
  const defs = options.defs || {}
  const created = []
  const changed = []
  const removed = []
  const warnings = []
  const meta = metaOf(doc)
  if (!Array.isArray(ops)) throw new Error('ops 必须是数组')

  const touch = (node) => {
    if (!changed.includes(node.id)) changed.push(node.id)
    return node
  }

  const removeLink = (linkId) => {
    const index = doc.links.findIndex((link) => link[0] === linkId)
    if (index < 0) return
    const link = doc.links[index]
    doc.links.splice(index, 1)
    const from = doc.nodes.find((node) => node.id === link[1])
    if (from && from.outputs[link[2]]) {
      const list = from.outputs[link[2]].links || []
      from.outputs[link[2]].links = list.filter((id) => id !== linkId)
    }
    const to = doc.nodes.find((node) => node.id === link[3])
    if (to && to.inputs[link[4]] && to.inputs[link[4]].link === linkId) to.inputs[link[4]].link = null
  }

  for (const op of ops) {
    if (!op || typeof op !== 'object') throw new Error('op 必须是对象')
    switch (op.op) {
      case 'addNode': {
        const def = defs[op.type]
        if (!def) throw new Error('ComfyUI 没有节点类型 "' + op.type + '"（ComfyUI 未启动、缺自定义节点，或名字拼错）')
        const id = nextNodeId(doc)
        const plan = widgetPlan(def)
        const widgets = op.widgets && typeof op.widgets === 'object' ? op.widgets : {}
        for (const name of Object.keys(widgets)) {
          if (!plan.some((widget) => widget.name === name)) {
            warnings.push('#' + id + ' ' + op.type + ' 没有控件 "' + name + '"（可选：' + plan.map((w) => w.name).join(', ') + '）')
          }
        }
        const values = []
        for (const widget of plan) {
          const given = widgets[widget.name]
          values.push(coerceWidget(widget, given === undefined ? widget.default ?? (widget.kind === 'combo' ? widget.options?.[0] : widget.kind === 'string' ? '' : 0) : given))
          if (widget.controlAfterGenerate) values.push('randomize')
        }
        const sockets = socketInputs(def)
        const node = {
          id,
          type: op.type,
          pos: [
            op.x !== undefined ? Number(op.x) : 80 + (doc.nodes.length % 5) * 340,
            op.y !== undefined ? Number(op.y) : 80 + Math.floor(doc.nodes.length / 5) * 240,
          ],
          size: [Number(op.w) || 320, Number(op.h) || nodeBoxHeight({ inputs: sockets }, def)],
          flags: {},
          order: doc.nodes.length,
          mode: 0,
          inputs: sockets.map((socket) => ({ name: socket.name, type: socket.type, link: null })),
          outputs: ((def.output) || []).map((type, index) => ({
            name: (def.output_name && def.output_name[index]) || type,
            type,
            links: [],
          })),
          properties: { 'Node name for S&R': op.type },
          widgets_values: values,
        }
        if (op.title) node.title = String(op.title)
        doc.nodes.push(node)
        created.push(id)
        if (op.as) {
          const alias = String(op.as)
          for (const [key, value] of Object.entries(meta.aliases || {})) if (value === alias) delete meta.aliases[key]
          meta.aliases[id] = alias
        }
        if (op.x === undefined && op.y === undefined) {
          // 新节点别压在别人身上
          const taken = doc.nodes.filter((other) => other !== node).some((other) => Math.abs(other.pos[0] - node.pos[0]) < 40 && Math.abs(other.pos[1] - node.pos[1]) < 40)
          if (taken) node.pos = [node.pos[0] + 40, node.pos[1] + 40]
        }
        break
      }
      case 'connect': {
        const from = findNode(doc, op.from)
        const to = findNode(doc, op.to)
        const fromSlot = Number(op.fromSlot) || 0
        const output = from.outputs[fromSlot]
        if (!output) throw new Error('#' + from.id + ' 没有第 ' + fromSlot + ' 个输出（共 ' + (from.outputs || []).length + ' 个）')
        const targetName = String(op.input)
        let target = (to.inputs || []).find((input) => input.name === targetName)
        if (!target) {
          const plan = widgetPlan(defs[to.type])
          const widget = plan.find((item) => item.name === targetName)
          if (widget) {
            target = { name: targetName, type: output.type, link: null, widget: { name: targetName } }
            to.inputs = to.inputs || []
            to.inputs.push(target)
          } else {
            const sockets = socketInputs(defs[to.type]).map((socket) => socket.name)
            throw new Error('#' + to.id + ' ' + to.type + ' 没有输入 "' + targetName + '"（可接：' + sockets.join(', ') + '）')
          }
        }
        if (target.link !== null && target.link !== undefined) removeLink(target.link)
        if (output.type !== target.type && output.type !== '*' && target.type !== '*') {
          warnings.push('类型不一致：' + from.type + ' 的 ' + output.type + ' 接到了 ' + to.type + ' 的 ' + target.type + '（ComfyUI 多半会拒绝执行）')
        }
        const linkId = nextLinkId(doc)
        const targetSlot = to.inputs.indexOf(target)
        doc.links.push([linkId, from.id, fromSlot, to.id, targetSlot, output.type])
        target.link = linkId
        output.links = Array.isArray(output.links) ? output.links : []
        output.links.push(linkId)
        touch(from)
        touch(to)
        break
      }
      case 'disconnect': {
        if (op.id !== undefined) {
          removeLink(Number(op.id))
        } else if (op.to !== undefined && op.input !== undefined) {
          const to = findNode(doc, op.to)
          const target = (to.inputs || []).find((input) => input.name === String(op.input))
          if (!target || target.link === null || target.link === undefined) throw new Error('#' + to.id + ' 的 ' + op.input + ' 上没有连线')
          removeLink(target.link)
        } else {
          throw new Error('disconnect 需要 {id} 或 {to, input}')
        }
        break
      }
      case 'setWidget': {
        const node = findNode(doc, op.id)
        const def = defs[node.type]
        const name = op.name !== undefined ? String(op.name) : widgetPlan(def)[Number(op.index)]?.name
        if (!name) throw new Error('#' + node.id + ' 没有第 ' + op.index + ' 个控件')
        if (!writeWidget(node, def, name, op.value)) {
          throw new Error('#' + node.id + ' ' + node.type + ' 没有控件 "' + name + '"（可选：' + widgetPlan(def).map((w) => w.name).join(', ') + '）')
        }
        touch(node)
        break
      }
      case 'setTitle': {
        const node = findNode(doc, op.id)
        node.title = String(op.title ?? '')
        touch(node)
        break
      }
      case 'setMode': {
        const node = findNode(doc, op.id)
        const mode = Number(op.mode)
        if (![0, 2, 4].includes(mode)) throw new Error('mode 只能是 0（正常）/ 2（静音）/ 4（旁路）')
        node.mode = mode
        touch(node)
        break
      }
      case 'move': {
        const ids = Array.isArray(op.ids) ? op.ids : [op.id]
        const nodes = ids.map((ref) => findNode(doc, ref))
        for (const node of nodes) {
          if (op.x !== undefined) node.pos[0] = Number(op.x)
          else node.pos[0] += Number(op.dx) || 0
          if (op.y !== undefined) node.pos[1] = Number(op.y)
          else node.pos[1] += Number(op.dy) || 0
          touch(node)
        }
        break
      }
      case 'remove': {
        const ids = (Array.isArray(op.ids) ? op.ids : [op.id]).map((ref) => findNode(doc, ref).id)
        for (const id of ids) {
          const node = doc.nodes.find((item) => item.id === id)
          if (!node) continue
          for (const input of node.inputs || []) if (input.link !== null && input.link !== undefined) removeLink(input.link)
          for (const output of node.outputs || []) for (const linkId of output.links || []) removeLink(linkId)
          doc.nodes = doc.nodes.filter((item) => item.id !== id)
          if (meta.aliases) delete meta.aliases[id]
          removed.push(id)
        }
        break
      }
      case 'duplicate': {
        const source = findNode(doc, op.id)
        const id = nextNodeId(doc)
        const copy = JSON.parse(JSON.stringify(source))
        copy.id = id
        copy.pos = [source.pos[0] + (Number(op.dx) || 60), source.pos[1] + (Number(op.dy) || 60)]
        copy.inputs = (copy.inputs || []).map((input) => ({ ...input, link: null }))
        copy.outputs = (copy.outputs || []).map((output) => ({ ...output, links: [] }))
        doc.nodes.push(copy)
        created.push(id)
        break
      }
      case 'layout': {
        autoLayout(doc, op)
        for (const node of doc.nodes) touch(node)
        break
      }
      case 'highlight': {
        meta.highlight = (Array.isArray(op.ids) ? op.ids : [op.id]).map((ref) => findNode(doc, ref).id)
        break
      }
      default:
        throw new Error('未知的 op "' + op.op + '"')
    }
  }
  doc.last_node_id = Math.max(Number(doc.last_node_id) || 0, ...doc.nodes.map((node) => node.id), 0)
  return { created, changed: changed.filter((id) => !created.includes(id) && !removed.includes(id)), removed, warnings }
}

/* ---------------------------------------------------------------- layout ---- */

export function autoLayout(doc, options = {}) {
  ensureUiDoc(doc)
  const gapX = Number(options.gapX) || 380
  const gapY = Number(options.gapY) || 230
  const incoming = new Map()
  for (const node of doc.nodes) incoming.set(node.id, [])
  for (const link of doc.links) {
    if (incoming.has(link[3])) incoming.get(link[3]).push(link[1])
  }
  const depth = new Map()
  const visiting = new Set()
  function walk(id) {
    if (depth.has(id)) return depth.get(id)
    if (visiting.has(id)) return 0
    visiting.add(id)
    let value = 0
    for (const parent of incoming.get(id) || []) value = Math.max(value, walk(parent) + 1)
    visiting.delete(id)
    depth.set(id, value)
    return value
  }
  for (const node of doc.nodes) walk(node.id)
  const layers = new Map()
  for (const node of doc.nodes) {
    const level = depth.get(node.id) || 0
    const list = layers.get(level) || []
    list.push(node)
    layers.set(level, list)
  }
  for (const [level, list] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
    list.forEach((node, row) => {
      node.pos = [80 + level * gapX, 80 + row * gapY]
    })
  }
  return doc
}

/* ------------------------------------------------------------------ views ---- */

export function nodeView(doc, defs) {
  const meta = metaOf(doc)
  const aliases = meta.aliases || {}
  const nodes = doc.nodes.map((node) => {
    const def = defs ? defs[node.type] : undefined
    const plan = widgetPlan(def)
    const widgets = widgetValues(node, plan).map((widget) => ({
      name: widget.name,
      kind: widget.kind,
      value: widget.value,
      options: widget.options ? widget.options.slice(0, 400) : undefined,
      min: widget.min,
      max: widget.max,
      step: widget.step,
      multiline: widget.multiline,
    }))
    return {
      id: node.id,
      type: node.type,
      title: node.title || (def && (def.display_name || def.name)) || node.type,
      alias: aliases[node.id],
      category: (def && def.category) || 'unknown',
      missing: !def,
      mode: node.mode,
      pos: node.pos,
      size: node.size,
      inputs: (node.inputs || []).map((input, index) => ({
        slot: index,
        name: input.name,
        type: input.type,
        linked: input.link !== null && input.link !== undefined,
        widget: input.widget !== undefined,
      })),
      outputs: (node.outputs || []).map((output, index) => ({
        slot: index,
        name: output.name,
        type: output.type,
        linked: Array.isArray(output.links) && output.links.length > 0,
      })),
      widgets,
      outputNode: !!(def && def.output_node),
    }
  })
  return {
    nodes,
    links: doc.links.map((link) => ({
      id: link[0],
      from: link[1],
      fromSlot: link[2],
      to: link[3],
      toSlot: link[4],
      type: link[5],
    })),
    highlight: Array.isArray(meta.highlight) ? meta.highlight : [],
    title: meta.title || '',
  }
}

export function describeWorkflow(doc, defs, options = {}) {
  const limit = Number(options.limit) || 200
  const meta = metaOf(doc)
  const aliases = meta.aliases || {}
  const lines = []
  const shown = doc.nodes.slice(0, limit)
  for (const node of shown) {
    const def = defs ? defs[node.type] : undefined
    const alias = aliases[node.id]
    const title = node.title ? '「' + node.title + '」' : ''
    const head = '#' + node.id + (alias ? '(' + alias + ')' : '') + ' ' + node.type + title
    const outs = (node.outputs || []).map((output, index) => index + ':' + output.type).join(',')
    const linked = (node.inputs || [])
      .filter((input) => input.link !== null && input.link !== undefined)
      .map((input) => {
        const link = doc.links.find((item) => item[0] === input.link)
        return input.name + '←#' + (link ? link[1] + '.' + link[2] : '?')
      })
    const widgets = widgetsOf(node, def)
      .map((widget) => {
        let text = String(widget.value ?? '')
        if (text.length > 80) text = text.slice(0, 77) + '…'
        return widget.name + '=' + JSON.stringify(text).replace(/^"|"$/g, '')
      })
      .join(', ')
    const parts = [head]
    if (outs) parts.push('[' + outs + ']')
    if (linked.length) parts.push('in: ' + linked.join(' '))
    if (widgets) parts.push(widgets)
    lines.push(parts.join('  '))
  }
  if (doc.nodes.length > shown.length) lines.push('…还有 ' + (doc.nodes.length - shown.length) + ' 个节点')
  return lines.join('\n')
}
