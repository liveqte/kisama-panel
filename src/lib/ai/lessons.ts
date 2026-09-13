// src/lib/ai/lessons.ts
// 自动经验记忆：把"失败→修正"轨迹机械提取为教训入库（localStorage），
// 新任务开始时按任务文本关键词检索 top-K 注入提示词 —— 系统自己记住错误并纠正，
// 不再需要每次踩坑后手工往提示词里加规则（手工规则的历史沉淀为种子数据）。
// 容量管理：上限 100 条 + 同签名去重合并 + LRU 淘汰 + 全局 4MB 存储预算守卫。

export interface AiLesson {
  id: string;
  ts: number;
  tags: string[];
  /** 失败签名：工具名 + 错误摘要（去重键） */
  fail: string;
  /** 修正路径摘要（观察到的后续成功动作或人工沉淀的解法） */
  fix: string;
  ok: boolean;
  count: number;
}

const STORAGE_KEY = 'kisama_ai_lessons';
const MAX_LESSONS = 100;
const MAX_RETRIEVE = 5;

// ==================== 基础存取 ====================

export function loadLessons(): AiLesson[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(l => l && typeof l === 'object') : [];
  } catch {
    return [];
  }
}

export function saveLessons(lessons: AiLesson[]) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(lessons.slice(0, MAX_LESSONS)));
    enforceStorageBudget();
  } catch { /* 存储满静默：教训库是最可牺牲的数据 */ }
}

// ==================== 标签提取（无分词器的轻量中文关键词） ====================

const STOPWORDS = new Set([
  '把', '请', '一下', '的', '了', '页面', '当前', '现在', '帮我', '让', '然后', '再', '先', '用', '在',
  '与', '和', '以及', '一个', '这个', '那个', '它', '我', '你', '要', '需要', '里', '中', '上', '下',
  '打开', '关闭', '为', '到', '给', '从', '对', '等', '吧', '吗', '呢', '啊', '哦', '着', '过', '地',
  '得', '是否', '还是', '或者', '并且', '但是', '因为', '所以', '如果', '的话', '一下',
]);

