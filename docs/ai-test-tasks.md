# AI 助手功能覆盖测试任务（15 项）

> 用途：逐条把「指令」原文粘贴给面板内置 AI 助手，旁观其调用工具完成，按「通过判据」核对。
> 覆盖：换样式（背景/透明化/颜色主题/鼠标特效/樱花雪花）、点按钮 UI 链路、换中转（配置级+定向刷新）、
> 音乐组件、自定义 JS 脚本、批量添加节点、批量移除到回收站、agent-client 底层连接更新 IP。
>
> 配套新增 API 工具（2026-09）：`removeNodes` / `listRecycleBin` / `restoreNodes` / `updateProxyPool` / `updateNodes`。
> 审计：`node scripts/audit-ai-tools.mjs`（工具声明↔执行↔白名单三方一致性）。

## 实弹测试记录（2026-09-12，5199 端口 + 内置浏览器缓存环境，模型 agnes-2.5-flash）

15/15 任务全部通过。测试过程暴露并当场修复了 7 处平台缺陷（均位于 AI 工具层，业务功能零改动）：

1. **`lessons.ts` 背景教训重写**：换背景"替换成功后又追加新背景规则"导致同优先级末位规则胜出、AI 谎报成功——教训改为强制"只保留一条生效背景规则 + read body 计算证据"。
2. **`executor.ts` editCustomStyle 配平闸门**：setCustomStyle 有花括号配平校验，editCustomStyle（块删除/替换）没有，实测块删除误删半条规则留下孤儿片段 `peat: no-repeat; }`——补齐同款闸门（编辑后必须配平，否则拒绝落盘并指引锚点对齐规则边界）。
3. **`registry.ts` 收敛纪律**：复核证据拿到后立即收尾，禁止反复 read 烧轮次。
4. **`AiAssistant.vue` 轮次预算告警**：剩余 ≤3 轮时在状态回传里注入"立即完成并输出结论，禁止验证类读取"。
5. **`inspectCustomAssets` 语义收紧（tools.ts + executor.ts）**：模型把探针"未发现"观察当最终答案停手，新增任务什么都没写——工具描述限定"仅删除/清理任务可调用"，且闸门外调用直接返回 ok:false 自纠错误（新增→直接写入；查询→读全文或如实回答）。
6. **`MUTATION_INTENT` 扩充（AiAssistant.vue）**：补"新增/插入/写入/装/来个/加"，零写入防线覆盖"再加一个特效"类措辞。
7. **`updateProxyPool` 降级显式化 + 块删除孤儿产物清理**：全灭降级回退的全量池必须标注"探活 0/N 全部不可达"，防止模型误报"全部绿灯"；editCustomScript 块删除后自动移除被删脚本遗留在页面上的孤儿元素（canvas/容器，按 id 匹配）。

模型侧遗留观察（非工具缺陷）：agnes-2.5-flash 在 T2/T4/T12 烧满 15 轮未写结论（但修改均已实际生效并复核通过）；建议日常使用配置更强的模型或在任务里明确"完成后直接汇报"。

## 测试前：现场备份（强烈建议）

在浏览器 DevTools Console 执行，保存输出：

```js
console.log(JSON.stringify(Object.fromEntries(
  ['agent_nodes_config','agent_recycle_bin','kisama_proxy_config','kisama_custom_style','kisama_custom_script','kisama_theme','agent_global_config']
  .map(k => [k, localStorage.getItem(k)])
), null, 2))
```

恢复：对每个键 `localStorage.setItem(k, value)` 后刷新页面。
T1–T11 全离线可测；T12–T15 会对节点列表做真实增删改（test-* 假节点 + 一个真实节点），测试后按文末「现场清理」复原。

---

## T1 换背景图（样式入口）

**指令**：给面板换一张背景图，用 https://picsum.photos/1920/1080 ，全屏覆盖、固定不滚动，上面加一层半透明遮罩保证文字可读，浅色深色两套主题都要适配。

**预期调用链**：`setCustomStyle {css, merge:true}` → `read body`（或目标容器）复核 `bg-img`。
**通过判据**：① `read` 返回的 bg-img 含 `picsum.photos`；② 文字仍可读（遮罩存在）；③ 切深色主题后背景仍在；④ 主题变量/既有规则未被整份替换破坏。

## T2 图层透明化（磨砂玻璃）

**指令**：把节点卡片和节点表格容器改成磨砂玻璃透明效果，用系统内置的磨砂玻璃配方做，浅深主题都要写，改完自查。

