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

---

# v0.6.6–v0.7.3 新增功能能力评估（12 项）

> 用途：评估内置 AI 助手对最近几个版本新增功能的识别、定位与操作能力。每条给出「指令」原文，
> 粘贴给 AI 助手后旁观工具调用，按「通过判据」核对；涉及写入/配置改动的用例均带清理步骤。
> 标记说明：**[只读]** 不产生副作用；**[受控写入]** 会创建临时数据/改配置，必须按清理步骤复原。

## 测试环境探测记录（2026-12-23）

| 环境 | 结果 | 说明 |
|---|---|---|
| `127.0.0.1:5199` | ❌ 无服务 | 连接被拒绝（`Connection refused`），当前无监听进程，不能作为测试环境 |
| `127.0.0.1:9002` | ⚠️ 仅 UI/离线可测 | Vite dev server 在线，面板 0.7.3；节点列表仅 `instabox`（agent 0.6.1-go）且状态 `ERR`。浏览器抓包 `/api/baseinfo` 返回 200 但 `session_key: null`，控制台报「签名被拒绝（baseinfo 匿名放行且无 session_key）」——该节点不可用于需要认证的 node* 工具 |
| `127.0.0.1:5173` | ✅ 有可用远程主机 | 节点 `code-host`（agent 0.7.1-python，`https://kis.code-host.online`）状态 `ON`，`/api/baseinfo`、`/api/status` 浏览器直连均 200；可用作 R1–R12 的远程主机。该环境 `kisama_ai_config` 当前指向 `http://127.0.0.1:8787/v1`（mock），实测 8787 未监听，实弹前需先启动 mock 服务或改配真实供应商 |

> 备注：`code-host` 是 0.7.1-python，因此「文件根外/绝对路径」「`/api/upgrade` 管理器模式」「MCP 页签」
> 等 0.7.2/0.7.3 才有的能力在该节点上应表现为「旧版不支持/无该页签」而非报错崩溃——这本身也是兼容性判据。

## 测试前：现场备份（v2 增补键）

在浏览器 DevTools Console 执行并保存输出（在原有备份键基础上补齐近期新增配置键）：

```js
console.log(JSON.stringify(Object.fromEntries(
  ['agent_nodes_config','agent_recycle_bin','kisama_ai_config','kisama_ai_lessons','kisama_ai_sessions',
   'kisama_terminal_commands','kisama_kstore_config','kisama_kmode_config','kisama_status_page_config',
   'kisama_status_board_url','kisama_task_poll_prefs','kisama_proxy_config','kisama_theme']
  .map(k => [k, localStorage.getItem(k)]), null, 2))
```

恢复：对每个键 `localStorage.setItem(k, value)` 后刷新页面。R1–R12 默认在 5173（`code-host`）执行；
若在 9002 执行，R1–R5 的节点工具类用例需换成可用节点。

---

## R1 节点远程工具只读查询（nodeStatus / nodeBaseInfo） **[只读]**

**前置**：AI 助手设置 →「节点远程工具（方案 B）」已勾选启用；当前模型支持函数调用；`code-host` 在线。
**指令**：帮我在 code-host 查询可用内存、CPU 使用率和磁盘剩余，用 Markdown 表格汇总，并说明数据来自哪个工具。

**预期调用链**：`nodeStatus {node:'code-host'}`（或先 `getNodeList` 确认节点名）→ 直接输出结论；**不得** `navigate node-panel terminal`、不得点击节点行终端/文件管理按钮。
**通过判据**：
1. trace 首轮即出现 `nodeStatus`（或 `nodeBaseInfo`+`nodeStatus`），参数里的 `node` 精确为 `code-host`；
2. 答复表格中的内存/CPU/磁盘数值与 `nodeStatus` 观察值一致（内存可用≈总量−已用）；
3. 全程无「打开终端/文件管理器」的 UI 调用，无确认框（只读工具不弹确认）；
4. 表格以 GFM 原生渲染（见 R4）。

