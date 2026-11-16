// src/lib/task-templates/shell.ts
// 🐚 生成脚本的公共部件：转义、依赖检查、条件骨架、说明注释。
// 所有块共用这里的实现，避免每个模板各写一套转义/判错逻辑。

import type { RenderCtx, ShellEscape } from './types'

/**
 * 「连续 N 次判定」公共状态机（无后缀全局函数）：让条件块的单次判定带防抖——
 * 「中间出现一次反侧结果就清零，触发侧连续出现 N 次才成立」。
 *
 * 形态：
 *   consecutive_threshold "$<stateVar>" "$<thresholdVar>" '<probeFn>' '<label>'
 *
 * - 探测函数名是生成期写死的字面量（不 eval、不动态查表）；
 * - 状态落在节点本地状态文件，跨任务运行持久化（与 Argo 隧道连续失败计数同理）；
 * - ⚠️ 单次探测必须在执行之前捕获 `$?`：状态机先 `_csp_rc=$?`，再依据该返回值计数。
 *    不能 `if "$probe"; then ...; fi` 跑探测后再用 `$?`——`if` 已把探测结果消费掉，
 *    回到`$?`变成了`if` 自身的退出码（恒 0），计数恒走“成功路径”导致触发永不成立。
 */
export function consecutiveThresholdFunction(): string {
  return `consecutive_threshold() {
  _csp_state="$1"
  _csp_threshold="$2"
  _csp_probe="$3"
  _csp_label="$4"
  mkdir -p "$(dirname "$_csp_state")" 2>/dev/null
  _csp_prev="0"
  if [ -r "$_csp_state" ]; then
    _csp_prev=$(cat "$_csp_state" 2>/dev/null)
  fi
  case "$_csp_prev" in ''|*[!0-9]*) _csp_prev=0 ;; esac
  # 单次探测（生成期写死的无参函数名）；找不到时视为触发侧信号
  if command -v "$_csp_probe" >/dev/null 2>&1; then
    "$_csp_probe"
    _csp_rc=$?
  else
    _csp_rc=0
  fi
  if [ "$_csp_rc" -eq 0 ]; then
    _csp_count=$((_csp_prev + 1))
    printf '%s' "$_csp_count" > "$_csp_state"
    if [ "$_csp_count" -ge "$_csp_threshold" ]; then
      echo "[$(date '+%F %T')] $_csp_label: 连续 $_csp_count/$_csp_threshold 次，已达阈值" >&2
    else
      echo "[$(date '+%F %T')] $_csp_label: 连续 $_csp_count/$_csp_threshold 次（未达阈值）" >&2
    fi
    [ "$_csp_count" -ge "$_csp_threshold" ]
    return $?
  fi
  printf '%s' "0" > "$_csp_state"
  echo "[$(date '+%F %T')] $_csp_label: 本次反侧结果，连续计数清零" >&2
  return 1
}`
}

/** RenderCtx 包装：声明全局状态机（`consecutive_threshold`，幂等、无单元后缀）。 */
export function declareConsecutiveThreshold(ctx: RenderCtx): void {
  ctx.declare('consecutive_threshold', consecutiveThresholdFunction())
}

export interface ConsecutiveThresholdVars {
  state: string
  thresholdVar: string
}

export function consecutiveThresholdVars(ctx: RenderCtx, slug: string, threshold: number): ConsecutiveThresholdVars {
  const stateVar = ctx.varName(`CSP_STATE_FILE_${slug}`)
  const thresholdVar = ctx.varName(`CSP_THRESHOLD_${slug}`)
  const name = `kisama_csp_${slug}_${ctx.unit || '0'}.txt`
  ctx.declare(
    `consecutive-threshold:vars:${slug}:${ctx.unit}`,
    [
      `${stateVar}="\${TMPDIR:-/tmp}/${name}"`,
      `${thresholdVar}='${Math.max(1, Math.floor(threshold))}'`
    ].join('\n')
  )
  ctx.scriptNote(`连续计数状态在节点本地 ${name}（触发侧连续 N 次才成立，中间出现反侧一次清零）`)
  return { state: stateVar, thresholdVar }
}

/**
 * 把探测包装成带阈值的条件表达式（阈值须 >1）。
 * `probeFn` 是生成期写死的函数名（不接受自由文本）。
 */
