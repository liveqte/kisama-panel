// src/lib/task-templates/registry.ts
// 🧩 积木与模板注册表 —— 唯一需要手改的「索引」。
// 新增条件积木 / 动作积木 / 预设：写好文件后在这里加一行即可，UI 自动呈现（无需改组件）。

import type { BlockDecl, FieldSpec, TemplateDecl, UnitPreset, UnitSpec } from './types'
import { netReachable } from './blocks/net-reachable'
import { tunnelDomain } from './blocks/tunnel-domain'
import { timeWindow } from './blocks/time-window'
import { githubDispatch } from './blocks/github-dispatch'
import { telegramNotify } from './blocks/telegram-notify'
import { logLineBlock } from './blocks/log-line'
import { customScript } from './blocks/custom-script'
import { customTemplate } from './templates/custom'

/** 可选条件积木（顺序即 UI 下拉顺序） */
export const CONDITION_BLOCKS: BlockDecl[] = [tunnelDomain, netReachable, timeWindow]

/** 可选动作积木（顺序即 UI 下拉顺序；最后放「自定义脚本」当兜底） */
export const STEP_BLOCKS: BlockDecl[] = [githubDispatch, telegramNotify, logLineBlock, customScript]

/** 模板（当前只有「模板自定义」，预设组合挂在它下面） */
export const TEMPLATES: TemplateDecl[] = [customTemplate]

export function findTemplate(id: string): TemplateDecl | undefined {
  return TEMPLATES.find(t => t.id === id)
}

export function findBlock(id: string): BlockDecl | undefined {
  return [...CONDITION_BLOCKS, ...STEP_BLOCKS].find(b => b.id === id)
}

export function blocksOf(kind: 'condition' | 'step'): BlockDecl[] {
  return kind === 'condition' ? CONDITION_BLOCKS : STEP_BLOCKS
}

export type FieldValue = string | number

/** 字段存储键：块 id + 字段 key，避免不同块同名字段互相覆盖 */
export function fieldKey(blockId: string, key: string): string {
  return `${blockId}.${key}`
}

/** 取字段值：无值时回落字段默认值（绝不会回落 sample —— sample 只作占位提示） */
export function fieldValue(
  values: Record<string, FieldValue>,
  blockId: string,
  spec: FieldSpec
): FieldValue {
  const stored = values[fieldKey(blockId, spec.key)]
  if (stored !== undefined && stored !== '') return stored
  return spec.default ?? ''
}

export function isFieldRequired(spec: FieldSpec): boolean {
  return spec.required === true && (spec.default === undefined || String(spec.default) === '')
}

/** checkbox 字段的存储约定：'1' = 勾选，'0' = 未勾选（默认值由 fieldValue 统一回落） */
export function isChecked(value: FieldValue | undefined): boolean {
  return String(value ?? '0') === '1'
}

/** 输入框占位文案：优先 placeholder，其次 sample */
export function fieldPlaceholder(spec: FieldSpec): string {
  return spec.placeholder || spec.sample || ''
}

// -------------------- 执行单元 --------------------

/** 新建一个只含一个动作的空单元（动作默认「自定义脚本」，最自由） */
export function createEmptyUnit(actionId = 'custom-script'): UnitSpec {
  return { conditions: [], actions: [actionId] }
}

export function unitPresetById(template: TemplateDecl, presetId: string): UnitPreset | undefined {
  return template.presets.find(p => p.id === presetId)
}

/** 深拷贝预设的单元定义，避免多个实例共享同一数组引用 */
export function cloneUnits(units: UnitSpec[]): UnitSpec[] {
  return units.map(u => ({ conditions: [...u.conditions], actions: [...u.actions] }))
}

/**
 * 切换某个执行单元里的条件/动作的选择（下拉换块）。
 * 同时处理互斥组：同一单元里换成同组另一个块时，自动移除旧的同组块。
 */
export function selectBlock(
  unit: UnitSpec,
  kind: 'condition' | 'step',
  index: number,
  blockId: string
): UnitSpec {
  const block = findBlock(blockId)
  const groupMates = block?.group
    ? blocksOf(kind).filter(b => b.group === block.group && b.id !== blockId).map(b => b.id)
    : []
  // 先按「保留旧槽位」处理：同组块只留当前这一处
  const list: string[] = []
  const current = kind === 'condition' ? unit.conditions : unit.actions
  for (let i = 0; i < current.length; i++) {
    if (i === index) continue
    if (groupMates.includes(current[i])) continue
    list.push(current[i])
  }
  const insertAt = Math.min(index, list.length)
  list.splice(insertAt, 0, blockId)
  return kind === 'condition' ? { ...unit, conditions: list } : { ...unit, actions: list }
}

export function addBlock(unit: UnitSpec, kind: 'condition' | 'step', blockId: string): UnitSpec {
  return kind === 'condition'
    ? { ...unit, conditions: [...unit.conditions, blockId] }
    : { ...unit, actions: [...unit.actions, blockId] }
}

export function removeBlock(unit: UnitSpec, kind: 'condition' | 'step', index: number): UnitSpec {
  const list = kind === 'condition' ? [...unit.conditions] : [...unit.actions]
  list.splice(index, 1)
  return kind === 'condition' ? { ...unit, conditions: list } : { ...unit, actions: list }
}

/** 模板内所有可能用到的块（用于初始化字段值） */
export function templateBlocks(template: TemplateDecl): BlockDecl[] {
  const ids = new Set<string>()
  for (const preset of template.presets) {
    for (const unit of preset.units) {
      unit.conditions.forEach(id => ids.add(id))
      unit.actions.forEach(id => ids.add(id))
    }
  }
  const blocks: BlockDecl[] = []
  for (const id of ids) {
    const block = findBlock(id)
    if (block) blocks.push(block)
  }
  return blocks
}

/** 打开模板时的初始字段值：只填各块字段的 default（sample 不预填） */
export function initialFieldValues(template: TemplateDecl): Record<string, FieldValue> {
  const values: Record<string, FieldValue> = {}
  for (const block of templateBlocks(template)) {
    for (const spec of block.fields) values[fieldKey(block.id, spec.key)] = spec.default ?? ''
  }
  return values
}

/** 字段校验（返回第一条错误；undefined 表示通过） */
export function validateField(spec: FieldSpec, value: FieldValue): string | undefined {
  const text = String(value ?? '').trim()
  if (isFieldRequired(spec) && !text) return `${spec.label}不能为空`
  if (!text) return undefined

  if (spec.type === 'number') {
    const num = Number(text)
    if (!Number.isFinite(num)) return `${spec.label}必须是数字`
    if (spec.min !== undefined && num < spec.min) return `${spec.label}不能小于 ${spec.min}`
    if (spec.max !== undefined && num > spec.max) return `${spec.label}不能大于 ${spec.max}`
  }
  return undefined
}
