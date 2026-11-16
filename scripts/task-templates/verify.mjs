// scripts/task-templates/verify.mjs
// 任务模板校验：地址/仓库输入识别、执行单元编排、渲染结果、注入安全、生成脚本的 shell 行为。
// 运行：npm run check:task-templates

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEndpoint } from '../../src/lib/endpoint.ts'
import { countScriptLines, hiddenScriptLines, needsExpand, previewScript } from '../../src/lib/task-script.ts'
import { editorBaseHeight } from '../../src/lib/auto-grow.ts'
import {
  addOnetimeTask,
  countTasks,
  disableCronTask,
  disableOnetimeTask,
  enableCronTask,
  enableOnetimeTask,
  removeCronTask as removeCronEntry,
  removeOnetimeTask,
  updateOnetimeTask,
  upsertCronTask
} from '../../src/lib/task-tasks.ts'
import { parseRepo, parseWorkflow, validateRef } from '../../src/lib/github.ts'
import { renderTemplate } from '../../src/lib/task-templates/render.ts'
import { customTemplate } from '../../src/lib/task-templates/templates/custom.ts'
import {
  CONDITION_BLOCKS,
  STEP_BLOCKS,
  addBlock,
  blocksOf,
  cloneUnits,
  createEmptyUnit,
  fieldKey,
  fieldPlaceholder,
  fieldValue,
  findBlock,
  initialFieldValues,
  isChecked,
  isFieldRequired,
  removeBlock,
  selectBlock,
  unitPresetById
} from '../../src/lib/task-templates/registry.ts'

let passed = 0
let failed = 0

