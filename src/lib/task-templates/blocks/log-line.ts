// src/lib/task-templates/blocks/log-line.ts
// 🧩 动作积木：输出一条时间戳日志。
// 用途：让「执行单元命中」在节点日志里有痕迹，便于确认任务确实按时跑了、命中了哪个单元。

import type { BlockDecl } from '../types'

export const logLineBlock: BlockDecl = {
  id: 'log-line',
  title: '输出日志',
  desc: '条件成立时打一条带时间戳的日志，便于在节点任务日志里确认执行轨迹。',
  kind: 'step',
  fields: [
    {
      key: 'message',
      label: '日志内容',
      type: 'text',
      default: '条件成立，开始执行动作',
      width: 'full',
      sample: '隧道异常，触发 workflow',
      placeholder: '写给日志看的一句话'
    }
  ],
  render(ctx) {
    const message = (ctx.v('message') || '条件成立，开始执行动作').replace(/"/g, '\\"')
    // 前缀单元号：多单元场景下能区分是哪个单元打的
    return `echo "[$(date '+%F %T')] [单元 ${Number(ctx.unit) + 1}] ${message}"`
  }
}
