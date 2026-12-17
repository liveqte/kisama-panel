<!-- src/components/ArgoTunnel.vue
  🌐 隧道与中继管理面板（三 tab）：
  - ⚡ 内网映射 tab：基于 /api/argo 路由
    - GET    /api/argo       查询当前存活中的 Cloudflare 临时隧道列表（0.6.8+ 条目含 shz_name/shz_url 绑定字段）
    - POST   /api/argo       创建临时隧道（将指定端口转发为 https://<随机>.trycloudflare.com；0.6.8+ 支持 shz 创建后绑定上报）
    - POST   /api/argo/bind  给已启动隧道绑定 shz.al 上报（0.6.8+，缺省派生「KNAME-端口」/「名称+123」，KSTORE data.argobinds）
    - DELETE /api/argo/bind  解绑 shz.al 上报（保留隧道，后台删远端记录；删除隧道时 agent 自动清绑定）
  - 🛰️ Hub 中继 tab：基于 /api/hub 路由（注册项「✏️ 编辑端口」= HUB 组白名单运行时编辑入口）
    - GET    /api/hub  查询 hub 注册状态（KMODE=3 静态实例 + 动态注册表快照）（agent 0.6.6+，py/js/java）
    - POST   /api/hub  动态注册/切换 hub（agent 出站 WS 连 hub，KSTORE 启用时落盘重启恢复；ports 并入 HUB 组白名单）
    - DELETE /api/hub  注销注册（隧道停止、注册表与 kstore 同步移除；已并入端口不收回）
  - 📡 本地反代 tab：本地组白名单编辑 + 反代端口 URL 列表（agent 0.6.7+ 分组口径，py/js/java/java11）
    - GET    /api/proxy/config           查询 HUB 组/本地组各自三视图快照（env / 运行时 / 生效聚合）
    - POST   /api/proxy/config           scope 选组整体覆盖运行时白名单（本 tab 恒 scope=local；KSTORE data.proxyports）
    - DELETE /api/proxy/config?scope=local  清空本地组运行时回落组 env（HUB 组不受影响）
    - ANY /api/proxy/{port}/{rest}    → 127.0.0.1:{port}（本地组白名单唯一门禁匿名放行，直连域名响应流式）
    - WS  /api/proxyws/{port}/{rest}  → 回环 ws://127.0.0.1:{port} 双向透传
    放行端口直接展示为 URL 列表（行内=测试连通+复制链接），不新增 agent 端点
-->
<script setup lang="ts">
import { ref, watch, computed } from 'vue';
import { AgentClient, createClientForNode, AgentAPIError, type ArgoTunnel, type HubRegistrationSnapshot } from '../lib/agent-client';
import { hasArgoTunnel, supportsArgoQuic, supportsArgoBind, hasHubRelay, supportsProxyWhitelist } from '../lib/node-meta';
import { isShzDomain, isShzHubAlias, normalizeHubIdentity, resolveShzTarget } from '../lib/shz-resolver';
import { useConfirm } from '../composables/useConfirm';
import { useNodes } from '../composables/useNodes';

const { confirmDialog } = useConfirm();
import type { AgentNode } from '../types';

const props = defineProps<{
  node: AgentNode;
  visible: boolean;
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string };
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const loading = ref(false);
const creating = ref(false);
const error = ref<string | null>(null);
const tunnels = ref<ArgoTunnel[]>([]);
const createError = ref<string | null>(null);
const createSuccess = ref<{ tunnel_domain: string; port: number; transport?: 'quic' | 'h2'; shz_name?: string | null; shz_url?: string | null } | null>(null);

// ⚠️ type="number" 输入框的 v-model 会自动将值转成 number，因此用 string | number 并统一 String() 归一化
const portInput = ref<string | number>('');
const duplicate = ref(false);
// ⚡ agent 0.6.2 起 /api/argo 支持按隧道选择 QUIC 边缘传输（缺省 h2）；旧版节点不渲染该选项
const quic = ref(false);
const canQuic = computed(() => supportsArgoQuic(props.node));
// 🔗 shz.al 绑定（agent 0.6.8+，py/js/java/java11）：创建表单可勾选创建后绑定（缺省派生名/密钥可显式覆盖），
//    列表行内可对未绑定隧道一键绑定 / 已绑定隧道解绑。KMODE=1/2 自建隧道 agent 侧拒绝（409），UI 不预判。
const canBind = computed(() => supportsArgoBind(props.node));
const bindShz = ref(false);
const bindName = ref('');
const bindKey = ref('');
const bindingDomains = ref<Set<string>>(new Set());
const unbindDomains = ref<Set<string>>(new Set());
// 🔗 行内绑定表单：展开中的隧道域名（至多一条）+ 显式上报名/密钥（均选填，留空走 agent 缺省派生）
const bindFormDomain = ref<string | null>(null);
const bindFormName = ref('');
const bindFormKey = ref('');
const copiedDomain = ref('');
const deletingDomains = ref<Set<string>>(new Set());

// ============ 三 tab 能力门槛：内网映射（argo）/ Hub 中继（0.6.6+ py/js/java/java11）/ 本地反代（0.6.7+） ============
const canArgo = computed(() => hasArgoTunnel(props.node));
const canHub = computed(() => hasHubRelay(props.node));
// 📡 本地反代 tab + 本地组白名单编辑器：agent 0.6.7+（py/js/java/java11；go/php 不实现）
const canProxyRoute = computed(() => supportsProxyWhitelist(props.node));
// 默认 tab 由打开时的节点能力决定（多能力都有时保持既有行为落内网映射）
const activeTab = ref<'argo' | 'hub' | 'proxy'>('argo');

const portValid = computed(() => {
  const raw = String(portInput.value).trim();
  if (!raw) return { valid: true, msg: '' };
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { valid: false, msg: '端口必须是 1~65535 的整数' };
  }
  return { valid: true, msg: '' };
});

// 🔗 shz.al 绑定参数校验（对齐 agent 0.6.8 侧约束，均为选填：留空走缺省派生）
const SHZ_NAME_RE = /^[A-Za-z0-9+_=$@,;\/[\]*-]{3,}$/;
const bindNameValid = computed(() => {
  const raw = bindName.value.trim();
  if (!raw) return { valid: true, msg: '' };
  if (!SHZ_NAME_RE.test(raw)) return { valid: false, msg: '上报名需 ≥3 字符，限字母数字及 +_-$=@,;/[]*' };
  return { valid: true, msg: '' };
});
const bindKeyValid = computed(() => {
  const raw = bindKey.value;
  if (!raw) return { valid: true, msg: '' };
  if (raw.length < 8) return { valid: false, msg: '管理密钥需 ≥8 字符' };
  return { valid: true, msg: '' };
});
const bindFormValid = computed(() => !bindShz.value || (bindNameValid.value.valid && bindKeyValid.value.valid));
// 行内绑定表单的同款校验（与创建表单独立成对，互不干扰）
const bindRowNameValid = computed(() => {
  const raw = bindFormName.value.trim();
  if (!raw) return { valid: true, msg: '' };
  if (!SHZ_NAME_RE.test(raw)) return { valid: false, msg: '上报名需 ≥3 字符，限字母数字及 +_-$=@,;/[]*' };
  return { valid: true, msg: '' };
});
const bindRowKeyValid = computed(() => {
  const raw = bindFormKey.value;
  if (!raw) return { valid: true, msg: '' };
  if (raw.length < 8) return { valid: false, msg: '管理密钥需 ≥8 字符' };
  return { valid: true, msg: '' };
});
const bindRowFormValid = computed(() => bindRowNameValid.value.valid && bindRowKeyValid.value.valid);

const buildClient = (): AgentClient => {
  const ecdsaKey = props.node.ecdsaPrivateKey || props.globalConfig?.ecdsaPrivateKey || '';
  const eciesKey = props.node.eciesPrivateKey || props.globalConfig?.eciesPrivateKey || '';
  if (!ecdsaKey || !eciesKey) {
    throw new Error('该节点缺少 ECDSA/ECIES 控制端密钥配置，无法通过认证访问 /api/argo');
  }
  // 🔁 统一走工厂（与任务/文件面板一致）：按 lastConnected 新鲜度预热会话（session_key/版本），
  //    首个请求零预备直达；密钥轮换由 AgentClient 内部补握手自愈。
  //    ⚠️ 域名必须用实时值（liveNodeDomain）：props.node 是 openPanel 落下的快照，若用户在
    //    弹窗期间切换过中继地址，快照域名可能已失效（打向已注销的中继 → Failed to fetch）
  return createClientForNode(
    { ...props.node, domain: liveNodeDomain.value || props.node.domain },
    props.globalConfig,
    { timeout: 25000 }
  );
};

let loadSeq = 0;

