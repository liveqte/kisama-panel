# 移动端适配计划与实施记录

> 状态：**已完成实施（2026-09-19）**，阶段 0–4 全部落地；`npm run build` 通过；浏览器移动模拟（375×667）与桌面 1440px 回归对比均验收通过。
> 遗留一项需真机人工验证：FileManager 长按呼出菜单（开发环境无 agent 凭据，无法加载真实文件列表做端到端验证；逻辑与桌面右键菜单共用 openContextMenuAt，桌面右键行为未改动）。
> 断点约定：**主断点 768px**（手机/平板分界，CSS 与 JS 对齐）、次断点 480px。
> 原则：桌面体验不动，只加 `@media` 增量；`matchMedia` 仅用于视口宽度/pointer 检测，**不用于主题**（auto 主题为时间驱动，见 `src/lib/theme.ts`，项目禁止 prefers-color-scheme）。

## 一、问题清单（适配前盘点，375–430px 触屏视角）

| 等级 | 组件 | 核心问题 | 状态 |
|---|---|---|---|
| P0 | DialogModal.vue | `.dialog-content` `min-width:420px`（:92）打穿所有弹窗（min-width 压过 max-width）；drawer `min-width:360px`（:120）；关闭按钮 24px 触控目标过小 | ✅ 已修 |
| P0 | NodeTable.vue | fixed 列宽 435px+ + `overflow:hidden`（:212）直接裁切内容；28px 行按钮；hover 预览 | ✅ 已修（小屏强制卡片 + 横向滚动兜底） |
| P0 | FileManager.vue | 工具栏不换行溢出；iOS 无 contextmenu → 无法进目录；弹窗体 min-width 460–1050px（编辑器不可用）；overlay padding 40px | ✅ 已修 |
| P1 | Terminal2.vue | 无 ResizeObserver/visualViewport → 软键盘/旋屏后 xterm 错位；悬浮球仅 mousedown 拖拽（触屏失效）；100vh + min-height:500px | ✅ 已修 |
| P1 | UpdateModal.vue | `.picker-container` `width:500px`（:432）溢出；form-row 不换行；继承 DialogModal min-width | ✅ 已修 |
| P1 | Setting.vue | 4 个 tab 不换行不滚动，>375px 溢出 | ✅ 已修 |
| P2 | NodePreview.vue | 纯 hover 驱动（触屏误触）；width:320px 无 vw 兜底 | ✅ 已修 |
| P2 | NodeCard.vue | 32px 按钮、title 无 tooltip（触屏无提示）、hover 预览 | ✅ 已修（40px 触控目标 + 触屏禁用 hover 预览） |
| P2 | Terminal.vue | 80vh 不响应软键盘；↑/↓ 历史仅 keydown | ✅ 已修（dvh + useKeyboardInset） |
| P3 | NodeFilterSort.vue | 触控目标偏小；搜索框固定 150px | ✅ 已修 |
| P3 | TaskManager.vue | cron 添加行拥挤、footer 长文本溢出 | ✅ 已修 |
| 无需 | NodeList.vue | 卡片网格已响应式（1/2/3 列） | — |
| 无需 | AiAssistant.vue | 384px + max-width 兜底、Pointer 拖拽（resize clamp 已补） | — |
| 无需 | AgentDownload / WebDavLogin / ArgoTunnel / NotificationCenter / RecycleBin / FileViewer | 已有 @media 或结构自适应 | — |

## 二、断点与基建约定

- **断点**：`≤768px` 移动端（主断点）；`≤480px` 小屏微调。CSS 媒体查询与 JS（`useViewport`）使用同一数值。
- **useViewport.ts**（`src/composables/`）：
  - `isMobile`：`(max-width: 768px)` 响应式 ref
  - `isTouch`：`(pointer: coarse)` 响应式 ref
  - `useKeyboardInset()`：visualViewport 监听（终端防键盘遮挡）
