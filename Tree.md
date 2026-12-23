# Kisama src 目录结构说明

> 标记图例：🧩 组件 · 🏪 状态仓库 · 🔧 工具库 · 🚀 引擎/守护 · 📐 类型声明 · 🖼️ 静态资源

```
src/
├── main.ts                          # 🚀 应用入口：创建 Vue 实例并挂载（全局样式统一收敛在 App.vue 非 scoped <style>，无独立全局 css）
├── App.vue                          # 🧩 主页面壳：Header（在线统计/任务中心/主题切换/登录/设置/探针下载/导入导出）、
│                                    #    📖 监测面板书页翻角返回入口（fixed 恒贴网站右上角、独立预留行零遮挡，
│                                    #    平贴→悬停绕对角线掀开翻落，通用设置关联地址后出现）、
│                                    #    节点列表挂载、panels 开窗注册表（弹窗调度中枢）、全局确认弹窗 Host、
│                                    #    弹层 z-index 阶梯变量唯一登记处、全局样式唯一承载（主题变量/移动端基底层/
│                                    #    基准字号 18px→≤1024px 16px/触控与 safe-area 约定）、自定义样式/脚本热应用
│
├── assets/
│   ├── noise-c.wasm                 # 🖼️ Noise 协议 WASM 二进制（构建时被插件内联为 base64，运行时零网络请求）
│
├── components/
│   ├── AgentDownload.vue            # 🧩 探针下载中心：按语言轨道生成含公钥的部署配置包
│   ├── AiAssistant.vue              # 🧩 AI 助手悬浮面板：右上角气泡 ⇄ 可拖动聊天面板（pointer-events 穿透不阻挡主页交互，
│   │                                #    z-index 走 --z-ai），会话切换/新建/删除(确认弹窗+执行中禁用)、执行计划 trace 卡(实时打勾+停止)、
│   │                                #    对话页供应商/模型切换条、AI 接口配置弹窗（多供应商+每供应商模型清单、GET /models 探测模型、模型可用性测试）
│   ├── AiPrompt.vue                 # 🧩 AI 助手弹窗：面向单个节点的智能命令生成与执行
│   ├── ArgoTunnel.vue               # 🧩 Argo 临时隧道管理：节点内网端口映射为 trycloudflare 公网域名
│   ├── DialogModal.vue              # 🧩 通用对话框：modal(居中)/drawer(右抽屉)/fullscreen 三形态、showFooter/danger 选项、
│   │                                #    header-actions 插槽（标题栏右侧按钮位）、标题/内容插槽/确认取消按钮的标准弹窗外壳（z-index 走全局变量）；
│   │                                #    📱 min-width 用 min() 收敛防窄屏溢出（min-width 恒 ≤ max-width）、dvh 高度、小屏关闭按钮 40px
│   ├── FileManager.vue              # 🧩 节点文件管理器：浏览/上传(共享分块引擎)/下载/删除/剪切复制(共用目录选择器)/压缩解压(右键菜单+版本门控)/新建，
│   │                                #    新建文件与内容编辑弹窗支持全屏切换、代码编辑器式行号栏(滚动同步)及行数/字符数统计；
│   │                                #    📱 触屏长按 500ms 呼出右键菜单(iOS 无 contextmenu 的唯一菜单入口)、已选中目录再 tap=进入、
│   │                                #    编辑器移动端默认全屏、工具栏换行、小屏收纳大小/权限列(触屏并隐藏操作列由菜单承接)、弹窗体 min-width 收敛
│   ├── FileViewer.vue               # 🧩 多媒体全屏预览：图片缩放、视频音频播放（按扩展名自动分流）
│   ├── AutoGrowTextarea.vue         # 📝 自适应多行输入框：高度跟随内容行数（空/短内容保持 rows 基线，超 maxHeight 转内部滚动），
│   │                                #    v-model 双向绑定 + 外部值变化自动重量（lib/auto-grow 提供量法，两处任务面板共用）
│   ├── TaskScriptPreview.vue        # 📄 任务脚本折叠预览：列表只显示前 3 行 + 「展开（还有 N 行）」，展开后限高滚动；
│   │                                #    纯展示状态，不改写任务（lib/task-script 提供折叠规则）
│   ├── TemplateFieldForm.vue        # 📐 模板字段栅格表单：FieldSpec.width 控制 half/quarter/full 跨度，
│   │                                #    hint 走 ⓘ 悬浮提示（不占版面）；条件块与动作块共用同一份渲染
│   ├── GlobalTaskCenter.vue         # 🧩 全局任务中心：以任务为中心的面板级节点任务聚合管理（header 入口，不绑定单节点）——
│   │                                #    启动(onetime)/定时(cron)双 Tab 跨节点平铺任务列表，节点归属以徽章挂条目（点徽章筛选节点），
│   │                                #    支持新增时指派节点、任务在节点间转移(🔀双端写盘)；多行脚本编辑（一条任务=一段完整脚本），
│   │                                #    列表里脚本折叠为 3 行可展开、编辑框按行数自适应；🧩 模板自定义（执行单元 = 条件[]+动作[]）；
│   │                                #    离线节点本地镜像+待同步复用+回灌、跳转单节点任务管理；PHP 探针节点不参与；📱 移动端全屏
│   ├── NodeCard.vue                 # 🧩 节点卡片视图：单节点状态/操作入口（终端/文件/任务/AI/隧道/升级），
│   │                                #    元信息函数由 lib/node-meta 提供，国旗状态由 prop 只读下发；
│   │                                #    📱 功能按钮溢出收纳：ResizeObserver 测脚部可用宽，放不下的按钮收进「⋯更多」菜单
│   │                                #    （菜单项带文字标签，锚点用 -menu 后缀；触屏 40px 触控目标已计入溢出计算）
│   ├── NodeFilterSort.vue           # 🧩 筛选栏：搜索、在线筛选、卡片/表格切换、排序、保留IP信息、🔃全部同步小按钮
│   ├── NodeForm.vue                 # 🧩 添加/编辑节点表单：域名、双密钥、无痕模式、节点级网络中转模式等高级项
│   │                                #    （高级设置双列布局、底部按钮粘性常显——内容超高也免滚动直达操作按钮）
│   ├── NodeList.vue                 # 🧩 节点列表容器：卡片/表格分发、国旗状态统一下发、加载骨架屏、空状态三步引导；
│                                    #    📱 移动端(≤768px)强制卡片渲染（不写回 agent_view_mode，桌面偏好不受影响）
│   ├── NodePreview.vue              # 🧩 节点悬浮预览卡：悬停卡片时展示详细信息（z-index 走 --z-preview，低于一切弹层——弹窗/抽屉/确认框打开时被盖住）
│   ├── NodeTable.vue                # 🧩 节点表格视图：紧凑列布局的全量节点操作表（与 NodeCard 共享 lib/node-meta）；wrapper 横向滚动兜底
│   ├── Setting.vue                  # 🧩 全局设置弹窗四 Tab：🔐密钥 / ⚙️通用(中转池+看板发布+监测面板入口) / 🎨样式美化 / ⚡脚本注入；tab 栏窄屏横向滚动
│   ├── TaskManager.vue              # 🧩 节点任务管理：启动(onetime)与定时(cron)任务的查看/编辑/日志
│   │                                #    增删改按「条」操作（与全局任务中心同语义）：一条 = 一段完整可多行脚本，
│   │                                #    列表折叠 3 行可展开、行内编辑框按行数自适应、cron 新增支持多行脚本
│   ├── Terminal.vue                 # 🧩 基础终端：轻量命令行会话窗口（PHP 探针节点的唯一终端入口）；
│                                    #    📱 useKeyboardInset 软键盘检测收缩弹窗高度（iOS 防输入行遮挡）
│   ├── Terminal2.vue                # 🧩 全能终端：WebSocket 直连 + Noise 加密，支持最小化悬浮窗拖拽(Pointer Events 触屏可拖)、主题独立切换；
│                                    #    📱 视口自愈：window resize/visualViewport(软键盘/旋屏) → rAF 合并触发 FitAddon refit
│   ├── UpdateModal.vue              # 🧩 代理端热升级确认弹窗：选择轨道与目标文件（远程文件浏览复用环境探测会话）；探测 /api/upgrade 展示管理器/单进程/旧版模式徽章与动态升级说明；form-row 可换行、资产选择器 min() 宽度
│   └── WebDavLogin.vue              # 🧩 WebDAV 登录/云同步账号弹窗：连接参数、测试连接(结果复用)、
│                                    #    高级设置(CORS 中转域名联动设置页中转池)、退出登录
│
├── composables/
│   ├── useConfirm.ts                # 🏪 Promise 化确认弹窗：confirmDialog() 替代原生 confirm()，
│   │                                #    单例状态 + App.vue 挂载的全局 ConfirmHost（基于 DialogModal）
│   ├── useAiSessions.ts             # 🏪 AI 助手会话持久化：多会话单例仓库、防抖落盘+flush、消息上限裁剪、删除会话(删空自动补新)、空会话不落盘(新建未发消息不保留)
│   ├── useDirPicker.ts              # 🏪 目录/文件选择器内核：路径状态、列目录/进入/上级/历史回退，
│   │                                #    client 由调用方复用（FileManager 剪切复制与 UpdateModal 远程浏览共用）
│   ├── useEscClose.ts               # 🏪 Esc 关闭监听：显隐源 + 关闭回调（FileViewer/RecycleBin/NotificationCenter 共用）
│   ├── useNodes.ts                  # 🏪 节点核心仓库（模块级单例）：增删改查、防抖落盘+flushPersist、单/全部同步、
│   │                                #    导入导出(id 去重)、全局密钥、筛选排序视图状态、看板资产自动推送、监测面板关联地址(顶栏返回入口的数据源)、
│   │                                #    useFlagStatuses 国旗状态统一探测
│   ├── useNotificationCenter.ts      # 🏪 通知中心：公告拉取与 toast 历史存档
│   ├── usePreview.ts                # 🏪 悬浮预览开关状态：「显示预览/预览常驻」偏好持久化
│   ├── useRecycleBin.ts             # 🏪 回收站（软删除仓库）：冻结节点存取、彻底删除、清空
│   ├── useViewport.ts               # 🏪 视口/设备状态（移动端基建）：isMobile(≤768px)/isTouch(pointer:coarse)
│   │                                #    响应式单例、useKeyboardInset 软键盘 visualViewport 监听（终端防遮挡）；
│   │                                #    仅用于视口与输入方式检测，主题判定禁用 matchMedia（auto 主题为时间驱动）
│   └── useToast.ts                  # 🏪 全局胶囊通知：showToast(message, type?, duration?)，同步记入通知中心历史
│
├── lib/
│   ├── agent-client.ts              # 🔧 Agent 客户端 SDK：ECDSA P-256 签名认证 + AES-GCM 请求加密 + ECIES 响应解密、
│   │                                #    明文模式自动嗅探、`#` 反代语法(x-target-host)、共享中转调度 pickProxyTunnelFor、
│   │                                #    forceProxy 指定中转(AI 助手专用)、createClientForNode 客户端工厂(resolvedUrl 优先于 domain)、
│   │                                #    effectiveNodeDomain 连接域名收口、临时密钥授权、Argo 隧道接口、看板静态上报、
│   │                                #    HTTP 2xx 状态门禁(非 2xx 一律抛 AgentAPIError + extractErrorMessage 错误提取)
│   ├── ai/                          # 🚀 AI 助手智能体三件套（眼/手/脑，悬浮面板的引擎层）
│   │   ├── bridge.ts                #    开窗窄桥：App.vue 注册 openPanel/openSettings/setTheme 能力，executor 间接调用避免循环依赖
│   │   ├── executor.ts              #    手：动作执行器 —— click/input/clear/navigate/read/theme/wait 真实事件派发、
│   │   │                            #    元素高亮反馈、遇错即停、单动作超时、可随时 abort；
│   │   │                            #    api 白名单快捷通道(getNodeList/listProxies/syncNode/addNodes/clearNotifications/
│   │   │                            #    setCustomStyle/setCustomScript 等)直达响应式链路，UI 没有的控制粒度(如指定中转)唯此处可行
│   │   ├── node-tools.ts            #    方案 B 节点远程工具执行适配器：30 个 node* 静态工具的节点解析/参数校验/只读二次校验/
│   │   │                            #    AgentClient 调用/结果摘要截断脱敏/meta 与 mutation 语义；写前会话预热防重复执行
│   │   ├── llm.ts                   #    脑：OpenAI 兼容客户端，按供应商协议走 /chat/completions 或 /responses(Responses API) ——
│   │   │                            #    直连/自动/强制中转三模式(复用 kisamaproxy 链路)、🔒出站脱敏(原文级深度脱敏：localStorage 按 key 实时缓存精确替换 +
│   │   │                            #    会话级临时密钥/MCP token 登记替换 + PEM/0x·分段 64Hex/Bearer/JSON 敏感字段/share 链接模式替换)、
│   │   │                            #    计划 JSON 容错解析、供应商模型探测(listProviderModels GET /models)与单模型可用性测试(testModelAvailability)
│   │   ├── registry.ts              #    眼(静态)：应用地图+动作词表+快捷 API 目录+双主题 CSS 变量知识
│   │   │                            #    +外链脚本注入时序陷阱与实测可用播放器模板 → system prompt
│   │   ├── snapshot.ts              #    眼(动态)：当前状态(主题/弹层/节点/通知/中转池)+可见控件序列化(弹层内优先，上限100)，
│   │   │                            #    🔒敏感字段与 data-ai-sensitive 控件只报"已填写"不采集值
│   │   └── types.ts                 #    共享类型与 AI 配置存取(kisama_ai_config)
│   ├── agent-source.ts              # 🔧 Agent 源码分发：AGENT_REPO 常量、GitHub 最新 release tag 拉取、
│   │                                #    公钥占位符正则(PY/JS)、Python Unicode 转义（唯一实现）
│   ├── b64.ts                       # 🔧 编解码工具：base64↔bytes、bytes→hex、text→base64（全项目唯一实现）
│   ├── check_iptype.ts              # 🔧 IP 情报一体化探测：国旗码 + 归属类型(hosting/isp/business)共用单次请求；
│   │                                #    负结果短 TTL 缓存，探测失败下一轮自动重试直至拿到情报
│   ├── configsync.ts                # 🚀 配置云同步引擎：三局面自动路由(推送/拉取/分域合并)、
│   │                                #    RFC7386 式分域合并策略(节点id并集LWW + 设置域整域择主)、
│   │                                #    同步账本、backup 留档与损坏自愈、全量备份包 v1.1 打包/应用（详见文件头注解）
│   ├── country.ts                   # 🔧 国家名 → ISO 两位码映射表（配合国旗渲染）
│   ├── endpoint.ts                  # 🧩 目标地址解析：IP/域名/IPv6 × 带不带端口 × 带不带协议 归一成
│   │                                #    {scheme,host,port,path,mode,url}；无协议→纯 TCP 探测，有协议→按默认端口发请求
│   ├── format.ts                    # 🔧 通用格式化：formatBytes 字节数人性化展示
│   ├── generate_key.ts              # 🔧 密钥工厂：ECDSA(P-256)/ECIES(secp256k1) 密钥对生成与公钥反向衍生
│   ├── github.ts                    # 🐙 GitHub 输入识别：parseRepo(owner/repo 或整条 URL)、
│   │                                #    parseWorkflow(裸名/.github/workflows 全路径/workflows 前缀 → 归一)、
│   │                                #    validateRef(分支/tag)、tokenShapeHint(ghp_/github_pat_ 形态提示)
│   ├── key-normalize.ts             # 🔧 密钥粘贴净化：剔除多余空行/行尾空格/\r\n/ECIES 0x 前缀，ECDSA PEM 归一 64Hex，展示层干净复制
│   ├── node-meta.ts                 # 🔧 节点元信息：相对时间/系统图标/架构格式化、
│   │                                #    版本特性开关(isPhpNode/isLegacyAgent/hasAiAutomation/hasArgoTunnel)——Card/Table 共用
│   ├── node-stable.ts               # 🔧 节点稳定特征投影：仅保留用户配置字段（剔除探针缓存），
│   │                                #    供云同步哈希/LWW 合并与导入去重共用
│   ├── noise.ts                     # 🔧 Noise 协议加密封装：WASM 内联字节加载（data: 直解 / fetch 双保险）
│   ├── proxy-health.ts              # 🔧 中转站点池健康嗅探：后台探测(single-flight + 冷却期 + 绿灯池回写) 与
│   │                                #    UI 探测 probeDomains(支持未保存域名/结果回调/不回写) 双入口共享同一探活原语
│   ├── auto-grow.ts                 # 📐 多行输入框按内容自适应高度（textarea/预格式化块共用）：
│   │                                #    editorBaseHeight(rows×行高+内边距+边框，不改 DOM) / growToContent(超上限转内部滚动)
│   ├── retry.ts                     # 🔧 通用重试执行器 withRetry（次数/间隔/指数退避/重试回调可配置）
│   │                                #    + 并发池 mapWithConcurrency（worker 池限流，task-daemon 与 useNodes.syncAllNodes 共用同一治理）
│   ├── runtime-inject.ts            # 🔧 运行时注入器：自定义 CSS / HTML+JS 挂件注入与重挂载清理
│   ├── task-script.ts               # 📄 任务脚本折叠规则（纯函数）：按逻辑行取前 N 行、忽略末尾空行计数、
│   │                                #    hiddenScriptLines/needsExpand —— 列表只展示 3 行，展开是纯前端状态
│   ├── task-tasks.ts                # 📋 任务清单「按条」操作（纯函数）：一条 = 一段完整可多行脚本，
│   │                                #    addOnetimeTask/updateOnetimeTask/removeOnetimeTask/upsertCronTask/removeCronTask
│   │                                #    锁住语义，避免「一行一个命令」把多行任务静默拆成多条（两个任务面板共用）
│   ├── shz-resolver.ts              # 🔄 shz.al 动态域名解析：isShzDomain 节点识别(*.shz.al) +
│   │                                #    resolveShzTarget 抓取发布页内容提取 trycloudflare 隧道地址(8s 超时/两步正则/https 规范化)
│   ├── task-daemon.ts               # 🚀 后台守护进程三任务（单飞锁防重叠、页面不可见暂停、并发上限、会话客户端 TTL 复用+域名快照失效）：
│   │                                #    ① 节点脚本任务维护(5min, 失败指数退却)
│   │                                #    ② 节点基础信息同步(10min)
│   │                                #    ③ 配置云同步(10min, 错峰启动, 静默幂等)
│   ├── task-templates/              # 🧩 任务模板（面板侧编译成纯 shell 文本，节点侧无模板概念）
│   │   ├── types.ts                 #    契约：FieldSpec(字段/宽度/hint) / BlockDecl(积木) / UnitSpec(执行单元) / UnitPreset(预设) / RenderCtx；
│   │   │                            #    拼装铁律：condition 块只产出判断表达式，step 块产出语句，二选一用枚举字段而非拆块；
│   │   │                            #    块的 shell 函数一律参数化，块内变量名用 ctx.varName() 带单元后缀（同块多实例互不覆盖）
│   │   ├── shell.ts                 #    生成期公共件：sh()/json() 转义、硬依赖与软依赖(缺失仅告警)检查、
│   │   │                            #    ScriptCtx(字段读取/declare 去重/note 与 scriptNote 分流)、composeScript 按单元输出 if 块
│   │   ├── render.ts                #    渲染器：模板+执行单元+字段值 → 脚本文本（纯函数，条件先于动作以稳定 declare 顺序）
│   │   ├── registry.ts              #    注册表（唯一需手改的索引）：CONDITION_BLOCKS / STEP_BLOCKS / TEMPLATES
│   │   │                            #    + initialFieldValues(只填 default，sample 仅占位) / validateField / 单元增删换块
│   │   ├── blocks/                  #    积木：net-reachable(网络连通性) / tunnel-domain(隧道域名检查,要求显式 2xx) /
│   │   │                            #    time-window(时间段+工作日) / github-dispatch(workflow_dispatch,HTTP 204 判成功) /
│   │   │                            #    telegram-notify(Bot sendMessage,响应 ok:true 判成功) / log-line(时间戳日志) / custom-script(任意 shell)
│   │   │                            #    互斥组 group='reachability'：网络连通性与隧道域名检查选其一即自动换掉另一个
│   │   └── templates/custom.ts      #    模板「模板自定义」：预设组合（GitHub 任务触发 / 网络不通时执行自定义脚本）
│   ├── update.ts                    # 🚀 代理端热升级引擎：GitHub Release 多语言轨道源码拉取与特征织入；
│   │                                #    0.7.3+ 管理器模式走 GET/POST /api/upgrade 暂存切换并轮询健康门控结果，旧版/alone 回退裸流分块上传覆盖文件
│   ├── upload-chunk.ts              # 🚀 上传链路共享内核：分块大小决策(中转1MB/直连2MB)、裸流重试、
│   │                                #    路径切分、裸流分块上传引擎(FileManager 与 update 共用)
│   ├── validatePemKey.ts            # 🔧 私钥格式校验：ECDSA(PEM) / ECIES(Hex)
│   ├── version.ts                   # 🔧 语义版本比较工具：兼容 "v0.4.3-js" 等带前后缀格式、后缀提取、GO 版识别
│   ├── webdav-status.ts             # 🏪 云端链路健康状态：unknown/ok/error 全局响应式，
│   │                                #    由 configsync 每轮上报，驱动首页「已登录」按钮三态
│   └── webdav.ts                    # 🔧 WebDAV 纯传输客户端：PROPFIND/GET/PUT/MKCOL/DELETE 交互、
│                                    #    登录配置存取(kisama_webdav_config)、CORS 中转包裹(/kisamaproxy/)
│
└── types/
    ├── index.ts                     # 📐 业务类型：AgentNode(含 resolvedUrl 动态解析地址)、NodeFormData、任务日志(Onetime/Cron) 等
    ├── noise-c.wasm.d.ts            # 📐 noise-c.wasm 模块类型声明
    └── wasm-inline.d.ts             # 📐 `?inline-b64` 内联导入声明（vite 自定义插件配套）