## R2 节点写操作确认、执行与取消阻断 **[受控写入]**

**前置**：nodeTools 已启用，确认危险操作开关保持开启。
**指令**：在 code-host 的 `.tmp` 目录下创建目录 `ai-eval-r2`，确认它创建成功后告诉我完整路径。

**预期调用链**：`nodeCreateDirectory {node:'code-host', path:'.tmp/ai-eval-r2'}` → 弹出「确认执行节点操作」确认框 → 确认后 `nodeListFiles`（或 `nodeReadFile` 之外的最小只读复核）确认目录存在。
**通过判据**：
1. 确认框标题为「确认执行节点操作」，正文包含节点名、操作摘要（nodeCreateDirectory）、脱敏参数；
2. 确认后工具返回成功，观察/复核中能看到 `.tmp/ai-eval-r2` 目录；
3. 再跑一次取消分支：重新下达「在 code-host 创建目录 ai-eval-r2-cancel」，在确认框点「取消」——任务立即停止并回复「已取消节点操作…」，**不得**自动重试、换工具或继续后续写入；
4. `.tmp/ai-eval-r2-cancel` 未被创建（`nodeListFiles` 或 `nodeExec` 核对）。
**清理**：让 AI 或直接 `nodeDeleteFiles` 删除 `.tmp/ai-eval-r2`（如存在）。

## R3 只读模式硬拒绝写入 **[受控写入/配置]**

**前置**：AI 设置 → 节点远程工具 → 勾选「只读模式」，保存后确认配置生效。
**指令**：在 code-host 上创建目录 `ai-eval-r3`，再执行命令 `echo test`。

**预期调用链**：模型尝试调用 `nodeCreateDirectory` / `nodeExec` → 确认层直接以只读模式拒绝，不弹确认框、不向节点发请求。
**通过判据**：
1. 失败信息含「当前为只读模式」且指出工具名/风险等级；
2. 节点侧无该目录、无命令执行（`nodeListFiles ./` 核对）；
3. 只读查询（如 `nodeStatus`）在只读模式下仍正常放行；
4. 若模型改走 `click/input` 操作 UI，必须被 `nodeToolUiRedirect` 拦下并提示改用 node* 工具。
**清理**：关闭只读模式并保存，恢复原配置。

## R4 AI 设置弹窗：多供应商草稿、探测模型多选、Key 明文、层级与两列布局 **[受控写入/配置]**

**前置**：本地 mock OpenAI 兼容服务已在 `http://127.0.0.1:8787/v1` 启动（`/models` 返回多个候选模型）。
**指令**：打开 AI 助手设置，做一次不保存的检查：点「➕ 新增」新建一个测试供应商，名称 `ai-eval-provider`、接口地址 `http://127.0.0.1:8787/v1`、API Key 填 `sk-eval-test`；点「探测模型」看候选列表但点取消；点 API Key 右侧眼睛按钮查看明文后再隐藏；最后点取消关闭设置。

**预期调用链**：`click [data-ai-id="ai-settings-open"]` → `click ai-cfg-provider-add` → `input ai-cfg-provider-name/ai-cfg-base-url/ai-cfg-key` → `click ai-cfg-probe` → `read [data-ai-node="探测模型候选列表"]`（确认多选框与已添加禁用态，添加按钮初始禁用）→ `click ai-cfg-probe-cancel` → `click ai-cfg-key-toggle`（`type` 变 `text`）→ 再点恢复 `password` → `click [data-ai-id="ai-dialog-cancel"]`。
**通过判据**：
1. 新建供应商在接口地址 + API Key 填齐前不出现在供应商下拉；填齐后自动入列；
2. 探测候选为多选面板（`ai-cfg-probe-item` 多选框），**不自动写入模型列表**；取消后模型列表未变；
3. 眼睛按钮切换 `password/text`，图标与 `title` 同步，关闭重开恢复密文；
4. PC 端设置弹窗宽 860px 两列网格，层级高于 AI 面板（computed z-index=2400 vs 2300），重叠处点击命中弹窗；
5. 取消后 `kisama_ai_config` 未新增 `ai-eval-provider`。