- **全局基底层**（App.vue 样式区）：`-webkit-tap-highlight-color: transparent`、`body { touch-action: manipulation }`（消双击缩放误触，保留 dblclick）、`overscroll-behavior-y: none`（防误触下拉刷新）、`--safe-top/--safe-bottom/--safe-left/--safe-right`（`env(safe-area-inset-*)`，依赖 `viewport-fit=cover`）。
- **高度单位**：弹层/全屏容器 `vh` 后跟 `dvh` 双声明（渐进增强，老浏览器回退 vh）。
- **触控目标**：可点图标按钮小屏 ≥40×40px。
- **index.html**：防闪烁主题内联脚本（时间驱动 auto 主题）必须保持在其位置执行；viewport 为 `width=device-width, initial-scale=1.0, viewport-fit=cover`。
- **style.css 已删除**：Vite 模板遗留清理，有效规则迁入 App.vue 全局样式区（基准字号 18px/≤1024px 16px、letter-spacing 0.18px、字体渲染参数、#app 布局属性），main.ts 不再引入独立全局 css。

## 三、实施阶段

### 阶段 0：基建（本次完成）
1. 本计划文档落盘
2. `src/composables/useViewport.ts` 新建
3. index.html viewport 加 `viewport-fit=cover`
4. App.vue 全局样式新增移动端基底层；style.css 模板遗留清理（有效规则迁入 App.vue：基准字号 18px/≤1024px 16px、letter-spacing、字体渲染参数、#app 布局属性），**移除 `@media (prefers-color-scheme: dark)` 覆盖**（与时间驱动 auto 主题冲突）

### 阶段 1：P0 三大件
1. DialogModal：去 min-width 硬伤 → `width: min(<原宽>, calc(100vw - 24px))`；drawer → `min(480px, 92vw)`；小屏关闭按钮 ≥40px
2. 节点列表小屏强制卡片：NodeFilterSort ≤768px 隐藏整个视图切换分段控件；NodeList `isMobile` 时一律渲染卡片，**不写回 localStorage**（`agent_view_mode` 桌面偏好保留）；NodeTable wrapper 加 `overflow-x:auto` 兜底
3. FileManager：工具栏 flex-wrap + 面包屑 ellipsis；overlay 小屏 padding 12px；弹窗体 min-width 系列 ≤768px 媒体查询归零收纳（桌面保持原像素值不变；勿用 min(x,100%)——百分比相对收缩适应弹窗会塌缩为 0）；编辑器小屏默认 fullscreen；**触屏长按 500ms 呼出上下文菜单**（复用桌面 openMenu）；已选中目录再次 tap = 进入
4. UpdateModal：picker-container → `width:min(500px, calc(100vw - 48px))`；form-row flex-wrap

### 阶段 2：P1 终端与设置
1. Terminal2：ResizeObserver + visualViewport → FitAddon refit 自愈；悬浮球拖拽改 Pointer Events；100dvh；小屏 min-height 降级
2. Setting：tabs-nav 小屏横向滚动
3. Terminal：80dvh + visualViewport 键盘处理

### 阶段 3：P2/P3 细节
NodePreview 触屏禁用 hover 预览；NodeCard 小屏按钮 40px；NodeFilterSort 触控目标；TaskManager 行 wrap；header safe-area/触控目标；AiAssistant resize 时 clamp 面板位置。

### 阶段 4：验收
- `npm run build`（vue-tsc + vite）通过
- browser-use 移动模拟 375×667 / 390×844 / 768×1024 过关键流程；桌面 1440px 抽查无回归（含主题三态）
- Tree.md 补记

## 四、验收清单

- [x] 375px：所有弹窗无横向溢出（确认弹窗 337.5px=90vw 精确贴合；设置页/更新弹窗随容器收缩）
- [x] 375px：节点列表默认卡片，视图切换控件隐藏；桌面端表格偏好不受影响（localStorage 不写回）
- [x] 375px：文件管理器工具栏换行、编辑器默认全屏可用；进目录依赖长按菜单/tap（逻辑已落地，⚠️ 端到端需真机验证——开发环境无 agent 凭据）
- [x] 手机模拟：终端弹窗 343px 贴合、80dvh 高度、输入行可见；xterm refit 自愈逻辑已挂 visualViewport/resize（真机键盘验证同上）
- [x] 375px：设置页 tab 横向滚动（scrollWidth 479 > clientWidth 269，页面无溢出）
- [x] 桌面 1440px：与适配前基准截图一致，无视觉回归（主题三态/time-driven auto 不受影响）
- [x] `npm run build`（vue-tsc + vite）通过
