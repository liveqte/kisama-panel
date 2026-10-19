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
      description: '打开面板/弹窗。node-panel 需要 node（节点名）+ target；settings 可带 tab。注意红线：内网映射面板的"创建隧道"按钮会真实创建 trycloudflare 隧道，代理升级弹窗的"锁定目标并启动升级"会热更新远端 agent——用户未明确要求时禁止点击，只读打开/关闭即可。',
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

/** 工具名 → 是否写入类（零写入警告/教训提取用） */
export const MUTATION_TOOLS = new Set([
  'input', 'clear', 'click', 'navigate', 'theme',
  'syncNode', 'probeIpInfo', 'addNodes', 'clearNotifications',
  'setCustomStyle', 'editCustomStyle', 'setCustomScript', 'editCustomScript',
  'removeNodes', 'restoreNodes', 'updateProxyPool', 'updateNodes',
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
  return CONTENT_READ_TOOLS.has(toolName) || LIST_RESULT_TOOLS.has(toolName) ? 12_000 : 300;
}

/** 删除/清理自定义资产时必须先调用的轻量探针 */
export const ASSET_PROBE_TOOL = 'inspectCustomAssets';

/** 工具名 → 执行超时（ms） */
export function toolTimeoutMs(name: string): number {
  if (['syncNode', 'probeIpInfo', 'addNodes', 'updateNodes'].includes(name)) return 180_000;
  return 15_000;
}

/** trace 卡片用单行描述 */
export function describeTool(name: string, args: Record<string, any>): string {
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