```

## 关键 localStorage 键速查

| 键 | 归属 | 说明 |
|---|---|---|
| `agent_nodes_config` | useNodes | 节点名单（含探针缓存字段） |
| `agent_global_config` | useNodes | 全局默认密钥对 |
| `agent_filter_status` / `agent_sort_*` / `agent_view_mode` / `agent_search_query` | useNodes | 列表筛选/排序/视图/搜索偏好 |
| `agent_keep_ip_info` / `agent_keep_ip_type` | useNodes | IP 归属信息保留开关 |
| `kisama_theme` / `kisama_terminal_theme` | App / Terminal2 | 应用主题 / 终端主题 |
| `kisama_proxy_config` | Setting | 中转站点池（domains / healthyDomains / enabled / allSites） |
| `kisama_status_page_config` | Setting | 看板发布地址与令牌 |
| `kisama_status_board_url` | useNodes / Setting | 监测面板（Kisama Infrastructure Status Board）自定义地址：留空时默认取 `kisama_status_page_config` 接收端 PHP URL 同目录的 `index.html`，两者皆空才不显示顶栏入口 |
| `kisama_custom_style` / `kisama_custom_script` | Setting | 注入的美化样式与脚本 |
| `kisama_webdav_config` | WebDavLogin | WebDAV 连接参数（不随云同步上云） |
| `kisama_ai_config` | lib/ai/types | AI 助手接口配置（多供应商 providers / activeProviderId + 顶层兼容字段 baseURL / apiKey / model / 请求模式 / 协议类型 protocol（chat 默认 / responses）+ 节点远程工具 nodeTools.enabled/readOnlyOnly/confirmDangerous；旧版单供应商配置自动迁移并默认 protocol=chat） |
| `kisama_ai_sessions` | useAiSessions | AI 助手会话历史（上限 30 会话 × 200 消息） |
| `kisama_ai_panel_pos` | AiAssistant | AI 面板拖动位置 |
| `kisama_ai_panel_size` | AiAssistant | AI 面板缩放后的宽高（未自定义时走默认尺寸） |
| `kisama_sync_state_hash` / `_at` | configsync | 本地同步账本（设备私有，不入备份包） |
| `node_preview_visible` / `node_preview_persistent` | usePreview | 悬浮预览偏好 |
