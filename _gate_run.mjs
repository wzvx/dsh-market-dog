// 发布门禁 CLI：免注入会话，直调本地 publish-gate 引擎。
// 用法：node _gate_run.mjs <插件目录> [工具名] '[JSON参数]'
//   例：node _gate_run.mjs . publish_gate '{"dir":"."}'
//   默认工具 publish_gate；引擎路径可用 GATE_ENGINE 环境变量覆盖。
import { pathToFileURL } from 'node:url'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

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
if (!tool) {
  console.error(`unknown tool: ${toolName}. available: ${registered.map((t) => t.name).join(', ')}`)
  process.exit(2)
}

const result = await tool.execute({ dir, ...args })
if (toolName === 'publish_gate' || toolName === 'publish_gate_ship') {
  const summary = {
    safeToPublish: result.safeToPublish,
    counts: result.counts,
    findings: result.findings?.map((f) => `${f.severity} ${f.rule}: ${f.title}`),
    steps: result.steps,
    ok: result.ok,
    next: result.next,
  }
  console.log(JSON.stringify(summary, null, 1))
} else {
  console.log(JSON.stringify(result, null, 1))
}
process.exit(0)