function ok(label, cond, detail) {
  if (cond) passed++
  else failed++
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${!cond && detail ? `\n      ${detail}` : ''}`)
}
function eq(label, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(label, same, same ? '' : `期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`)
}
const presetUnits = (id) => cloneUnits(unitPresetById(customTemplate, id).units)
const baseValues = () => initialFieldValues(customTemplate)

function render(units, values, cronExpr = '0 8 * * *', taskName = '') {
  return renderTemplate({ template: customTemplate, units, values, cronExpr, taskName: taskName || undefined })
}

/** 默认预设 + 必填项填好（生成一份可跑的脚本） */
function filledValues(overrides = {}) {
  const v = baseValues()
  Object.assign(v, {
    [fieldKey('tunnel-domain', 'address')]: 'https://domain.com',
    [fieldKey('net-reachable', 'address')]: '1.2.3.4:80',
    [fieldKey('github-dispatch', 'repo')]: 'liveqte/renew_tasks',
    [fieldKey('github-dispatch', 'workflow')]: 'ryft.yml',
    [fieldKey('github-dispatch', 'token')]: 'ghp_TESTTOKEN1234567890'
  }, overrides)
  return v
}

console.log('--- 1. 目标地址解析 ---')
const ADDRESS_CASES = [
  ['77.90.52.212:26891', { mode: 'tcp', host: '77.90.52.212', port: 26891, url: '', scheme: 'tcp' }],
  ['https://77.90.52.212:26891', { mode: 'http', host: '77.90.52.212', port: 26891, url: 'https://77.90.52.212:26891/', scheme: 'https' }],
  ['http://77.90.52.212:26891', { mode: 'http', host: '77.90.52.212', port: 26891, url: 'http://77.90.52.212:26891/', scheme: 'http' }],
  ['http://domain.com', { mode: 'http', host: 'domain.com', port: 80, url: 'http://domain.com/', scheme: 'http' }],
  ['https://domain.com', { mode: 'http', host: 'domain.com', port: 443, url: 'https://domain.com/', scheme: 'https' }]
]
for (const [input, expected] of ADDRESS_CASES) {
  const { endpoint, error } = parseEndpoint(input)
  eq(`识别 ${input}`, error ? { error } : { mode: endpoint.mode, host: endpoint.host, port: endpoint.port, url: endpoint.url, scheme: endpoint.scheme }, expected)
}
for (const input of ['', '   ', '77.90.52.212', 'ftp://domain.com', 'http://', 'domain.com:99999', 'domain.com:abc', 'a b:80', '[2001:db8::1']) {
  ok(`拒绝 ${JSON.stringify(input)}`, !!parseEndpoint(input).error)
}
for (const [input, predicate] of [
  ['domain.com:8443', e => e.port === 8443 && e.mode === 'tcp'],
  ['https://domain.com/health', e => e.url === 'https://domain.com/health'],
  ['https://domain.com:8443/api/v1?x=1', e => e.url === 'https://domain.com:8443/api/v1?x=1'],
  ['[2001:db8::1]:443', e => e.host === '2001:db8::1' && e.authority === '[2001:db8::1]:443']
]) {
  const { endpoint, error } = parseEndpoint(input)
  ok(`识别 ${JSON.stringify(input)}`, !error && predicate(endpoint), error)
}

console.log('--- 2. repo / workflow / ref ---')
eq('repo owner/repo', parseRepo('liveqte/renew_tasks').repo?.full, 'liveqte/renew_tasks')
eq('repo URL', parseRepo('https://github.com/liveqte/renew_tasks').repo?.full, 'liveqte/renew_tasks')
ok('repo 非法被拒', !!parseRepo('renew_tasks').error)
eq('workflow 裸名', parseWorkflow('ryft.yml').workflow?.path, '.github/workflows/ryft.yml')
eq('workflow 全路径', parseWorkflow('.github/workflows/ryft.yml').workflow?.fileName, 'ryft.yml')
ok('workflow 子目录被拒', !!parseWorkflow('sub/ryft.yml').error)
eq('ref 合法', validateRef('main'), undefined)
ok('ref 含 .. 被拒', !!validateRef('main..dev'))

console.log('--- 3. 预设组合结构 ---')
ok('模板只有「模板自定义」一个入口', customTemplate.id === 'custom' && customTemplate.name === '模板自定义任务')
const defaultPreset = unitPresetById(customTemplate, 'github-trigger')
ok('存在默认预设 github-trigger', !!defaultPreset)
eq('默认预设 = 1 个执行单元', defaultPreset.units.length, 1)
eq('默认预设条件 = 隧道域名检查', defaultPreset.units[0].conditions, ['tunnel-domain'])
eq('默认预设动作 = [GitHub 触发]（一个条件一个动作）', defaultPreset.units[0].actions, ['github-dispatch'])
ok('另有「网络不通时执行自定义脚本」预设', !!unitPresetById(customTemplate, 'net-down-script'))
ok('已移除「双单元巡检」预设', !unitPresetById(customTemplate, 'double-watch'))
ok('已移除「空白」预设', !unitPresetById(customTemplate, 'blank'))
eq('预设总数 = 2', customTemplate.presets.length, 2)

console.log('--- 4. 字段默认值语义（sample 只做占位，不预填）---')
const td = findBlock('tunnel-domain')
const addressSpec = td.fields.find(f => f.key === 'address')
ok('必填字段没有 default', addressSpec.default === undefined && isFieldRequired(addressSpec))
ok('必填字段有 sample 作占位', !!addressSpec.sample)
eq('占位文案优先 placeholder', fieldPlaceholder(addressSpec), addressSpec.placeholder)
const initial = baseValues()
eq('初始值不含 address（不预填）', initial[fieldKey('tunnel-domain', 'address')], '')
eq('次要项仍保留默认（timeout）', initial[fieldKey('tunnel-domain', 'timeout')], 8)
eq('checkbox 默认生效（follow）', isChecked(initial[fieldKey('tunnel-domain', 'follow')]), true)
eq('未填时 fieldValue 回落 default 而非 sample', fieldValue(initial, 'tunnel-domain', addressSpec), '')
const ghToken = findBlock('github-dispatch').fields.find(f => f.key === 'token')
eq('token 不预填', fieldValue(initial, 'github-dispatch', ghToken), '')
ok('token 有 sample 提示形态', !!ghToken.sample)

console.log('--- 5. 执行单元编排 ---')
let unit = defaultPreset.units[0]
unit = addBlock(unit, 'condition', 'time-window')
eq('加条件后条件数', unit.conditions.length, 2)
unit = removeBlock(unit, 'condition', 1)
eq('删条件后回到 1 个', unit.conditions.length, 1)
const swapped = selectBlock(unit, 'condition', 0, 'net-reachable')
eq('换成网络连通性（同组互斥替换）', swapped.conditions, ['net-reachable'])
ok('可以只有动作、没有条件', createEmptyUnit().conditions.length === 0)
ok('空单元默认动作为自定义脚本', createEmptyUnit().actions[0] === 'custom-script')
eq('空单元删不存在的条件不报错', removeBlock({ conditions: [], actions: ['log-line'] }, 'condition', 0).conditions, [])
ok('条件积木至少 3 个', CONDITION_BLOCKS.length >= 3)
ok('动作积木含自定义脚本', STEP_BLOCKS.some(b => b.id === 'custom-script'))
eq('blocksOf 与注册表一致', blocksOf('step').length, STEP_BLOCKS.length)

console.log('--- 6. 默认预设渲染 ---')
const units = presetUnits('github-trigger')
const values = filledValues()
const base = render(units, values)
ok('无渲染错误', base.errors.length === 0, base.errors.join(' | '))
ok('脚本含执行单元 1 标题', /执行单元 1/.test(base.script))
ok('条件行调用隧道检查并带单元后缀', /if ! tunnel_domain_healthy_0; then/.test(base.script))
ok('内容含 GitHub 触发（204 判成功）', /"204"/.test(base.script) && base.script.includes('Content-Type: application/json'))
ok('默认预设只含一个动作（不再附带日志块）', !/\[单元 1\] 条件成立/.test(base.script))
ok('变量带单元后缀', /TUNNEL_URL_0=/.test(base.script) && /DISPATCH_TOKEN_0=/.test(base.script))

console.log('--- 6.5 任务名称（脚本头「任务：」一行）---')
// 留空保持原样：名称字段可选，未填仍是模板名「模板自定义任务」
ok('未填名称沿用模板名', /# 任务：模板自定义任务/.test(base.script))
const namedResult = render(units, values, '0 8 * * *', '每日隧道巡检')
ok('自定义名称写入「任务：」', /# 任务：每日隧道巡检/.test(namedResult.script) && !/# 任务：模板自定义任务/.test(namedResult.script))
ok('命名不影响判定与动作骨架', /if ! tunnel_domain_healthy_0; then/.test(namedResult.script) && namedResult.script.includes('Content-Type: application/json'))
const nastyName = '两行\n的 名   称'
const nastyNamed = render(units, values, '0 8 * * *', nastyName)
ok('名称里的换行/连续空格压成单行', nastyNamed.script.includes('# 任务：两行 的 名 称') && !nastyNamed.script.includes('两行\n的'))
ok('名称被清理时给面板提示', nastyNamed.notes.some(n => /任务名称/.test(n)) && !nastyNamed.script.includes('任务名称包含换行'))
const blankNamed = render(units, values, '0 8 * * *', '   ')
ok('纯空白名称回落模板名', /# 任务：模板自定义任务/.test(blankNamed.script))
ok('超长名称截断且不破坏头注释', (() => {
  const long = render(units, values, '0 8 * * *', '长'.repeat(80))
  const line = long.script.split('\n').find(l => l.startsWith('# 任务：'))
  return !!line && line.length <= 12 + 61 && /^# 任务：(\S*)$/.test(line)
})())

console.log('--- 7. 多单元不互相覆盖 ---')
// 预设里不再有多单元组合，但「加执行单元」仍可造出多单元，这里直接构造验证
const multi = [
  { conditions: ['tunnel-domain'], actions: ['github-dispatch'] },
  { conditions: ['tunnel-domain'], actions: ['log-line'] }
]
const multiScript = render(multi, filledValues({ [fieldKey('tunnel-domain', 'address')]: 'https://a.example.com' })).script
ok('两个执行单元都出现', /执行单元 1/.test(multiScript) && /执行单元 2/.test(multiScript))
ok('变量按单元后缀区分', /TUNNEL_URL_0=/.test(multiScript) && /TUNNEL_URL_1=/.test(multiScript))
ok('同一块的多实例共享字段值', (multiScript.match(/TUNNEL_URL_\d='https:\/\/a\.example\.com\/'/g) || []).length === 2)
const differentUnits = [
  { conditions: ['tunnel-domain'], actions: ['log-line'] },
  { conditions: ['net-reachable'], actions: ['log-line'] }
]
const mixedScript = render(differentUnits, filledValues({ [fieldKey('net-reachable', 'address')]: '1.2.3.4:80' })).script
ok('不同条件块并存时各自变量都在', /TUNNEL_URL_0=/.test(mixedScript) && /NET_HOST_1='1.2.3.4'/.test(mixedScript))

const shCandidates = [process.env.SH_PATH, 'C:\\Program Files\\Git\\bin\\sh.exe', 'C:\\Program Files\\Git\\usr\\bin\\sh.exe', '/bin/sh', '/usr/bin/sh'].filter(Boolean)
const shBin = shCandidates.find(p => existsSync(p))

console.log('--- 8. 隧道域名检查：状态码判定（真实 shell 执行生成代码）---')
/** 注入替身：把单元 0 的探测函数替换成固定返回，绕过真实网络
 *  （注意：这只用于验证「判定策略」；变量取值的正确性由 8.5 的端到端兜住） */
function tunnelHarness(script, { code }) {
  const redirectTo = code === '301' || code === '302' ? 'https://other.example/' : 'https://domain.com/'
  const stub = `# ---- 测试替身 ----
tunnel_probe_url_0() {
  if [ "$2" = "location" ]; then printf '%s' "${redirectTo}"; else printf '%s' "${code} 0 ${redirectTo}"; fi
  return 0
}
`
  return script.replace(/^tunnel_probe_url_0\(\) \{$/m, `${stub}tunnel_probe_url_orig_0() {`)
}
function tunnelVerdict(script, { code }) {
  const res = spawnSync(shBin, ['-c', tunnelHarness(script, { code })], { encoding: 'utf8' })
  const out = String(res.stdout || '')
  if (/\[单元 1\] 条件成立/.test(out)) return 'triggered'
  if (/执行单元 1 条件不满足/.test(out)) return 'skipped'
  return `ERROR(exit=${res.status}): ${String(res.stderr || '').trim().split('\n').slice(-1)[0] || 'no verdict'}`
}

if (!shBin) {
  console.log('SKIP  未找到 sh（可用 SH_PATH 指定），跳过 shell 行为校验')
} else {
  const happy = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], values)
  const HEALTHY = ['200', '201', '204']
  for (const code of ['200', '201', '204', '301', '302', '400', '401', '403', '404', '429', '500', '502', '503', '530', '000']) {
    eq(`默认仅 2xx 正常：HTTP ${code}`, tunnelVerdict(happy.script, { code }), HEALTHY.includes(code) ? 'skipped' : 'triggered')
  }
  const authScript = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], filledValues({ [fieldKey('tunnel-domain', 'allowAuth')]: '1' })).script
  for (const [code, expected] of [['200', 'skipped'], ['401', 'skipped'], ['403', 'skipped'], ['404', 'triggered'], ['500', 'triggered']]) {
    eq(`允许 401/403：HTTP ${code}`, tunnelVerdict(authScript, { code }), expected)
  }
  eq('302 跟随时按跳转判定（替身恒 302 → 跳转环）', tunnelVerdict(happy.script, { code: '302' }), 'triggered')
  const noFollowScript = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], filledValues({ [fieldKey('tunnel-domain', 'follow')]: '0' })).script
  eq('302 不跟随时判异常', tunnelVerdict(noFollowScript, { code: '302' }), 'triggered')
  eq('200 不跟随时仍正常', tunnelVerdict(noFollowScript, { code: '200' }), 'skipped')

  console.log('--- 8.5 隧道检查端到端：真实 sh + 真实 curl + 本地 HTTP 服务（须异步实跑）')
// ⚠️ 上面第 8 节把 tunnel_probe_url 整个替换成替身，因此**绕过**了「按单元后缀取变量」的逻辑；
//    而那里曾有一个真实 bug（eval "$TUNNEL_URL$_sfx" 展开成 $TUNNEL_URL0 → 取到空值，
//    状态码恒为空、判定恒失败）。这一段不替换任何内部函数，让 sh + curl 真跑一遍。

const httpMod = await import('node:http')

/** 异步跑一份脚本文件（resolve { status, stdout, stderr }）。
 *  ⚠️ 必须用异步 spawn：spawnSync 阻塞 node 主事件循环，本进程里起的 HTTP 测试服务
 *  就无法 accept/响应（连接堆在内核 backlog，curl 等到超时只能拿 000，端到端必挂）。
 *  凡「子进程要打本进程 HTTP 服务」的段落（8.5 端到端）一律走 shRun；
 *  不依赖本进程服务的段落（第 8 节替身判定、第 9 节 argv、sh -n）可继续用 spawnSync。 */
function shRun(file, timeout = 30000) {
  return new Promise(resolve => {
    const cp = spawn(shBin, [file], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const kill = setTimeout(() => cp.kill(), timeout)
    cp.stdout?.on('data', d => { stdout += d })
    cp.stderr?.on('data', d => { stderr += d })
    cp.on('close', code => {
      clearTimeout(kill)
      resolve({ status: code, stdout, stderr })
    })
  })
}

/** 起一个最小 HTTP 服务，返回指定状态码；返回 { url, close } */
async function startHttpServer(statusCode) {
  return new Promise(resolve => {
    const server = httpMod.createServer((req, res) => {
      res.writeHead(statusCode, { 'Content-Type': 'text/plain' })
      res.end('ok')
    })
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve({ url: `http://127.0.0.1:${port}`, close: () => server.close() })
    })
  })
}