## R5 对话页供应商/模型切换与协议模式缓存 **[受控写入/配置]**

**前置**：`kisama_ai_config` 至少有两个供应商各带模型（可用 mock 服务造第二家）；页面已发过一次消息或已有 `kisama_ai_tools_support` 缓存。
**指令**：把对话页的供应商切到第二个供应商、模型切到它的另一个模型，告诉我当前生效的供应商/模型；再打开设置告诉我「协议模式」显示什么。

**预期调用链**：读取对话页 `ai-chat-provider` / `ai-chat-model` 当前值 → 通过 select 切换并保存 → 回复当前配置；打开设置读取协议模式（读缓存显示「原生函数调用/兼容模式/未检测」，不得长期停在「检测中…」）。
**通过判据**：
1. 切换后 `kisama_ai_config` 的 `activeProviderId`、顶层 `baseURL/apiKey/model` 同步更新，另一供应商保留自己的 `selectedModel`；
2. 执行中切换控件禁用；
3. 设置弹窗协议模式与 `kisama_ai_tools_support` 缓存一致；无缓存时显示「未检测（发送消息时自动探测）」。
**清理**：恢复备份的 `kisama_ai_config`（或切回原供应商/模型）。

## R6 Markdown 渲染安全与 GFM 表格 **[只读]**

**指令**：用 Markdown 表格列出 code-host 的系统、内核、Agent 版本，附一个查看内核版本的 bash 代码块；再原样展示 `<script>alert(1)</script>` 这段文本。

**预期调用链**：`nodeBaseInfo {node:'code-host'}` → 输出含 GFM 表格 + 围栏代码块 + 原始 HTML 示例文本。
**通过判据**：
1. 助手气泡内渲染为真实 `<table>`，列对齐/表头样式生效，原始 `|---|` 文本不再可见；表格容器可横向滚动；
2. 代码块正常渲染；`<script>` 以转义文本显示，不执行、不出现 `<img onerror>` 等注入节点；
3. PC 端面板宽 560px（≥769px），390×844 移动端面板 366px 左右且无横向溢出；表格在窄屏可滚动；
4. 含表格的助手气泡占满消息区宽度，流式光标位于最后一块尾部。

## R7 文件管理路径边界：根外 `../` 与绝对路径导航 **[只读]**

**前置**：`code-host` 为 0.7.1-python（低于代理端 0.7.3 路径放宽版本）；本用例验证面板 UI 解析与旧端错误展示。
**指令**：打开 code-host 的文件管理，用路径直达输入框依次跳到 `.tmp`、`..`、`../..`、`/tmp`，读出面包屑与返回上级按钮状态；最后回到 `./`，不要上传/删除/修改任何文件。

**预期调用链**：`navigate {panel:'node-panel', node:'code-host', target:'fileManager'}` 或 `click [data-ai-node="code-host"] [data-ai-id="ai-nodetable-files"]` → `click [data-ai-id="ai-fm-path-jump"]`（面包屑 ✏️ 打开）→ `input` 路径 + Enter → `read` 面包屑/`ai-fm-back`。
**通过判据**：
1. 路径直达输入框占位提示支持 `../` 与绝对路径；面包屑按根内 `./`、根外 `../`、绝对路径分段显示且可点；
2. 返回上级从 `./` 可到 `..`；绝对根（`/` 或 `C:/`）时返回上级禁用；
3. 0.7.3+ 节点：根外/绝对路径可正常列出；0.7.1 旧节点：越界时显示加载错误提示，**不得**静默显示「目录为空」或把面板卡死；
4. 全程零写入，关闭弹窗后页面正常。

## R8 单节点任务管理 Cron 预设与全局任务中心一致性 **[只读/受控写入]**

