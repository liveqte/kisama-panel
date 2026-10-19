// src/lib/task-templates/blocks/custom-script.ts
// 🧩 动作积木：自定义脚本
// 让「动作」可以被任意 shell 替代：上面的预设动作不合适时，直接把脚本写进来。
// 输入为空时生成一句占位 echo（而不是静默空动作），避免用户以为配好了却什么都没发生。

import type { BlockDecl } from '../types'

export const customScript: BlockDecl = {
  id: 'custom-script',
  title: '自定义脚本',
  desc: '直接写入 shell 脚本（多行支持）。用于预设动作不满足的场景，也会整体作为一个命令提交执行。',
  kind: 'step',
  fields: [
    {
      key: 'script',
      label: '脚本内容',
      type: 'textarea',
      required: true,
      width: 'full',
      sample: 'curl -fsS -m 10 https://example.com/hook -d status=down',
      placeholder: '#!/bin/sh\n# 这里写你的脚本（多行，整体作为一个命令提交执行）',
      hint: '由节点用 /bin/sh 执行；变量可正常使用，注意不要写交互式命令'
    }
  ],
  render(ctx) {
    const script = ctx.v('script')
    if (!script) {
      ctx.note('自定义脚本为空，已生成占位提示（不会静默变成空动作）')
      return `echo "[$(date '+%F %T')] [单元 ${Number(ctx.unit) + 1}] 自定义脚本为空，请在模板中填写"`
    }
    // 仅在脚本头部补一行来源注释；内容原样保留（用户脚本里的 shebang 若在首行会因前置注释失效，
    // 因此不改动用户内容，也不注入任何包装）
    return script
  }
}