const loadTunnels = async (silent = false) => {
  const seq = ++loadSeq;
  if (!silent) loading.value = true;
  error.value = null;
  try {
    const client = buildClient();
    // 🔀 零预备请求策略：直接查隧道列表。会话新鲜（工厂按 lastConnected 预热）时首查直达；
    //    缺会话/过期无法解密时 AgentClient 内部补握手并重试一次；节点离线时错误原样上抛。
    const res = await client.listArgoTunnels();
    if (seq !== loadSeq) return;
    if (res.status !== 'ok') {
      throw new Error(`查询失败: ${JSON.stringify(res)}`);
    }
    tunnels.value = res.tunnels || [];
  } catch (err: any) {
    if (seq === loadSeq) error.value = err.message || '查询隧道列表失败';
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
};

const handleCreate = async () => {
  if (creating.value) return;
  if (!portValid.value.valid) {
    createError.value = portValid.value.msg;
    return;
  }
  createError.value = null;
  createSuccess.value = null;
  creating.value = true;
  try {
    const client = buildClient();
    // 🔀 零预备请求策略：直接创建隧道，会话由 AgentClient 内部按需补握手（见 loadTunnels）
    const req: { port?: number; duplicate: boolean; quic?: boolean; shz?: boolean; shz_name?: string; shz_key?: string } = { duplicate: duplicate.value };
    const trimmed = String(portInput.value).trim();
    if (trimmed) req.port = Number(trimmed);
    // ⚡ 仅在节点支持且用户勾选时附加 quic 字段（旧 agent 会忽略未知字段，但保持旧载荷原样更稳）
    if (canQuic.value && quic.value) req.quic = true;
    // 🔗 创建后绑定 shz.al 上报（0.6.8 additive）：勾选即 shz=true，显式名/密钥仅非空时附加（留空走 agent 缺省派生）
    if (canBind.value && bindShz.value) {
      req.shz = true;
      const name = bindName.value.trim();
      if (name) req.shz_name = name;
      if (bindKey.value) req.shz_key = bindKey.value;
    }
    const res = await client.createArgoTunnel(req);
    if (res.status !== 'ok' || !res.created) {
      throw new Error(res.message || `创建失败（HTTP 冲突或内部错误）`);
    }
    createSuccess.value = {
      tunnel_domain: res.tunnel_domain || '',
      port: res.port,
      transport: res.transport,
      shz_name: res.shz_name ?? null,
      shz_url: res.shz_url ?? null,
    };
    portInput.value = '';
    duplicate.value = false;
    quic.value = false;
    bindShz.value = false;
    bindName.value = '';
    bindKey.value = '';
    await loadTunnels(true);
  } catch (err: any) {
    createError.value = err.message || '创建隧道失败';
  } finally {
    creating.value = false;
  }
};

const handleDelete = async (t: ArgoTunnel) => {
  if (deletingDomains.value.has(t.tunnel_domain)) return;
  // 失效隧道保留删除能力（仅能从列表移除条目），确认框追加当前不可用提示
  const failedHint = statusOf(t) === 'failed'
    ? '\n\n⚠️ 注意：该隧道当前已失效（域名不可用），删除仅会从列表移除条目。'
    : '';
  // 0.6.8：绑定隧道删除时 agent 自动清绑定（KSTORE 条目 + 后台删远端 shz.al 记录），确认框明示
  const boundHint = t.shz_name
    ? `\n\n🔗 该隧道已绑定 shz.al 上报（${t.shz_name}）：删除将同时解除绑定、移除持久化条目并后台删除远端 shz.al 记录。`
    : '';
  if (!(await confirmDialog({
    title: '删除隧道',
    message: `域名: ${t.tunnel_domain}
端口: ${t.port}

删除后该公网域名将立即失效，且不可恢复。${boundHint}${failedHint}`,
    danger: true,
  }))) return;
  deletingDomains.value.add(t.tunnel_domain);
  try {
    const client = buildClient();
    // 🔀 零预备请求策略：直接删除隧道，会话由 AgentClient 内部按需补握手（见 loadTunnels）
    const res = await client.deleteArgoTunnel({ port: t.port, tunnel_domain: t.tunnel_domain });
    if (res.status !== 'ok' || res.deleted < 1) {
      throw new Error(res.message || '删除失败');
    }
    await loadTunnels(true);
  } catch (err: any) {
    error.value = err.message || '删除隧道失败';
  } finally {
    deletingDomains.value.delete(t.tunnel_domain);
  }
};

// 🔗 shz.al 发布页地址（shz_url 缺省时按 §32 命名规则推得，两字段绑定后恒成对出现）
const shzUrlOf = (t: ArgoTunnel): string => t.shz_url || `https://shz.al/~${t.shz_name}`;

// 🔗 行内绑定：展开/收起该条目的绑定表单（同一时刻至多一条展开）
const openBindForm = (t: ArgoTunnel) => {
  if (bindFormDomain.value === t.tunnel_domain) {
    bindFormDomain.value = null;
    return;
  }
  bindFormDomain.value = t.tunnel_domain;
  bindFormName.value = '';
  bindFormKey.value = '';
};
const cancelBindForm = () => {
  bindFormDomain.value = null;
  bindFormName.value = '';
  bindFormKey.value = '';
};

// 🔗 提交行内绑定：POST /api/argo/bind，显式名/密钥仅非空时附加（留空走 agent 缺省派生「节点名-端口」/「名称+123」）
const handleBind = async (t: ArgoTunnel) => {
  if (bindingDomains.value.has(t.tunnel_domain)) return;
  if (!bindRowFormValid.value) return;
  bindingDomains.value.add(t.tunnel_domain);
  try {
    const client = buildClient();
    // 🔀 零预备请求策略：直接绑定，会话由 AgentClient 内部按需补握手（见 loadTunnels）
    const req: { port: number; tunnel_domain: string; shz_name?: string; shz_key?: string } = { port: t.port, tunnel_domain: t.tunnel_domain };
    const name = bindFormName.value.trim();
    if (name) req.shz_name = name;
    if (bindFormKey.value) req.shz_key = bindFormKey.value;
    const res = await client.bindArgoShz(req);
    if (res.status !== 'ok' || !res.bound) {
      throw new Error(res.message || '绑定失败');
    }
    cancelBindForm();
    await loadTunnels(true);
  } catch (err: any) {
    error.value = err.message || '绑定 shz.al 上报失败';
  } finally {
    bindingDomains.value.delete(t.tunnel_domain);
  }
};

// ✂️ 行内解绑：DELETE /api/argo/bind，保留隧道本身，agent 后台删除远端记录（失败静默，7 天自然过期兜底）
const handleUnbind = async (t: ArgoTunnel) => {
  if (unbindDomains.value.has(t.tunnel_domain)) return;
  if (!(await confirmDialog({
    title: '解绑 shz.al 上报',
    message: `上报名: ${t.shz_name}
域名: ${t.tunnel_domain}

解绑保留隧道本身（域名继续可用），仅解除 shz.al 上报、移除持久化条目，并后台删除远端 shz.al 记录（删除失败静默，远端记录 7 天自然过期）。`,
  }))) return;
  unbindDomains.value.add(t.tunnel_domain);
  try {
    const client = buildClient();
    const res = await client.unbindArgoShz({ port: t.port, tunnel_domain: t.tunnel_domain });
    if (res.status !== 'ok') {
      throw new Error(res.message || '解绑失败');
    }
    await loadTunnels(true);
  } catch (err: any) {
    error.value = err.message || '解绑 shz.al 上报失败';
  } finally {
    unbindDomains.value.delete(t.tunnel_domain);
  }
};

const copyDomain = async (domain: string) => {
  try {
    await navigator.clipboard.writeText(domain);
    copiedDomain.value = domain;
    setTimeout(() => {
      if (copiedDomain.value === domain) copiedDomain.value = '';
    }, 1800);
  } catch {
    copiedDomain.value = '';
  }
};

const formatTime = (iso: string): string => {
  try {
    const d = new Date(iso);
    return d.toLocaleString();
  } catch {
    return iso;
  }
};

// 🛡️ 状态透明（0.6.4 additive）：Agent 端判定三态，Panel 只展示不探测；旧版 Agent 无 status 字段按 alive 处理（不显示徽）
const statusOf = (t: ArgoTunnel): 'alive' | 'reconnecting' | 'failed' => t.status ?? 'alive';
const statusBadge = (t: ArgoTunnel): { text: string; cls: string; title: string } => {
  const s = statusOf(t);
  if (s === 'failed') {
    const err = t.last_error ? `最近失败：${t.last_error}` : '最近失败：未知';
    const at = t.last_error_at ? `（${formatTime(t.last_error_at)}）` : '';
    return { text: '❌ 已失效', cls: 'failed', title: `${err}${at}；Agent 仍在低频巡检，恢复后自动转回存活` };
  }
  if (s === 'reconnecting') {
    return {
      text: `⏳ 重连中（连续失败 ${t.consecutive_failures ?? 0} 次）`,
      cls: 'reconnecting',
      title: t.last_error ? `最近失败：${t.last_error}` : '隧道中断，Agent 正在自动重连',
    };
  }
  return { text: '✅ 存活', cls: 'alive', title: '隧道存活' };
};

// ============ 🛰️ Hub 中继 tab（/api/hub，agent 0.6.6+） ============
// ⚠️ props.node 是 App.vue openPanel 落下的快照引用（updateNode 整对象替换后即失联），
//    「当前地址」判定与 domain 读写一律走 useNodes 的实时名单，避免切换后按钮状态失真
const { updateNode, updateNodeRuntime, nodes: liveNodes } = useNodes();
const liveNodeDomain = computed(() => {
  const live = liveNodes.value.find(n => n.id === props.node.id);
  // 间接域名（shz.al/~name）是名称解析入口、不透传子路径——反代 URL/注册等一切子路径访问
  // 必须用解析后的隧道地址（resolvedUrl 优先，与 agent-client 的 effectiveNodeDomain 同口径）
  return live?.resolvedUrl?.trim()
    || live?.domain?.trim()
    || props.node.resolvedUrl?.trim()
    || props.node.domain?.trim()
    || '';
});

// 🔄 shz.al 间接域名现场解析：探活轮询会兜底解析；此处补「打开 📡 tab 即时解析」，
//    避免首批反代 URL 展示成 shz.al 形式的死链。解析中/失败时列表行显示占位而非死链。
const resolvingDomain = ref(false);
const domainResolveFailed = ref(false);
const domainIndirect = computed(() => {
  const live = liveNodes.value.find(n => n.id === props.node.id);
  return isShzDomain((live?.domain || props.node.domain || '').trim());
});
const proxyUrlReady = computed(() => {
  if (!proxyBase.value || resolvingDomain.value || domainResolveFailed.value) return false;
  if (domainIndirect.value) {
    const live = liveNodes.value.find(n => n.id === props.node.id);
    return !!(live?.resolvedUrl?.trim() || props.node.resolvedUrl?.trim());
  }
  return true;
});
const ensureResolvedDomain = async () => {
  const live = liveNodes.value.find(n => n.id === props.node.id);
  const domain = live?.domain?.trim() || props.node.domain?.trim() || '';
  if (!isShzDomain(domain) || resolvingDomain.value) return;
  if (live?.resolvedUrl?.trim() || props.node.resolvedUrl?.trim()) { domainResolveFailed.value = false; return; }
  resolvingDomain.value = true;
  domainResolveFailed.value = false;
  try {
    const resolved = await resolveShzTarget(domain);
    if (resolved) {
      updateNodeRuntime(props.node.id, { resolvedUrl: resolved });
    } else {
      domainResolveFailed.value = true;
    }
  } catch {
    domainResolveFailed.value = true;
  } finally {
    resolvingDomain.value = false;
  }
};
const handleProxyRefresh = () => {
  loadWhitelist();
  ensureResolvedDomain();
};

const hubLoading = ref(false);
const hubError = ref<string | null>(null);
const hubUnsupported = ref(false);        // 404 = agent 无 /api/hub 路由（版本不足或非 py/js/java 端）
const hubEnabled = ref(false);            // false = 无任何注册的旧形态（仅 message）
const hubMessage = ref<string>('');
const hubTunnel = ref<HubRegistrationSnapshot | null>(null);   // KMODE=3 静态实例快照
const hubRegistrations = ref<HubRegistrationSnapshot[]>([]);

// 注册表单（POST /api/hub）
const hubFormHub = ref('');
const hubFormKname = ref('');
const hubFormPorts = ref('');             // 选填，逗号分隔端口
const hubRegistering = ref(false);
const hubRegisterError = ref<string | null>(null);
const hubRegisterSuccess = ref<{ registration: HubRegistrationSnapshot; persisted: boolean; viaEdit?: boolean } | null>(null);

// ✏️ 注册项端口编辑（仅 dynamic 注册；HUB 组白名单的运行时编辑入口）：编辑态复用左侧注册表单——
// hub/KNAME 预填并禁用（注册身份不变），端口可改；保存 = 注销 + 重注册（POST 同名会 409，必须先 DELETE），
// 新端口即时并入 HUB 组白名单（agent 0.6.7 续批六），旧端口不自动收回（注销不收回契约）
const editingReg = ref<HubRegistrationSnapshot | null>(null);
const savingRegEdit = ref(false);
const deletingKnames = ref<Set<string>>(new Set());
const applyingKnames = ref<Set<string>>(new Set());

// KNAME 规则（agent 端 hub_kname_error 同口径，前置拦截避免 422 往返）：
// ^[a-z0-9][a-z0-9-]{1,62}$ + 保留名拒绝（api/agents/health/tunnel/static/sub/favicon.ico）
const HUB_KNAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const HUB_KNAME_RESERVED = new Set(['api', 'agents', 'health', 'tunnel', 'static', 'sub', 'favicon.ico']);
// 注册名默认值：取节点名称做 hub 口径清洗（小写化、非法字符→连字符、收敛首尾与重复、截断 63）；
// 清洗后合法才可用（纯中文名等清洗为空 / 命中保留名 → 返回空，表单留空由用户自填）
const defaultHubKname = (): string => {
  const raw = props.node.name?.trim() || '';
  if (!raw) return '';
  let s = raw.toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '');
  if (s.length > 63) s = s.slice(0, 63).replace(/-+$/, '');
  if (!HUB_KNAME_RE.test(s) || HUB_KNAME_RESERVED.has(s)) return '';
  return s;
};
// 仅在输入框为空时预填默认值——用户手改过的值永不覆盖（表单始终可编辑）
const prefillHubKname = () => {
  if (!hubFormKname.value.trim()) hubFormKname.value = defaultHubKname();
};
const hubFormHubValid = computed(() => /^https?:\/\/.+/i.test(hubFormHub.value.trim()));
const hubFormHubError = computed(() => (!hubFormHub.value.trim() || hubFormHubValid.value) ? '' : 'hub 地址必须以 http:// 或 https:// 开头');
const hubFormKnameError = computed(() => {
  const k = hubFormKname.value.trim();
  if (!k) return '';
  if (!HUB_KNAME_RE.test(k)) return '注册名限 2~63 字符小写字母/数字/连字符，且以字母或数字开头';
  if (HUB_KNAME_RESERVED.has(k)) return '该注册名是 hub 保留名，不可使用';
  return '';
});
const hubFormPortsError = computed(() => {
  const raw = hubFormPorts.value.trim();
  if (!raw) return '';
  const parts = raw.split(/[,，\s]+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.some(p => !/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535)) return '端口必须是 1~65535 的整数，逗号分隔';
  return '';
});
const hubFormValid = computed(() =>
  hubFormHubValid.value
  && HUB_KNAME_RE.test(hubFormKname.value.trim())
  && !HUB_KNAME_RESERVED.has(hubFormKname.value.trim())
  && !hubFormPortsError.value
);