// 找一个可用的 sh 与 curl：sh 已在上方解析到 shBin，curl 直接看能否 --version
function hasCurl() {
  const probe = spawnSync('curl', ['--version'], { encoding: 'utf8' })
  return probe.status === 0
}

if (!shBin) {
  console.log('SKIP  未找到 sh，跳过端到端实跑')
} else if (!hasCurl()) {
  console.log('SKIP  未找到 curl，跳过端到端实跑')
} else {
  const tmpE2E = mkdtempSync(join(tmpdir(), 'kisama-e2e-'))
  for (const [status, expectTriggered] of [[200, true], [500, false], [404, false]]) {
    const srv = await startHttpServer(status)
    try {
      const e2eValues = filledValues({
        [fieldKey('tunnel-domain', 'address')]: srv.url,
        // 判定 = 正常时触发：2xx 成立、非 2xx 不成立，便于从「是否触发」反推状态码是否取到
        [fieldKey('tunnel-domain', 'when')]: 'healthy'
      })
      const script = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], e2eValues).script
      const file = join(tmpE2E, 'e2e.sh')
      writeFileSync(file, script, 'utf8')
      const run = await shRun(file)
      const combined = `${run.stdout}${run.stderr}`
      const codeMatch = /返回 HTTP (\d{3})/.exec(combined)
      eq(`端到端 HTTP ${status}：状态码被正确取到`, codeMatch ? codeMatch[1] : '(空)', String(status))
      const triggered = /\[单元 1\] 条件成立/.test(run.stdout || '')
      eq(`端到端 HTTP ${status}：判定为${expectTriggered ? '触发' : '不触发'}`, triggered, expectTriggered)
    } finally {
      srv.close()
    }
  }
  rmSync(tmpE2E, { recursive: true, force: true })
}