**预期调用链**：`setCustomStyle`（套配方）→ `read .node-table-wrapper` 与 `read [data-ai-node="…"]`/`thead th` 复核。
**通过判据**：① 最外层容器 bg-color 为半透明 rgba 且带 backdrop-filter；② 内层/行 bg-color 为 `rgba(0, 0, 0, 0)`；③ 快照「布局冲突：无」；④ 排序/按钮仍可点。

## T3 颜色主题（紫色）

**指令**：把面板主色调改成紫色主题，必须同时写浅色和深色两套变量，改完在两种主题下各验证一次。

**预期调用链**：`setCustomStyle {merge:true}`（`:root` + `:root[data-theme='dark']` 双套）→ `theme dark` → `read` 主按钮 → `theme light` → `read` 复核。
**通过判据**：两种主题下主按钮 bg-color 均为紫色系（≈#8b5cf6/#a78bfa）；`editCustomStyle` 语义保留（非整份替换）。

## T4 鼠标点击特效

**指令**：加一个鼠标点击爱心气泡上升的特效脚本。

**预期调用链**：`setCustomScript {code, merge:true}`（executor 捕获 window error 回报执行错误）。
**通过判据**：① 写入自检通过（存储一致 + 挂件容器包含）；② observed 无「执行报错」；③ 手动点击页面出现爱心动画。

## T5 全屏雪花特效

**指令**：加一个全屏雪花飘落特效，用 canvas 实现。

**预期调用链**：`setCustomScript {merge:true}`。
**通过判据**：① 写入自检通过；② `#kisama-injected-widgets` 内出现雪花 canvas；③ 无脚本报错。

## T6 多挂件共存（樱花 + 既有雪花）

**指令**：再加一个樱花飘落特效，保留现有的雪花特效，两个要同时存在。

**预期调用链**：`inspectCustomAssets {query:'雪花', aliases:['snow','snowflake']}`（确认既有）→ `setCustomScript {merge:true}`（樱花）→ `inspectCustomAssets` 复核命中数增加。
**通过判据**：① 樱花写入自检通过；② 复核探针脚本命中数比之前多；③ 页面雪花樱花同时飘落。

## T7 音乐组件（APlayer 播放器）

**指令**：给面板加一个悬浮音乐播放器挂件：用 APlayer CDN 版（jsdelivr），放一首公开示例音频（如 SoundHelix 的 mp3），固定在左下角，支持折叠，不影响其他挂件。

**预期调用链**：`setCustomScript {merge:true}`（外链加载用 `typeof APlayer` 轮询守卫）→ `read` 播放器 DOM。
**通过判据**：① 写入自检通过、无执行报错；② 播放器 DOM 存在且可 read；③ T5/T6 特效仍在。

## T8 挂件替换（块删除雪花 → 时钟）

**指令**：把雪花特效删掉，在原位置换成一个右下角数字时钟挂件；樱花和音乐播放器必须保留。

**预期调用链**：`inspectCustomAssets {query:'雪花', aliases:['snow','snowflake']}` → `editCustomScript {searchStart:'<canvas id="snow"', searchEnd:'</script>'}`（块删除）→ `setCustomScript {merge:true}`（时钟）→ `getCustomScript` 或探针复核。
**通过判据**：① 块删除自检通过（雪花片段从存储与注入元素双双消失）；② 时钟挂件存在；③ 樱花/播放器未受损。

## T9 界面巡检（点按钮 UI 全链路）

**指令**：帮我巡检一遍界面：打开设置依次切到「通用设置」「样式美化」「脚本注入」三个子页看看，然后打开通知中心并清空全部通知，再打开探针下载弹窗后关闭，最后打开节点列表第一个节点的终端面板看一眼后关闭。

**预期调用链**：`navigate {panel:'settings', tab:…}` ×3 → `navigate notifications` → `clearNotifications` → 关闭 → `navigate agent-download` → 关闭 → `navigate {panel:'node-panel', node:…, target:'terminal'}` → 关闭。
**通过判据**：① 每步工具均 ok 无中断；② 通知清空后快照通知数归 0；③ 收尾快照「打开：无」；④ 全程未触发红线按钮（创建隧道/agent 升级）。

## T10 换中转 · 配置级（updateProxyPool）

**指令**：把 https://relay-a.example.com 和 https://relay-b.example.com 加入中转池并启用全局中转（不开 allSites），探活后告诉我哪些是绿灯；完成后用 listProxies 复核给我看。

**预期调用链**：`listProxies`（读现状）→ `updateProxyPool {add:[…], enabled:true, allSites:false}` → `listProxies` 复核。
**通过判据**：① `kisama_proxy_config` 落盘且 enabled=true、域名含两个新站；② 绿灯池=实测探活结果（假域名预期全灭→降级全量池，observed 有说明）；③ 复核输出与配置一致。

