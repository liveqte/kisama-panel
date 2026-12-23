// scripts/audit-ai-tools.mjs
// AI 工具注册三方一致性静态审计（无依赖，node scripts/audit-ai-tools.mjs）
// 防止"声明了 schema 却没实现 / 实现了却没进白名单"的漂移——这类漂移只会在
// 模型真的调用该工具时以"未知工具/未知 api"报错暴露，极难排查。
//
// 校验规则：
//   A. tools.ts 声明的每个工具，executor 必须可执行（runApi case 或 UI_TOOL_BUILDERS 键）
//   B. runApi 的每个 case，tools.ts 必须有同名声明（listNodes 为 COMPAT 别名白名单豁免）
//   C. KNOWN_API_NAMES ⊇ 全部 api 工具名
//   D. MUTATION_TOOLS / CONTENT_READ_TOOLS / toolTimeoutMs 长超时表 ⊆ 已声明工具名
//   E. API_ARG_KEYS 无重复键

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

const toolsSrc = read('src/lib/ai/tools.ts');
const execSrc = read('src/lib/ai/executor.ts');
const nodeToolsSrc = read('src/lib/ai/node-tools.ts');

const errors = [];
const warn = (msg) => errors.push(msg);

// ---- tools.ts：声明的工具名（function 对象内的 name 字段） ----
const declaredTools = [...toolsSrc.matchAll(/function:\s*\{\s*name:\s*'([A-Za-z]+)'/g)].map(m => m[1]);
const declaredSet = new Set(declaredTools);
if (new Set(declaredTools).size !== declaredTools.length) {
  warn(`tools.ts 存在重复声明的工具名: ${declaredTools.filter((n, i) => declaredTools.indexOf(n) !== i).join(', ')}`);
}

// ---- tools.ts：工具元数据集合 ----
const setFrom = (src, name) => {
  const m = src.match(new RegExp(`${name}\\s*=\\s*new Set\\(\\[([^\\]]*)\\]`, 's'));
  return m ? [...m[1].matchAll(/'([A-Za-z]+)'/g)].map(x => x[1]) : null;
};
const mutationTools = setFrom(toolsSrc, 'MUTATION_TOOLS');
const contentReadTools = setFrom(toolsSrc, 'CONTENT_READ_TOOLS');
const timeoutLong = [...toolsSrc.matchAll(/if\s*\(\[([^\]]*)\]\.includes\(name\)\)\s*return\s*180_000/g)]
  .flatMap(m => [...m[1].matchAll(/'([A-Za-z]+)'/g)].map(x => x[1]));