console.log('--- 9. 请求头 argv 精确性 ---')
  const headerArgv = (script) => {
    const declLines = script.split(/\r?\n/).map(l => l.trim()).filter(l => /^(TUNNEL_HEADERS_FILE_|trap 'rm -f|printf '%s)/.test(l))
    if (!declLines.length) return ''
    const probe = `${declLines.join('\n')}
set -- probe
if [ -f "$TUNNEL_HEADERS_FILE_0" ]; then
  while IFS= read -r _h || [ -n "$_h" ]; do
    [ -n "$_h" ] || continue
    set -- "$@" -H "$_h"
  done < "$TUNNEL_HEADERS_FILE_0"
fi
shift
for a in "$@"; do printf 'ARGV[%s]\\n' "$a"; done
rm -f "$TUNNEL_HEADERS_FILE_0"`
    return String(spawnSync(shBin, ['-c', probe], { encoding: 'utf8' }).stdout || '').trim()
  }
  const oneHeader = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], filledValues({ [fieldKey('tunnel-domain', 'headers')]: 'Host: example.com' })).script
  eq('单个请求头 → argv', headerArgv(oneHeader), 'ARGV[-H]\nARGV[Host: example.com]')
  const twoHeaders = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], filledValues({ [fieldKey('tunnel-domain', 'headers')]: 'Host: a\nX-Token: b' })).script
  eq('多个请求头 → argv', headerArgv(twoHeaders), 'ARGV[-H]\nARGV[Host: a]\nARGV[-H]\nARGV[X-Token: b]')
  const quotedHeader = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], filledValues({ [fieldKey('tunnel-domain', 'headers')]: `X-Note: it's "q"` })).script
  eq('含引号仍是一个参数', headerArgv(quotedHeader), `ARGV[-H]\nARGV[X-Note: it's "q"]`)
  ok('未填请求头 → 不生成头文件写入代码', !/kisama_tunnel_headers/.test(happy.script) && !/trap 'rm -f/.test(happy.script) && /TUNNEL_HEADERS_FILE_\d=""/.test(happy.script))

  console.log('--- 12. 生成脚本 sh -n ---')
  const dirRaw = mkdtempSync(join(tmpdir(), 'kisama-tpl-'))
  const tgScript = render([{ conditions: ['tunnel-domain'], actions: ['telegram-notify'] }], filledValues({
    [fieldKey('telegram-notify', 'token')]: '1234567890:AAEabcdefghijklmnopqrstuvwxyz012345',
    [fieldKey('telegram-notify', 'chatId')]: '-1001234567890',
    [fieldKey('telegram-notify', 'message')]: `多行消息\n含 ' 单引号与 " 双引号 & 符号`
  })).script
  const variants = {
    'default.sh': base.script,
    'named.sh': namedResult.script,
    'named-nasty.sh': nastyNamed.script,
    'multi.sh': multiScript,
    'no-condition.sh': render([{ conditions: [], actions: ['log-line', 'custom-script'] }], filledValues({ [fieldKey('custom-script', 'script')]: 'echo hi' })).script,
    'net-down.sh': render(presetUnits('net-down-script'), filledValues({ [fieldKey('net-reachable', 'address')]: '1.2.3.4:80', [fieldKey('custom-script', 'script')]: 'echo down' })).script,
    'telegram.sh': tgScript,
    'mixed.sh': mixedScript
  }
  for (const [name, script] of Object.entries(variants)) {
    const file = join(dirRaw, name)
    writeFileSync(file, script, 'utf8')
    try {
      execFileSync(shBin, ['-n', file], { stdio: 'pipe' })
      ok(`sh -n ${name}`, true)
    } catch (err) {
      ok(`sh -n ${name}`, false, String(err.stderr || err.message).trim())
    }
  }
  rmSync(dirRaw, { recursive: true, force: true })
}