// 展示列表：registrations 为全量快照（startup + dynamic 共存，kname 唯一键）；
// 防御性兜底：响应缺 registrations 但带 tunnel 时并入静态实例（按 kname 去重）
const hubDisplayList = computed<HubRegistrationSnapshot[]>(() => {
  const list = [...hubRegistrations.value];
  const seen = new Set(list.map(r => r.kname));
  if (hubTunnel.value && !seen.has(hubTunnel.value.kname)) list.unshift(hubTunnel.value);
  return list;
});
const hubRelayUrl = (r: HubRegistrationSnapshot): string => {
  const url = String(r?.url || '').trim();
  return url && !isShzHubAlias(url) ? url : '';
};
const isHubDomainApplied = (r: HubRegistrationSnapshot): boolean => {
  const url = hubRelayUrl(r);
  return !!url && liveNodeDomain.value === url;
};
const hubStatusLabel = (r: HubRegistrationSnapshot): { text: string; cls: string; title: string } => {
  if (r.tunnel_status === 'failed') {
    const err = r.last_error ? `最近失败：${r.last_error}` : '最近失败：未知';
    const at = r.last_error_at ? `（${formatTime(r.last_error_at)}）` : '';
    return { text: '❌ 已失效', cls: 'failed', title: `${err}${at}；agent 仍在退避重连，恢复后自动转回存活` };
  }
  if (r.tunnel_status === 'reconnecting') {
    return {
      text: `⏳ 重连中（连续失败 ${r.consecutive_failures ?? 0} 次）`,
      cls: 'reconnecting',
      title: r.last_error ? `最近失败：${r.last_error}` : '与 hub 的中继连接中断，agent 正在指数退避重连（2s→60s）',
    };
  }
  return { text: '✅ 已连接', cls: 'alive', title: '中继连接正常' };
};
const sourceLabel = (r: HubRegistrationSnapshot): { text: string; title: string } =>
  r.source === 'startup'
    ? { text: '静态', title: 'KMODE=3 启动配置注册：端口由部署配置决定（改 KHUB/KHUB_PORTS 环境变量需重新部署），面板不提供编辑' }
    : { text: '动态', title: '运行时经 POST /api/hub 动态注册（可用「✏️ 编辑端口」修改端口列表）' };

const resetHubState = () => {
  hubError.value = null;
  hubUnsupported.value = false;
  hubEnabled.value = false;
  hubMessage.value = '';
  hubTunnel.value = null;
  hubRegistrations.value = [];
  hubRegisterError.value = null;
  hubRegisterSuccess.value = null;
  // ✏️ 退出端口编辑态：清掉载入注册项的表单预填值，避免残留到下一次打开
  if (editingReg.value) {
    hubFormHub.value = '';
    hubFormPorts.value = '';
  }
  editingReg.value = null;
  savingRegEdit.value = false;
  prefillHubKname();
};

let hubLoadSeq = 0;

const loadHubStatus = async (silent = false) => {
  const seq = ++hubLoadSeq;
  if (!silent) hubLoading.value = true;
  hubError.value = null;
  hubUnsupported.value = false;
  try {
    const client = buildClient();
    // 🔀 零预备请求策略：直接查注册状态，会话由 AgentClient 内部按需补握手
    const res = await client.getHubStatus();
    if (seq !== hubLoadSeq) return;
    hubEnabled.value = !!res.enabled;
    hubMessage.value = res.message || '';
    hubTunnel.value = res.tunnel ?? null;
    hubRegistrations.value = Array.isArray(res.registrations) ? res.registrations : [];
  } catch (err: any) {
    if (seq !== hubLoadSeq) return;
    if (err instanceof AgentAPIError && err.statusCode === 404) {
      // 版本不足 / 非 py/js/java 端：入口按钮已按版本拦了 0.6.6 判定，404 属发版前缀差兜底
      hubUnsupported.value = true;
    } else {
      hubError.value = err.message || '查询 hub 注册状态失败';
    }
  } finally {
    if (seq === hubLoadSeq) hubLoading.value = false;
  }
};

const switchTab = (tab: 'argo' | 'hub' | 'proxy') => {
  if (activeTab.value === tab) return;
  activeTab.value = tab;
  if (tab === 'hub') {
    prefillHubKname();
    loadHubStatus();
  } else if (tab === 'proxy') {
    // 本地组白名单快照：生效端口即快捷入口，编辑器三视图同源；间接域名先现场解析
    if (canProxyRoute.value) loadWhitelist();
    ensureResolvedDomain();
  }
};

const handleHubRegister = async () => {
  if (hubRegistering.value || !hubFormValid.value) return;
  hubRegisterError.value = null;
  hubRegisterSuccess.value = null;
  hubRegistering.value = true;
  try {
    const client = buildClient();
    const ports = hubFormPorts.value.trim()
      ? hubFormPorts.value.trim().split(/[,，\s]+/).filter(Boolean).map(Number)
      : undefined;
    // POST /api/hub agent 侧同步等 ack 最长 15s，client 超时 25s 留足余量
    const res = await client.registerHub({
      hub: hubFormHub.value.trim(),
      kname: hubFormKname.value.trim(),
      ports,
    });
    hubRegisterSuccess.value = { registration: res.registration, persisted: !!res.persisted };
    hubFormHub.value = '';
    hubFormKname.value = '';
    hubFormPorts.value = '';
    await loadHubStatus(true);
    // 📡 注册 ports 并入 HUB 组白名单（agent 0.6.7 续批六分组口径）——本地组不受影响，无需刷新白名单快照
    prefillHubKname(); // 清空后重新预填默认注册名，便于连续注册（用户手改语义不变：仅空时填）
  } catch (err: any) {
    // 422/409/500 语义映射（agent 契约：422/409 不保留注册项，500 unreachable 保留并退避重连）
    if (err instanceof AgentAPIError) {
      const code = (err.data && typeof err.data === 'object' ? (err.data as any).code : '') || '';
      if (err.statusCode === 409) {
        // 🔁 会话自愈重放兜底：首个请求可能已实际注册成功（响应解密失败触发自愈重放，重放撞本地
        //    注册名冲突报 409）。实查注册表：同 kname + 同 hub 的注册项已存在 → 视作成功，不误报。
        await loadHubStatus(true);
        const mine = hubRegistrations.value.find(
          x => x.kname === hubFormKname.value.trim() && normalizeHubIdentity(x.hub) === normalizeHubIdentity(hubFormHub.value.trim())
        );
        if (mine) {
          hubRegisterSuccess.value = { registration: mine, persisted: true };
          hubFormHub.value = '';
          hubFormKname.value = '';
          hubFormPorts.value = '';
          prefillHubKname();
        } else {
          hubRegisterError.value = code === 'full'
            ? 'hub 注册名额已满（HUB_MAX_AGENTS），联系 hub 管理员扩容'
            : `注册名已被占用（name_taken）：${hubFormKname.value.trim()} 已在 hub 上注册`;
        }
      } else if (err.statusCode === 422) {
        hubRegisterError.value = code === 'invalid_hub'
          ? 'hub 地址不合法：必须以 http:// 或 https:// 开头'
          : '注册名不合法：限 2~63 位小写字母/数字/连字符，且不得为 hub 保留名';
      } else if (err.statusCode === 500 && code === 'unreachable') {
        hubRegisterError.value = 'hub 当前不可达：注册项已保留，agent 将持续退避重连（2s→60s），可稍后刷新状态查看';
      } else {
        hubRegisterError.value = err.message || `注册失败（HTTP ${err.statusCode}）`;
      }
    } else {
      hubRegisterError.value = err.message || '注册失败';
    }
  } finally {
    hubRegistering.value = false;
  }
};

const handleHubUnregister = async (r: HubRegistrationSnapshot) => {
  if (deletingKnames.value.has(r.kname)) return;
  const staticHint = r.source === 'startup'
    ? '\n\n⚠️ 该注册来自 KMODE=3 启动配置：注销后本次运行生效，agent 重启（未改环境变量）会自动重新注册。'
    : '';
  if (!(await confirmDialog({
    title: '注销 hub 注册',
    message: `注册名: ${r.kname}
hub: ${r.hub}

注销后中继地址 ${r.url} 立即失效。${staticHint}`,
    danger: true,
  }))) return;
  deletingKnames.value.add(r.kname);
  try {
    const client = buildClient();
    const res = await client.unregisterHub(r.kname);
    if (res.status !== 'ok') throw new Error(res.message || '注销失败');
    await loadHubStatus(true);
  } catch (err: any) {
    // 🔁 会话自愈重放兜底：首个 DELETE 可能已实际注销（重放得 404 未注册）。实查注册表，
    //    该 kname 确已不存在 → 视作成功，不误报（loadHubStatus 已刷新列表并清空错误态）。
    if (err instanceof AgentAPIError && err.statusCode === 404) {
      await loadHubStatus(true);
      if (!hubRegistrations.value.some(x => x.kname === r.kname) && !(hubTunnel.value?.kname === r.kname)) return;
    }
    hubError.value = err.message || '注销注册失败';
  } finally {
    deletingKnames.value.delete(r.kname);
  }
};