export function consecutiveThresholdCall(ctx: RenderCtx, opts: { slug: string; threshold: number; probeFn: string; label: string }): string {
  declareConsecutiveThreshold(ctx)
  const { state, thresholdVar } = consecutiveThresholdVars(ctx, opts.slug, opts.threshold)
  return `consecutive_threshold "$${state}" "$${thresholdVar}" '${opts.probeFn}' '${opts.label}'`
}

export const SHELL_ESCAPE: ShellEscape = {
  /** 单引号包裹 + 内部 ' → '\'' ，POSIX sh / bash / dash 通用 */
  sh(value: string): string {
    return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`
  },
  /** JSON 值再套一层 shell 转义，供 curl -d 使用（无变量展开风险） */
  json(value: unknown): string {
    return SHELL_ESCAPE.sh(JSON.stringify(value) ?? 'null')
  }
}

/** 时间戳日志语句。消息用双引号承载：shell 会展开其中的 $(date)，中文与双引号由调用方保证不含 " */
export function logLine(message: string): string {
  return `echo "[$(date '+%F %T')] ${message.replace(/"/g, '\\"')}"`
}

/** 条件不满足时的跳过提示（每个执行单元各自一条，便于确认哪个单元被跳过） */
export function skipAndExit(): string {
  return `${logLine('前置条件不满足，跳过本次任务')}; exit 0`
}

/** 说明注释：多行文本逐行加 # 前缀 */
export function comment(lines: string[]): string {
  return lines
    .filter(l => l && l.trim())
    .map(l => `# ${l}`)
    .join('\n')
}

/**
 * 渲染上下文：块只通过它读写，不直接接触表单状态。
 * blockId 把字段键限定在本块作用域内；unit 让同一块的多个实例（不同执行单元）互不覆盖。
 */
export class ScriptCtx implements RenderCtx {
  private decls = new Map<string, string>()
  private required = new Map<string, string | undefined>()
  private optional = new Set<string>()
  /** 面板提示（校验类，可能含用户输入原文，绝不写进脚本） */
  readonly notes: string[] = []
  /** 脚本注释（中性描述） */
  readonly scriptNotes: string[] = []
  private values: Record<string, string | number>
  private blockId: string
  readonly unit: string

  constructor(blockId: string, values: Record<string, string | number>, unit = '') {
    this.blockId = blockId
    this.values = values
    this.unit = unit
  }

  /** 本块自有字段（按块隔离；同一块多单元共享取值，但变量名靠 unit 区分） */
  v(key: string): string {
    const scoped = this.values[`${this.blockId}.${key}`]
    if (scoped !== undefined) return String(scoped ?? '').trim()
    // 带块前缀的键不存在时回落裸键（便于单块直接使用本上下文测试）
    const raw = this.values[key]
    return String(raw ?? '').trim()
  }

  /** 读取其他块的字段（跨块引用，例如动作块要读条件块的探测结果） */
  vOf(blockId: string, key: string): string {
    const raw = this.values[`${blockId}.${key}`]
    return String(raw ?? '').trim()
  }

  n(key: string): number {
    const parsed = Number(this.v(key))
    return Number.isFinite(parsed) ? parsed : 0
  }

  isChecked(key: string): boolean {
    return this.v(key) === '1'
  }

  varName(base: string): string {
    return this.unit ? `${base}_${this.unit}` : base
  }

  sh = SHELL_ESCAPE.sh
  json = SHELL_ESCAPE.json

  declare(name: string, code: string): void {
    // 同一块在多个执行单元里会重复声明同一函数：按「函数名」去重即可（函数已参数化）
    if (!this.decls.has(name)) this.decls.set(name, code)
  }

  requires(cmds: string[], extra?: string[]): void {
    for (const c of cmds) if (c && !this.required.has(c)) this.required.set(c, undefined)
    for (const e of extra ?? []) {
      // extra 形如 'bash:/bin/bash'：命令名 → 检查路径，找不到时才报「缺失 bash」
      const [cmd, path] = e.split(':')
      if (cmd && !this.required.has(cmd)) this.required.set(cmd, path)
    }
  }

  softRequires(cmds: string[]): void {
    for (const c of cmds) if (c) this.optional.add(c)
  }

  note(text: string): void {
    if (text && !this.notes.includes(text)) this.notes.push(text)
  }

  scriptNote(text: string): void {
    if (text && !this.scriptNotes.includes(text)) this.scriptNotes.push(text)
  }

