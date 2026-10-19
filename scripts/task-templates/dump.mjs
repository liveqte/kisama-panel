// scripts/task-templates/dump.mjs —— 临时调试用：渲染一份脚本到 .tmp/ 便于人工检查
// 用法：node --experimental-strip-types scripts/task-templates/run.mjs dump.mjs [目标URL] [when]
import { writeFileSync } from 'node:fs'
import { renderTemplate } from '../../src/lib/task-templates/render.ts'
import { customTemplate } from '../../src/lib/task-templates/templates/custom.ts'
import { fieldKey, initialFieldValues } from '../../src/lib/task-templates/registry.ts'

const target = process.argv[2] || 'https://google.com'
const when = process.argv[3] || 'healthy'
const v = initialFieldValues(customTemplate)
Object.assign(v, {
  [fieldKey('tunnel-domain', 'address')]: target,
  [fieldKey('tunnel-domain', 'when')]: when,
  [fieldKey('log-line', 'message')]: '访问成功触发'
})
const r = renderTemplate({
  template: customTemplate,
  units: [{ conditions: ['tunnel-domain'], actions: ['log-line'] }],
  values: v,
  cronExpr: '0 8 * * *'
})
writeFileSync('.tmp/gen-target.sh', r.script, 'utf8')
console.log('written .tmp/gen-target.sh, errors=', JSON.stringify(r.errors))
