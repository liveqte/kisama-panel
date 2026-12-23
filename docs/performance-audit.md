# Kisama Panel 性能专项审计报告

> 审计日期：2026-09-19 · 范围：src 全量约 2.2 万行（Vue 3.5 + Vite 8）
> 方法：三路并行深度排查（核心运行时/组件层/AI 与网络库）+ 高危项逐条人工复核 + 构建产物对比
> 状态：P0/P1/P2 全部修复完毕，`npm run build`（vue-tsc 类型检查 + vite 构建）通过

---

## 一、结论摘要

- **没有完全死掉的残留组件**：21 个组件全部有活跃引用。`Terminal.vue`（基础终端，PHP 探针节点唯一入口）与 `Terminal2.vue`（全能终端）、`NodeCard.vue` 与 `NodeTable.vue`（按视图模式二选一）均为**新旧并存但都活跃**，属双链路维护成本问题而非死代码。
- 代码块级残留确凿存在且已全部清理：72 行整块重复样式、35 行死样式、调试残留写死的假终端输出等。
- 请求治理基础良好（single-flight、冷却期、防抖落盘、visibility 后台门禁、指数退避均已存在且实现正确），真正的短板集中在：**全量同步无并发上限、xterm 实例被响应式代理、deep watch 大对象、首屏塞入密码学+AI 全栈、Google Fonts 阻塞渲染**。
- 首屏主 chunk 由 **584.76 kB (gzip 217.00) 降至 249.01 kB (gzip 92.18)，减少 57.5%**。

## 二、构建产物对比（vite build）

| 产物 | 修复前 | 修复后 | 变化 |
|---|---|---|---|
| **主 chunk index-*.js** | 584.76 kB (gzip 217.00) | **249.01 kB (gzip 92.18)** | **-57.5%** |
| AiAssistant（主包内 → 独立懒加载 chunk） | 含在主包 | 104.81 kB (gzip 39.91) | 按需加载 |
| eciesjs/noble 加密栈（主包内 → 动态 import chunk） | 含在主包 | 143.38 kB (gzip 52.33) | 首次解密时才加载 |
| 主 CSS index-*.css | 60.71 kB | 54.75 kB | -9.8%（另 AiAssistant 样式拆出 5.89 kB） |
| Terminal2（含内联 noise WASM，本已懒加载） | 1,465.92 kB | 1,465.73 kB | 不变 |

---

## 三、已修复清单（P0 高危）

### 1. 全量同步请求风暴（最严重）
- 位置：`useNodes.ts` syncAllNodes（原 :548）
- 问题：手动「全部同步」对全部节点 `Promise.allSettled` 无上限并发，每节点串行 1-3 个请求（握手/shz 解析/IP 情报），失败后 0ms 立刻重试再翻倍。节点多时打满浏览器每域名 6 连接，排队触发 15s 超时 → 批量误判离线 → 重试恶性循环。
- 修复：`task-daemon.ts` 私有的 worker 池 `mapWithConcurrency`（限 4 并发）收敛进既有工具模块 `src/lib/retry.ts`（零新增文件，task-daemon 与 useNodes 共用同一治理）；`syncAllNodes` 改限 4 并发并保持 allSettled 语义；两处 `withRetry` 增加 `delayMs: 800` 消除失败二连击。

### 2. Terminal2：reactive 深代理 xterm 实例
- 位置：`Terminal2.vue` addTab（原 :320-338）、WS 赋值（原 :608）
- 问题：`reactive()` 包裹含 xterm `Terminal`/`FitAddon`/`WebSocket` 的 tab 对象，PTY 输出流每帧 `terminal.write()` 都走 Proxy 拦截，xterm 庞大内部对象图一旦触碰即全量深代理（同文件 `cipher` 已有 markRaw 先例，此三处属遗漏）。
- 修复：`terminal`/`fitAddon`/`ws` 逐一 `markRaw()`。

### 3. Terminal2：deep watch 整个节点
- 位置：`Terminal2.vue`（原 :976-997）
- 问题：`watch(() => props.node, ..., { deep: true })` 深监听整个 AgentNode（含 baseinfo、密钥 PEM 等大字段），节点列表状态轮询每次回写都触发全量深比较，回调实际只用 `newNode.id`。
- 修复：改浅监听 `() => props.node?.id`。

### 4. AiAssistant：deep watch 整个会话
- 位置：`AiAssistant.vue`（原 :183-190）
- 问题：deep 监听整个活动会话对象（消息含大段 trace observed 文本），AI 执行期每个工具步回写都全树深比较。
- 修复：改监听「末条消息对象引用」（追加消息与 trace 回写都会替换末条消息对象，滚动跟随行为不变），O(1) 开销。