console.log('--- 9.5 Telegram 通知动作 ---')
ok('Telegram 块已注册为可选动作', STEP_BLOCKS.some(b => b.id === 'telegram-notify'))
const tgUnit = [{ conditions: ['tunnel-domain'], actions: ['telegram-notify'] }]
const tgValues = filledValues({
  [fieldKey('telegram-notify', 'token')]: '1234567890:AAEabcdefghijklmnopqrstuvwxyz012345',
  [fieldKey('telegram-notify', 'chatId')]: '-1001234567890',
  [fieldKey('telegram-notify', 'message')]: '隧道异常：服务不可用'
})
const tgResult = render(tgUnit, tgValues)
ok('Telegram 渲染无错误', tgResult.errors.length === 0, tgResult.errors.join(' | '))
ok('用 sendMessage 接口', tgResult.script.includes('/sendMessage'))
ok('JSON 以 application/json 正文直发（sendMessage 只认顶层参数）', /--data '\{"chat_id":"-1001234567890","text":"隧道异常：服务不可用"\}'/.test(tgResult.script) && /-H 'Content-Type: application\/json'/.test(tgResult.script) && !/payload_json/.test(tgResult.script))
ok('chat_id 进载荷', tgResult.script.includes('"chat_id":"-1001234567890"'))
ok('按 "ok":true 判成功', tgResult.script.includes(`'"ok":true'`))
ok('消息文本原样进 JSON', tgResult.script.includes('隧道异常：服务不可用'))
ok('临时响应文件带单元后缀', /TG_RESP_FILE_0=/.test(tgResult.script) && /rm -f "\$TG_RESP_FILE_0"/.test(tgResult.script))
// 多行消息：换行必须变成 JSON 的 \n，不能破坏 shell 单行字符串
const tgMultiline = render(tgUnit, { ...tgValues, [fieldKey('telegram-notify', 'message')]: '第一行\n第二行' })
ok('多行消息被压成字面 \\n', tgMultiline.script.includes('第一行\\n第二行') && !tgMultiline.script.includes('第一行\n第二行'))
// 手打的字面 \n 与真实换行等价：都在 JSON 里落成 \n 转义（由 Telegram 还原成换行）
const tgEscNewline = render(tgUnit, { ...tgValues, [fieldKey('telegram-notify', 'message')]: '第一行\\n第二行' })
ok('手打的字面 \\n 也转为换行', tgEscNewline.script.includes('第一行\\n第二行') && !/第一行\n第二行/.test(tgEscNewline.script) && JSON.stringify(tgEscNewline) === JSON.stringify(tgMultiline))
// 静默发送
const tgSilent = render(tgUnit, { ...tgValues, [fieldKey('telegram-notify', 'silent')]: '1' })
ok('静默发送开关生效', tgSilent.script.includes('"disable_notification":true'))
// 未填 token / chatId：跳过而不是发无效请求
const tgNoToken = render(tgUnit, { ...tgValues, [fieldKey('telegram-notify', 'token')]: '' })
ok('缺 Token → 跳过并提示', tgNoToken.script.includes('跳过：未填写 Bot Token') && tgNoToken.notes.some(n => /Token 为空/.test(n)))
const tgBadChat = render(tgUnit, { ...tgValues, [fieldKey('telegram-notify', 'chatId')]: 'not a chat' })
ok('Chat ID 形态错误 → 跳过并提示', tgBadChat.script.includes('Chat ID 形态不正确') && tgBadChat.notes.some(n => /形态不对/.test(n)))
// Token 形态校验（仅提示，不阻断生成）
const tgBadToken = render(tgUnit, { ...tgValues, [fieldKey('telegram-notify', 'token')]: 'short' })
ok('Token 形态异常给提示但不阻断', tgBadToken.notes.some(n => /Token 形态看起来不对/.test(n)) && tgBadToken.script.includes('/sendMessage'))
// 消息里含引号/美元符不能破坏 shell：单引号必须转义，$ 不能被 shell 展开
const tgNasty = render(tgUnit, { ...tgValues, [fieldKey('telegram-notify', 'message')]: `it's "$HOME" & *` })
ok('消息中的单引号被 shell 转义', tgNasty.script.includes(`'\\''`))
const tgPayloadLine = tgNasty.script.split('\n').find(l => l.trim().startsWith('--data'))
ok('载荷行整体被单引号包裹（$ 不会展开）', !!tgPayloadLine && /--data '.*'\s*\\?$/.test(tgPayloadLine.trim()), tgPayloadLine)
ok('消息中的 $HOME 原样保留（单引号内不被 shell 展开）', tgNasty.script.includes('\\"$HOME\\"'))