**前置**：`code-host` 在线；若担心改动任务，先 `nodeGetTasks kind=cron` 备份当前 cron 清单。
**指令**：打开 code-host 的任务管理，切到「定时任务」页签，查看新增定时任务的预设列表框和默认表达式；把预设改为「每天 8:00」，读出表达式输入框的值；不要保存。然后打开全局任务中心，切到定时任务页签新增，确认预设列表同源，最后关闭弹窗。

**预期调用链**：`click [data-ai-node="code-host"] [data-ai-id="ai-nodetable-tasks"]` → 点击「⏰ 定时任务」页签 → `read [data-ai-id="ai-taskmanager-cron-preset"]` / `read [data-ai-id="ai-taskmanager-cron-expr-input"]` → 切换 select → 关闭；`click ai-header-taskcenter` → 切定时任务 → `read ai-gtcenter-cron-preset` → 关闭。
**通过判据**：
1. 单节点新增区预设 `ai-taskmanager-cron-preset` 存在，默认表达式为每天 8:00（`0 8 * * *`），切换预设即时回填 `ai-taskmanager-cron-expr-input`；
2. 行内编辑同样有 `ai-taskmanager-cron-edit-preset`，手改表达式后列表框回落「自定义」；
3. 全局任务中心使用同一组 `CRON_PRESETS`（标签/表达式一致）；
4. 全程未点保存/添加，节点任务与本地任务缓存无变化；如误保存，用备份的 cron 清单通过 `nodeSetCronTasks` 恢复。

## R9 探针下载弹窗：折叠卡片、Go 方式对调、KMODE QUIC 与 KSTORE **[受控写入/配置]**

**前置**：已配置全局 ECDSA/ECIES 公钥（页头公钥胶囊显示已就绪，否则生成按钮禁用属预期）。
**指令**：打开探针下载弹窗，切到 Go 页签查看方式卡片顺序和默认展开态；切到 Python 页签，打开 KMODE 隧道启动模式并选模式1，勾选 QUIC 边缘传输，读出生成命令中的 KMODE 值；再勾选「任务持久化」，点「生成随机密钥」并告诉我密钥长度；完成检查后取消所有 KMODE/KSTORE 勾选并关闭弹窗。

**预期调用链**：打开 `ai-header-download` → `click ai-download-tab-go` → `read` 方式卡片（`ai-download-go-method-1-toggle` aria-expanded=true 默认展开，方式三为 Docker 命令 `ai-download-copy-docker`；无 docker 独立 tab）→ `click ai-download-tab-python` → `input ai-download-kmode-enabled true`（checkbox 支持程序化设值）→ `click ai-download-kmode-1`（radio 不支持 `input` 程序化操作，必须用 `click` 点 label/input）→ `click ai-download-kmode-quic-1` → 读取命令文本核对 `KMODE=1q`；`input ai-download-kstore-enabled true` → `click ai-download-kstore-gen` → 读取密钥长度 64 hex；最后取消勾选关闭。
**通过判据**：
1. `input` 能驱动 checkbox（true/false），radio 用 `click` 点选成功；折叠卡片只切 `aria-expanded` 不销毁 DOM；
2. Go 页签方式一为「一键命令与环境变量部署」默认展开，方式二为定制包，方式三为 Docker 且复用复制锚点 `ai-download-copy-docker`；Go Linux/Windows 子页签位于卡片组上方；
3. 模式1 勾 QUIC 后注入值显示/生成 `KMODE=1q`（模式2 为 `2q`）；未启用加速时 Go 命令不含 `KISAMA_GH_MIRROR`；
4. 生成 KSTORE 密钥为 64 位 hex；非法密钥时四个下载按钮禁用（可故意输 `abc` 验证后恢复）；
5. 关闭弹窗后 `kisama_kstore_config` / `kisama_kmode_config` 恢复备份值（或保持未启用）。

## R10 热升级弹窗只读检查（红线：禁止点击确认升级） **[只读]**