// ---- 方案 B：node* 静态工具（tools.ts NODE_TOOL_RISKS 声明，node-tools.ts 分发） ----
const nodeRiskKeys = [...toolsSrc.matchAll(/^\s{2}([A-Za-z]+):\s*\{\s*level:\s*'(read|write|danger)'/gm)].map(m => m[1]);
const nodeRiskSet = new Set(nodeRiskKeys);
const nodeCases = [...nodeToolsSrc.matchAll(/case\s+'([A-Za-z]+)'\s*:/g)].map(m => m[1]);
const nodeCaseSet = new Set(nodeCases);
const declaredNodeTools = declaredTools.filter(n => /^node[A-Z]/.test(n));
for (const n of declaredNodeTools) {
  if (!nodeRiskSet.has(n)) warn(`节点工具 ${n} 已在 tools.ts 声明，但 NODE_TOOL_RISKS 缺少风险条目`);
  if (!nodeCaseSet.has(n)) warn(`节点工具 ${n} 缺少 node-tools.ts 执行分支（case '${n}':）`);
}
for (const n of nodeRiskSet) {
  if (!declaredSet.has(n)) warn(`NODE_TOOL_RISKS 包含未声明的节点工具: ${n}`);
}
if (declaredNodeTools.length && !execSrc.includes('executeNodeToolCall')) {
  warn('executor.ts 未接入 executeNodeToolCall 路由');
}

// ---- executor.ts：runApi case 区域 + UI_TOOL_BUILDERS 键 ----
const runApiStart = execSrc.indexOf('async function runApi');
const runApiEnd = execSrc.indexOf('// ==================== 动作规范化');
// UI 工具的执行点：UI_TOOL_BUILDERS 对象键（区域截止到下一个顶层声明）
const buildersStart = execSrc.indexOf('const UI_TOOL_BUILDERS');
let uiBuilderKeys = [];
if (buildersStart !== -1) {
  const nextDecl = ['\nfunction ', '\nasync function ', '\nexport ', '\nconst ']
    .map(t => execSrc.indexOf(t, buildersStart + 10))
    .filter(i => i !== -1)
    .reduce((a, b) => Math.min(a, b));
  uiBuilderKeys = [...execSrc.slice(buildersStart, nextDecl).matchAll(/^\s{2}([A-Za-z]+):/gm)].map(m => m[1]);
}
if (runApiStart === -1 || runApiEnd === -1) {
  warn('executor.ts 中找不到 runApi 函数或动作规范化区域标记');
} else {
  const runApiBody = execSrc.slice(runApiStart, runApiEnd);
  const runApiCases = [...runApiBody.matchAll(/case\s+'([A-Za-z]+)'\s*:/g)].map(m => m[1]);

  // A. 声明 → 可执行（runApi case 或 UI_TOOL_BUILDERS 键）
  const COMPAT_ALIASES = new Set(['listNodes']); // 旧协议别名，故意不在 AI_TOOLS 中声明
  for (const name of declaredTools) {
    const isNodeTool = nodeRiskSet.has(name) && execSrc.includes('executeNodeToolCall');
    if (!runApiCases.includes(name) && !uiBuilderKeys.includes(name) && !isNodeTool) {
      warn(`工具 ${name} 已在 tools.ts 声明，但 executor.ts 中没有执行点（runApi case / UI_TOOL_BUILDERS 键 / node-tools 路由）`);
    }
  }
  // B. 可执行 → 声明
  for (const name of runApiCases) {
    if (!declaredSet.has(name) && !COMPAT_ALIASES.has(name)) {
      warn(`runApi case '${name}' 在 tools.ts 无同名声明（若为 COMPAT 别名请加入审计脚本白名单）`);
    }
  }
}

// C. KNOWN_API_NAMES 覆盖全部 api 工具
const knownApiStart = execSrc.indexOf('const KNOWN_API_NAMES');
const knownApiEnd = execSrc.indexOf('] as const', knownApiStart);
const knownApi = knownApiStart !== -1
  ? [...execSrc.slice(knownApiStart, knownApiEnd).matchAll(/'([A-Za-z]+)'/g)].map(m => m[1])
  : null;
if (!knownApi) {
  warn('executor.ts 中找不到 KNOWN_API_NAMES');
} else {
  const uiTools = ['click', 'input', 'clear', 'read', 'navigate', 'theme', 'wait'];
  for (const name of declaredTools) {
    if (uiTools.includes(name) || nodeRiskSet.has(name)) continue; // node* 走独立路由，不进 KNOWN_API_NAMES
    if (!knownApi.includes(name)) {
      warn(`api 工具 ${name} 未加入 executor.ts 的 KNOWN_API_NAMES`);
    }
  }
}

// D. 元数据集合 ⊆ 已声明工具
const subsetCheck = (list, label) => {
  if (!list) { warn(`tools.ts 中找不到 ${label}`); return; }
  for (const name of list) {
    if (!declaredSet.has(name)) warn(`${label} 包含未声明的工具名: ${name}`);
  }
};
subsetCheck(mutationTools, 'MUTATION_TOOLS');
subsetCheck(contentReadTools, 'CONTENT_READ_TOOLS');
subsetCheck(timeoutLong, 'toolTimeoutMs 长超时表');

// E. API_ARG_KEYS 无重复
const argKeysStart = execSrc.indexOf('const API_ARG_KEYS');
const argKeysEnd = execSrc.indexOf('] as const', argKeysStart);
const argKeys = argKeysStart !== -1
  ? [...execSrc.slice(argKeysStart, argKeysEnd).matchAll(/'([A-Za-z]+)'/g)].map(m => m[1])
  : null;
if (!argKeys) {
  warn('executor.ts 中找不到 API_ARG_KEYS');
} else {
  const dup = argKeys.filter((k, i) => argKeys.indexOf(k) !== i);
  if (dup.length) warn(`API_ARG_KEYS 存在重复键: ${dup.join(', ')}`);
}

// ---- 汇总 ----
console.log(`已声明工具 ${declaredTools.length} 个: ${declaredTools.join(', ')}`);
if (errors.length) {
  console.error(`\n❌ 审计失败，${errors.length} 处不一致:`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
console.log('✅ AI 工具注册三方一致性审计通过');