// ✏️ 注册项端口编辑三步（仅 dynamic 注册显示入口）：载入左侧表单 → 用户改端口 → 注销 + 重注册。
// HUB 组白名单的运行时编辑入口：新端口即时并入 HUB 组（agent 0.6.7 续批六），旧端口不自动收回（注销不收回契约）
const startRegEdit = (r: HubRegistrationSnapshot) => {
  editingReg.value = r;
  hubFormHub.value = r.hub;
  hubFormKname.value = r.kname;
  hubFormPorts.value = (r.ports || []).join(',');
  hubRegisterError.value = null;
  hubRegisterSuccess.value = null;
};
const cancelRegEdit = () => {
  editingReg.value = null;
  hubFormHub.value = '';
  hubFormKname.value = '';
  hubFormPorts.value = '';
  hubRegisterError.value = null;
  hubRegisterSuccess.value = null;
  prefillHubKname();
};
const saveRegEdit = async () => {
  const r = editingReg.value;
  if (!r || savingRegEdit.value || !!hubFormPortsError.value) return;
  const ports = hubFormPorts.value.trim()
    ? hubFormPorts.value.trim().split(/[,，\s]+/).filter(Boolean).map(Number)
    : undefined;
  const removed = (r.ports || []).filter(p => !ports?.includes(p));
  if (!(await confirmDialog({
    title: '保存端口修改（重注册）',
    message: `注册名: ${r.kname}\n新端口列表: ${ports?.length ? ports.join(', ') : '（空 = 禁用端口反代）'}\n\n保存将先注销再以新端口重新注册，中继会短暂中断；新端口即时并入 HUB 组白名单（KSTORE 启用时持久化）。${removed.length ? `\n\n⚠️ 原端口 ${removed.join(', ')} 不会被自动收回（注销不收回契约），如需彻底收紧请回落后再操作。` : ''}`,
    danger: removed.length > 0,
  }))) return;
  savingRegEdit.value = true;
  hubRegisterError.value = null;
  hubRegisterSuccess.value = null;
  try {
    const client = buildClient();
    try {
      await client.unregisterHub(r.kname);
    } catch (err: any) {
      // 404 = 注册项已不存在（如自愈重放已注销）→ 视作可继续重注册；其它错误中止
      if (!(err instanceof AgentAPIError && err.statusCode === 404)) throw err;
    }
    const res = await client.registerHub({ hub: r.hub, kname: r.kname, ports });
    // 退出编辑态（不能走 cancelRegEdit——会清掉刚设置的成功提示）
    editingReg.value = null;
    hubFormHub.value = '';
    hubFormKname.value = '';
    hubFormPorts.value = '';
    prefillHubKname();
    hubRegisterSuccess.value = { registration: res.registration, persisted: !!res.persisted, viaEdit: true };
    await loadHubStatus(true);
  } catch (err: any) {
    if (err instanceof AgentAPIError && err.statusCode === 409) {
      hubRegisterError.value = '注册名被占用（name_taken）：hub 侧尚未释放刚注销的名称，稍后重试保存';
    } else if (err instanceof AgentAPIError && err.statusCode === 500) {
      hubRegisterError.value = 'hub 当前不可达：注册项已保留，agent 将持续退避重连（2s→60s），可稍后刷新状态查看';
    } else {
      hubRegisterError.value = err.message || '保存端口修改失败';
    }
  } finally {
    savingRegEdit.value = false;
  }
};

// 应用中继地址为节点域名：后续面板全部请求走 hub 公网线路（签名路径自动剥 kname 前缀，无需额外配置）
const applyHubDomain = async (r: HubRegistrationSnapshot) => {
  if (applyingKnames.value.has(r.kname)) return;
  const relayUrl = hubRelayUrl(r);
  if (!relayUrl) {
    hubError.value = 'Hub 别名尚未解析出真实中继地址，请稍后刷新状态';
    return;
  }
  const current = liveNodeDomain.value;
  if (current === relayUrl) return;
  if (!(await confirmDialog({
    title: '应用为中继地址',
    message: `将节点「${props.node.name}」的连接地址改为 hub 中继地址：

${current || '（未配置）'} ➜ ${relayUrl}

后续面板对该节点的全部请求（含终端/文件/任务）都将经 hub 公网线路中继。`,
  }))) return;
  applyingKnames.value.add(r.kname);
  try {
    updateNode(props.node.id, { domain: relayUrl, resolvedUrl: undefined });
  } finally {
    applyingKnames.value.delete(r.kname);
  }
};

// ============ 📡 本地组端口白名单（/api/proxy/config scope=local，agent 0.6.7 续批六分组口径） ============
// 本地组生效 = env KPROXY_PORTS（部署者意愿，只读）∪ 本地运行时可变列表（编辑 + 「放行并重试」并入）。
// 本地组只管本地反代路由 /api/proxy(/ws)；HUB 组（env KHUB_PORTS ∪ 运行时，注册端口并入）只管
// hub 端口反代 /{KNAME}/{PORT}/*，编辑入口在 Hub 中继 tab 注册项「✏️ 编辑端口」。两组白名单外一律
// 403 port_not_allowed 且不发起连接；组运行时收紧走此处保存/回落 env（?scope=local，HUB 组不受影响）。
const wlLoading = ref(false);
const wlError = ref<string | null>(null);
const wlUnsupported = ref(false);         // 404 = agent 无 /api/proxy/config 路由；响应缺 local 组 = 旧单组口径 agent
const wlEnvPorts = ref<number[]>([]);     // 本地组部署 env KPROXY_PORTS（只读展示）
const wlRuntimePorts = ref<number[]>([]); // 本地组运行时可变列表（编辑 + 放行并入）
const wlEffectivePorts = ref<number[]>([]); // 本地组生效聚合 = env ∪ runtime
const wlKstoreEnabled = ref(true);
const wlDraft = ref('');                  // 本地组可变列表编辑草稿（逗号分隔）
const wlDraftDirty = ref(false);          // 用户手改过草稿：后台静默刷新不覆盖编辑中内容
const wlSaving = ref(false);
const wlClearing = ref(false);
const wlSuccess = ref<string | null>(null);
const wlActionError = ref<string | null>(null);

const wlDraftError = computed(() => {
  const raw = wlDraft.value.trim();
  if (!raw) return '';
  const parts = raw.split(/[,，\s]+/).filter(Boolean);
  if (!parts.length) return '';
  if (parts.some(p => !/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535)) return '端口必须是 1~65535 的整数，逗号分隔';
  return '';
});
// 草稿 → 端口数组（去重升序）；非法返回 null（调用方兜底，正常路径已被 wlDraftError 前置拦截）
const parseWlDraft = (): number[] | null => {
  const raw = wlDraft.value.trim();
  if (!raw) return [];
  const parts = raw.split(/[,，\s]+/).filter(Boolean);
  if (!parts.length) return [];
  if (parts.some(p => !/^\d+$/.test(p) || Number(p) < 1 || Number(p) > 65535)) return null;
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
};

let wlLoadSeq = 0;

const loadWhitelist = async (silent = false) => {
  const seq = ++wlLoadSeq;
  if (!silent) wlLoading.value = true;
  wlError.value = null;
  wlUnsupported.value = false;
  try {
    const client = buildClient();
    const res = await client.getProxyWhitelist();
    if (seq !== wlLoadSeq) return;
    // 分组口径（0.6.7 续批六）：本地组视图承载本 tab 全部展示与编辑
    const local = res.local;
    if (!local || !Array.isArray(local.effective_ports)) {
      // 旧单组口径 agent（续批六前构建）：GET 仍是平铺形状，无法承载分组编辑
      wlUnsupported.value = true;
      return;
    }
    wlEnvPorts.value = Array.isArray(local.env_ports) ? local.env_ports : [];
    wlRuntimePorts.value = Array.isArray(local.runtime_ports) ? local.runtime_ports : [];
    wlEffectivePorts.value = Array.isArray(local.effective_ports) ? local.effective_ports : [];
    wlKstoreEnabled.value = !!res.kstore_enabled;
    // 草稿未被人手改时跟随运行时列表（放行并入的端口自动出现在草稿）；编辑中不覆盖
    if (!wlDraftDirty.value) wlDraft.value = wlRuntimePorts.value.join(',');
    // 注意：不清 wlSuccess——保存/回落后的静默刷新若清掉提示，用户看不到操作结果
  } catch (err: any) {
    if (seq !== wlLoadSeq) return;
    if (err instanceof AgentAPIError && err.statusCode === 404) {
      // 版本不足兜底：入口已按 0.6.7 拦截，404 属发版前缀差（如版本串滞后）
      wlUnsupported.value = true;
    } else {
      wlError.value = err.message || '查询端口白名单失败';
    }
  } finally {
    if (seq === wlLoadSeq) wlLoading.value = false;
  }
};

const handleWlSave = async () => {
  if (wlSaving.value || wlDraftError.value) return;
  const ports = parseWlDraft();
  if (ports === null) return;
  // 收紧确认：保存整体覆盖本地组运行时可变部分，被移除端口若不同时来自部署 env 将被拒（403）
  const removed = wlRuntimePorts.value.filter(p => !ports.includes(p));
  if (removed.length && !(await confirmDialog({
    title: '收紧本地组白名单',
    message: `保存将整体覆盖本地组运行时白名单，以下当前运行时端口将被移除：\n\n${removed.join(', ')}\n\n若端口同时来自部署 env（KPROXY_PORTS）则仍然生效；否则本地反代访问会被拒绝（403）。HUB 组不受影响。`,
    danger: true,
  }))) return;
  wlSaving.value = true;
  wlActionError.value = null;
  wlSuccess.value = null;
  try {
    const client = buildClient();
    const res = await client.setProxyWhitelist(ports, 'local');
    wlSuccess.value = `✅ 本地组白名单已保存并即时生效${res.persisted ? '（KSTORE 已持久化，重启恢复）' : '（⚠️ 仅内存：KSTORE 未启用，重启丢失）'}`;
    wlDraftDirty.value = false;
    await loadWhitelist(true);
  } catch (err: any) {
    wlActionError.value = err instanceof AgentAPIError && err.statusCode === 422
      ? '保存被拒：ports 必须为端口数组（422 invalid_ports）'
      : (err.message || '保存白名单失败');
  } finally {
    wlSaving.value = false;
  }
};

const handleWlClear = async () => {
  if (wlClearing.value || !wlRuntimePorts.value.length) return;
  if (!(await confirmDialog({
    title: '回落部署白名单',
    message: `清空本地组运行时白名单（含「➕ 放行并重试」并入的端口），落盘同步清空。\n\n生效白名单将回落为部署 env KPROXY_PORTS：${wlEnvPorts.value.length ? wlEnvPorts.value.join(', ') : '（未配置——本地反代将被禁用）'}\n\nHUB 组白名单不受影响（hub 端口反代照常）。`,
    danger: true,
  }))) return;
  wlClearing.value = true;
  wlActionError.value = null;
  wlSuccess.value = null;
  try {
    const client = buildClient();
    const res = await client.clearProxyWhitelist('local');
    wlSuccess.value = `✅ 已清空本地组运行时白名单，回落部署 env${res.persisted ? '' : '（⚠️ 仅内存：KSTORE 未启用，重启丢失）'}`;
    wlDraftDirty.value = false;
    await loadWhitelist(true);
  } catch (err: any) {
    wlActionError.value = err.message || '回落部署白名单失败';
  } finally {
    wlClearing.value = false;
  }
};

const resetWhitelistState = () => {
  wlError.value = null;
  wlUnsupported.value = false;
  wlEnvPorts.value = [];
  wlRuntimePorts.value = [];
  wlEffectivePorts.value = [];
  wlKstoreEnabled.value = true;
  wlDraft.value = '';
  wlDraftDirty.value = false;
  wlSaving.value = false;
  wlClearing.value = false;
  wlSuccess.value = null;
  wlActionError.value = null;
};