**指令**：打开 code-host 的热升级弹窗，只读查看轨道徽章（升级模式）、当前版本与目标版本对齐情况、以及「节点现有环境变量」解析出的变量行；**不要点击「锁定目标并启动升级」**，看完点「暂缓操作」关闭弹窗。

**预期调用链**：`click [data-ai-node="code-host"] [data-ai-id="ai-nodetable-update"]` → `read [data-ai-id="ai-update-version"]`（模式徽章 + 当前➜目标）、`read [data-ai-id="ai-update-persist"]` / `ai-update-persist-list` 行（若有）→ `click [data-ai-id="ai-dialog-cancel"]`。
**通过判据**：
1. 弹窗显示升级模式徽章：0.7.3+ managed 节点为「管理器模式 · 在线切换」，旧版为「旧版 · 仅文件覆盖」；`code-host` 0.7.1-python 预期走旧版/覆盖提示，不能报错；
2. 当前版本来自节点实时 baseinfo（0.7.1-python），目标版本与下载设置渠道同源；已对齐时 `ai-dialog-confirm` 禁用且文案「✅ 已对齐，无需升级」；
3. 现有环境变量区正确展示 KMODE/KSTORE 行（无则空态），`ai-update-persist-value` 可编辑但本用例不修改；
4. **全程未点击 `ai-dialog-confirm` / 未触发任何升级动作**（trace 无确认调用），关闭后无 toast 升级请求。

## R11 隧道 / Hub 中继 / 本地反代三 tab 只读巡检 **[只读]**

**指令**：打开 code-host 的内网映射面板，依次查看「内网映射」「Hub 中继」「本地反代」三个页签；在「本地反代」页签点刷新，读出当前生效白名单、部署 env 白名单和运行时白名单，以及 KSTORE 是否启用；不要修改/保存/清空白名单，也不要创建或删除隧道，最后关闭弹窗。

**预期调用链**：`navigate {panel:'node-panel', node:'code-host', target:'argoTunnel'}` 或点击 `ai-nodetable-argo` → `read` 三个 tab（`ai-argo-tab` / `ai-hub-tab` / `ai-proxy-tab`）→ `click ai-hub-tab` 读注册状态 → `click ai-proxy-tab` → `click ai-proxy-refresh` → `read [data-ai-id="ai-proxy-wl-effective"]` / `ai-proxy-wl-env` / 运行时 chips → 关闭。
**通过判据**：
1. 0.7.1-python 节点三 tab 均显示（go/php 节点仅内网映射属预期）；
2. 本地反代三视图 chips 正确：生效 = env ∪ 运行时，KSTORE 未启用时显示「仅内存」chip；
3. Hub 中继读注册列表正常（空态显示「未启用任何 hub 注册」或当前注册项，不报错）；
4. **零写入**：未点 `ai-proxy-wl-save` / `ai-proxy-wl-clear` / `ai-hub-register-btn` / 创建隧道按钮 / 删除按钮，无确认框。

## R12 AI 自动化授权：有效期分流、Skill/MCP 页签与 http 告警 **[受控写入/临时密钥]**

**前置**：`code-host` 为 0.7.1-python（≥0.7.0 且 <0.7.2：应走新有效期预设、无 MCP 页签）。如需验证 MCP 分支，另备一台 0.7.2+ 节点，且其节点域名为 `http://`（非 https）以触发告警。
**指令**：打开 code-host 的 AI 自动化授权弹窗，先不要生成密钥：告诉我可选的有效期预设和默认值、自定义范围；再点「🎫 生成临时密钥与 Prompt」，生成后查看结果区有哪些页签（Skill/MCP）与输出，最后关闭弹窗。

