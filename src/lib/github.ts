// src/lib/github.ts
// 🐙 GitHub 相关输入的识别与校验：仓库 "owner/repo"、workflow 文件（裸名或 .github/workflows 全路径）、ref。
// 面板与任务模板共用同一份规则，避免两处各写一套正则。

export interface RepoParseResult {
  repo?: { owner: string; name: string; full: string }
  error?: string
}

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/

/** 解析 "owner/repo"（容错：允许整条 GitHub URL、前后空格与末尾 .git） */
export function parseRepo(input: string): RepoParseResult {
  const raw = String(input ?? '').trim().replace(/\/+$/, '')
  if (!raw) return { error: '请填写仓库，格式 owner/repo，例如 liveqte/renew_tasks' }

  let text = raw
  const urlMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(raw)
  if (urlMatch) text = `${urlMatch[1]}/${urlMatch[2]}`

  const parts = text.split('/')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { error: `仓库「${raw}」格式不对，应为 owner/repo（例如 liveqte/renew_tasks）` }
  }
  const [owner, name] = parts
  if (!OWNER_RE.test(owner)) return { error: `owner「${owner}」不合法` }
  if (!REPO_RE.test(name)) return { error: `仓库名「${name}」不合法` }
  return { repo: { owner, name, full: `${owner}/${name}` } }
}

export interface WorkflowParseResult {
  workflow?: { fileName: string; path: string; display: string }
  error?: string
}

/**
 * 解析 workflow 文件：接受三种写法并统一归一到 .github/workflows/<文件名>
 *   1. ryft.yml                              → .github/workflows/ryft.yml
 *   2. .github/workflows/ryft.yml            → 原样
 *   3. workflows/ryft.yml / github/workflows/ryft.yml → 归一为 .github/workflows/ryft.yml
 */
export function parseWorkflow(input: string): WorkflowParseResult {
  let raw = String(input ?? '').trim().replace(/^\.?\//, '')
  if (!raw) return { error: '请填写要触发的工作流文件，例如 ryft.yml 或 .github/workflows/ryft.yml' }

  const lower = raw.toLowerCase()
  const marker = '.github/workflows/'
  const idx = lower.indexOf(marker)
  if (idx >= 0) raw = raw.slice(idx + marker.length)
  else if (lower.startsWith('workflows/')) raw = raw.slice('workflows/'.length)

  if (raw.includes('/')) {
    const fileName = raw.split('/').pop() as string
    const dir = raw.slice(0, raw.length - fileName.length - 1)
    return { error: `workflow 文件名不能带子目录（收到「${dir}/」），请填写仓库 .github/workflows 下的文件名` }
  }
  if (!/\.(ya?ml)$/i.test(raw)) {
    return { error: `workflow 文件需为 .yml 或 .yaml：「${raw}」` }
  }
  if (!/^[A-Za-z0-9._-]+$/.test(raw)) {
    return { error: `workflow 文件名含非法字符：「${raw}」` }
  }
  return {
    workflow: {
      fileName: raw,
      path: `.github/workflows/${raw}`,
      display: `${raw}`
    }
  }
}

/** 校验 git ref（分支 / tag / commit）：宽校验，GitHub 侧仍是最终裁判 */
export function validateRef(input: string): string | undefined {
  const raw = String(input ?? '').trim()
  if (!raw) return '请填写分支或 tag，例如 main'
  if (/[\s~^:?*\[\\]/.test(raw)) return `分支名「${raw}」含非法字符`
  if (raw.startsWith('/') || raw.endsWith('/') || raw.endsWith('.')) return `分支名「${raw}」不能以 / 开头、以 / 或 . 结尾`
  if (raw.includes('..') || raw.includes('//')) return `分支名「${raw}」含连续 .. 或 //`
  return undefined
}

/** Token 形态提示（仅提示，不阻断：GitHub 也在不断新增前缀） */
export function tokenShapeHint(input: string): string | undefined {
  const raw = String(input ?? '').trim()
  if (!raw) return undefined
  if (/^ghp_/.test(raw)) return 'ghp_ 是 classic PAT：权限覆盖整个账号，建议改用仅授权该仓库 Actions:write 的 fine-grained token'
  if (/^github_pat_/.test(raw)) return undefined
  if (/^gh[osru]_/.test(raw)) return '该 token 前缀不是 PAT（ghp_ / github_pat_），workflow_dispatch 需要 PAT 或 GitHub App token'
  return '无法识别 token 前缀：workflow_dispatch 需要以 ghp_ 或 github_pat_ 开头的 PAT'
}
