// src/lib/task-templates/render.ts
// 🧩 模板渲染：把「模板 + 执行单元 + 字段值」编译成一段可直接执行的 shell 文本。
// 纯函数、无副作用（只读输入 + new Date 时间戳），便于单测与预览。

import type { TemplateDecl, UnitSpec } from './types'
import { ScriptCtx, composeScript, type CompiledUnit } from './shell'
import { fieldValue, findBlock, type FieldValue } from './registry'

export interface RenderResult {
  script: string
  /** 面板提示（校验类，可能含用户输入原文；不写进脚本） */
  notes: string[]
  errors: string[]
}

export interface RenderInput {
  template: TemplateDecl
  /** 执行单元（顺序即脚本里的执行顺序） */
  units: UnitSpec[]
  values: Record<string, FieldValue>
  /** cron 表达式（runner 为 cron 时用于脚本头注释） */
  cronExpr?: string
  /** 可选任务名称：写进脚本头「任务：」一行；空/未填沿用 template.name */
  taskName?: string
}

export function renderTemplate(input: RenderInput): RenderResult {
  const { template, units, values } = input
  const errors: string[] = []
  const ctxs: ScriptCtx[] = []

  // 所有可能用到的块的字段值（键为 `${blockId}.${fieldKey}`，块通过 ctx.v(key) 读自己的字段）
  const blockValues: Record<string, FieldValue> = {}
  const usedBlocks = new Set<string>()
  for (const unit of units) {
    unit.conditions.forEach(id => usedBlocks.add(id))
    unit.actions.forEach(id => usedBlocks.add(id))
  }
  for (const blockId of usedBlocks) {
    const block = findBlock(blockId)
    if (!block) {
      errors.push(`未知的积木「${blockId}」，已忽略`)
      continue
    }
    for (const spec of block.fields) {
      blockValues[`${blockId}.${spec.key}`] = fieldValue(values, blockId, spec)
    }
  }

  const compiled: CompiledUnit[] = []
  units.forEach((unit, unitIndex) => {
    const unitKey = String(unitIndex)
    const conditions: CompiledUnit['conditions'] = []
    const actions: CompiledUnit['actions'] = []

    // 条件先渲染、动作后渲染：保证 declare 顺序稳定（工具函数在前）
    for (const blockId of unit.conditions) {
      const block = findBlock(blockId)
      if (!block) continue
      const ctx = new ScriptCtx(blockId, blockValues, unitKey)
      ctxs.push(ctx)
      const expr = block.render(ctx).trim()
      if (!expr) {
        errors.push(`单元 ${unitIndex + 1} 的条件「${block.title}」未生成有效判断，已忽略`)
        continue
      }
      conditions.push({ id: block.id, title: block.title, expr })
    }
    for (const blockId of unit.actions) {
      const block = findBlock(blockId)
      if (!block) continue
      const ctx = new ScriptCtx(blockId, blockValues, unitKey)
      ctxs.push(ctx)
      const code = block.render(ctx).trim()
      if (!code) {
        errors.push(`单元 ${unitIndex + 1} 的动作「${block.title}」未生成内容，已忽略`)
        continue
      }
      actions.push({ id: block.id, title: block.title, code })
    }

    if (actions.length === 0) {
      errors.push(`执行单元 ${unitIndex + 1} 没有动作，该单元不会做任何事（已跳过）`)
      return
    }
    compiled.push({ index: unitIndex + 1, conditions, actions })
  })

  // 合并各块声明（ScriptCtx 内部按函数去重；变量名已带单元后缀）
  const merged = new ScriptCtx('', blockValues)
  for (const ctx of ctxs) {
    for (const [name, code] of ctx.exportDecls()) merged.declare(name, code)
    merged.absorbRequires(ctx.exportRequires(), ctx.exportOptional())
    for (const note of ctx.notes) merged.note(note)
    for (const note of ctx.scriptNotes) merged.scriptNote(note)
  }

  // 任务名称：头注释「任务：」必须是单行——换行/制表符压成空格、连续空格并一、超长截断；
  // 只被静默处理的场景（纯首尾空白）不提示，结构性改动时给面板一条提示。
  const rawName = String(input.taskName ?? '')
  const cleanedName = rawName.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 60)

  const runnerLabel = input.cronExpr ? `定时任务（cron: ${input.cronExpr}）` : '启动任务（节点启动时执行）'
  if (cleanedName && cleanedName !== rawName.trim()) {
    merged.note('任务名称包含换行/制表符或超出 60 字，已压缩截断成单行（脚本头「任务：」只能是一行注释）')
  }
  const script = composeScript({
    title: cleanedName || template.name,
    runnerLabel,
    requiresBlock: merged.renderRequires(),
    declsBlock: merged.renderDecls(),
    units: compiled,
    notes: merged.scriptNotes
  })

  return { script, notes: merged.notes, errors }
}