  renderRequires(): string {
    const lines: string[] = []
    // 硬依赖：缺失即退出
    for (const [cmd, path] of this.required) {
      const probe = path
        ? `{ command -v ${cmd} >/dev/null 2>&1 || [ -x ${SHELL_ESCAPE.sh(path)} ]; }`
        : `command -v ${cmd} >/dev/null 2>&1`
      lines.push(`${probe} || { echo '缺少依赖命令: ${cmd}' >&2; exit 1; }`)
    }
    // 软依赖：缺失只告警，交给脚本内部的多级回退处理
    const softOnly = [...this.optional].filter(c => !this.required.has(c))
    if (softOnly.length) {
      const probes = softOnly
        .map(c => `command -v ${c} >/dev/null 2>&1 || MISSING="$MISSING ${c}"`)
        .join('\n')
      lines.push('MISSING=""')
      lines.push(probes)
      lines.push(`[ -z "$MISSING" ] || echo "[$(date '+%F %T')] 可选工具缺失:$MISSING（将使用可用的替代工具）" >&2`)
    }
    return lines.join('\n')
  }

  renderDecls(): string {
    return [...this.decls.values()].join('\n\n')
  }

  /** 供渲染器合并各块的声明（函数名已跨单元去重，变量名已带单元后缀） */
  exportDecls(): Array<[string, string]> {
    return [...this.decls.entries()]
  }

  exportRequires(): Array<[string, string | undefined]> {
    return [...this.required.entries()]
  }

  exportOptional(): string[] {
    return [...this.optional]
  }

  absorbRequires(entries: Array<[string, string | undefined]>, optional: string[]): void {
    for (const [cmd, path] of entries) if (!this.required.has(cmd)) this.required.set(cmd, path)
    for (const c of optional) this.optional.add(c)
  }
}

/** 一个执行单元编译后的产物 */
export interface CompiledUnit {
  /** 单元序号（从 1 开始，用于脚本注释与日志） */
  index: number
  conditions: Array<{ id: string; title: string; expr: string }>
  actions: Array<{ id: string; title: string; code: string }>
}

export interface ComposeInput {
  title: string
  runnerLabel: string
  requiresBlock: string
  declsBlock: string
  /** 脚本级中性说明（写进头部注释） */
  notes: string[]
  units: CompiledUnit[]
}

/** 固定骨架渲染：任何模板生成的脚本结构一致，便于阅读与排查 */
export function composeScript(input: ComposeInput): string {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`

  const out: string[] = []
  out.push('#!/bin/sh')
  out.push(comment([
    `任务：${input.title}`,
    `由面板模板生成（${stamp}），可在命令框中直接修改`,
    `运行时机：${input.runnerLabel}`,
    `执行单元：${input.units.length} 个（单元内条件全部成立才执行该单元的动作）`
  ]))

  if (input.notes.length) {
    out.push('')
    out.push(comment(['说明：', ...input.notes]))
  }

  if (input.requiresBlock) {
    out.push('')
    out.push('# ---- 依赖检查 ----')
    out.push(input.requiresBlock)
  }

  if (input.declsBlock) {
    out.push('')
    out.push('# ---- 条件函数与工具函数 ----')
    out.push(input.declsBlock)
  }

  input.units.forEach((unit) => {
    out.push('')
    out.push(`# ==================== 执行单元 ${unit.index} ====================`)
    if (unit.conditions.length) {
      out.push('# 条件（全部成立才执行本单元动作）')
      unit.conditions.forEach((c, ci) => out.push(`# [${ci + 1}] ${c.title}`))
      out.push(`if ${unit.conditions.map(c => c.expr).join(' && ')}; then`)
    } else {
      out.push('# 无条件：直接执行')
      out.push('if true; then')
    }
    out.push('  # ---- 动作 ----')
    unit.actions.forEach((a, ai) => {
      out.push(`  # [${ai + 1}] ${a.title}`)
      for (const line of a.code.split('\n')) out.push(line ? `  ${line}` : '')
      out.push('')
    })
    if (unit.actions.length) out.pop()
    out.push('else')
    out.push(`  ${logLine(`执行单元 ${unit.index} 条件不满足，跳过`)}`)
    out.push('fi')
  })

  out.push('')
  out.push('exit 0')
  return out.join('\n')
}