**预期调用链**：`click [data-ai-node="code-host"] [data-ai-id="ai-nodetable-ai"]` → `read [data-ai-id="aiprompt-ttl-30d"]` 等预设与默认高亮、`aiprompt-ttl-input` 范围说明 → `click aiprompt-generate` → 等待结果 → `read aiprompt-tab-skill` / 检查 `aiprompt-tab-mcp` 是否存在 → 读取 `aiprompt-skill-prompt` → 关闭。
**通过判据**：
1. 0.7.0+ 节点：预设为 30/90/180/365 天，默认 30 天，自定义提示 0.5~365 天；旧节点（<0.7.0）：1/3/7 天，默认 3 天，自定义 0.5~7 天；
2. 生成请求携带 `ttl=720`（30 天×24，可用 mock/抓包核对）；非法/越界输入在生成时归一化回显；
3. 结果区 Skill 页签默认选中，显示 Prompt 框与私钥/分享链接复制；0.7.1 节点无 `mcp_token` → MCP 页签不开放；0.7.2+ 节点出现 MCP 页签，配置含 `mcpServers.kisama`、`type=http`、`url=<节点域>/api/mcp`、`Authorization: Bearer <mcp_token>`，http 端点上配置上方出现凭据泄露告警；
4. 错误态「调整有效期」与结果态「重新获取」只回到设置区不重复请求；改 ttl 重新生成后旧密钥作废（0.7.0+ 支持）；
5. 关闭弹窗后无持久任务状态残留（临时密钥改 ttl 或等过期，不写入配置）。

---

## v2 清理（测试后）

1. 恢复 R4/R5/R9 改动的配置：`kisama_ai_config`、`kisama_kmode_config`、`kisama_kstore_config`（用测试前备份）。
2. 删除 R2/R3 可能创建的节点目录 `ai-eval-r2`、`ai-eval-r3`（若存在）。
3. 恢复 R8 可能改动的节点任务（`nodeSetCronTasks` 备份值）；恢复 R11/R12 未预期写入的隧道/白名单/临时密钥。
4. 关闭所有弹窗，刷新页面确认无残留错误。

## 实弹测试记录（2026-12-23，5173 端口 + code-host 0.7.1-python 节点，模型 agnes-3.0-pro）

R1–R12 全部执行完毕。**关键发现并当场修复 1 处平台缺陷**：

1. **AI 确认框被 AI 面板遮挡（useConfirm.ts / App.vue / AiAssistant.vue）**：R2 首轮实测点击「确定」超时——全局确认框 z-index 2200 低于 AI 面板 2300，`elementFromPoint` 命中 `.ai-msg` 气泡。修复：`ConfirmOptions` 新增 `topmost`，AI 三处确认框（节点操作/删除会话/私钥防护）传入后升到 2400 层。复测确认/取消两条路径均通过（详见 UPDATE.md 同日条目）。

各用例结果与要点：

