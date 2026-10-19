// src/lib/task-templates/blocks/github-dispatch.ts
// 🧩 动作积木：GitHub workflow_dispatch 触发
//
// 两个核心输入（按需求保持最小集）：认证 token + 要触发的 repo/workflow。
// 相较原脚本修正的几处（都会实际咬人）：
//   1. 必须带 Content-Type: application/json，否则 GitHub 400 解析失败；
//   2. 用 -w '%{http_code}' 判 HTTP 码（成功 = 204），不再只看 curl 退出码；
//   3. 现行请求头 Accept: application/vnd.github+json + X-GitHub-Api-Version；
//   4. token 放进 shell 变量再引用（不直接出现在 curl 参数里）；
//   5. inputs 支持 JSON 原文，非法 JSON 降级为仅 ref。
//
// ⚠️ 变量名带执行单元后缀：多个单元各自配置不同仓库/分支时互不覆盖。

import type { BlockDecl } from '../types'
import { parseRepo, parseWorkflow, tokenShapeHint, validateRef } from '../../github'

export const githubDispatch: BlockDecl = {
  id: 'github-dispatch',
  title: 'GitHub 触发 workflow',
  desc: '调用 GitHub API 触发指定仓库的 workflow_dispatch（可带 inputs），按 HTTP 204 判定成功。',
  kind: 'step',
  fields: [
    {
      key: 'repo',
      label: '仓库',
      type: 'text',
      required: true,
      width: 'half',
      sample: 'liveqte/renew_tasks',
      placeholder: 'owner/repo',
      hint: '格式 owner/repo，也可直接粘贴 https://github.com/owner/repo'
    },
    {
      key: 'workflow',
      label: 'workflow 文件',
      type: 'text',
      required: true,
      width: 'half',
      sample: 'ryft.yml',
      placeholder: 'ryft.yml',
      hint: '可写裸文件名，也可写 .github/workflows/ 下的完整路径'
    },
    {
      key: 'ref',
      label: '分支 / tag',
      type: 'text',
      default: 'main',
      width: 'quarter',
      placeholder: 'main'
    },
    {
      key: 'token',
      label: '认证 Token',
      type: 'secret',
      required: true,
      width: 'half',
      sample: 'ghp_xxx 或 github_pat_xxx',
      placeholder: 'ghp_… 或 github_pat_…',
      hint: '需要该仓库 Actions: write 权限；建议 fine-grained token 并设置有效期'
    },
    {
      key: 'inputs',
      label: 'inputs（JSON）',
      type: 'textarea',
      width: 'full',
      sample: '{"cause":"network-down"}',
      placeholder: '可留空；填入 JSON 对象则随请求一起发送',
      hint: '要传给 workflow 的 inputs，必须是 JSON 对象'
    }
  ],
  render(ctx) {
    const repoParsed = parseRepo(ctx.v('repo'))
    if (!repoParsed.repo) {
      ctx.note(`仓库未通过校验：${repoParsed.error}`)
      return `echo ${ctx.sh(`[配置错误] ${repoParsed.error}`)} >&2\nexit 1`
    }
    const wfParsed = parseWorkflow(ctx.v('workflow'))
    if (!wfParsed.workflow) {
      ctx.note(`workflow 未通过校验：${wfParsed.error}`)
      return `echo ${ctx.sh(`[配置错误] ${wfParsed.error}`)} >&2\nexit 1`
    }
    const refError = validateRef(ctx.v('ref'))
    if (refError) {
      ctx.note(`${refError}`)
      return `echo ${ctx.sh(`[配置错误] ${refError}`)} >&2\nexit 1`
    }

    const repo = repoParsed.repo.full
    const workflow = wfParsed.workflow.fileName
    const ref = ctx.v('ref') || 'main'
    const token = ctx.v('token')
    const inputsRaw = ctx.v('inputs')

    const hint = tokenShapeHint(token)
    if (hint) ctx.note(`Token 提示：${hint}`)
    ctx.note(`Token 会随任务明文写入节点配置，请使用最小权限（仅 ${repo} 的 Actions: write）并设置有效期`)
    ctx.requires(['curl'])
    ctx.scriptNote(`GitHub 触发：${repo} / ${workflow} @ ${ref}`)

    // 载荷：ref 必带；inputs 为合法 JSON 对象时并入
    let payload: Record<string, unknown> = { ref }
    if (inputsRaw) {
      let parsed: unknown
      try {
        parsed = JSON.parse(inputsRaw)
      } catch {
        ctx.note('inputs 不是合法 JSON，已忽略（仅发送 ref）')
        parsed = undefined
      }
      if (parsed !== undefined) {
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          ctx.note('inputs 需为 JSON 对象（形如 {"key":"value"}），已忽略')
        } else {
          payload = { ref, inputs: parsed }
        }
      }
    }

    const tokenVar = ctx.varName('DISPATCH_TOKEN')
    const codeVar = ctx.varName('DISPATCH_CODE')
    const url = `https://api.github.com/repos/${repo}/actions/workflows/${workflow}/dispatches`

    const lines: string[] = []
    lines.push(`${tokenVar}=${ctx.sh(token)}`)
    lines.push(`${codeVar}=$(`)
    lines.push(`  curl -sS -o /dev/null -w '%{http_code}' -X POST \\`)
    lines.push(`    -H "Authorization: Bearer $${tokenVar}" \\`)
    lines.push(`    -H 'Accept: application/vnd.github+json' \\`)
    lines.push(`    -H 'X-GitHub-Api-Version: 2022-11-28' \\`)
    lines.push(`    -H 'Content-Type: application/json' \\`)
    lines.push(`    -d ${ctx.json(payload)} \\`)
    lines.push(`    ${ctx.sh(url)}`)
    lines.push(`)`)
    lines.push(`if [ "$${codeVar}" = "204" ]; then`)
    lines.push(`  echo "[$(date '+%F %T')] 已触发 ${repo} / ${workflow} @ ${ref}"`)
    lines.push(`else`)
    lines.push(`  echo "[$(date '+%F %T')] 触发失败：HTTP $${codeVar}（401/403=token 无效或权限不足，404=repo/workflow 不存在或 token 无该仓库权限，422=ref 或 inputs 不合法）" >&2`)
    lines.push(`  exit 1`)
    lines.push(`fi`)
    return lines.join('\n')
  }
}