/** 任务文本 → 标签集合：已知工具/API 名 + 按标点切分的中文短句（2-10 字符） */
export function extractTags(text: string): string[] {
  const tags = new Set<string>();
  const known = [
    'editCustomScript', 'editCustomStyle', 'setCustomScript', 'setCustomStyle',
    'getCustomScript', 'getCustomStyle', 'inspectCustomAssets', 'syncNode', 'probeIpInfo', 'addNodes',
    'clearNotifications', 'getNodeList', 'listProxies', 'navigate', 'click', 'read', 'theme',
    'wait', 'input', 'answer',
    'removeNodes', 'listRecycleBin', 'restoreNodes', 'updateProxyPool', 'updateNodes',
  ];
  for (const k of known) if (text.includes(k)) tags.add(k);
  const segments = text.split(/[，。！？；、,.!?;:：\s()（）“”"']+/).filter(Boolean);
  for (const seg of segments) {
    const t = seg.trim();
    if (t.length >= 2 && t.length <= 10 && !STOPWORDS.has(t) && !/^\d+$/.test(t)) tags.add(t);
  }
  return [...tags].slice(0, 8);
}

// ==================== 入库（去重合并 + LRU） ====================

/** 记录一条教训：同 tags+fail 签名只更新 count/ts，不新增条目 */
export function recordLesson(input: { tags: string[]; fail: string; fix: string; ok: boolean }) {
  const lessons = loadLessons();
  const tags = input.tags.slice(0, 8);
  const fail = input.fail.slice(0, 300);
  const key = `${tags.join('|')}|${fail}`;
  const idx = lessons.findIndex(l => `${l.tags.join('|')}|${l.fail}` === key);
  if (idx !== -1) {
    lessons[idx] = { ...lessons[idx], count: lessons[idx].count + 1, ts: Date.now(), fix: input.fix.slice(0, 300) || lessons[idx].fix, ok: input.ok };
  } else {
    lessons.unshift({
      id: `l_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      ts: Date.now(),
      tags,
      fail,
      fix: input.fix.slice(0, 300),
      ok: input.ok,
      count: 1,
    });
  }
  saveLessons(lessons);
}

// ==================== 检索注入 ====================

/** 按任务文本匹配 top-K（标签命中数优先，其次最近） */
export function retrieveLessons(taskText: string): AiLesson[] {
  const lessons = loadLessons();
  const scored = lessons
    .map(l => ({ l, score: l.tags.filter(t => t && taskText.includes(t)).length }))
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || b.l.ts - a.l.ts);
  return scored.slice(0, MAX_RETRIEVE).map(x => x.l);
}

/** 注入 system prompt 的教训段落（无命中返回空串） */
export function lessonsPrompt(taskText: string): string {
  const hits = retrieveLessons(taskText);
  if (!hits.length) return '';
  const lines = hits.map(l =>
    `- [${l.tags.slice(0, 3).join('/')}] ${l.fail} → ${l.fix}${l.ok ? '' : '（此前未解决，本次注意）'}`
  );
  return `\n## 📚 既往教训（自动积累，命中本次任务，先读再动手）\n${lines.join('\n')}`;
}

// ==================== 种子教训（手工规则的历史沉淀，可被自动记录覆盖/合并） ====================

const SEED_LESSONS: Array<Omit<AiLesson, 'id' | 'ts' | 'count'>> = [
  { tags: ['删除', '挂件', 'editCustomScript'], fail: '用超长 search 精确匹配整段代码删除挂件，转义极易翻车', fix: '用块删除模式：searchStart 短起点锚点 + searchEnd 收尾锚点（如 "<canvas id=\\"snow\\"" 与 "</script>"），删除从起点到收尾的整段', ok: true },
  { tags: ['注入', 'setCustomScript', '外链'], fail: '外链 CDN 脚本异步加载、内联脚本立即执行，直接 new 报 ReferenceError', fix: '初始化写轮询守卫：if(typeof X===\'undefined\')return setTimeout(boot,200)；typeof 返回字符串，\'undefined\' 必须带引号', ok: true },
  { tags: ['样式', 'setCustomStyle', 'CSS'], fail: 'CSS 花括号不平衡（多余 }）会让浏览器解析器吞掉其后所有规则，写了不生效', fix: '提交前检查括号配平；样式"写了但页面没变"第一嫌疑是历史语法问题，getCustomStyle 读全文检查', ok: true },
  { tags: ['样式', 'editCustomStyle'], fail: 'search 片段未命中或命中多处，空格/换行与原文不一致', fix: 'search 必须唯一命中且取完整语义单元；命中多处加 all:true；追加新规则用 setCustomStyle merge:true', ok: true },
  { tags: ['位置', '修正', 'offsetParent'], fail: '改了 CSS 但元素没回到视口原位置（fixed 元素被带 transform/filter 的祖先劫持包含块）', fix: '写规则前先 read 目标元素诊断几何；用视口单位锚回：垂直 top:50vh，水平 right:calc((100% - 100vw)/2)；改完 read 复核 rect', ok: true },
  { tags: ['删除', '验证'], fail: 'read 已删除的元素报"元素不存在或不可见"被记 FAIL，误以为失败', fix: '这是删除成功的预期结果——read body 或复查快照确认该元素/特征不再出现，再答复成功', ok: true },
  { tags: ['背景', '背景图', '换背景'], fail: '换背景时既有规则替换成功，但样式里还残留（或又追加）其他背景规则——同优先级下样式表靠后的规则胜出，read body 实际显示的还是旧图；只核对存储文本就答复成功属于谎报', fix: '换背景收尾时样式里只允许保留一条生效背景规则：editCustomStyle 原地替换既有规则的 url，并删掉所有遗留/追加的背景规则与 --bg 变量规则；完成后必须 read body 复核 bg-img 已变成新 URL（计算证据）才算完成', ok: true },
  { tags: ['读取', 'getCustomScript'], fail: '脚本/样式全文较长时误以为被截断，反复重读同一内容烧轮次', fix: 'getCustomScript/getCustomStyle 的观察即全文（带「已截断」标记才是截断）；写入修改后重新读取确认结果（此时内容已变化，不算重复读取）', ok: true },
  { tags: ['删除', '多个', '音乐', 'inspectCustomAssets'], fail: '删除任务未先确认目标范围，直接读取脚本/样式全文或只删第一段就宣称完成', fix: '先用 inspectCustomAssets 轻量探测；未命中直接说明不存在且不读全文，命中后只读取匹配资源，逐段删除并依靠写后复核确认目标消失', ok: true },
  { tags: ['样式', '筛选栏', '半透明'], fail: '选择器按组件文件名猜类名（如组件 NodeFilterSort.vue 就写 .node-filter-sort/.filter-bar），规则匹配不到任何元素，写入/替换全部 ok 静默失败', fix: '先 read 容器锚点（如 [data-ai-id="ai-filter-bar"]）从返回的 class="..." 取真实类名写选择器；写后必须 read 元素核对 bg-color 等计算样式证据，只查存储文本不算完成', ok: true },
  { tags: ['磨砂', '透明', '节点列表'], fail: '容器和行各自设同色半透明背景（如都 rgba(x,0.65)），叠加合成不透明度≈0.88，视觉与实心卡片无差别；复核见"各层颜色数值一致"误判完成', fix: '"内层颜色与筛选栏一致"是叠加失败信号：只给最外层容器（.node-table-wrapper / .node-card）着色+backdrop-filter，行/表头设 background:transparent（复核 read 到 rgba(0,0,0,0) 才算完成）；配方见 system prompt 磨砂玻璃配方段', ok: true },
  { tags: ['磨砂', '透明', '节点列表'], fail: '容器和行各自设同色半透明背景（如都 rgba(x,0.65)），叠加合成不透明度≈0.88 视觉仍浑浊；大容器 read 时 bg-color 常被 300 字符截断截掉，复核盲区', fix: '只给最外层容器（.node-table-wrapper / .node-card）着色+backdrop-filter，内层（tbody tr）背景设 transparent 避免叠加；read 输出几何信息在前（bg-color 在前 300 字符内），大容器也能拿到背景证据', ok: true },
  { tags: ['背景', '换', '图片'], fail: '换背景任务连续替换多张候选图（写入都成功、无复核），用户全程看着屏幕背景反复闪烁，最后还转回第一张', fix: '换背景/换 url 一次替换到位：editCustomStyle 替换目标 → read 复核 bg-img 含新 URL → 收尾；想提供选项先列出描述让用户挑，选中后再写', ok: true },
  { tags: ['播放器', 'APlayer'], fail: 'MetingJS/自动解析歌单不可用，APlayer 没有 auto 参数', fix: 'APlayer 用直链 audio 数组 + fixed:true；CSS 用 <link> 引入；容器 createElement + appendChild 再传 container', ok: true },
  { tags: ['新增', '加', '特效', '挂件', 'inspectCustomAssets'], fail: '新增挂件/特效任务先跑资产探针，看到"未发现"就把探针观察当最终结论直接停手，什么都没写入', fix: '新增/注入类任务不要调用 inspectCustomAssets，直接 setCustomScript {merge:true} 写入；探针只服务于删除/清理任务；写完必须验证挂件 DOM 真实存在再答复', ok: true },
  { tags: ['冻结', '离线', '回收站', 'removeNodes'], fail: '"冻结离线节点"任务反复 getNodeList 却从不写入——面板把"移入回收站"叫"冻结"，模型没把冻结映射到 removeNodes', fix: '用户说冻结/收进回收站=removeNodes（软删除可恢复）：先 getNodeList 按状态分组拿 offline 名单，再显式传给 removeNodes，最后 listRecycleBin 核对', ok: true },
];

let seeded = false;

/** 首次使用时写入种子教训（幂等：已存在该签名则不重复写） */
export function ensureSeedLessons() {
  if (seeded) return;
  seeded = true;
  const existing = loadLessons();
  const keys = new Set(existing.map(l => `${l.tags.join('|')}|${l.fail}`));
  const missing = SEED_LESSONS.filter(s => !keys.has(`${s.tags.join('|')}|${s.fail}`));
  if (!missing.length) return;
  saveLessons([
    ...existing,
    ...missing.map((s, i) => ({
      ...s,
      id: `seed_${i}`,
      ts: Date.now() - (SEED_LESSONS.length - i) * 1000,
      count: 1,
    })),
  ]);
}

// ==================== 容量守卫 ====================

/** 全局存储预算：总占用超 4MB 时按 LRU 裁剪（先教训再最旧会话） */
export function enforceStorageBudget(limitChars = 4_000_000) {
  try {
    let total = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      total += k.length + (localStorage.getItem(k) || '').length;
    }
    if (total <= limitChars) return;
    // 1. 教训库砍到 50 条（最旧优先淘汰）
    const lessons = loadLessons();
    if (lessons.length > 50) saveLessons(lessons.sort((a, b) => b.ts - a.ts).slice(0, 50));
    // 2. 会话砍到最近 10 个
    const raw = localStorage.getItem('kisama_ai_sessions');
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.sessions) && parsed.sessions.length > 10) {
        parsed.sessions.sort((a: any, b: any) => (a.updatedAt || 0) - (b.updatedAt || 0));
        parsed.sessions = parsed.sessions.slice(-10);
        localStorage.setItem('kisama_ai_sessions', JSON.stringify(parsed));
      }
    }
  } catch { /* 预算守卫失败不阻断主流程 */ }
}