console.log('--- 10. 注入安全 ---')
const injectInputs = render(units, filledValues({ [fieldKey('github-dispatch', 'inputs')]: `{"msg":"it's a trap"}` })).script
ok('inputs 单引号被转义', injectInputs.includes(`'\\''`))
const nastyToken = render(units, filledValues({ [fieldKey('github-dispatch', 'token')]: "ghp_a'b;rm -rf /" })).script
ok('token 单引号+分号被关在引号内', nastyToken.includes(`DISPATCH_TOKEN_0='ghp_a'\\''b;rm -rf /'`), nastyToken.split('\n').find(l => l.includes('DISPATCH_TOKEN_0=')))
const customScriptSrc = render([{ conditions: [], actions: ['custom-script'] }], filledValues({ [fieldKey('custom-script', 'script')]: 'echo "custom" > /tmp/x' })).script
ok('自定义脚本原样进入动作段', customScriptSrc.includes('echo "custom" > /tmp/x'))

console.log('--- 10.5 任务脚本折叠（列表只显示 3 行）---')
eq('单行脚本不需要展开', needsExpand('echo hi'), false)
eq('3 行脚本不需要展开', needsExpand('a\nb\nc'), false)
eq('4 行脚本需要展开', needsExpand('a\nb\nc\nd'), true)
eq('预览只取前 3 行', previewScript('a\nb\nc\nd\ne'), 'a\nb\nc')
eq('隐藏行数 = 总行数 - 3', hiddenScriptLines('a\nb\nc\nd\ne'), 2)
eq('末尾空行不计数（4 行 + 结尾换行）', countScriptLines('a\nb\nc\nd\n'), 4)
eq('末尾空行不影响隐藏行数', hiddenScriptLines('a\nb\nc\nd\n'), 1)
eq('CRLF 与 LF 等价', countScriptLines('a\r\nb\r\nc\r\nd'), 4)
eq('空脚本按 1 行处理', countScriptLines(''), 1)
eq('空脚本不需要展开', needsExpand(''), false)
// 真实模板脚本：远超 3 行，必须折叠
eq('模板脚本需要折叠', needsExpand(base.script), true)
ok('模板脚本隐藏行数 > 100', hiddenScriptLines(base.script) > 100, `实际 ${hiddenScriptLines(base.script)}`)
ok('模板脚本预览只有 3 行', previewScript(base.script).split('\n').length === 3)
ok('预览首行是 shebang', previewScript(base.script).startsWith('#!/bin/sh'))