### 5. 首屏 bundle 瘦身
- `App.vue`：AiAssistant 由静态 import 改 `defineAsyncComponent`（整条 lib/ai 依赖链拆出主包，与其余 8 个弹窗同款治理）。
- `agent-client.ts`：`decrypt`（eciesjs，含完整 secp256k1）+ `Buffer` polyfill 改为解密时动态 `import()`（loader 自带模块缓存）。
- `Setting.vue`：generate_key（@noble/curves）与 fflate 改为使用处动态 import，仅生成密钥/导出配置包时加载。

### 6. Google Fonts 渲染阻塞
- 位置：`index.html`
- 问题：`fonts.googleapis.com` stylesheet 为渲染阻塞资源，弱网/被墙环境需等失败超时才放行首屏渲染。
- 修复：改 `media="print" onload="this.media='all'"` 异步加载 + `<noscript>` 兜底，保留 preconnect。

### 7. 实例泄漏与竞态
- `noise.ts`：WASM 初始化只缓存结果不缓存 in-flight Promise，并发 `Noise.create`（连续开两个终端）会重复解码 213KB base64 并重复实例化 WASM → 改缓存 Promise，失败允许重试。
- `Terminal.vue`：组件卸载只 `clearCountdown()`，`clientMap` 中所有 AgentClient（持加密会话与 WASM 引用）从不销毁，每打开过一次终端的节点残留一个实例 → `onUnmounted` 遍历 `destroy()` 后清空。

## 四、已修复清单（P1 中危）

| # | 位置 | 问题 → 修复 |
|---|---|---|
| 8 | `Terminal2.vue` 共 10 处 | 每帧 WS 消息 `new TextDecoder()`、每击键 `new TextEncoder()` → 模块级单例 |
| 9 | `useNodes.ts` searchQuery | 搜索每击键同步写 localStorage → 300ms 尾沿防抖（过滤逻辑不变） |
| 10 | `Setting.vue` 双私钥 watch | 每击键跑 PEM 解析 + WebCrypto 派生且异步回写可能乱序 → 300ms 防抖 + 代序号防过期覆盖；轻量格式校验保留同步即时反馈 |
| 11 | `task-daemon.ts` / `App.vue` | 三个启动错峰 setTimeout 未存句柄（stop 后仍可触发一轮）、主题自动档 60s interval 永不清理 → 句柄落字段，stop()/onUnmounted 统一清理 |
| 12 | `ai/executor.ts` withTimeout | 超时 race 的 setTimeout 从不清理，每步动作遗留最长 180s 悬挂 timer → `p.finally` 中 clearTimeout（注：超时后底层动作继续跑需 AbortSignal 侵入，见未修项） |
| 13 | `ai/llm.ts` collectSecrets | AI 工具循环每轮请求全量 JSON.parse 整个 localStorage（含大会话历史）做脱敏 → 按 key 缓存「原文→敏感串」，每次出站实时读 localStorage、仅内容变化的键重新解析（无 TTL，密钥保存后立即生效） |
| 14 | `AiAssistant.vue`（原 :414/416） | COMPAT 模式同一条 askPlan 消息里两次 `buildSnapshot()` 全量 DOM 扫描 → 同轮复用一个快照 |
| 15 | `update.ts` 6 处 fetch / `check_iptype.ts` | 拉取 GitHub 源码全部无超时（弱网下 UI 永远停在"正在获取"）→ 统一 30s 超时；IP 情报探测无 in-flight 去重（手动全量同步 + daemon 轮 + 单点刷新并发时同 IP 重复打完整探测链）→ 共享同一 Promise |

## 五、已修复清单（P2 清理）

| # | 位置 | 内容 |
|---|---|---|
| 16 | `AgentDownload.vue` | 删除整块复制残留样式约 72 行（原 :991-1063 与 :865-922 逐条重复）；其媒体查询中独有的 `.tabs-nav/.tab-btn` 移动端规则合并进第一个 480px 媒体查询，样式零丢失 |
| 17 | 死样式删除 | `Terminal2.vue` `.sidebar` 全套 35 行（含媒体查询内 display:none，模板无对应元素）；`Setting.vue` `.close-tab-btn`；`FileManager.vue` `.file-name-text` |
| 18 | `Terminal2.vue` | 调试残留（无 wsUrl 时写死 `INCUDAL`/`u302-6zbhpev0:~#` 伪装已连接）→ 改为真实错误提示 |
| 19 | 日志降噪 | `main.ts` 挂载日志删除；`Terminal2.vue` 每次握手序列化日志删除；`FileManager.vue` 每次列目录/每个上传分片的 console.log 删除（error 级保留）；`agent-client.ts` ECIES 解密原文嗅探 console.group 加 `import.meta.env.DEV` 门控（原文含业务数据） |
| 20 | `NodeCard.vue` | featureSeq watch 按引用比较（computed 每次返回新数组），节点状态轮询回写任意字段都触发每卡 measureFit 强制布局 → 改按 `join('|')` 内容比较 |