// ============ 📡 本地反代 tab（/api/proxy/{port}/*，agent 0.6.7+ 分组白名单） ============
// 反代端口挂在 agent 自身路由后：{节点域名}/api/proxy/{端口}/{rest} 浏览器直接访问（白名单唯一
// 门禁匿名放行），WS 用 /api/proxyws/{端口}/{rest}（py/js 同路径也可升级）。放行端口直接以 URL
// 列表展示（与内网映射/Hub 中继的列表形态一致），行内操作=测试连通 + 复制链接。
const proxyTesting = ref<Set<number>>(new Set());
const proxyTestResult = ref<Record<number, { text: string; cls: string }>>({});
const copiedProxyKey = ref('');

// 节点 domain 常为裸 host:port（AgentClient 默认补 http://），直接作为 href/fetch 地址会被浏览器
// 解析成面板自身源下的相对路径（如 http://面板IP:端口/节点IP:端口/api/proxy/...）；此处补齐协议，
// 已带 http:// / https:// 前缀的节点保留原协议（HTTPS 节点仍走 https://）。
const proxyBase = computed(() => {
  const raw = liveNodeDomain.value.replace(/\/+$/, '');
  if (!raw) return '';
  return /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
});

// 反代 URL 构造：{节点协议://节点域名}/api/proxy[{ws 前缀 proxyws}]/{端口}{rest}——直连域名与 hub 中继域名同构
const buildProxyUrl = (port: number, path = '/', ws = false): string => {
  const rest = path && !path.startsWith('/') ? `/${path}` : (path || '/');
  return `${proxyBase.value}/${ws ? 'api/proxyws' : 'api/proxy'}/${port}${rest === '/' ? '/' : rest}`;
};

// 连通测试：白名单匿名门禁 + agent 全局 CORS *，浏览器 fetch 直读状态码——
// 403=未放行（不发起回环连接）/ 502=已放行但本机无服务 / 其余=代理已转发（含上游自身 4xx/5xx）
const testProxyUrl = async (port: number, path = '/'): Promise<number | null> => {
  try {
    const res = await fetch(buildProxyUrl(port, path), { signal: AbortSignal.timeout(8000) });
    return res.status;
  } catch {
    return null;
  }
};
const classifyProxyStatus = (status: number | null): { text: string; cls: string } => {
  if (status === null) return { text: '❌ 节点不可达或测试超时（8s）', cls: 'failed' };
  if (status === 403) return { text: '⛔ 白名单未放行（403 port_not_allowed）', cls: 'blocked' };
  if (status === 502) return { text: '⚠️ 已放行，但本机该端口当前无服务在监听（502 loopback_unreachable）', cls: 'warn' };
  return { text: `✅ 代理已转发，上游返回 HTTP ${status}`, cls: 'ok' };
};

const handleProxyTest = async (port: number) => {
  if (proxyTesting.value.has(port) || !proxyBase.value) return;
  proxyTesting.value.add(port);
  try {
    proxyTestResult.value = { ...proxyTestResult.value, [port]: classifyProxyStatus(await testProxyUrl(port)) };
  } finally {
    proxyTesting.value.delete(port);
  }
};

const copyProxyLink = async (port: number, path = '/') => {
  const key = `${port}:${path}`;
  const url = buildProxyUrl(port, path);
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    // 剪贴板 API 受限（HTTP 页面/内嵌浏览器）时降级 execCommand 兜底（NodeForm 分享链接复制的同款口径）
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* 双重受限则仅放弃 */ }
    ta.remove();
  }
  copiedProxyKey.value = key;
  setTimeout(() => {
    if (copiedProxyKey.value === key) copiedProxyKey.value = '';
  }, 1800);
};

const resetProxyState = () => {
  proxyTesting.value = new Set();
  proxyTestResult.value = {};
  copiedProxyKey.value = '';
};

watch(() => props.visible, (v) => {
  if (v) {
    tunnels.value = [];
    error.value = null;
    createError.value = null;
    createSuccess.value = null;
    bindFormDomain.value = null;
    bindFormName.value = '';
    bindFormKey.value = '';
    resetHubState();
    resetWhitelistState();
    resetProxyState();
    // 多能力都有时默认内网映射（保持既有行为），依次回落 Hub tab / 本地反代 tab
    activeTab.value = canArgo.value ? 'argo' : (canHub.value ? 'hub' : (canProxyRoute.value ? 'proxy' : 'argo'));
    if (activeTab.value === 'hub') {
      loadHubStatus();
    } else if (activeTab.value === 'proxy') {
      if (canProxyRoute.value) loadWhitelist();
      ensureResolvedDomain();
    } else loadTunnels();
  }
}, { immediate: true });
</script>

