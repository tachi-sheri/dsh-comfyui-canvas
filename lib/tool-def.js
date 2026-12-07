/**
 * defineTool 的本地等价实现。
 *
 * 为什么不用 @deepseek-ai/dsh-tools：本地目录安装（link:）的包不在 profile 的
 * node_modules 树里，`import '@deepseek-ai/dsh-tools'` 解析不到。而 defineTool
 * 本身只做两件事 —— 把紧凑参数 DSL 编成 JSON Schema、保留 output.render ——
 * 所以这里自己写一份，插件因此保持零依赖。
 */

function compileProperty(spec) {
  if (!spec || typeof spec !== 'object') return {}
  const out = {}
  if (Array.isArray(spec.enum)) {
    out.type = spec.type || 'string'
    out.enum = spec.enum.slice()
  } else if (spec.type) {
    out.type = spec.type
  }
  if (typeof spec.description === 'string') out.description = spec.description
  if (spec.items && typeof spec.items === 'object') out.items = compileProperty(spec.items)
  if (spec.properties && typeof spec.properties === 'object') {
    const compiled = compilePropertyMap(spec.properties)
    out.type = 'object'
    out.properties = compiled.properties
    if (compiled.required) out.required = compiled.required
  }
  if (spec.additionalProperties !== undefined) out.additionalProperties = spec.additionalProperties
  return out
}

function compilePropertyMap(map) {
  const properties = {}
  const required = []
  for (const [name, spec] of Object.entries(map || {})) {
    properties[name] = compileProperty(spec)
    if (spec && spec.required === true) required.push(name)
  }
  return required.length > 0 ? { properties, required } : { properties }
}

function wrongType(spec, value) {
  switch (spec.type) {
    case 'string':
      return typeof value !== 'string'
    case 'number':
      return typeof value !== 'number' || !Number.isFinite(value)
    case 'integer':
      return typeof value !== 'number' || !Number.isInteger(value)
    case 'boolean':
      return typeof value !== 'boolean'
    case 'array':
      return !Array.isArray(value)
    case 'object':
      return value === null || typeof value !== 'object' || Array.isArray(value)
    default:
      return false
  }
}

/**
 * 真 defineTool 会在进 execute 之前校验参数；换成本地实现后这一步得自己补，
 * 否则 model 传错 enum 或类型时会一路走到很深的地方才炸，报错也不指向参数。
 */
function checkArgs(specs, args) {
  const violations = []
  for (const [name, spec] of Object.entries(specs || {})) {
    const value = args ? args[name] : undefined
    if (value === undefined) {
      if (spec && spec.required === true) violations.push(name + ' is required')
      continue
    }
    if (!spec || spec.type === 'json') continue
    if (Array.isArray(spec.enum) && !spec.enum.includes(value)) {
      violations.push(name + ' must be one of ' + spec.enum.join(' / ') + ', got ' + JSON.stringify(value))
      continue
    }
    if (wrongType(spec, value)) {
      violations.push(name + ' must be ' + spec.type + ', got ' + (Array.isArray(value) ? 'array' : typeof value))
      continue
    }
    if (spec.type === 'array' && spec.items && spec.items.type) {
      const bad = value.findIndex((item) => wrongType(spec.items, item))
      if (bad >= 0) violations.push(name + '[' + bad + '] must be ' + spec.items.type)
    }
  }
  return violations
}

/**
 * output.schema 是手写的 JSON Schema，但属性上的 `required: true` 不是标准写法
 * （标准只在对象上用 required 数组）。这里把布尔标记收上来、挪到对象上。
 */
function normalizeSchema(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(normalizeSchema)
  const out = { ...node }
  delete out.required
  if (out.properties && typeof out.properties === 'object') {
    const required = []
    const properties = {}
    for (const [name, spec] of Object.entries(out.properties)) {
      if (spec && typeof spec === 'object' && spec.required === true) required.push(name)
      properties[name] = normalizeSchema(spec)
    }
    out.properties = properties
    if (required.length > 0) out.required = required
  }
  if (out.items) out.items = normalizeSchema(out.items)
  return out
}

export function defineTool(options) {
  const specs = options.parameters || {}
  const properties = compilePropertyMap(specs).properties
  const parameters = { type: 'object', properties }
  const required = Object.entries(specs).filter(([, spec]) => spec && spec.required === true).map(([name]) => name)
  if (required.length > 0) parameters.required = required
  const tool = {
    name: options.name,
    description: options.description,
    parameters,
    output: {
      schema: normalizeSchema(options.output && options.output.schema ? options.output.schema : { type: 'object' }),
      ...(options.output && typeof options.output.render === 'function' ? { render: options.output.render } : {}),
    },
    async execute(args, exec) {
      const violations = checkArgs(specs, args)
      if (violations.length > 0) throw new Error('invalid arguments: ' + violations.join('; '))
      const value = await options.execute(args, exec)
      if (typeof value === 'string') return value
      // 工具结果要能无损写进 session 日志：undefined 字段 JSON 存不住，这里清掉
      return value === undefined || value === null ? value : JSON.parse(JSON.stringify(value))
    },
  }
  return tool
}