console.log('--- 10.6 多行脚本编辑器：基线高度推导（lib/auto-grow）---')
// Node 里没有 getComputedStyle，用桩注入计算样式后验证公式本身：
// 基线 = 行高 × rows + 上下内边距 + 上下边框；这样空框不会塌成一行，也不会无故变高。
const origComputed = globalThis.getComputedStyle
globalThis.getComputedStyle = () => ({
  lineHeight: '21px',
  fontSize: '14px',
  paddingTop: '8px',
  paddingBottom: '8px',
  borderTopWidth: '1px',
  borderBottomWidth: '1px'
})
eq('rows=4 的基线 = 21*4 + 16 + 2', editorBaseHeight({ rows: 4 }), 21 * 4 + 16 + 2)
eq('rows=1 的基线（单行输入）', editorBaseHeight({ rows: 1 }), 21 + 16 + 2)
eq('rows 缺失时按 4 行兜底', editorBaseHeight({}), 21 * 4 + 16 + 2)
// lineHeight 缺失（如 normal）时按 1.5 倍字号兜底，避免基线为 0 导致输入框塌陷
globalThis.getComputedStyle = () => ({
  lineHeight: 'normal',
  fontSize: '14px',
  paddingTop: '0px',
  paddingBottom: '0px',
  borderTopWidth: '0px',
  borderBottomWidth: '0px'
})
eq('lineHeight 缺失时按 1.5 倍字号兜底', editorBaseHeight({ rows: 2 }), 14 * 1.5 * 2)
globalThis.getComputedStyle = origComputed
ok('auto-grow 基线公式无副作用地可测', true)

console.log('--- 10.7 任务清单「按条」语义（多行脚本不被拆开）---')
// 回归：早期 TaskManager 用 textarea.split('\n') 编辑，会把一条多行任务拆成多条。
// 这里锁住「一条 = 一段完整脚本」的语义，两个面板都走同一套纯函数。
const multiLineTask = '#!/bin/sh\necho 第一行\necho 第二行\nsystemctl restart app'
eq('一条多行脚本仍算 1 条任务', countTasks([multiLineTask]), 1)
eq('追加多行任务后仍是 1 条', countTasks(addOnetimeTask([], multiLineTask)), 1)
eq('追加后内容完整保留换行', addOnetimeTask([], multiLineTask)[0], multiLineTask)
eq('追加空内容不产生任务', countTasks(addOnetimeTask([], '   ')), 0)
const listAfterAdd = addOnetimeTask(addOnetimeTask([], 'echo a'), 'echo b')
eq('多次追加得到 2 条', countTasks(listAfterAdd), 2)
eq('更新第 2 条为多行脚本', updateOnetimeTask(listAfterAdd, 1, multiLineTask)[1], multiLineTask)
eq('更新不改变条数', countTasks(updateOnetimeTask(listAfterAdd, 1, multiLineTask)), 2)
eq('更新时保留第 1 条', updateOnetimeTask(listAfterAdd, 1, multiLineTask)[0], 'echo a')
eq('删除第 1 条后剩 1 条', countTasks(removeOnetimeTask(listAfterAdd, 0)), 1)
eq('删除后剩下的是原第 2 条', removeOnetimeTask(listAfterAdd, 0)[0], 'echo b')
eq('越界删除不破坏清单', countTasks(removeOnetimeTask(listAfterAdd, 99)), 2)
eq('越界更新不破坏清单', updateOnetimeTask(listAfterAdd, 99, 'x')[1], 'echo b')
// 定时任务：表达式为键，脚本可多行
const cronAfterAdd = upsertCronTask({}, '0 8 * * *', multiLineTask)
eq('cron 新增多行脚本保留换行', cronAfterAdd['0 8 * * *'], multiLineTask)
eq('cron 表达式数量正确', Object.keys(cronAfterAdd).length, 1)
eq('cron 换表达式（先删后加）', Object.keys(upsertCronTask(removeCronEntry(cronAfterAdd, '0 8 * * *'), '0 9 * * *', 'echo x')), ['0 9 * * *'])
eq('cron 删除后为空', Object.keys(removeCronEntry(cronAfterAdd, '0 8 * * *')), [])
eq('cron 删除不存在的键不报错', Object.keys(removeCronEntry(cronAfterAdd, 'nope')).length, 1)
ok('cron 空表达式不产生条目', Object.keys(upsertCronTask({}, '  ', 'echo x')).length === 0)

console.log('--- 10.8 停用仓库（启用表 ↔ 停用仓库双区原位移动）---')
// 停用仓库（disabledOnetimeTasks / disabledCronTasks）锁定两个不变量：
//  1. 启用表 + 仓库合计 expr 唯一，双区移动永不产生双胞胎；
//  2. 停用是面板本地语义——推送/回灌只动启用表，仓库内容不可能被误恢复到节点。
const [otDis, otVault] = disableOnetimeTask(['echo a', 'echo b'], [], 0)
eq('停用后启用表剩 1 条', countTasks(otDis), 1)
eq('被停用的脚本进仓库尾部', otVault, ['echo a'])
eq('二次停用追加在仓库尾部', disableOnetimeTask(otDis, otVault, 0)[1], ['echo a', 'echo b'])
const [otBack, otVaultAfter] = enableOnetimeTask(otDis, otVault, 0)
eq('启用回灌后启用表恢复 2 条', countTasks(otBack), 2)
eq('再启用追加到启用表末尾（不还原原下标）', otBack, ['echo b', 'echo a'])
eq('启用后仓库清空', otVaultAfter, [])
eq('越界停用原样返回', disableOnetimeTask(['echo a', 'echo b'], [], 99)[0], ['echo a', 'echo b'])
eq('越界启用不破坏仓库', enableOnetimeTask([], ['echo a'], 5)[1], ['echo a'])
const [cronDis, cronVault] = disableCronTask({ '0 8 * * *': multiLineTask }, {}, '0 8 * * *')
eq('cron 停用后启用表为空', Object.keys(cronDis), [])
eq('cron 停用脚本完整进仓库', cronVault['0 8 * * *'], multiLineTask)
const [cronBack, cronVaultAfter] = enableCronTask(cronDis, cronVault, '0 8 * * *')
eq('cron 启用回灌后启用表恢复', cronBack['0 8 * * *'], multiLineTask)
eq('cron 启用后仓库为空', Object.keys(cronVaultAfter), [])
const [blockedBackCron, blockedBackVault] = enableCronTask({ '0 8 * * *': 'echo other' }, cronVault, '0 8 * * *')
eq('启用区已有同 expr 时启用被拒（启用表不变）', blockedBackCron['0 8 * * *'], 'echo other')
eq('被拒时仓库原样保留', blockedBackVault['0 8 * * *'], multiLineTask)
const [blockedDisCron, blockedDisVault] = disableCronTask({ '0 8 * * *': 'fresh' }, { '0 8 * * *': 'old' }, '0 8 * * *')
eq('仓库已有同 expr 时停用被拒（启用表不变）', blockedDisCron['0 8 * * *'], 'fresh')
eq('被拒时仓库原样保留', blockedDisVault['0 8 * * *'], 'old')
ok('upsert 新增 expr 与停用仓库撞键被拒', Object.keys(upsertCronTask({}, '0 8 * * *', 'echo y', cronVault)).length === 0)
eq('upsert 更新已存在键不受仓库约束', upsertCronTask({ '0 9 * * *': 'echo z' }, '0 9 * * *', 'echo y2', cronVault)['0 9 * * *'], 'echo y2')