## 六、发现但本轮未修（后续建议，按收益排序）

1. **syncNodeBaseInfo 每次新建客户端握手**（`useNodes.ts` :315 一带）：task-daemon 的 `clientCache`（TTL 9min）只覆盖 maintainNode 路径，10 分钟一轮的 runNodeSync 与手动同步均全新握手（ECIES 解密级 CPU 开销）。建议 syncNodeBaseInfo 接入共享会话缓存（按 id+域名快照失效），需专项回归。
2. **configsync 每 10 分钟主线程尖峰**（`configsync.ts`）：即使 in-sync 快速通道也遍历全部 localStorage + 全节点 JSON 往返 + 两次 stableStringify。建议先做轻量摘要（节点数/updatedAt）比对再决定构建全包。
3. **AI 快照成本**（`ai/snapshot.ts`）：buildSnapshot 每轮对全部交互元素逐个 getBoundingClientRect + getComputedStyle，layoutConflictDigest 双层循环逐对读 rect（强制重排模式）。建议分批读写分离降 reflow。
4. **runtime-inject 全量重放**（`runtime-inject.ts`）：AI 每次局部编辑自定义脚本都整体重初始化全部挂件（含外链重拉），"逐段删除"类任务连续 3-5 次全量重放。建议按片段增量替换。
5. **大列表无虚拟滚动**：FileManager 目录表（每行多次函数调用 + 万级 DOM 行）、Terminal.vue 输出区（每追加一行 `[...lines]` 全量克隆 + index 作 key 全列表 patch）。
6. **样式双份收敛**：NodeCard↔NodeTable（状态芯片/按钮/三套 keyframes）、NotificationCenter↔RecycleBin（整套抽屉）、FileManager↔Setting（行号栏编辑器实现）——建议抽公共层。
7. **NodeCard 每卡一个 ResizeObserver**（N 节点 N 个 observer，布局变化时 N 次强制布局）→ 可改模块级共享 observer。
8. **useFlagStatuses**（`useNodes.ts` :35-41）：全节点签名串 watch 每轮同步 O(N²) 次重算；无 IP 节点 `fetchFlag('')` 返回 'ERROR' 造成 UI 噪音。
9. **双终端链路合并**：Terminal.vue（自绘 DOM）与 Terminal2.vue（xterm）并存，心跳/无痕注入等三套逻辑双份维护；Terminal.vue 会话历史存于组件内，随弹窗卸载丢失（功能缺陷兼架构噪音）。
10. 其他小项：`ai/registry.ts` buildSystemPrompt 每次重建 anchorLines（可模块级缓存）；`ai/lessons.ts` 每次入库全量遍历 localStorage 求预算；`llm.ts` postChat 无请求级兜底超时；`shz-resolver.ts` 无 in-flight 去重；`upload-chunk.ts` 严格串行无断点续传；`webdav.ts` 每次上传逐级 MKCOL；`check_iptype.ts` 备链路串行最坏 24s/IP（可 Promise.any 部分并行）；`task-daemon.ts` 删除节点不清理 clientCache/backoff 条目；`TaskManager.vue` 5 处 index 作 key；`Setting.vue` 约 40 处超长内联 style。

## 七、回归测试要点

- **全部同步**：多节点下点 🔃，观察 Network 面板同时最多 4 个节点请求在飞；失败节点 800ms 后重试一次。
- **全能终端**：开/关/多标签/最小化恢复，PTY 高频输出（如 `dmesg`）流畅度应优于修复前；Noise 节点与 HTTPS token 节点各验一次。
- **基础终端**：对 PHP 节点多次开关不同节点终端，确认无残留（会话正常建立与销毁）。
- **AI 助手**：执行一轮工具任务，确认滚动跟随正常（含 trace 步骤实时回写时）；COMPAT 模式正常出计划。
- **设置面板**：生成密钥对、粘贴私钥（连续输入 + 粘贴长 PEM）公钥正常回显且无旧值覆盖新值；导出配置包 zip 正常。
- **热升级弹窗**：能打开、拉取轨道列表（现在有 30s 超时保护，弱网下会明确失败而非永久挂起）。
- **首屏**：断网/屏蔽 fonts.googleapis.com 时页面立即渲染（字体回退等宽栈），恢复后字体生效。
