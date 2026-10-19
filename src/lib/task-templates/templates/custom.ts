// src/lib/task-templates/templates/custom.ts
// 🧩 模板：模板自定义
// 唯一的模板入口：不限定流程，由若干「执行单元」自由拼装。
// presets 只是「起手式」——套用后仍可随意增删条件/动作、增删单元。
//
// 默认预设 = 隧道域名检查 + GitHub 触发 workflow（用户最初那条脚本的意图）。

import type { TemplateDecl } from '../types'

export const customTemplate: TemplateDecl = {
  id: 'custom',
  name: '模板自定义任务',
  desc: '按执行单元自由组合：每个单元可以有多个条件（全部成立才执行）与多个动作（依次执行），也可以只有动作无条件执行。条件与动作都能从预设里挑，动作还能换成自定义脚本。',
  runner: { type: 'cron', expr: '0 8 * * *' },
  presets: [
    {
      id: 'github-trigger',
      name: 'GitHub 任务触发（默认）',
      desc: '隧道域名不是 2xx（服务异常）时，触发指定仓库的 GitHub Actions workflow。',
      units: [
        {
          conditions: ['tunnel-domain'],
          actions: ['github-dispatch']
        }
      ]
    },
    {
      id: 'net-down-script',
      name: '网络不通时执行自定义脚本',
      desc: '目标地址连不上时，执行你自己写的补救脚本（贴近最初的连通性检查脚本）。',
      units: [
        {
          conditions: ['net-reachable'],
          actions: ['custom-script']
        }
      ]
    }
  ],
  warnings: [
    '单元内多个条件是「且」关系：全部成立才执行该单元的动作；单元之间互不影响',
    '「隧道域名检查」与「网络连通性」互斥：同一单元里换掉一个会自动替换另一个（前者要求 2xx，后者只看连得上）',
    'Token 会以明文写入节点任务配置：请使用仅授权目标仓库、Actions: write 的 fine-grained token，并设置有效期'
  ]
}
