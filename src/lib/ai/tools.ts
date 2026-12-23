// src/lib/ai/tools.ts
// 工具声明（OpenAI 函数调用格式）—— 把"手词表 + API 目录"编译为自描述 schema。
// 模型原生读取这些声明调用工具，不再需要系统提示词里手写输出格式/API 文档。
// 描述从 registry.ts 历史文案提炼精简：只保留行为要点与最高频踩坑（红线/脱敏/块删除/merge 语义）。

export interface AiToolSchema {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, any>;
  };
}

const S = (description: string, required: string[] = [], properties: Record<string, any> = {}, additional = {}): Record<string, any> => ({
  type: 'object',
  properties,
  required,
  ...additional,
});

const str = (description: string) => ({ type: 'string', description });

// ==================== UI 动作工具（7） ====================

const uiTools: AiToolSchema[] = [
  {
    type: 'function',
    function: {
      name: 'click',
      description: '点击页面元素。target 用快照/地图里的 [data-ai-id="..."] 锚点，列表条目用 [data-ai-id="序号"] 收窄。目标不存在/不可见会返回错误，此时先 navigate 打开对应面板。禁用按钮会被拒绝。',
      parameters: S('点击目标', ['target'], {
        target: str('CSS 选择器，优先 [data-ai-id="..."]；禁止 :has-text/:contains 等伪类，禁止把快照 @ 前缀抄进来'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'input',
      description: '向输入框填写文本（原生设值，自动触发 Vue v-model 的 input/change 事件）。checkbox 传 true/false。敏感字段（密钥类）自动脱敏，不要尝试读取。',
      parameters: S('输入', ['target', 'value'], {
        target: str('输入框选择器，同上'),
        value: str('要填写的文本'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'clear',
      description: '清空输入框内容。',
      parameters: S('清空', ['target'], {
        target: str('输入框选择器'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'read',
      description: '读取元素几何信息（rect、bg-color 等）+ 文本/值。用于验证操作结果与诊断样式/位置问题。多命中时不报错，返回第 1 个可见元素并注明命中总数（复核批量元素如 tbody tr 的样式直接写全量选择器即可）。敏感字段只返回掩码。',
      parameters: S('读取', ['target'], {
        target: str('要读取的元素选择器；元素已删除时返回"元素不存在或不可见"（删除类任务的预期结果）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'navigate',
      description: '打开面板/弹窗。node-panel 需要 node（节点名）+ target；settings 可带 tab。注意红线：内网映射面板的"创建隧道"按钮会真实创建 trycloudflare 隧道，代理升级弹窗的"锁定目标并启动升级"会热更新远端 agent——用户未明确要求时禁止点击，只读打开/关闭即可。⚠️ 本工具仅用于打开界面；在节点上执行命令/查状态/管理文件请直接调用 node* 工具（如 nodeExec/nodeStatus/nodeListFiles），不要打开 terminal/terminal2/fileManager 面板替代操作。',
      parameters: S('打开面板', ['panel'], {
        panel: { type: 'string', enum: ['node-form', 'settings', 'node-panel', 'notifications', 'recycle-bin', 'agent-download'], description: '要打开的面板' },
        tab: { type: 'string', enum: ['keys', 'general', 'styles', 'scripts'], description: '仅 settings 使用：要切换的子页' },
        node: str('仅 node-panel 使用：节点名称或 id'),
        target: { type: 'string', enum: ['terminal', 'terminal2', 'fileManager', 'taskManager', 'aiPrompt', 'argoTunnel'], description: '仅 node-panel 使用：节点功能面板' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'theme',
      description: '切换页面主题（浅色/深色/自动，自动档=白天浅色、18:00–06:00 深色）。',
      parameters: S('切换主题', ['mode'], {
        mode: { type: 'string', enum: ['light', 'dark', 'auto'] },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'wait',
      description: '等待指定毫秒（≤3000）。用于等待弹窗动画/异步加载。',
      parameters: S('等待', [], {
        ms: { type: 'integer', minimum: 0, maximum: 3000, description: '等待毫秒数' },
      }),
    },
  },
];

// ==================== API 工具（13） ====================

const apiTools: AiToolSchema[] = [
  {
    type: 'function',
    function: {
      name: 'getNodeList',
      description: '读取全部节点清单（按状态分组统计 + 协议计数）。"列出离线节点/https 节点有几个"这类问题直接引用统计行，不要在长列表里逐行数。',
      parameters: S('获取节点列表'),
    },
  },
  {
    type: 'function',
    function: {
      name: 'listProxies',
      description: '读取中转池配置与绿灯池（"第 N 个可用中转"以此为准）。',
      parameters: S('获取中转池'),
    },
  },
  {
    type: 'function',
    function: {
      name: 'syncNode',
      description: '刷新节点信息；指定 proxy 时强制走该中转。proxy 建议先 listProxies 取绿灯池。',
      parameters: S('刷新节点', ['node'], {
        node: str('节点名称或 id'),
        proxy: str('中转域名（可选）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'probeIpInfo',
      description: '强制重新探测节点的 IP 情报（国旗 flag + ISP 定性 ipType），绕过缓存走真实探测链，更新并持久化。支持单节点 node 或批量 nodes。用于"这个节点的国旗/归属类型/为什么显示 HOST"类问题。',
      parameters: S('探测IP情报', [], {
        node: str('节点名称或 id（与 nodes 二选一）'),
        nodes: { type: 'array', items: { type: 'string' }, description: '节点名称数组（≤10 个，与 node 二选一）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'addNodes',
      description: '批量添加探针节点（≤10 个/次，自动逐个同步）。只需 name + domain；密钥可选。',
      parameters: S('批量添加节点', ['nodes'], {
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              domain: { type: 'string' },
              ecdsaPrivateKey: { type: 'string' },
              eciesPrivateKey: { type: 'string' },
              incognitoMode: { type: 'boolean' },
            },
            required: ['name', 'domain'],
          },
        },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'clearNotifications',
      description: '清空全部通知消息（无确认，执行即生效）。',
      parameters: S('清空通知'),
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspectCustomAssets',
      description: '轻量检查自定义脚本/样式/安全 DOM 标识中是否已存在目标组件，只返回字符数、命中数和范围，不返回代码全文。⭐仅限删除/关闭/清理已有资产的任务先调用：此时未命中就直接告知用户目标不存在并结束，不读取全文、不做修改。新增/注入类任务（要加特效/播放器/挂件）严禁调用本工具，直接 setCustomScript 写入即可。',
      parameters: S('检查自定义资产', [], {
        query: str('用户要查找的目标关键词，如雪花、音乐播放器、鼠标特效'),
        aliases: { type: 'array', items: { type: 'string' }, description: '代码中可能使用的英文标识或别名，如 snow、snowflake、music-player' },
        scope: { type: 'string', enum: ['all', 'script', 'style', 'dom'], description: '扫描范围，默认 all' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCustomStyle',
      description: '读取当前自定义样式原文（≤16000 字符全量返回；超长折叠并提示用 editCustomStyle 定位）。删除/清理类任务必须先 inspectCustomAssets 命中样式后再读；普通样式查询可直接读取。',
      parameters: S('读取自定义样式'),
    },
  },
  {
    type: 'function',
    function: {
      name: 'setCustomStyle',
      description: '写入自定义样式并实时热生效、持久落盘。merge=true 追加；merge=false 整份替换（会清掉既有主题，防破坏拦截会拒绝，确认全部替换才加 force:true）。主题配色类必须同时写 :root 与 :root[data-theme=\'dark\'] 两套。CSS 花括号必须配平，否则被拦截。写入后应复查效果。',
      parameters: S('写入样式', ['css'], {
        css: str('完整 CSS 文本'),
        merge: { type: 'boolean', description: 'true=追加到现有样式末尾，false=整份替换（默认 false）' },
        force: { type: 'boolean', description: '整份替换被拦截时的强制逃生（仅用户明确要求全部替换时用）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'editCustomStyle',
      description: '局部修正样式（不丢主题的首选）。search 必须是完整语义单元且唯一命中（禁止公共前缀），replace 为替换文本。删除整段用块删除模式：searchStart 短起点锚点 + searchEnd 收尾锚点。search 未命中会报错并提示正确姿势。',
      parameters: S('局部编辑样式', [], {
        search: str('要定位的原文片段（与 replace 二选一；与 searchStart 互斥）'),
        replace: str('替换文本'),
        searchStart: str('块删除起点锚点（与 searchEnd 成对，删除该锚点至 searchEnd 的整段）'),
        searchEnd: str('块删除收尾锚点（取该段自身的收尾，如 </script>）'),
        all: { type: 'boolean', description: 'search 命中多处时 true=全部替换' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'getCustomScript',
      description: '读取当前注入脚本原文（≤16000 字符全量返回）。删除/清理类任务必须先 inspectCustomAssets 命中脚本后再读；探针未命中时不要强行读取。普通脚本查询或写入后的复查可直接读取。',
      parameters: S('读取注入脚本'),
    },
  },
  {
    type: 'function',
    function: {
      name: 'setCustomScript',
      description: '注入脚本/挂件（音乐播放器、雪花/鼠标特效等）。code 必须是完整代码原文（非文件名/描述）；新增挂件一律 merge=true 追加（merge=false 整份替换会被防破坏拦截，确认清空全部才 force:true）。外链 CDN 初始化必须写轮询守卫（typeof 判断带引号）。注入后应复查挂件真实存在再答复。',
      parameters: S('注入脚本', ['code'], {
        code: str('完整代码原文，<script> 标签包裹'),
        merge: { type: 'boolean', description: 'true=追加到现有脚本末尾，false=整份替换（默认 false）' },
        force: { type: 'boolean', description: '整份替换被拦截时的强制逃生（仅用户明确要求清空全部时用）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'editCustomScript',
      description: '局部替换/删除注入脚本。⭐删除整段挂件/特效的标准姿势：块删除模式（searchStart 短起点锚点 + searchEnd 收尾锚点，如 {"searchStart":"<canvas id=\\"snow\\"","searchEnd":"</script>"}），严禁用超长 search 精确匹配整段、严禁整份 merge=false 重写丢其余挂件。多处音乐/特效组件要逐一删除，删除后重新读取确认全部消失。',
      parameters: S('局部编辑脚本', [], {
        search: str('要定位的原文片段（与 replace 二选一；与 searchStart 互斥）'),
        replace: str('替换文本'),
        searchStart: str('块删除起点锚点（与 searchEnd 成对，删除该锚点至 searchEnd 的整段）'),
        searchEnd: str('块删除收尾锚点（取该段自身的收尾，如 </script>）'),
        all: { type: 'boolean', description: 'search 命中多处时 true=全部替换' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'removeNodes',
      description: '将节点批量移入回收站冻结保存（软删除，可随时用 restoreNodes 恢复）。用户说"冻结/收进回收站/移除/删掉节点"都指本工具——冻结=移入回收站，节点不会被彻底删除。nodes 必须是明确的节点名称或 id 数组（精确匹配，≤10 个/次）——不要凭猜测传名，先用 getNodeList 查出准确名单再调用；本工具不接受筛选条件。',
      parameters: S('批量移入回收站', ['nodes'], {
        nodes: { type: 'array', items: { type: 'string' }, description: '节点名称或 id 数组（≤10 个，精确匹配 getNodeList 返回的名称）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'listRecycleBin',
      description: '读取回收站中冻结节点的清单（名称/域名/id/冻结时间）。删除任务后用它核对结果；恢复前用它查准确名称。',
      parameters: S('读取回收站'),
    },
  },
  {
    type: 'function',
    function: {
      name: 'restoreNodes',
      description: '从回收站恢复节点到活跃列表（≤10 个/次）。nodes 为回收站中的节点名称或 id（精确匹配，建议先 listRecycleBin 查准确名称）。恢复后状态为离线，需要重连时再调 syncNode。',
      parameters: S('从回收站恢复', ['nodes'], {
        nodes: { type: 'array', items: { type: 'string' }, description: '回收站中的节点名称或 id 数组（≤10 个）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'updateProxyPool',
      description: '修改中转池配置（增删中转域名/启停/allSites），写后立即实测探活并回写绿灯池。与 listProxies 搭配：先读后改，改后复核。add 的域名必须 https:// 开头；remove 按域名精确匹配；enabled=true 时池内至少要有一个域名。',
      parameters: S('修改中转池配置', [], {
        add: { type: 'array', items: { type: 'string' }, description: '要添加的中转域名（https:// 开头，自动去尾斜杠/去重）' },
        remove: { type: 'array', items: { type: 'string' }, description: '要移除的中转域名（与池内写法一致，精确匹配）' },
        enabled: { type: 'boolean', description: '是否启用全局中转' },
        allSites: { type: 'boolean', description: '是否中转全部站点（含 HTTPS 节点，不含 PHP 反代节点）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'updateNodes',
      description: '修改节点连接信息（≤10 个/次）：改名称/域名/密钥/无痕模式。改 domain 会作废 shz 动态隧道缓存，并立即用 agent 底层加密连接重连验证（回报状态变化）；只改名称则不重连。用户说"节点换 IP 了/换地址了"即改 domain。node 字段定位节点（名称或 id，精确匹配）。',
      parameters: S('修改节点信息', ['nodes'], {
        nodes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              node: { type: 'string', description: '要修改的节点名称或 id' },
              name: { type: 'string', description: '新名称（可选）' },
              domain: { type: 'string', description: '新域名/连接地址（可选；变更后自动重连验证）' },
              ecdsaPrivateKey: { type: 'string', description: '新 ECDSA 私钥（可选）' },
              eciesPrivateKey: { type: 'string', description: '新 ECIES 私钥（可选）' },
              incognitoMode: { type: 'boolean', description: '无痕模式开关（可选）' },
            },
            required: ['node'],
          },
        },
      }),
    },
  },
];

export const AI_TOOLS: AiToolSchema[] = [...uiTools, ...apiTools];

// ==================== 方案 B：AgentClient 节点远程工具（30 个，node* 前缀） ====================
// 与 AI_TOOLS 的 UI/API 工具不同：这些工具直接操作远端节点（走 AgentClient 的 /api/* 加密通道，
// 不经过 MCP、不需要 mcp_token）。静态声明便于模型从第一轮直接看到完整 schema；
// 风险等级/超时/观察上限统一维护在 NODE_TOOL_RISKS，确认层与 executor 都以此为准。

export type NodeToolLevel = 'read' | 'write' | 'danger';

export interface NodeToolRisk {
  level: NodeToolLevel;
  /** 确认弹窗与 trace 用的一句话说明 */
  summary: string;
  timeoutMs: number;
  observCap: number;
}

export const NODE_TOOL_RISKS: Record<string, NodeToolRisk> = {
  // ---- 只读（14） ----
  nodeBaseInfo: { level: 'read', summary: '读取节点主机基础信息（已脱敏）', timeoutMs: 30_000, observCap: 4_000 },
  nodeStatus: { level: 'read', summary: '读取节点实时资源状态', timeoutMs: 30_000, observCap: 4_000 },
  nodeUpgradeStatus: { level: 'read', summary: '读取节点在线热升级状态', timeoutMs: 30_000, observCap: 4_000 },
  nodeListFiles: { level: 'read', summary: '列出节点目录内容', timeoutMs: 30_000, observCap: 12_000 },
  nodeReadFile: { level: 'read', summary: '分段读取节点文本文件', timeoutMs: 30_000, observCap: 12_000 },
  nodeGrep: { level: 'read', summary: '搜索节点文本文件匹配行', timeoutMs: 30_000, observCap: 12_000 },
  nodeTail: { level: 'read', summary: '读取节点文本文件末尾行', timeoutMs: 30_000, observCap: 12_000 },
  nodeQueryFileAuthority: { level: 'read', summary: '查询节点文件权限', timeoutMs: 30_000, observCap: 8_000 },
  nodeTaskStatus: { level: 'read', summary: '读取节点任务运行状态', timeoutMs: 30_000, observCap: 4_000 },
  nodeGetTasks: { level: 'read', summary: '读取节点任务定义', timeoutMs: 30_000, observCap: 12_000 },
  nodeGetTaskLogs: { level: 'read', summary: '读取节点任务日志/摘要', timeoutMs: 30_000, observCap: 12_000 },
  nodeListArgoTunnels: { level: 'read', summary: '读取节点临时隧道清单', timeoutMs: 30_000, observCap: 8_000 },
  nodeGetHubStatus: { level: 'read', summary: '读取节点 Hub 中继状态', timeoutMs: 30_000, observCap: 8_000 },
  nodeGetProxyWhitelist: { level: 'read', summary: '读取节点反代端口白名单', timeoutMs: 30_000, observCap: 8_000 },
  // ---- 写入 / 破坏性（16） ----
  nodeExec: { level: 'danger', summary: '在节点上执行命令（高危）', timeoutMs: 180_000, observCap: 12_000 },
  nodeSetFileAuthority: { level: 'danger', summary: '修改节点文件权限（高危）', timeoutMs: 30_000, observCap: 8_000 },
  nodeDeleteFiles: { level: 'danger', summary: '删除节点文件（破坏性）', timeoutMs: 30_000, observCap: 8_000 },
  nodeMoveFiles: { level: 'write', summary: '移动/重命名节点文件', timeoutMs: 30_000, observCap: 8_000 },
  nodeCopyFiles: { level: 'write', summary: '复制节点文件', timeoutMs: 30_000, observCap: 8_000 },
  nodeCreateDirectory: { level: 'write', summary: '在节点创建目录', timeoutMs: 30_000, observCap: 2_000 },
  nodeZipItems: { level: 'write', summary: '在节点压缩文件', timeoutMs: 30_000, observCap: 8_000 },
  nodeUnzipFile: { level: 'write', summary: '在节点解压文件', timeoutMs: 30_000, observCap: 8_000 },
  nodeSetOneTimeTasks: { level: 'danger', summary: '覆盖节点一次性任务清单（高危）', timeoutMs: 30_000, observCap: 4_000 },
  nodeSetCronTasks: { level: 'danger', summary: '覆盖节点定时任务（高危）', timeoutMs: 30_000, observCap: 4_000 },
  nodeTriggerOneTimeTasks: { level: 'danger', summary: '立即执行节点全部一次性任务（高危）', timeoutMs: 60_000, observCap: 4_000 },
  nodeClearTaskLogs: { level: 'write', summary: '清空节点任务日志', timeoutMs: 30_000, observCap: 4_000 },
  nodeManageArgo: { level: 'danger', summary: '创建/删除临时隧道或绑定 shz.al（高危）', timeoutMs: 30_000, observCap: 8_000 },
  nodeManageHub: { level: 'danger', summary: '动态注册/注销节点 Hub 中继（高危）', timeoutMs: 30_000, observCap: 8_000 },
  nodeManageProxyWhitelist: { level: 'danger', summary: '修改节点反代端口白名单（高危）', timeoutMs: 30_000, observCap: 8_000 },
  nodeTriggerUpgrade: { level: 'danger', summary: '触发节点在线热升级/进程切换（最高危）', timeoutMs: 600_000, observCap: 4_000 },
};

const nodeStr = str;
const nodeArr = (description: string, items: Record<string, any> = { type: 'string' }) => ({
  type: 'array',
  items,
  description,
});
const nodeObj = (description: string, valueSchema: Record<string, any> = { type: 'string' }) => ({
  type: 'object',
  additionalProperties: valueSchema,
  description,
});

const nodeTools: AiToolSchema[] = [
  // ---- 只读 ----
  {
    type: 'function',
    function: {
      name: 'nodeBaseInfo',
      description: '获取节点主机基础信息（系统/架构/内核/CPU 型号与核数/内存总量/交换总量/磁盘总量/GPU/虚拟化/版本/IP，已脱敏）。查主机配置、系统版本、总内存等静态信息用本工具；查实时剩余内存用 nodeStatus。',
      parameters: S('读取节点基础信息', ['node'], { node: nodeStr('节点名称或 id（精确匹配）') }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeStatus',
      description: '获取节点实时资源状态：CPU 使用率、内存与交换占用（总量/已用，可算可用内存）、磁盘占用、负载、网络流量、连接数、运行时间、进程数。查"可用内存/内存用了多少/CPU 负载/磁盘剩余/运行多久"等实时状态用本工具。',
      parameters: S('读取节点实时状态', ['node'], { node: nodeStr('节点名称或 id（精确匹配）') }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeUpgradeStatus',
      description: '获取节点在线热升级状态（升级模式 managed/alone、当前版本、进行中的切换、最近切换结果；需要 agent 0.7.3+，旧版返回不支持）。',
      parameters: S('读取节点升级状态', ['node'], { node: nodeStr('节点名称或 id') }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeListFiles',
      description: '列出节点指定目录下的文件/子目录（名称、大小、权限、路径）。',
      parameters: S('列出节点目录', ['node', 'path'], {
        node: nodeStr('节点名称或 id'),
        path: nodeStr('节点沙箱根目录内的目录路径（相对路径，如 ./ 或 .tmp；文件管理器起始为 ./，越界会被拒绝）'),
        recursive: { type: 'boolean', description: '是否递归列出子目录，默认 false' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeReadFile',
      description: '读取节点上的文本文件内容（带行号，单次最多返回 12000 字符；二进制文件只返回路径/大小/编码等元信息）。支持 offset/limit 按行分段读取：默认从第 1 行起最多 2000 行，超长/截断时回传「共 X 行，已截断」与下一段 offset 提示；大文件（>1MB）自动经下载通道读取，无需 nodeExec。全文搜索用 nodeGrep，查看末尾用 nodeTail。',
      parameters: S('分段读取节点文件', ['node', 'path'], {
        node: nodeStr('节点名称或 id'),
        path: nodeStr('节点沙箱根目录内的文件路径（相对路径，如 ./a.txt 或 .tmp/a.txt）'),
        offset: { type: 'integer', minimum: 1, description: '起始行号（从 1 开始，默认 1）' },
        limit: { type: 'integer', minimum: 1, maximum: 2000, description: '读取行数（1~2000，默认 2000；仍受单次 12000 字符上限约束）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeGrep',
      description: '在节点文本文件中搜索匹配行（只读，不弹确认；返回命中行号、匹配总数与「共 X 行，已截断」元信息；支持 >1MB 大文件，无需 nodeExec）。默认按普通文本子串匹配，regex=true 时按正则表达式匹配。适合在日志/配置中定位关键词。',
      parameters: S('搜索节点文件', ['node', 'path', 'pattern'], {
        node: nodeStr('节点名称或 id'),
        path: nodeStr('节点沙箱根目录内的文本文件路径（相对路径）'),
        pattern: nodeStr('搜索关键词/正则表达式（非空）'),
        regex: { type: 'boolean', description: '是否把 pattern 当作正则表达式，默认 false（普通文本子串）' },
        caseSensitive: { type: 'boolean', description: '是否区分大小写，默认 true' },
        maxMatches: { type: 'integer', minimum: 1, maximum: 500, description: '最多返回的命中行数（1~500，默认 50）；超出会回传「共 N 行命中，已截断」' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeTail',
      description: '读取节点文本文件的末尾若干行（只读，不弹确认；带行号与「共 X 行」元信息；支持 >1MB 大文件，无需 nodeExec）。适合查看日志最新尾部。',
      parameters: S('读取节点文件末尾', ['node', 'path'], {
        node: nodeStr('节点名称或 id'),
        path: nodeStr('节点沙箱根目录内的文本文件路径（相对路径）'),
        lines: { type: 'integer', minimum: 1, maximum: 2000, description: '读取末尾行数（1~2000，默认 100）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeQueryFileAuthority',
      description: '查询节点上一组路径的权限信息（权限位/是否可读可写可执行/挂载只读等）。',
      parameters: S('查询节点文件权限', ['node', 'paths'], {
        node: nodeStr('节点名称或 id'),
        paths: nodeArr('要查询的路径数组（非空，相对节点文件根目录）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeTaskStatus',
      description: '读取节点任务运行状态：一次性任务是否有待执行/数量，定时任务是否激活/数量/检查间隔。',
      parameters: S('读取节点任务状态', ['node'], { node: nodeStr('节点名称或 id') }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeGetTasks',
      description: '读取节点任务定义：kind=onetime 返回一次性任务命令清单；kind=cron 返回定时任务映射（时间表达式 → 命令）。',
      parameters: S('读取节点任务定义', ['node', 'kind'], {
        node: nodeStr('节点名称或 id'),
        kind: { type: 'string', enum: ['onetime', 'cron'], description: '任务类型：onetime 一次性 / cron 定时' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeGetTaskLogs',
      description: '读取节点任务日志或日志摘要：kind=onetime/cron 返回最近执行日志（可指定条数 1~100，默认 20）；kind=summary 返回成功/失败统计。',
      parameters: S('读取节点任务日志', ['node', 'kind'], {
        node: nodeStr('节点名称或 id'),
        kind: { type: 'string', enum: ['onetime', 'cron', 'summary'], description: '日志类型：onetime / cron / summary' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: '返回日志条数（1~100，默认 20；summary 忽略）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeListArgoTunnels',
      description: '列出节点当前存活的临时内网映射隧道（公网域名、本地端口、创建时间、状态、shz.al 绑定信息）。',
      parameters: S('列出节点临时隧道', ['node'], { node: nodeStr('节点名称或 id') }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeGetHubStatus',
      description: '读取节点 Hub 中继状态（KMODE=3 静态实例与动态注册表：kname/url/端口/状态/中继计数）。',
      parameters: S('读取节点 Hub 状态', ['node'], { node: nodeStr('节点名称或 id') }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeGetProxyWhitelist',
      description: '读取节点反代端口白名单快照（hub / local 两组的 env_ports、runtime_ports、effective_ports 与 kstore_enabled；go/php 旧版可能不支持）。',
      parameters: S('读取节点反代白名单', ['node'], { node: nodeStr('节点名称或 id') }),
    },
  },
  // ---- 写入 / 破坏性 ----
  {
    type: 'function',
    function: {
      name: 'nodeExec',
      description: '在节点上执行一条 shell 命令并返回输出、退出码与是否超时（高危，执行前会弹窗确认）。非零退出码或超时按失败回传。⭐远程节点执行命令的唯一首选方式：直接调用本工具，禁止打开终端 UI 再输入命令（终端为 xterm 画布，没有可输入的 DOM 输入框）。复杂任务可把可安全串联的命令用 && 合并。',
      parameters: S('在节点执行命令', ['node', 'cmd'], {
        node: nodeStr('节点名称或 id'),
        cmd: nodeStr('要执行的命令文本'),
        cwd: nodeStr('工作目录（可选）'),
        env: nodeObj('额外环境变量键值对（可选，值必须为字符串）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeSetFileAuthority',
      description: '修改节点上一组文件/目录的权限（高危，执行前会弹窗确认）。',
      parameters: S('修改节点文件权限', ['node', 'permissions'], {
        node: nodeStr('节点名称或 id'),
        permissions: nodeObj('路径 → 权限字符串映射，如 {".tmp/a.sh":"755"}（路径相对节点文件根目录）'),
        recursive: { type: 'boolean', description: '是否递归修改目录，默认 false' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeDeleteFiles',
      description: '删除节点上的文件或目录（破坏性，执行前会弹窗确认）。返回成功/失败/未找到统计。',
      parameters: S('删除节点文件', ['node', 'paths'], {
        node: nodeStr('节点名称或 id'),
        paths: nodeArr('要删除的路径数组（非空，相对节点文件根目录）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeMoveFiles',
      description: '移动或重命名节点上的文件/目录（执行前会弹窗确认）。mappings 为旧路径 → 新路径映射。',
      parameters: S('移动节点文件', ['node', 'mappings'], {
        node: nodeStr('节点名称或 id'),
        mappings: nodeObj('旧路径 → 新路径映射，如 {".tmp/a.txt":".tmp/b.txt"}（相对节点文件根目录）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeCopyFiles',
      description: '复制节点上的文件/目录（执行前会弹窗确认）。mappings 为源路径 → 目标路径映射。',
      parameters: S('复制节点文件', ['node', 'mappings'], {
        node: nodeStr('节点名称或 id'),
        mappings: nodeObj('源路径 → 目标路径映射（相对节点文件根目录）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeCreateDirectory',
      description: '在节点上创建目录（执行前会弹窗确认）。',
      parameters: S('创建节点目录', ['node', 'path'], {
        node: nodeStr('节点名称或 id'),
        path: nodeStr('要创建的目录路径（相对节点文件根目录，如 .tmp/newdir）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeZipItems',
      description: '在节点上将指定路径下的若干项压缩为 ZIP 归档（执行前会弹窗确认）。',
      parameters: S('压缩节点文件', ['node', 'path', 'items'], {
        node: nodeStr('节点名称或 id'),
        path: nodeStr('目标 ZIP 文件路径（不是工作目录，如 .tmp/out.zip）'),
        items: nodeArr('待压缩的文件/目录路径数组（相对节点文件根目录，如 [".tmp/a.txt"]）'),
        flat: { type: 'boolean', description: '是否扁平打包（不保留目录结构），默认 false' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeUnzipFile',
      description: '在节点上解压 ZIP 文件（执行前会弹窗确认）。注意 overwrite 默认 true，会覆盖目标目录同名文件。',
      parameters: S('解压节点文件', ['node', 'path'], {
        node: nodeStr('节点名称或 id'),
        path: nodeStr('要解压的 ZIP 文件路径（相对节点文件根目录）'),
        destPath: nodeStr('解压目标目录（可选，缺省为压缩包所在目录；相对节点文件根目录）'),
        overwrite: { type: 'boolean', description: '是否覆盖已存在文件，默认 true（会覆盖同名文件）' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeSetOneTimeTasks',
      description: '覆盖节点的一次性任务命令清单（高危，执行前会弹窗确认；原清单会被整体替换）。',
      parameters: S('覆盖节点一次性任务', ['node', 'tasks'], {
        node: nodeStr('节点名称或 id'),
        tasks: nodeArr('完整的一次性任务命令清单（字符串数组）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeSetCronTasks',
      description: '覆盖节点的定时任务配置（高危，执行前会弹窗确认；原配置会被整体替换）。',
      parameters: S('覆盖节点定时任务', ['node', 'tasks'], {
        node: nodeStr('节点名称或 id'),
        tasks: nodeObj('完整的定时任务映射（cron 表达式 → 命令）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeTriggerOneTimeTasks',
      description: '立即执行节点上全部待执行的一次性任务（高危，执行前会弹窗确认）。',
      parameters: S('立即执行一次性任务', ['node'], { node: nodeStr('节点名称或 id') }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeClearTaskLogs',
      description: '清空节点上指定类型（onetime/cron）的任务执行日志（执行前会弹窗确认）。',
      parameters: S('清空节点任务日志', ['node', 'kind'], {
        node: nodeStr('节点名称或 id'),
        kind: { type: 'string', enum: ['onetime', 'cron'], description: '要清空的日志类型' },
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeManageArgo',
      description: '管理节点临时内网映射隧道（高危，执行前会弹窗确认）。action=create 创建隧道（端口可选，可指定 duplicate/quic/shz/shz_name/shz_key）；delete 删除隧道（需 port）；bind 给隧道绑定 shz.al 上报（需 port）；unbind 解绑（需 port）。',
      parameters: S('管理节点临时隧道', ['node', 'action'], {
        node: nodeStr('节点名称或 id'),
        action: { type: 'string', enum: ['create', 'delete', 'bind', 'unbind'], description: '操作类型' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: '端口（delete/bind/unbind 必填；create 可选，缺省用 agent 监听端口）' },
        tunnel_domain: nodeStr('隧道域名（同端口多隧道时精确定位，可选）'),
        duplicate: { type: 'boolean', description: 'create 时是否允许同端口重复创建（可选）' },
        quic: { type: 'boolean', description: 'create 时是否使用 QUIC 传输（可选）' },
        shz: { type: 'boolean', description: 'create 后是否绑定 shz.al 上报（可选）' },
        shz_name: nodeStr('shz.al 上报名称（可选；节点未配置 KNAME 时 bind 必须显式提供，≥3 字符）'),
        shz_key: nodeStr('shz.al 管理密钥（可选，敏感参数，不会回显）'),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeManageHub',
      description: '管理节点 Hub 中继注册（高危，执行前会弹窗确认）。action=register 动态注册 Hub（需 hub 与 kname，ports 可选）；action=unregister 注销注册（需 kname）。',
      parameters: S('管理节点 Hub 中继', ['node', 'action'], {
        node: nodeStr('节点名称或 id'),
        action: { type: 'string', enum: ['register', 'unregister'], description: '操作类型' },
        hub: nodeStr('Hub 基址（register 必填，如 https://hub.example.com）'),
        kname: nodeStr('注册名（register/unregister 必填）'),
        ports: nodeArr('端口反代白名单（register 可选，数字数组）', { type: 'integer', minimum: 1, maximum: 65535 }),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeManageProxyWhitelist',
      description: '管理节点反代端口白名单（高危，执行前会弹窗确认）。action=set 覆盖指定组（scope 必填 local/hub，ports 必填数组）；action=clear 清空指定组运行时白名单（scope 必填，禁止省略）。',
      parameters: S('管理节点反代白名单', ['node', 'action', 'scope'], {
        node: nodeStr('节点名称或 id'),
        action: { type: 'string', enum: ['set', 'clear'], description: '操作类型' },
        scope: { type: 'string', enum: ['local', 'hub'], description: '白名单分组：local 本地反代 / hub 中继反代' },
        ports: nodeArr('端口列表（set 必填；clear 忽略）', { type: 'integer', minimum: 1, maximum: 65535 }),
      }),
    },
  },
  {
    type: 'function',
    function: {
      name: 'nodeTriggerUpgrade',
      description: '触发节点在线热升级/管理器进程切换（最高危，执行前弹窗确认，可能短暂中断节点服务；需要 agent 0.7.3+）。version、sha256 必填；path 与 url 必须且只能提供一个（二选一）。',
      parameters: S('触发节点热升级', ['node', 'version', 'sha256'], {
        node: nodeStr('节点名称或 id'),
        version: nodeStr('目标版本号'),
        sha256: nodeStr('升级包 SHA-256 摘要'),
        path: nodeStr('节点本地升级包路径（与 url 二选一）'),
        url: nodeStr('升级包下载地址（与 path 二选一）'),
        env: nodeObj('附加环境变量（可选）'),
        allow_downgrade: { type: 'boolean', description: '是否允许降级（可选，默认 false）' },
      }),
    },
  },
];

export const NODE_TOOLS: AiToolSchema[] = nodeTools;

export function isNodeToolName(name: string): boolean {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(NODE_TOOL_RISKS, name);
}

export function getNodeToolRisk(name: string): NodeToolRisk | undefined {
  return isNodeToolName(name) ? NODE_TOOL_RISKS[name] : undefined;
}


/** 工具名 → 是否写入类（零写入警告/教训提取用） */
export const MUTATION_TOOLS = new Set([
  'input', 'clear', 'click', 'navigate', 'theme',
  'syncNode', 'probeIpInfo', 'addNodes', 'clearNotifications',
  'setCustomStyle', 'editCustomStyle', 'setCustomScript', 'editCustomScript',
  'removeNodes', 'restoreNodes', 'updateProxyPool', 'updateNodes',
  // 方案 B：节点写入/破坏性工具兜底（结果 meta.mutation 优先；无 meta 时保守视为写入）
  ...Object.entries(NODE_TOOL_RISKS).filter(([, r]) => r.level !== 'read').map(([n]) => n),
]);

/** 工具名 → 是否内容型读取（观察不截断） */
export const CONTENT_READ_TOOLS = new Set(['getCustomStyle', 'getCustomScript']);

/**
 * 工具名 → 结构化清单/批量结果类：观察随节点规模线性增长，必须全文回传（12000 字符档）。
 * 300 字符档会把名单截掉尾巴且截断是确定性的——模型重读 N 次拿到的都是同一段，
 * 永远看不到其余条目（实测 36 节点 getNodeList 全文 1341 字符被截到 300，离线名单
 * 只露出前 5 个，模型按工具规约"先查准确名单再调用"反复重读 → 证据相同零写入 →
 * 收敛防线提前停止，任务失败）。批量工具单次 ≤10 个仍可能带长名单/失败明细，同档处理。
 */
export const LIST_RESULT_TOOLS = new Set([
  'getNodeList', 'listNodes', 'listRecycleBin', 'listProxies',
  'probeIpInfo', 'addNodes', 'updateNodes', 'removeNodes', 'restoreNodes', 'updateProxyPool',
]);

/** 工具观察回传上限：内容读取/清单类 12000，其余 300 */
export function observCap(toolName: string): number {
  const nodeRisk = getNodeToolRisk(toolName);
  if (nodeRisk) return nodeRisk.observCap;
  return CONTENT_READ_TOOLS.has(toolName) || LIST_RESULT_TOOLS.has(toolName) ? 12_000 : 300;
}

/** 节点工具优先读取结果 meta.observCap（动态上限）；否则回退静态表 */
export function observCapForResult(toolName: string, result?: { meta?: Record<string, unknown> } | null): number {
  const cap = result?.meta?.observCap;
  if (typeof cap === 'number' && Number.isFinite(cap) && cap > 0) return Math.floor(cap);
  return observCap(toolName);
}

/** 删除/清理自定义资产时必须先调用的轻量探针 */
export const ASSET_PROBE_TOOL = 'inspectCustomAssets';

/** 工具名 → 执行超时（ms） */
export function toolTimeoutMs(name: string): number {
  const nodeRisk = getNodeToolRisk(name);
  if (nodeRisk) return nodeRisk.timeoutMs;
  if (['syncNode', 'probeIpInfo', 'addNodes', 'updateNodes'].includes(name)) return 180_000;
  return 15_000;
}

/** trace 卡片用单行描述 */
/** 敏感参数摘要打码（key/token/secret/pass/priv 等字段值替换为 ***） */
export function redactArgsForDisplay(args: Record<string, any>, maxLen = 80): string {
  const mask = (v: any): any => {
    if (Array.isArray(v)) return v.map(mask);
    if (v && typeof v === 'object') {
      const out: Record<string, any> = {};
      for (const [k, val] of Object.entries(v)) {
        out[k] = /(key|token|secret|pass|priv|pem|ecdsa|ecies)/i.test(k) ? '***' : mask(val);
      }
      return out;
    }
    return v;
  };
  let text = '';
  try { text = JSON.stringify(mask(args ?? {})); } catch { text = String(args ?? ''); }
  return text.length > maxLen ? text.slice(0, maxLen) + '…' : text;
}

export function describeTool(name: string, args: Record<string, any>): string {
  const nodeRisk = getNodeToolRisk(name);
  if (nodeRisk) {
    const node = String(args?.node ?? '?');
    const action = args?.action ? ` action=${args.action}` : '';
    const detail = args?.cmd ? ` cmd=${String(args.cmd).slice(0, 40)}` : '';
    const params = redactArgsForDisplay(args, 80);
    return `节点 ${node} · ${nodeRisk.summary}${action}${detail}${params && params !== '{}' ? ` ${params}` : ''}`;
  }
  switch (name) {
    case 'click': return `点击 ${args.target ?? ''}`;
    case 'input': return `输入 "${String(args.value ?? '').slice(0, 40)}" → ${args.target ?? ''}`;
    case 'clear': return `清空 ${args.target ?? ''}`;
    case 'read': return `读取 ${args.target ?? ''}`;
    case 'navigate': {
      if (args.panel === 'node-panel') return `打开 ${args.node} 的 ${args.target}`;
      if (args.panel === 'settings') return `打开设置${args.tab ? ` → ${args.tab}` : ''}`;
      return `打开 ${args.panel}`;
    }
    case 'theme': return `切换到${args.mode === 'dark' ? '深色' : args.mode === 'auto' ? '自动' : '浅色'}模式`;
    case 'wait': return `等待 ${args.ms ?? 600}ms`;
    case 'answer': return '💬 回复用户';
    case 'removeNodes': return `移入回收站 ${(Array.isArray(args.nodes) ? args.nodes : []).join('、')}`;
    case 'restoreNodes': return `从回收站恢复 ${(Array.isArray(args.nodes) ? args.nodes : []).join('、')}`;
    case 'updateProxyPool': {
      const ops = [
        Array.isArray(args.add) && args.add.length ? `+${args.add.join(',')}` : '',
        Array.isArray(args.remove) && args.remove.length ? `-${args.remove.join(',')}` : '',
        args.enabled !== undefined ? `enabled=${args.enabled}` : '',
        args.allSites !== undefined ? `allSites=${args.allSites}` : '',
      ].filter(Boolean).join(' ');
      return `修改中转池 ${ops}`;
    }
    case 'updateNodes': return `修改节点 ${(Array.isArray(args.nodes) ? args.nodes : []).map((n: any) => n?.node ?? '?').join('、')}`;
    default: {
      const a = JSON.stringify(args ?? {});
      return `调用 ${name}(${a.length > 120 ? a.slice(0, 120) + '…' : a})`;
    }
  }
}
