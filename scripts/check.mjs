/**
 * 语法自检：对包里每个 .js 跑 node --check。
 * 这是个零依赖的插件，没有构建步骤，所以能做的最低成本回归就是"能不能被解析"。
 */
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const skip = new Set(['node_modules', '.git'])

function walk(dir) {
  const out = []
  for (const entry of readdirSync(dir)) {
    if (skip.has(entry)) continue
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (entry.endsWith('.js')) out.push(full)
  }
  return out
}

const files = walk(root)
let failed = 0
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  const rel = path.relative(root, file)
  if (result.status === 0) {
    console.log('ok   ' + rel)
  } else {
    failed += 1
    console.log('FAIL ' + rel)
    if (result.stderr) console.log(result.stderr.trim())
  }
}
console.log('\n' + (files.length - failed) + '/' + files.length + ' 文件语法正常')
process.exit(failed === 0 ? 0 : 1)
