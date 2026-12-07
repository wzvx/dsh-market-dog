// 项目内入口：转发到全局技能目录的 runner（单一实现，跨项目共用）。
// 用法不变：node _gate_run.mjs <插件目录> [工具名] '[JSON参数]'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'

const GLOBAL = 'C:/Users/Administrator/.dsh/skills/dsh-plugin-publish/_gate_run.mjs'

if (existsSync(GLOBAL)) {
  const forwarded = spawnSync(process.execPath, [GLOBAL, ...process.argv.slice(2)], {
    cwd: process.cwd(), stdio: 'inherit', env: process.env,
  })
  process.exit(forwarded.status ?? 0)
}

// 回退：全局 runner 缺失时走本工作区的历史副本路径。
const DEFAULT_ENGINE = 'undefined/temp/gatepkg/node_modules/@bushizhanghan/dsh-publish-gate/lib/index.js'
const enginePath = process.env.GATE_ENGINE ?? resolve(DEFAULT_ENGINE)
if (!existsSync(enginePath)) {
  console.error(`engine not found: ${enginePath}（设 GATE_ENGINE 指向 publish-gate 的 lib/index.js）`)
  process.exit(2)
}
const dir = resolve(process.argv[2] ?? '.')
const toolName = process.argv[3] ?? 'publish_gate'
const args = process.argv[4] ? JSON.parse(process.argv[4]) : { dir }
const { apply } = await import(pathToFileURL(enginePath).href)
const registered = []
apply({ get: () => undefined, tools: { register: (t) => registered.push(t) } })
const tool = registered.find((t) => t.name === toolName)
if (!tool) { console.error('unknown tool: ' + toolName); process.exit(2) }
const result = await tool.execute({ dir, ...args })
console.log(JSON.stringify(result, null, 1))
process.exit(0)
