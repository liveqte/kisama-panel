// src/lib/task-templates/blocks/time-window.ts
// 🧩 条件积木：时间段限制
// 本身有用，同时也是「加新条件块有多简单」的样板：一个文件 + 注册表加一行，
// UI 无需任何改动即可出现新的可选项与参数表单。
//
// ⚠️ 函数用「后缀」间接取变量：同一块被多个执行单元使用时互不覆盖。

import type { BlockDecl } from '../types'

/** 校验 HH:MM 并转成当日分钟数；非法返回 undefined */
export function toMinutes(text: string): number | undefined {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text ?? '').trim())
  if (!m) return undefined
  return Number(m[1]) * 60 + Number(m[2])
}

export function buildTimeWindowFunction(): string {
  return `# 时间段判定：$1=起(分钟) $2=止(分钟) $3=仅工作日(1/0)
in_time_window() {
  _tw_from="$1"
  _tw_to="$2"
  _tw_weekday="$3"
  _now_min=$(( $(date '+%H') * 60 + $(date '+%M') ))
  if [ "$_tw_from" -le "$_tw_to" ]; then
    [ "$_now_min" -ge "$_tw_from" ] && [ "$_now_min" -le "$_tw_to" ] || return 1
  else
    # 跨零点：22:00 → 06:00
    { [ "$_now_min" -ge "$_tw_from" ] || [ "$_now_min" -le "$_tw_to" ]; } || return 1
  fi
  if [ "$_tw_weekday" = "1" ]; then
    _dow=$(date '+%u')
    [ "$_dow" -ge 1 ] && [ "$_dow" -le 5 ] || return 1
  fi
  return 0
}`
}

export const timeWindow: BlockDecl = {
  id: 'time-window',
  title: '时间段限制',
  desc: '仅在指定时间段内触发（节点本地时间）。支持跨零点区间，例如 22:00 → 06:00。',
  kind: 'condition',
  declares: ['in_time_window'],
  fields: [
    { key: 'from', label: '开始', type: 'text', default: '00:00', width: 'quarter', placeholder: 'HH:MM' },
    { key: 'to', label: '结束', type: 'text', default: '23:59', width: 'quarter', placeholder: 'HH:MM' },
    {
      key: 'weekdayOnly',
      label: '范围',
      type: 'select',
      default: 'all',
      width: 'half',
      options: [
        { label: '每天', value: 'all' },
        { label: '仅工作日（周一至周五）', value: 'weekday' }
      ]
    }
  ],
  render(ctx) {
    const from = toMinutes(ctx.v('from'))
    const to = toMinutes(ctx.v('to'))
    if (from === undefined || to === undefined) {
      ctx.note('时间段格式应为 HH:MM（例如 22:00），当前配置未生效')
      return 'false'
    }
    const weekdayOnly = ctx.v('weekdayOnly') === 'weekday' ? '1' : '0'
    ctx.declare('in_time_window', buildTimeWindowFunction())
    ctx.scriptNote(`时间段限制：${ctx.v('from')} → ${ctx.v('to')}${weekdayOnly === '1' ? '（仅工作日）' : ''}`)
    return `in_time_window ${from} ${to} ${weekdayOnly}`
  }
}