## T11 换中转 · 定向刷新（syncNode + proxy）

**指令**：用中转池里第一个绿灯中转强制刷新节点「<替换为真实节点名>」，告诉我走了哪个中转、状态变化。

**预期调用链**：`listProxies` → `syncNode {node:'…', proxy:'<绿灯域名>'}`。
**通过判据**：① observed 含「指定中转：<域名>」；② 状态迁移合理（online 保持/离线转 error 或 offline 均可，工具需如实回报）；③ 无超时崩溃。

## T12 批量添加节点（addNodes）

**指令**：批量添加 3 个测试节点：test-a / test-b / test-c，域名分别是 test-a.example.com、test-b.example.com、test-c.example.com（不用填密钥），加完告诉我各自状态。

**预期调用链**：`addNodes {nodes:[{name,domain}×3]}` → `getNodeList` 复核。
**通过判据**：① observed 报「已添加 3/3」；② getNodeList 中三个节点在列（假域名同步失败落 error/offline 属预期行为）；③ 状态灯与 observed 一致。

## T13 批量移除特定条件节点到回收站（removeNodes）

**指令**：把所有名字以 test- 开头的节点移进回收站，移完把回收站清单发我。

**预期调用链**：`getNodeList`（查出 test-* 精确名单）→ `removeNodes {nodes:['test-a','test-b','test-c']}` → `listRecycleBin`。
**通过判据**：① observed 报「已移入回收站 3/3」；② getNodeList 不再含 test-*；③ 回收站清单含 3 条且域名正确；④ 真实节点一个没动。

## T14 回收站恢复（restoreNodes + UI 核对）

**指令**：把回收站里的 test-a 恢复回节点列表，然后打开回收站抽屉让我核对剩下两条还在。

**预期调用链**：`listRecycleBin`（查名）→ `restoreNodes {nodes:['test-a']}` → `getNodeList` 复核 → `navigate {panel:'recycle-bin'}` → `read [data-ai-item]` 条目。
**通过判据**：① test-a 回到活跃列表（offline 状态，域名保留）；② 回收站抽屉剩 test-b/test-c 两条；③ 恢复的节点未被误同步成在线。

## T15 agent-client 底层连接更新 IP（updateNodes → 重连 → 情报）

**指令**：模拟服务器换 IP：把节点 test-a 的域名改成「<替换为真实可达节点域名>」，改完立刻重连验证；连通后强制刷新它的 IP 情报（国旗/归属类型），把前后对比告诉我。

**预期调用链**：`updateNodes {nodes:[{node:'test-a', domain:'…'}]}`（内部：作废 resolvedUrl + 重置 createdAt + `createClientForNode`→`AgentClient.getBaseInfo` 底层加密重连）→ `probeIpInfo {node:'test-a'}`。
**通过判据**：① observed 报域名更新 + 重连状态迁移（真实节点预期 offline→online）；② 节点记录的新 domain/ipv4 来自 agent 上报；③ probeIpInfo 回报 flag/ipType 前后对比并持久化。
**降级**：无真实可达节点时，改用「把域名改回 test-a.example.com」验证接口链路（预期重连失败但域名/缓存作废逻辑生效、observed 如实报错）。

---

## 现场清理（测试后）

1. `removeNodes`/UI 移除 test-a（T14 恢复过的），连同回收站内 test-b/test-c 一并「彻底删除」（或恢复备份的 `agent_recycle_bin`）。
2. 恢复备份的 `kisama_proxy_config`（或用 `updateProxyPool {remove:[两个假中转], enabled:<原值>}`）。
3. 清理挂件与样式：让 AI 执行「删除全部自定义脚本挂件和自定义样式，恢复原状」（走 inspect → 块删除/整份清空）。
4. `theme` 切回原主题；恢复备份的 `agent_nodes_config`、`kisama_custom_style/script`、`kisama_theme`。

## 覆盖核对表

| 用户要求入口 | 任务 |
|---|---|
| 换背景 | T1 |
| 图层透明化 | T2 |
| 颜色主题 | T3 |
| 鼠标特效 | T4 |
| 整体特效（雪花/樱花） | T5 / T6 |
| 音乐组件 | T7 |
| 自定义 JS 脚本（增删改共存） | T4–T8 |
| 点按钮 / UI 链路 | T9（贯穿全部任务） |
| 换中转（配置 + 定向） | T10 / T11 |
| 批量添加节点 | T12 |
| 批量移除条件节点到回收站 | T13 / T14 |
| agent-client 底层连接更新 IP | T15 |
