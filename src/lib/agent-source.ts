// src/lib/agent-source.ts
// 📦 Agent 源码分发统一模块：仓库常量、最新 release tag 拉取、
//    密钥占位符正则与 Python Unicode 转义，全项目唯一实现
//    （原先在 AgentDownload.vue / update.ts / AiPrompt.vue 三处各有一份）

/** Agent 仓库（GitHub） */
export const AGENT_REPO = 'liveqte/Kisama_agent';

/**
 * 拉取仓库最新 release 的 tag 名称；无正式 Release 时返回 '0.5.0'。
 * 网络失败不抛错，由调用方决定兜底策略（多数场景直接用 '0.5.0' 分支兜底）
 */
export async function fetchLatestReleaseTagOrMain(repo: string = AGENT_REPO): Promise<string> {
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases/latest`);
    const data = await response.json();
    return data.tag_name || '0.5.0';
  } catch {
    return '0.5.0'; // 兜底策略
  }
}

/** 严格版：网络失败/非 2xx 抛错（升级执行器需要感知失败并中止流程） */
export async function fetchLatestReleaseTag(repo: string = AGENT_REPO): Promise<string> {
  const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`);
  if (!res.ok) throw new Error(`GitHub API Error: ${res.status}`);
  const data = await res.json();
  return data.tag_name || '0.5.0';
}

// ============ 占位符正则定义（像素级对齐 Agent 源码的占位符特征） ============

// Python 端的 Unicode 替换正则
export const PY_PLACEHOLDER_REGEX = {
  ECDSA: /or codecs\.decode\('\\\\u0045\\\\u0043\\\\u0044\\\\u0053\\\\u0041\\\\u516c\\\\u94a5\\\\u5185\\\\u5bb9', 'unicode_escape'\)/g,
  ECIES: /or codecs\.decode\('\\\\u0045\\\\u0043\\\\u0049\\\\u0045\\\\u0053\\\\u516c\\\\u94a5\\\\u5185\\\\u5bb9', 'unicode_escape'\)/g,
} as const;

// Node.js 端的纯文本替换正则
export const JS_PLACEHOLDER_REGEX = {
  ECDSA: /["']ECDSA公钥内容["']/g,
  ECIES: /["']ECIES公钥内容["']/g,
} as const;

/** Python 公钥注入用 Unicode 编码函数 */
export function toPythonUnicodeEscape(str: string): string {
  return str.split('').map(char => {
    const code = char.charCodeAt(0);
    return '\\\\u' + code.toString(16).padStart(4, '0');
  }).join('');
}
