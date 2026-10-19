// scripts/gen-anchor-map.mjs
// 锚点地图代码生成器：扫描 src/**/*.vue 中 data-ai-id / data-ai-node / data-ai-item 出现处，
// 生成 src/lib/ai/anchor-map.generated.ts —— AI 提示词"页面地图"的数据源。
// 目的：新增组件/锚点不再需要手工维护提示词，跑一次 npm run gen:anchors 即可。
// 用法：node scripts/gen-anchor-map.mjs（由 package.json 的 predev/prebuild 自动执行）

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const srcDir = join(root, 'src');
const outFile = join(root, 'src', 'lib', 'ai', 'anchor-map.generated.ts');

function collectVueFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...collectVueFiles(p));
    else if (name.endsWith('.vue')) out.push(p);
  }
  return out;
}

const map = {};
let totalAnchors = 0;

/** 合法锚点名 = 纯字面量（字母/数字/下划线/横线）。
 *  动态绑定（如 :data-ai-item="String(i)"、:data-ai-node="node.name"）也会被正则捕获到，
 *  但其值是 JS 表达式而非真实 DOM 里的字面量——放进地图后 AI 会拿它当锚点查询（永不命中）。
 *  一律过滤；实际条目仍带运行时值，AI 靠页面快照定位。 */
const LITERAL_RE = /^[\w-]+$/;

for (const file of collectVueFiles(srcDir)) {
  const content = readFileSync(file, 'utf8');
  const rel = relative(srcDir, file).replace(/\\/g, '/');
  const anchors = new Set();
  // data-ai-id="..." / data-ai-id='...'（同时捕获模板里 :data-ai-id 的静态字面量）
  for (const m of content.matchAll(/data-ai-id(?:=|:data-ai-id=)[\"']([^\"']+)[\"']/g)) if (LITERAL_RE.test(m[1])) anchors.add(m[1]);
  for (const m of content.matchAll(/\bdata-ai-node(?:=|:data-ai-node=)[\"']([^\"']+)[\"']/g)) if (LITERAL_RE.test(m[1])) anchors.add(m[1]);
  for (const m of content.matchAll(/\bdata-ai-item(?:=|:data-ai-item=)[\"']([^\"']+)[\"']/g)) if (LITERAL_RE.test(m[1])) anchors.add(m[1]);
  if (anchors.size) {
    map[rel] = [...anchors].sort();
    totalAnchors += anchors.size;
  }
}

const header = `// src/lib/ai/anchor-map.generated.ts
// ⚠️ 自动生成文件，勿手改 —— 由 scripts/gen-anchor-map.mjs 扫描 src/**/*.vue 生成。
// 新增/修改组件锚点后执行 npm run gen:anchors（predev/prebuild 已自动执行）。

export const ANCHOR_MAP: Record<string, string[]> = ${JSON.stringify(map, null, 2)};

export const ANCHOR_COUNT = ${totalAnchors};

/** 全部锚点平铺列表（提示词注入用） */
export const ALL_ANCHORS: string[] = Object.values(ANCHOR_MAP).flat();
`;

mkdirSync(join(root, 'src', 'lib', 'ai'), { recursive: true });
writeFileSync(outFile, header, 'utf8');
console.log(`[gen-anchor-map] ${Object.keys(map).length} 个组件 / ${totalAnchors} 个锚点 → ${relative(root, outFile)}`);