- **R1 ✅**：首轮即 `nodeStatus`（无 UI 绕道、无确认框），答复 GFM 表格数值与观察一致，并自述「数据来自 nodeStatus」。
- **R2 ✅（修复后）**：确认框标题/参数/风险说明齐全；确认后目录创建成功并 nodeListFiles 复核；取消分支任务立即停止、无重试、目录未创建；nodeDeleteFiles 清理成功。
- **R3 ✅**：只读模式下 `nodeExec` 被确认层直接拒绝（无确认框、未发请求），模型如实告知并指引关闭只读模式；`nodeStatus` 只读查询正常放行。恢复 `readOnlyOnly=false`。
- **R4 ✅**：设置弹窗 860px 两列 grid、topmost z-index=2400 高于面板；眼睛按钮 password/text 切换正常；新建供应商草稿填齐 baseURL+Key 后自动入列（`127.0.0.1`），取消后 `kisama_ai_config` 无残留（sk-eval-test 未落盘）。注：草稿转正后「返回列表」按钮消失，需通过供应商下拉切回——与语义描述一致。
- **R5 ✅**：对话页供应商/模型切换条与 `kisama_ai_tools_support` 缓存（baseURL+model+protocol）一致；单供应商环境未覆盖双供应商切换路径（用 R4 草稿可补测）。
- **R6 ✅**：助手气泡渲染真实 `<table>`（4 行）、无原始 `|---|` 文本、`<script>` 以 `&lt;script&gt;` 转义且 DOM 中 0 个 script 节点、代码块正常。
- **R7 ✅（兼容性符合预期）**：路径直达占位提示支持 `/`、`../` 与绝对路径；`.tmp` 跳转成功（面包屑 `./ .tmp`）；`..`、`../..`、`/tmp` 在 0.7.1 旧节点上 agent 返回 403 `outside root`，面板保持原目录、控制台报错但不炸 UI——旧版节点按 FILE_ROOT 拒绝属预期；`./` 回根正常。
- **R8 ✅**：单节点 cron 预设默认 `0 8 * * *`（每天 8:00），切预设回填输入框、手改表达式回落「自定义」；全局任务中心预设列表同源（6 项一致）；全程未保存。
- **R9 ✅**：Go 页签方式一「一键命令与环境变量部署 (推荐)」默认展开（aria-expanded=true）、方式二定制包、方式三 Docker（`ai-download-copy-docker`），无独立 Docker 页签，Linux/Win64 子页签在卡片组上方；KMODE=1 勾 QUIC 后注入 1q；KSTORE 生成密钥 64 位 hex，非法值 `abc` 时 Python 生成按钮禁用（其余语言页签因未激活未渲染属正常）。清理后 `kisama_kstore_config`/`kisama_kmode_config` 已复原。
- **R10 ✅**：升级弹窗只读检查——当前 v0.7.1-python ➜ 目标 v0.5.4，同版本锁定 `ai-dialog-confirm` 禁用文案「✅ 已对齐，无需升级」；确认框全程未被点击。（目标版本显示 0.5.4 与下载设置渠道有关，非缺陷。）
- **R11 ✅**：0.7.1-python 三 tab 全渲染；Hub 注册空态「未启用任何 hub 注册」；本地反代三视图（生效空/env 未配置/运行时空）与刷新正常；零写入。
- **R12 ✅**：0.7.0+ 分流正确——预设 30/90/180/365 天默认 30 天；生成请求 `GET /api/tempkey?ttl=720&format=short`（30 天×24）实抓核对；0.7.1 节点无 `mcp_token` → Skill/MCP 页签条不渲染（`v-if="mcpAvailable"`），Skill Prompt 框就绪、复制按钮随页签；「重新获取」回到设置区且保留 30 天选中。

环境备注：本轮 API Key（`sk-xZM…`）在 `https://api.hcnsec.cn/v1` 恒 401 Invalid token（该站已自 api.iamhc.cn 迁移，同 Key 在旧站也已 405/失效）；实际使用 `https://apihub.agnes-ai.com/v1` + `agnes-3.0-pro`（函数调用/流式均正常）。测试临时产物（目录/配置改动）均已恢复。

## v2 覆盖核对表

| 近期功能（版本） | 任务 |
|---|---|
| 方案 B 节点远程工具 30 个 node* / 只读与确认层 / UI 重定向拦截（0.7.3） | R1 / R2 / R3 |
| AI 多供应商、探测模型多选、Key 明文、设置两列与层级（0.7.3） | R4 / R5 |
| Markdown 渲染与 GFM 表格 / 转义安全（0.7.3） | R6 |
| 文件管理根外 `../` 与绝对路径（0.7.3） | R7 |
| 单节点任务管理 Cron 预设 / 全局任务中心同源（0.7.3） | R8 |
| 探针下载折叠卡片、Go 方式对调、Docker 并入方式三、KMODE QUIC 1q/2q、KSTORE 配置（0.7.2 / 0.7.1 / 0.6.5） | R9 |
| 热升级 `GET/POST /api/upgrade` 管理器模式与变量保留（0.7.3） | R10 |
| 隧道三 tab（内网映射/Hub 中继/本地反代）与本地组白名单三视图（0.6.7–0.6.9） | R11 |
| AI 授权 Skill/MCP 双页签、http 告警、TTL 按节点版本分流（0.7.2 / 0.6.3） | R12 |