<template>
  <Transition name="modal">
    <div v-if="visible" class="argo-overlay" @click.self="emit('close')">
      <div class="argo-modal">
        <div class="argo-header">
          <h3 data-ai-id="ai-argo-title">🌐 内网映射 / Hub 中继 / 本地反代</h3>
          <button class="btn icon" data-ai-id="ai-argo-close" title="关闭" @click="emit('close')">×</button>
        </div>

        <!-- 三 tab：⚡ 内网映射（argo） / 🛰️ Hub 中继（/api/hub，agent 0.6.6+ py/js/java） / 📡 本地反代（/api/proxy，agent 0.6.7+）；tab 说明改悬停 title -->
        <div v-if="canArgo || canHub || canProxyRoute" class="argo-tabs" role="tablist">
          <button v-if="canArgo" class="argo-tab" :class="{ active: activeTab === 'argo' }" role="tab" data-ai-id="ai-argo-tab"
            title="基于 Cloudflare 快速隧道（/api/argo）：将节点内网端口暴露为临时公网域名，随进程退出自动失效；可绑定 shz.al 上报获得固定访问名（0.6.8+）"
            @click="switchTab('argo')">⚡ 内网映射</button>
          <button v-if="canHub" class="argo-tab" :class="{ active: activeTab === 'hub' }" role="tab" data-ai-id="ai-hub-tab"
            title="基于自建 kisama-hub 公网中继（/api/hub，agent 0.6.6+）：agent 出站 WebSocket 长连接注册，经 hub 公网线路访问节点；KSTORE 启用时注册落盘、agent 重启自动恢复"
            @click="switchTab('hub')">🛰️ Hub 中继</button>
          <button v-if="canProxyRoute" class="argo-tab" :class="{ active: activeTab === 'proxy' }" role="tab" data-ai-id="ai-proxy-tab"
            title="基于 agent 本地反代路由（/api/proxy/{端口}/*，agent 0.6.7+）：反代端口挂在 agent 路由后，浏览器直接访问"
            @click="switchTab('proxy')">📡 本地反代</button>
        </div>

        <div v-if="activeTab === 'argo'" class="argo-grid">
          <!-- 创建隧道表单 -->
          <div class="create-panel">
            <div class="create-title">
              <span>➕ 添加隧道</span>
              <button class="btn secondary btn-sm" @click="loadTunnels()" :disabled="loading">
                🔄 刷新列表
              </button>
            </div>
            <div class="create-form">
              <div class="form-field">
                <label for="argo-port" title="转发端口 1~65535；留空则使用 Agent 默认监听端口（默认 8000）">转发端口</label>
                <input
                  id="argo-port"
                  v-model="portInput"
                  type="number"
                  min="1"
                  max="65535"
                  placeholder="留空=Agent 默认端口"
                />
                <p v-if="!portValid.valid" class="field-error">{{ portValid.msg }}</p>
              </div>
              <div class="form-field">
                <label class="checkbox-label" title="允许同一端口重复创建（duplicate: true）；关闭时若端口已有隧道，创建会被拒绝（409）">
                  <input v-model="duplicate" type="checkbox" />
                  允许同端口重复创建
                </label>
              </div>
              <div v-if="canQuic" class="form-field">
                <label class="checkbox-label" title="边缘传输走 QUIC（UDP/7844，0.6.2+）；QUIC 连续建连失败时 Agent 自动回退 h2；目标机 UDP 出方向被拦截时不建议开启">
                  <input v-model="quic" type="checkbox" data-ai-id="ai-argo-quic" />
                  ⚡ 边缘传输走 QUIC
                </label>
              </div>
              <div v-if="canBind" class="form-field">
                <label class="checkbox-label" title="0.6.8+：创建后绑定 shz.al 上报，固定经 shz.al/~上报名 访问本隧道；上报名缺省派生「节点名-端口」、密钥缺省「上报名+123」；KSTORE 启用时落盘、重启自动重建重报">
                  <input v-model="bindShz" type="checkbox" data-ai-id="ai-argo-bind-shz" />
                  🔗 创建后绑定 shz.al 上报
                </label>
              </div>
              <div v-if="canBind && bindShz" class="form-field">
                <label for="argo-shz-name" title="≥3 字符，限字母数字及 +_-$=@,;/[]*；显式指定完整覆盖派生值，不再拼接端口">上报名（选填）</label>
                <input
                  id="argo-shz-name"
                  v-model="bindName"
                  type="text"
                  data-ai-id="ai-argo-bind-name"
                  placeholder="缺省：节点名-端口"
                />
                <p v-if="!bindNameValid.valid" class="field-error">{{ bindNameValid.msg }}</p>
              </div>
              <div v-if="canBind && bindShz" class="form-field">
                <label for="argo-shz-key" title="≥8 字符；显式指定覆盖派生值（上报名+123）；仅用于管理 shz.al 远端记录（覆盖/删除），不随任何响应下发">管理密钥（选填）</label>
                <input
                  id="argo-shz-key"
                  v-model="bindKey"
                  type="text"
                  data-ai-id="ai-argo-bind-key"
                  placeholder="缺省：上报名+123"
                />
                <p v-if="!bindKeyValid.valid" class="field-error">{{ bindKeyValid.msg }}</p>
              </div>
              <button class="btn primary btn-sm create-btn" @click="handleCreate" :disabled="creating || loading || !bindFormValid">
                {{ creating ? '⏳ 正在创建...' : '🚀 创建隧道' }}
              </button>
            </div>
            <p v-if="createError" class="create-error">❌ {{ createError }}</p>
            <div v-if="createSuccess" class="create-success">
              ✅ 隧道创建成功：<a :href="createSuccess.tunnel_domain" target="_blank" rel="noopener">{{ createSuccess.tunnel_domain }}</a>
              <span class="port-chip">端口 {{ createSuccess.port }}</span>
              <span v-if="createSuccess.transport" class="port-chip transport-chip" :class="createSuccess.transport">
                {{ createSuccess.transport === 'quic' ? '⚡ QUIC' : 'H2' }}
              </span>
              <a
                v-if="createSuccess.shz_name"
                class="port-chip shz-chip"
                :href="createSuccess.shz_url || `https://shz.al/~${createSuccess.shz_name}`"
                target="_blank"
                rel="noopener"
                title="已绑定 shz.al 上报（首次上报异步进行，发布页就绪前可能短暂 404）"
              >🪪 {{ createSuccess.shz_name }}</a>
              <button class="btn secondary btn-sm" @click="copyDomain(createSuccess.tunnel_domain)">
                {{ copiedDomain === createSuccess.tunnel_domain ? '✅ 已复制' : '📋 复制' }}
              </button>
            </div>
          </div>

          <!-- 隧道列表 -->
          <div class="tunnel-section">
            <div class="tunnel-title">
              <span>📡 当前隧道 ({{ tunnels.length }})</span>
            </div>

            <div v-if="loading" class="argo-status">
              <span class="spinner"></span> 正在查询隧道列表...
            </div>

            <div v-else-if="error" class="argo-error">
              <p>❌ {{ error }}</p>
              <button class="btn primary btn-sm" @click="loadTunnels()">🔄 重试</button>
            </div>

            <div v-else-if="tunnels.length === 0" class="empty-tunnels">
              📭 暂无存活中的隧道，填写上方端口即可创建
            </div>

            <div v-else class="tunnel-list">
              <div
                v-for="t in tunnels"
                :key="`${t.tunnel_domain}-${t.port}`"
                class="tunnel-item"
                :class="{ 'is-failed': statusOf(t) === 'failed', 'is-reconnecting': statusOf(t) === 'reconnecting' }"
              >
                <div class="tunnel-info">
                  <a :href="t.tunnel_domain" target="_blank" rel="noopener" class="tunnel-domain" :title="t.tunnel_domain">
                    🔗 {{ t.tunnel_domain }}
                  </a>
                  <div class="tunnel-meta">
                    <span v-if="t.status" class="status-badge" :class="statusBadge(t).cls" :title="statusBadge(t).title">
                      {{ statusBadge(t).text }}
                    </span>
                    <span class="port-chip">端口 {{ t.port }}</span>
                    <span v-if="t.transport" class="port-chip transport-chip" :class="t.transport">
                      {{ t.transport === 'quic' ? '⚡ QUIC' : 'H2' }}
                    </span>
                    <a
                      v-if="t.shz_name"
                      class="port-chip shz-chip"
                      :href="shzUrlOf(t)"
                      target="_blank"
                      rel="noopener"
                      :title="`已绑定 shz.al 上报：${shzUrlOf(t)}（首次上报异步进行；密钥不随查询下发）`"
                    >🪪 {{ t.shz_name }}</a>
                    <span class="time-chip">🕒 {{ formatTime(t.created_at) }}</span>
                    <span v-if="statusOf(t) !== 'alive' && t.last_error_at" class="time-chip" :title="t.last_error || ''">
                      ⚠️ {{ formatTime(t.last_error_at) }}
                    </span>
                  </div>
                </div>
                <div class="tunnel-actions">
                  <button
                    v-if="canBind && !t.shz_name"
                    class="btn secondary btn-sm"
                    data-ai-id="ai-argo-bind"
                    :disabled="bindingDomains.has(t.tunnel_domain)"
                    :title="bindFormDomain === t.tunnel_domain ? '收起绑定表单' : '绑定 shz.al 上报（上报名/管理密钥可选填自定义，留空按缺省派生）'"
                    @click="openBindForm(t)"
                  >
                    {{ bindingDomains.has(t.tunnel_domain) ? '⏳ 绑定中...' : (bindFormDomain === t.tunnel_domain ? '✖️ 收起' : '🔗 绑定') }}
                  </button>
                  <button
                    v-if="canBind && t.shz_name"
                    class="btn secondary btn-sm"
                    data-ai-id="ai-argo-unbind"
                    :disabled="unbindDomains.has(t.tunnel_domain)"
                    title="解绑 shz.al 上报（保留隧道，后台删除远端记录）"
                    @click="handleUnbind(t)"
                  >
                    {{ unbindDomains.has(t.tunnel_domain) ? '⏳ 解绑中...' : '✂️ 解绑' }}
                  </button>
                  <button class="btn secondary btn-sm" @click="copyDomain(t.tunnel_domain)">
                    {{ copiedDomain === t.tunnel_domain ? '✅ 已复制' : '📋 复制' }}
                  </button>
                  <button
                    class="btn secondary btn-sm delete-tunnel-btn"
                    :disabled="deletingDomains.has(t.tunnel_domain)"
                    title="删除隧道（域名立即失效）"
                    @click="handleDelete(t)"
                  >
                    {{ deletingDomains.has(t.tunnel_domain) ? '⏳' : '🗑️ 删除' }}
                  </button>
                </div>
                <!-- 🔗 行内绑定表单：上报名/管理密钥均选填，留空走 agent 缺省派生（节点名-端口 / 名称+123） -->
                <div v-if="bindFormDomain === t.tunnel_domain" class="bind-inline-form" data-ai-id="ai-argo-bind-form">
                  <div class="bind-form-fields">
                    <div class="form-field">
                      <label for="argo-row-shz-name" title="≥3 字符，限字母数字及 +_-$=@,;/[]*；留空按 agent 缺省派生「节点名-端口」">上报名（选填）</label>
                      <input
                        id="argo-row-shz-name"
                        v-model="bindFormName"
                        type="text"
                        data-ai-id="ai-argo-bind-row-name"
                        placeholder="缺省：节点名-端口"
                        @keyup.enter="handleBind(t)"
                      />
                      <p v-if="!bindRowNameValid.valid" class="field-error">{{ bindRowNameValid.msg }}</p>
                    </div>
                    <div class="form-field">
                      <label for="argo-row-shz-key" title="≥8 字符；留空按 agent 缺省派生「上报名+123」；仅用于管理 shz.al 远端记录，不随任何响应下发">管理密钥（选填）</label>
                      <input
                        id="argo-row-shz-key"
                        v-model="bindFormKey"
                        type="text"
                        data-ai-id="ai-argo-bind-row-key"
                        placeholder="缺省：上报名+123"
                        @keyup.enter="handleBind(t)"
                      />
                      <p v-if="!bindRowKeyValid.valid" class="field-error">{{ bindRowKeyValid.msg }}</p>
                    </div>
                  </div>
                  <div class="bind-form-actions">
                    <button
                      class="btn secondary btn-sm"
                      data-ai-id="ai-argo-bind-row-cancel"
                      :disabled="bindingDomains.has(t.tunnel_domain)"
                      @click="cancelBindForm()"
                    >取消</button>
                    <button
                      class="btn primary btn-sm"
                      data-ai-id="ai-argo-bind-row-confirm"
                      :disabled="bindingDomains.has(t.tunnel_domain) || !bindRowFormValid"
                      title="POST /api/argo/bind；显式值仅非空时附加，KMODE=1/2 自建隧道将被 agent 409 拒绝"
                      @click="handleBind(t)"
                    >
                      {{ bindingDomains.has(t.tunnel_domain) ? '⏳ 绑定中...' : '🔗 确认绑定' }}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 🛰️ Hub 中继 tab：左侧注册表单（含注册项端口编辑态）+ 右侧注册列表（布局复用内网映射的 create-panel/tunnel-section） -->
        <template v-else-if="activeTab === 'hub'">
        <div class="argo-grid">
          <!-- 注册表单 -->
          <div class="create-panel">
            <div class="create-title">
              <span>➕ 注册到 Hub</span>
              <button class="btn secondary btn-sm" data-ai-id="ai-hub-refresh" @click="loadHubStatus()" :disabled="hubLoading">
                🔄 刷新状态
              </button>
            </div>
            <div class="create-form">
              <div class="form-field">
                <label for="hub-url">hub 地址</label>
                <input
                  id="hub-url"
                  v-model="hubFormHub"
                  type="text"
                  data-ai-id="ai-hub-url-input"
                  placeholder="https://hub.example.com"
                  :disabled="!!editingReg"
                  @keyup.enter="editingReg ? saveRegEdit() : handleHubRegister()"
                />
                <p v-if="hubFormHubError" class="field-error">{{ hubFormHubError }}</p>
              </div>
              <div class="form-field">
                <label for="hub-kname" title="中继地址 = hub 地址 / 注册名；注册名在 hub 上全局唯一（重复注册被拒 409）；空值时默认预填节点名称的 hub 口径清洗值，手改值永不被覆盖">注册名（KNAME）</label>
                <input
                  id="hub-kname"
                  v-model="hubFormKname"
                  type="text"
                  data-ai-id="ai-hub-kname-input"
                  placeholder="2~63 位小写字母/数字/连字符"
                  :disabled="!!editingReg"
                  @keyup.enter="editingReg ? saveRegEdit() : handleHubRegister()"
                />
                <p v-if="hubFormKnameError" class="field-error">{{ hubFormKnameError }}</p>
              </div>
              <div class="form-field">
                <label
                  for="hub-ports"
                  title="多个端口逗号分隔，注册项成立后端口自动并入 HUB 组白名单并即时生效（KSTORE 启用时持久化），注销注册不收回已并入端口；HUB 组只管 hub 端口反代 /注册名/端口/*，本地反代路由用独立本地组（📡 本地反代 tab 管理）"
                >{{ editingReg ? '端口（保存后并入 HUB 组白名单）' : '端口反代白名单（选填）' }}</label>
                <input
                  id="hub-ports"
                  v-model="hubFormPorts"
                  type="text"
                  data-ai-id="ai-hub-ports-input"
                  placeholder="如 8000,9000（留空 = 禁用端口反代）"
                  @keyup.enter="editingReg ? saveRegEdit() : handleHubRegister()"
                />
                <p v-if="hubFormPortsError" class="field-error">{{ hubFormPortsError }}</p>
              </div>
              <button
                v-if="!editingReg"
                class="btn primary btn-sm create-btn"
                data-ai-id="ai-hub-register-btn"
                :disabled="hubRegistering || hubLoading || !hubFormValid"
                @click="handleHubRegister"
              >
                {{ hubRegistering ? '⏳ 正在注册（最长 15s）...' : '🛰️ 注册到 Hub' }}
              </button>
              <div v-else class="wl-actions">
                <button
                  class="btn primary btn-sm create-btn"
                  data-ai-id="ai-hub-reg-edit-save"
                  :disabled="savingRegEdit || !!hubFormPortsError"
                  @click="saveRegEdit"
                >
                  {{ savingRegEdit ? '⏳ 正在重注册（最长 15s）...' : '💾 保存端口修改' }}
                </button>
                <button class="btn secondary btn-sm" :disabled="savingRegEdit" @click="cancelRegEdit">✖ 取消编辑</button>
              </div>
            </div>
            <p v-if="hubRegisterError" class="create-error">❌ {{ hubRegisterError }}</p>
            <div v-if="hubRegisterSuccess" class="create-success">
              {{ hubRegisterSuccess.viaEdit ? '✅ 端口已更新并重注册：' : '✅ 注册成功：' }}
              <a v-if="hubRelayUrl(hubRegisterSuccess.registration)" :href="hubRelayUrl(hubRegisterSuccess.registration)" target="_blank" rel="noopener">{{ hubRelayUrl(hubRegisterSuccess.registration) }}</a>
              <span v-else class="pending-hub-url">等待 Hub 解析（{{ hubRegisterSuccess.registration.url }}）</span>
              <span v-if="!hubRegisterSuccess.persisted" class="port-chip" title="KSTORE 未启用：注册仅保存在内存，agent 重启后失效">仅内存</span>
            </div>
          </div>

          <!-- 注册列表 -->
          <div class="tunnel-section">
            <div class="tunnel-title">
              <span>🛰️ 当前注册 ({{ hubDisplayList.length }})</span>
            </div>

            <div v-if="hubLoading" class="argo-status">
              <span class="spinner"></span> 正在查询 hub 注册状态...
            </div>

            <div v-else-if="hubUnsupported" class="argo-error">
              <p>❌ 当前 agent 不支持 Hub 管理：需 agent 0.6.6+（py/js/java/java11 端）</p>
              <button class="btn primary btn-sm" @click="loadHubStatus()">🔄 重试</button>
            </div>

            <div v-else-if="hubError" class="argo-error">
              <p>❌ {{ hubError }}</p>
              <button class="btn primary btn-sm" @click="loadHubStatus()">🔄 重试</button>
            </div>

            <div v-else-if="!hubEnabled && hubDisplayList.length === 0" class="empty-tunnels">
              📭 未启用任何 hub 注册：部署时配置 KMODE=3，或在上方动态注册到 hub
            </div>

            <div v-else class="tunnel-list">
              <div
                v-for="r in hubDisplayList"
                :key="`${r.hub}-${r.kname}`"
                class="tunnel-item"
                :class="{ 'is-failed': r.tunnel_status === 'failed', 'is-reconnecting': r.tunnel_status === 'reconnecting' }"
                :data-ai-item="r.kname"
                :data-ai-label="`${r.kname} (${r.hub})`"
              >
                <div class="tunnel-info">
                  <a v-if="hubRelayUrl(r)" :href="hubRelayUrl(r)" target="_blank" rel="noopener" class="tunnel-domain" :title="hubRelayUrl(r)">
                    🛰️ {{ r.kname }} · {{ hubRelayUrl(r) }}
                  </a>
                  <span v-else class="tunnel-domain pending-hub-url" :title="r.url">🛰️ {{ r.kname }} · 等待 Hub 解析</span>
                  <div class="tunnel-meta">
                    <span class="status-badge" :class="hubStatusLabel(r).cls" :title="hubStatusLabel(r).title">
                      {{ hubStatusLabel(r).text }}
                    </span>
                    <span class="port-chip source-chip" :title="sourceLabel(r).title">{{ sourceLabel(r).text }}</span>
                    <span class="port-chip hub-chip" :title="`hub 基址 ${r.hub}`">{{ r.hub }}</span>
                    <span v-if="r.resolved_hub" class="port-chip" title="最后一次成功解析的真实 Hub；仅展示，不作为拨号缓存">解析 {{ r.resolved_hub }}</span>
                    <span v-if="r.public_url" class="port-chip" title="公网 Hub 基址，不含注册名路径">公网 {{ r.public_url }}</span>
                    <span v-if="r.ports?.length" class="port-chip" title="注册并入 HUB 组白名单（hub 端口反代 /{KNAME}/{端口}/*）">端口 {{ r.ports.join(', ') }}</span>
                    <span class="time-chip">🔁 中继 {{ r.relay_count ?? 0 }} 次</span>
                    <span v-if="r.tunnel_status !== 'alive' && r.last_error_at" class="time-chip" :title="r.last_error || ''">
                      ⚠️ {{ formatTime(r.last_error_at) }}
                    </span>
                  </div>
                </div>
                <div class="tunnel-actions">
                  <button
                    v-if="r.source === 'dynamic'"
                    class="btn secondary btn-sm"
                    data-ai-id="ai-hub-reg-edit"
                    :disabled="applyingKnames.has(r.kname) || deletingKnames.has(r.kname)"
                    title="编辑该注册的端口列表（载入左侧表单，保存=注销+重注册，新端口并入 HUB 组白名单）"
                    @click="startRegEdit(r)"
                  >
                    {{ editingReg?.kname === r.kname ? '✏️ 编辑中' : '✏️ 编辑端口' }}
                  </button>
                  <button
                    class="btn secondary btn-sm"
                    :disabled="!hubRelayUrl(r) || isHubDomainApplied(r) || applyingKnames.has(r.kname)"
                    :title="!hubRelayUrl(r) ? 'Hub 别名尚未解析为真实中继地址，解析后才能应用为节点地址' : '把节点连接地址切换为该 hub 中继地址（签名路径自动适配，无需其他配置）'"
                    @click="applyHubDomain(r)"
                  >
                    {{ !hubRelayUrl(r) ? '⏳ 等待 Hub 解析' : isHubDomainApplied(r) ? '✅ 当前地址' : '📌 应用为节点地址' }}
                  </button>
                  <button
                    class="btn secondary btn-sm delete-tunnel-btn"
                    :disabled="deletingKnames.has(r.kname)"
                    title="注销注册（中继地址立即失效）"
                    @click="handleHubUnregister(r)"
                  >
                    {{ deletingKnames.has(r.kname) ? '⏳' : '🗑️ 注销' }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
        </template>

        <!-- 📡 本地反代 tab：同机开放端口挂 agent 自身路由 /api/proxy/{端口}/*（agent 0.6.7+，白名单唯一门禁匿名放行） -->
        <div v-else-if="activeTab === 'proxy'" class="argo-grid">
          <!-- 左：📶 本地组白名单（反代放行）——放行端口即挂在 agent 路由后 /api/proxy/{端口}/ -->
          <div class="create-panel">
            <div class="create-title">
              <span title="反代端口挂在 agent 路由后：{节点地址}/api/proxy/{端口}/ 浏览器直接访问，WS 用 /api/proxyws/{端口}/；白名单外一律 403。">📶 本地组白名单</span>
              <button class="btn secondary btn-sm" data-ai-id="ai-proxy-refresh" @click="handleProxyRefresh" :disabled="wlLoading">🔄 刷新白名单</button>
            </div>

            <div v-if="wlLoading" class="argo-status">
              <span class="spinner"></span> 正在查询白名单...
            </div>

            <div v-else-if="wlUnsupported" class="argo-error">
              <p>❌ 当前 agent 不支持分组白名单：需 agent 0.6.7+（py/js/java/java11 端，分组口径构建）</p>
            </div>

            <div v-else-if="wlError" class="argo-error">
              <p>❌ {{ wlError }}</p>
              <button class="btn primary btn-sm" @click="handleProxyRefresh">🔄 重试</button>
            </div>

            <template v-else>
              <div class="wl-rows">
                <div class="wl-row">
                  <span class="wl-label">生效白名单</span>
                  <div class="wl-chips" data-ai-id="ai-proxy-wl-effective">
                    <span v-if="!wlEffectivePorts.length" class="wl-empty">（空 = 本地反代禁用）</span>
                    <span v-for="p in wlEffectivePorts" :key="p" class="port-chip wl-chip-effective" :title="`本地组生效：端口 ${p} 已放行`">{{ p }}</span>
                    <span v-if="!wlKstoreEnabled" class="port-chip" title="KSTORE 未启用：运行时白名单仅内存，agent 重启后丢失（部署 env 不受影响）">仅内存</span>
                  </div>
                </div>
                <div class="wl-row">
                  <span class="wl-label">部署 env（KPROXY_PORTS）</span>
                  <div class="wl-chips" data-ai-id="ai-proxy-wl-env">
                    <span v-if="!wlEnvPorts.length" class="wl-empty">（未配置）</span>
                    <span v-for="p in wlEnvPorts" :key="p" class="port-chip" :title="`部署来源：KPROXY_PORTS 含端口 ${p}（只读，重新部署修改）`">{{ p }}</span>
                  </div>
                </div>
                <div class="wl-row">
                  <span class="wl-label">运行时可变</span>
                  <div class="wl-chips">
                    <span v-if="!wlRuntimePorts.length" class="wl-empty">（空）</span>
                    <span v-for="p in wlRuntimePorts" :key="p" class="port-chip" :title="`本地组运行时来源：端口 ${p}（保存/回落可修改）`">{{ p }}</span>
                  </div>
                </div>
              </div>

              <div class="form-field">
                <label for="proxy-wl-input">编辑运行时白名单</label>
                <input
                  id="proxy-wl-input"
                  v-model="wlDraft"
                  type="text"
                  data-ai-id="ai-proxy-wl-input"
                  placeholder="多个端口逗号分隔，如 8000,9000；清空并保存 = 回落部署白名单"
                  @input="wlDraftDirty = true"
                  @keyup.enter="handleWlSave"
                />
                <p v-if="wlDraftError" class="field-error">{{ wlDraftError }}</p>
              </div>

              <div class="wl-actions">
                <button class="btn primary btn-sm" data-ai-id="ai-proxy-wl-save" :disabled="wlSaving || !!wlDraftError" @click="handleWlSave">
                  {{ wlSaving ? '⏳ 保存中...' : '💾 保存白名单' }}
                </button>
                <button
                  class="btn secondary btn-sm delete-tunnel-btn"
                  data-ai-id="ai-proxy-wl-clear"
                  :disabled="wlClearing || !wlRuntimePorts.length"
                  title="清空本地组运行时白名单，回落部署 env KPROXY_PORTS（HUB 组不受影响）"
                  @click="handleWlClear"
                >
                  {{ wlClearing ? '⏳' : '↩️ 回落 env' }}
                </button>
              </div>
              <p v-if="wlActionError" class="create-error">❌ {{ wlActionError }}</p>
              <p v-if="wlSuccess" class="create-success">{{ wlSuccess }}</p>
            </template>
          </div>

          <!-- 右：📡 反代端口列表——放行端口直接展示为可访问 URL（与内网映射 / Hub 中继的列表形态一致） -->
          <div class="tunnel-section">
            <div class="tunnel-title">
              <span>📡 反代端口 ({{ wlEffectivePorts.length }})</span>
            </div>

            <div v-if="wlLoading || (domainIndirect && resolvingDomain)" class="argo-status">
              <span class="spinner"></span> {{ domainIndirect && resolvingDomain ? '正在解析隧道域名...' : '正在查询白名单...' }}
            </div>

            <div v-else-if="wlUnsupported || wlError" class="argo-error">
              <p>❌ 白名单不可用，无法列出反代端口</p>
            </div>

            <div v-else-if="domainResolveFailed" class="argo-error">
              <p>❌ 未能解析隧道域名（shz.al 不可达或名称失效），可点左侧「🔄 刷新白名单」重试</p>
            </div>

            <div v-else-if="!wlEffectivePorts.length" class="empty-tunnels">
              📭 暂无放行端口：在左侧白名单添加端口并保存
            </div>

            <div v-else class="tunnel-list">
              <div
                v-for="p in wlEffectivePorts"
                :key="p"
                class="tunnel-item"
                :data-ai-item="p"
                :data-ai-label="`本地反代端口 ${p}`"
              >
                <div class="tunnel-info">
                  <a
                    v-if="proxyUrlReady"
                    :href="buildProxyUrl(p)"
                    target="_blank"
                    rel="noopener"
                    class="tunnel-domain"
                    :title="buildProxyUrl(p)"
                  >🔗 {{ buildProxyUrl(p) }}</a>
                  <span v-else class="tunnel-domain">🔗（隧道域名解析中）</span>
                  <div class="tunnel-meta">
                    <span class="port-chip">端口 {{ p }}</span>
                    <span class="time-chip" :title="`WS 透传：/api/proxyws/${p}/*（py/js 同路径 /api/proxy/${p}/* 也可升级）`">WS /api/proxyws/{{ p }}/*</span>
                    <div v-if="proxyTestResult[p]" class="proxy-status" :class="proxyTestResult[p].cls">{{ proxyTestResult[p].text }}</div>
                  </div>
                </div>
                <div class="tunnel-actions">
                  <button
                    class="btn secondary btn-sm"
                    data-ai-id="ai-proxy-test"
                    :disabled="!proxyUrlReady || proxyTesting.has(p)"
                    title="fetch 实测反代连通：502=本机无服务 / 其余=代理已转发"
                    @click="handleProxyTest(p)"
                  >
                    {{ proxyTesting.has(p) ? '⏳ 测试中...' : '🧪 测试' }}
                  </button>
                  <button
                    class="btn secondary btn-sm"
                    data-ai-id="ai-proxy-copy"
                    :disabled="!proxyUrlReady"
                    title="复制反代地址"
                    @click="copyProxyLink(p)"
                  >
                    {{ copiedProxyKey === `${p}:/` ? '✅ 已复制' : '📋 复制链接' }}
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.argo-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.3);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: var(--z-modal-base);
  padding: 20px;
}
.argo-modal {
  background: var(--card, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  border-radius: var(--radius, 16px);
  padding: 24px;
  width: 100%;
  max-width: 980px;
  max-height: 90vh;
  overflow-y: auto;
  box-shadow: var(--shadow-lg);
  animation: modalSlideIn 0.2s ease;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.argo-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}
.argo-header h3 {
  font-size: 1.3rem;
  font-weight: 600;
}

/* 🛰️ 双 tab 切换条：内网映射 / Hub 中继 */
.argo-tabs {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.argo-tab {
  border: 1.5px solid var(--border, #e2e8f0);
  background: var(--btn-bg);
  color: var(--text-soft, var(--text, #1e293b));
  padding: 8px 16px;
  border-radius: 999px;
  font-size: 0.9rem;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s;
}
.argo-tab:hover {
  border-color: var(--primary, #3b82f6);
}
.argo-tab.active {
  background: var(--primary, #3b82f6);
  border-color: var(--primary, #3b82f6);
  color: #ffffff;
}

.argo-grid {
  display: grid;
  grid-template-columns: 340px 1fr;
  gap: 16px;
  align-items: start;
}
@media (max-width: 860px) {
  .argo-grid {
    grid-template-columns: 1fr;
  }
}

.create-panel {
  background: var(--surface-2);
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 12px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.create-title {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-weight: 600;
  font-size: 0.95rem;
}
.create-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.form-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.form-field label {
  font-size: 0.85rem;
  font-weight: 500;
  color: var(--text, #1e293b);
}
.form-field input[type="number"],
.form-field input[type="text"] {
  padding: 10px 12px;
  border-radius: var(--radius-sm, 10px);
  border: 1.5px solid var(--border, #e2e8f0);
  background: var(--btn-bg);
  color: var(--text, #1e293b);
  font-size: 0.95rem;
  width: 100%;
}
.form-field input[type="number"]:focus,
.form-field input[type="text"]:focus {
  outline: none;
  border-color: var(--primary, #3b82f6);
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.1);
}
.checkbox-label {
  display: flex;
  align-items: center;
  gap: 8px;
  cursor: pointer;
  font-weight: 500 !important;
}
.field-error {
  font-size: 0.78rem;
  color: var(--danger, #ef4444);
}
.create-btn {
  align-self: flex-start;
}
.create-error {
  font-size: 0.85rem;
  color: var(--danger, #ef4444);
  background: var(--chip-offline-bg);
  border: 1px solid var(--chip-offline-border);
  padding: 8px 12px;
  border-radius: 8px;
  word-break: break-word;
}
.create-success {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 0.85rem;
  color: var(--chip-online-text);
  background: var(--chip-online-bg);
  border: 1px solid var(--chip-online-border);
  padding: 8px 12px;
  border-radius: 8px;
  word-break: break-all;
}

.tunnel-section {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.tunnel-title {
  font-weight: 600;
  font-size: 0.95rem;
}
.argo-status {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 16px;
  color: var(--muted, #64748b);
}
.spinner {
  width: 18px;
  height: 18px;
  border: 2px solid var(--border, #e2e8f0);
  border-top-color: var(--primary, #3b82f6);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
@keyframes spin {
  to { transform: rotate(360deg); }
}
.argo-error {
  padding: 16px;
  text-align: center;
  color: var(--danger, #ef4444);
}
.argo-error p {
  margin-bottom: 12px;
  word-break: break-word;
}
.empty-tunnels {
  padding: 24px;
  text-align: center;
  color: var(--muted, #64748b);
  border: 1.5px dashed var(--border, #e2e8f0);
  border-radius: 12px;
  font-size: 0.9rem;
}
.tunnel-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 460px;
  overflow-y: auto;
  padding-right: 4px;
}
.tunnel-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--border, #e2e8f0);
  border-radius: 10px;
  background: var(--btn-bg);
  flex-wrap: wrap;
}
.tunnel-actions {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}
/* 🔗 行内绑定表单（0.6.8）：展开于隧道条目内，flex:1 0 100% 借 tunnel-item 的 wrap 换行铺满整行 */
.bind-inline-form {
  flex: 1 0 100%;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px dashed var(--border, #e2e8f0);
  border-radius: 8px;
  background: var(--surface-2, #f8fafc);
}
.bind-form-fields {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.bind-form-actions {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}
.delete-tunnel-btn:hover:not(:disabled) {
  background: var(--hover-tint-red);
  border-color: var(--chip-offline-border);
  color: var(--danger, #ef4444);
}
.tunnel-info {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.tunnel-domain {
  font-family: 'SF Mono', 'Menlo', monospace;
  font-size: 0.82rem;
  color: var(--primary, #2563eb);
  word-break: break-all;
  text-decoration: none;
}
.tunnel-domain:hover {
  text-decoration: underline;
}
.pending-hub-url,
.pending-hub-url:hover {
  color: var(--muted, #64748b);
  cursor: default;
  text-decoration: none;
}
.tunnel-meta {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.port-chip {
  font-family: monospace;
  font-size: 0.75rem;
  background: var(--surface-3);
  border: 1px solid var(--border, #e2e8f0);
  padding: 2px 8px;
  border-radius: 999px;
  color: var(--text-soft);
}
.time-chip {
  font-size: 0.75rem;
  color: var(--muted, #64748b);
}
/* 传输徽章修饰：QUIC 用主题色高亮；h2 保持 port-chip 默认中性配色 */
.transport-chip.quic {
  color: var(--primary, #2563eb);
  border-color: var(--primary, #2563eb);
}
/* 🔗 shz.al 绑定徽章（0.6.8 additive）：链接形态胶囊，去掉链接下划线、hover 提示可点 */
.shz-chip {
  color: var(--primary, #2563eb);
  border-color: var(--primary, #2563eb);
  text-decoration: none;
}
.shz-chip:hover {
  text-decoration: underline;
}
/* 🛡️ 状态徽（0.6.4 additive）：Agent 端判定三态，Panel 只展示 */
.status-badge {
  font-size: 0.75rem;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--border, #e2e8f0);
  background: var(--surface-3);
  white-space: nowrap;
}
.status-badge.alive {
  color: var(--chip-online-text, #065f46);
  border-color: var(--chip-online-border, #a7f3d0);
  background: var(--chip-online-bg, #ecfdf5);
}
.status-badge.reconnecting {
  color: var(--warning, #d97706);
  border-color: var(--warning, #f59e0b);
  background: transparent;
}
.status-badge.failed {
  color: var(--danger, #ef4444);
  border-color: var(--chip-offline-border, #fecaca);
  background: var(--chip-offline-bg, #fef2f2);
}
/* 失效条目灰显：域名与芯片去饱和，复制/删除仍可用 */
.tunnel-item.is-failed {
  opacity: 0.72;
  border-color: var(--chip-offline-border, #fecaca);
  background: var(--chip-offline-bg, #fef2f2);
}
.tunnel-item.is-failed .tunnel-domain {
  color: var(--muted, #64748b);
}
.tunnel-item.is-failed .port-chip,
.tunnel-item.is-failed .time-chip {
  color: var(--muted, #64748b);
}
.tunnel-item.is-failed .transport-chip.quic {
  color: var(--muted, #64748b);
  border-color: var(--border, #e2e8f0);
}
/* 重连中条目：琥珀色边框提示，不灰显 */
.tunnel-item.is-reconnecting {
  border-color: var(--warning, #f59e0b);
}
/* 🛰️ Hub 注册条目补充徽章：注册来源高亮主题色，hub 基址长串截断 */
.source-chip {
  color: var(--primary, #2563eb);
  border-color: var(--primary, #2563eb);
}
.hub-chip {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  display: inline-block;
  vertical-align: middle;
}

/* 📡 本地组白名单编辑器（本地反代 tab）：分组口径三视图展示 + 编辑行 */
.wl-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wl-row {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex-wrap: wrap;
}
.wl-label {
  flex: 0 0 auto;
  min-width: 160px;
  font-size: 0.78rem;
  color: var(--muted, #64748b);
}
.wl-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  min-width: 0;
}
.wl-chip-effective {
  /* 生效端口高亮：主题色描边，与只读来源 chips 区分 */
  color: var(--primary, #2563eb);
  border-color: var(--primary, #2563eb);
  font-weight: 600;
}
.wl-empty {
  font-size: 0.78rem;
  color: var(--muted, #64748b);
}
.wl-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

/* 📡 本地反代 tab：左右分栏复用 argo-grid（左=白名单编辑区，右=反代端口 URL 列表）；
   测试结果行沿用 proxy-status（嵌在 tunnel-meta 内，flex-basis 100% 独占一行） */
.proxy-status {
  flex-basis: 100%;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 0.8rem;
  padding: 6px 10px;
  border-radius: var(--radius-sm, 10px);
  border: 1px solid var(--border, #e2e8f0);
}
.proxy-status.ok {
  color: var(--chip-online-text, #065f46);
  border-color: var(--chip-online-border, #a7f3d0);
  background: var(--chip-online-bg, #ecfdf5);
}
.proxy-status.warn {
  color: var(--warning, #d97706);
  border-color: var(--warning, #f59e0b);
  background: transparent;
}
.proxy-status.blocked {
  color: var(--danger, #ef4444);
  border-color: var(--chip-offline-border, #fecaca);
  background: var(--chip-offline-bg, #fef2f2);
}
.proxy-status.failed {
  color: var(--danger, #ef4444);
  border-color: var(--border, #e2e8f0);
  background: var(--surface-2);
}

/* 📱 移动端适配（主断点 768px）：tab 换行铺满、条目纵向堆叠、操作按钮换行 */
@media (max-width: 768px) {
  .argo-overlay {
    padding: 10px;
  }
  .argo-modal {
    padding: 16px;
    max-height: 92vh;
  }
  .argo-tab {
    flex: 1 1 auto;
    padding: 8px 12px;
  }
  .tunnel-item {
    flex-direction: column;
    align-items: stretch;
  }
  .tunnel-actions {
    width: 100%;
    justify-content: flex-end;
    flex-wrap: wrap;
  }
  /* 🔗 行内绑定表单：窄屏双列改单列纵排 */
  .bind-form-fields {
    grid-template-columns: 1fr;
  }
  .hub-chip {
    max-width: 100%;
    /* ⚠️ 必须同时放开 nowrap：nowrap 长域名的 min-content 会撑破 1fr 网格轨道导致弹窗横向溢出 */
    white-space: normal;
    word-break: break-all;
  }
  /* 📡 白名单区：标签与 chips 纵排堆叠，避免 160px 定宽标签挤压窄屏 chip 行 */
  .wl-row {
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }
  .wl-label {
    min-width: 0;
  }
  .wl-actions .btn {
    flex: 1 1 auto;
  }
  /* 📡 本地反代 tab：测试结果内联按钮通栏 */
  .proxy-status .btn {
    flex: 1 1 auto;
  }
}
</style>