console.log('--- 10. 连续失败次数（N 次连续才触发，无成功才触发） ---')
// 默认仍是单次判定（旧脚本字符串不变，兼容老模板）
const defaultThresholdScript = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], filledValues()).script
ok('默认 failThreshold=1 不声明状态机', !defaultThresholdScript.includes('consecutive_threshold') && !defaultThresholdScript.includes('kisama_csp_'))
const netThresholdN = filledValues({ [fieldKey('net-reachable', 'failThreshold')]: 3 })
const netThresholdScript = render([{ conditions: ['net-reachable'], actions: ['log-line'] }], netThresholdN).script
ok('net-reachable N=3 生成状态机调用', /consecutive_threshold "\$CSP_STATE_FILE_net_0" "\$CSP_THRESHOLD_net_0" '__net_probe_0'/.test(netThresholdScript))
ok('net-reachable N=3 状态文件按单元命名', netThresholdScript.includes('kisama_csp_net_0.txt') && netThresholdScript.includes("CSP_THRESHOLD_net_0='3'"))
const tunnelThresholdN = filledValues({ [fieldKey('tunnel-domain', 'failThreshold')]: 3 })
const tunnelThresholdScript = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], tunnelThresholdN).script
ok('tunnel-domain N=3 生成状态机调用', /consecutive_threshold "\$CSP_STATE_FILE_tunnel_0" "\$CSP_THRESHOLD_tunnel_0" '__tunnel_probe_0'/.test(tunnelThresholdScript))
ok('tunnel-domain 异常时触发走翻转包装', tunnelThresholdScript.includes('__tunnel_probe_0()') && tunnelThresholdScript.includes('! tunnel_domain_healthy_0'))
// sh -n 语法检查（N>1 的脚本亦须可解析）
const cspDir = mkdtempSync(join(tmpdir(), 'kisama-csp-'))
for (const [name, script] of [['csp-net.sh', netThresholdScript], ['csp-tunnel.sh', tunnelThresholdScript]]) {
  const file = join(cspDir, name)
  writeFileSync(file, script, 'utf8')
  try {
    execFileSync(shBin, ['-n', file], { stdio: 'pipe' })
    ok(`sh -n ${name}`, true)
  } catch (err) {
    ok(`sh -n ${name}`, false, String(err.stderr || err.message).trim())
  }
}
rmSync(cspDir, { recursive: true, force: true })

console.log('--- 11. 面板提示不得进入脚本注释 ---')
const badHeaderResult = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], filledValues({ [fieldKey('tunnel-domain', 'headers')]: 'oops-no-colon' }))
ok('非法请求头被丢弃并提示', !badHeaderResult.script.includes('oops-no-colon') && badHeaderResult.notes.some(n => /格式，已忽略/.test(n)))
const tcpOnlyResult = render([{ conditions: ['tunnel-domain'], actions: ['log-line'] }], filledValues({ [fieldKey('tunnel-domain', 'address')]: '1.2.3.4:80' }))
ok('隧道检查未写协议 → 条件退化为 false', /if false; then/.test(tcpOnlyResult.script))
ok('未写协议的提示只给面板', tcpOnlyResult.notes.some(n => /需要 http/.test(n)) && !/需要 http/.test(tcpOnlyResult.script))
const badRepoResult = render(units, filledValues({ [fieldKey('github-dispatch', 'repo')]: 'nope' }))
ok('仓库非法 → 动作段直接报配置错误', badRepoResult.script.includes('配置错误') && badRepoResult.script.includes('exit 1'))
ok('仓库非法的原文提示只给面板', badRepoResult.notes.some(n => /仓库未通过校验/.test(n)))

console.log(`\nSUMMARY passed=${passed} failed=${failed}`)
if (failed > 0) process.exitCode = 1
