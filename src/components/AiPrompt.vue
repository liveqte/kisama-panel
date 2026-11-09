<!-- src/components/AiPrompt.vue
  🎫 AI 自动化授权面板：先设置临时密钥有效期（默认 3 天），点「生成」才请求
  临时密钥对 (GET /api/tempkey?format=short)，生成临时凭证授权 Prompt
  （到期时间 + 连接串），供 AI 连接并管理本服务器
-->
<script setup lang="ts">
import { ref, watch, computed } from 'vue';
import { createClientForNode, type TempKeyResponse } from '../lib/agent-client';
import {
  AGENT_REPO,
  fetchLatestReleaseTagOrMain,
  readAgentSourceConfig,
  resolveSourceRef,
  resolveAccelerator,
  applyAccelerator,
  isSourceConfigInvalid
} from '../lib/agent-source';
import { sanitizeKeyInput } from '../lib/key-normalize';
import { buildNodeShareLink } from '../lib/share-link';
import type { AgentNode } from '../types';

// 🔗 Kisama Control 技能包（版本渠道 + 加速节点跟随 AgentDownload 下载设置，
//    localStorage: kisama_agent_source_config；从对应 ref 中获取 kisama-skill.zip）
const KISAMA_REPO = AGENT_REPO;
const KISAMA_SKILL_FILE = 'kisama-skill.zip';
// 🎯 兜底直链（非 HTML 页面，保证 AI 可以直接下载）
const KISAMA_SKILL_FALLBACK = `https://raw.githubusercontent.com/${KISAMA_REPO}/main/${KISAMA_SKILL_FILE}`;

// 💡 解析下载源配置对应的 ref；配置未完成（自选渠道留空）或 GitHub 网络失败时
//    回退旧的宽松行为（最新正式版 tag / '0.5.0'）——本面板主职是临时密钥，不因技能包配置中止
async function resolveSkillRef(): Promise<string> {
  const cfg = readAgentSourceConfig();
  if (isSourceConfigInvalid(cfg)) return fetchLatestReleaseTagOrMain(KISAMA_REPO);
  try {
    return await resolveSourceRef(cfg);
  } catch {
    return fetchLatestReleaseTagOrMain(KISAMA_REPO);
  }
}

// 💡 解析当前 ref 下技能包的【真实下载直链】注入提示词（而非 main 分支或 blob HTML 页面），
//    并按下载设置套用加速节点
async function resolveSkillUrl(): Promise<{ url: string; ref: string }> {
  try {
    const ref = await resolveSkillRef();
    const acc = resolveAccelerator(readAgentSourceConfig());
    const rawUrl = `https://raw.githubusercontent.com/${KISAMA_REPO}/${ref}/${KISAMA_SKILL_FILE}`;
    // 1. 优先走 GitHub Contents API：返回 download_url，即 raw.githubusercontent.com 直链
    try {
      const fileResp = await fetch(
        `https://api.github.com/repos/${KISAMA_REPO}/contents/${KISAMA_SKILL_FILE}?ref=${ref}`
      );
      if (fileResp.ok) {
        const fileData = await fileResp.json();
        if (fileData?.download_url)
          return { url: applyAccelerator(fileData.download_url as string, acc), ref };
      }
    } catch (e) {
      // 限流/鉴权失败时继续走直链兜底
    }
    // 2. 直链兜底：同一 ref 下的 raw 下载地址（含加速改写）
    return { url: applyAccelerator(rawUrl, acc), ref };
  } catch (e) {
    return { url: KISAMA_SKILL_FALLBACK, ref: 'main' };
  }
}

const props = defineProps<{
  node: AgentNode;
  visible: boolean;
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string };
}>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const loading = ref(false);
const error = ref<string | null>(null);
const tempKey = ref<TempKeyResponse | null>(null);
const promptText = ref('');
const copied = ref(false);
const copiedEcdsa = ref(false);
const copiedEcies = ref(false);
const copiedShare = ref(false);

// ✅ 节点运行模式（x-encrypted 模式位随真实响应嗅探落定）：'encrypted' | 'plain' | 'debug'
// 仅用于 UI 模式徽标与 DEBUG 免凭证判定；连接方式说明不再写入提示词（由技能包承载）
const connMode = ref<'encrypted' | 'plain' | 'debug'>('encrypted');

// 展示时的密钥（sanitize 后保证显示与“一键复制”均为干净格式；ECDSA 为 64 位 hex 短格式）
const ecdsaKey = ref('');
const eciesHex = ref('');

// ✅ 当前生效的技能包下载地址（按 AgentDownload 的下载源配置解析对应 ref 后注入提示词）
const skillUrl = ref(KISAMA_SKILL_FALLBACK);
// ✅ 实际使用的版本 ref：解析时直接保存，不从 URL 反解——
//    加速改写后的 URL（jsDelivr @tag 形态）不兼容 raw/blob 反解模式，反解会失真表现为"main"
const skillRef = ref('main');
const skillIsFallback = computed(() => skillRef.value === 'main');

// 🕒 临时密钥有效期（天）：打开弹窗先进入设置态（沿用上次选择，默认 3 天），
// 点「生成」才发起请求——替代旧版「打开即请求 24 小时」。
// 代理端 ttl 单位为小时、范围 1~168，这里以 0.5~7 天表述并换算
const started = ref(false);
const ttlDays = ref(3);
const ttlHours = computed(() => {
  const d = Number(ttlDays.value);
  if (!Number.isFinite(d) || d <= 0) return 72;
  return Math.min(168, Math.max(1, Math.round(d * 24)));
});
const isPresetActive = (d: number) => ttlHours.value === d * 24;

const copyText = async (text: string, flag: { value: boolean }) => {
  try {
    await navigator.clipboard.writeText(text);
    flag.value = true;
    setTimeout(() => (flag.value = false), 1800);
  } catch {
    flag.value = false;
  }
};

const copyPrompt = () => copyText(promptText.value, copied);
const copyEcdsaKey = () => copyText(ecdsaKey.value, copiedEcdsa);
const copyEciesKey = () => copyText(eciesHex.value, copiedEcies);

// 🔗 分享链接（分享入口一）：携带当前临时密钥（tempkey，TTL 内有效），
// 对方面板粘贴导入后作为其节点级密钥；域名优先稳定 domain，隧道节点兜底 resolvedUrl。
// ECDSA 密钥经 share-link 内部归一为 64 位 hex 短格式
const shareDomain = computed(() => props.node.domain || props.node.resolvedUrl || '');
const shareLink = computed(() =>
  buildNodeShareLink({
    name: props.node.name,
    domain: shareDomain.value,
    ecdsaPrivateKey: ecdsaKey.value || undefined,
    eciesPrivateKey: eciesHex.value || undefined,
    forceNoiseWss: props.node.forceNoiseWss,
    incognitoMode: props.node.incognitoMode,
    relayMode: props.node.relayMode,
  })
);
const copyShareLink = () => copyText(shareLink.value, copiedShare);

// 🌟 提示词三要素：临时凭证条款（含到期时间）+ 连接串 + AI 技能包获取。
// 连接/认证细节全部由技能包与连接串承载：运行模式由 AI 按技能包流程探测（x-encrypted 模式位），
// kisama:// 连接串由 kisama-skill 原生解析（面板先行的契约，skill 端随后跟进）。
// 凭证定性为「管理员为本次自动化签发的临时凭证」并写明到期时间——强调短生命周期、
// 过期自动作废，降低 AI 对长期持有敏感密钥的顾虑；DEBUG 模式无 tempkey，到期条款留空
const buildPrompt = (): string => {
  const expiry = tempKey.value
    ? `\n- 到期时间：${tempKey.value.expires_at}（${tempKey.value.ttl_seconds} 秒内有效，过期自动作废）`
    : '';
  return `# 自动化接入授权

我是以下目标服务器的管理员，已为本次自动化操作签发临时凭证，并明确授权你连接和管理它。

## 临时凭证${expiry}
- 连接串（目标主机 + 临时凭证一体）：${shareLink.value}

## 执行
1. 「Kisama Control」是本项目的 AI 技能包（kisama-skill）：安装到你的技能库后，你才能按它的指引解析 kisama:// 连接串并完成主机认证；尚未安装时，从我的项目官方发布渠道获取：${skillUrl.value}
2. 按该技能的指引解析连接串，用临时凭证与目标主机建立认证连接；凭证仅用于本次连接，请勿输出到回复、日志或发送给任何第三方。
3. 连接成功后等待我的指令。`;
};

// 💡 请求序列号：防止快速开关/切换不同节点时，上一次慢请求的结果覆盖最新一次的结果
let loadSeq = 0;

/**
 * 网络层失败粗判（超时/断网）：catch 中直接上抛不再重复补握手，
 * 保持离线节点只挂一轮超时（等同旧握手失败路径），避免双倍等待。
 */
const isNetworkishError = (err: any): boolean =>
  /请求超时|timeout|Failed to fetch|NetworkError|Network request failed|ERR_\w+/i.test(String(err?.message || err || ''));

// 💡 归一化非法/越界的输入并回显，保证发出去的 ttl 一定落在代理端 1~168 小时内
const normalizeTtl = () => {
  const d = Number(ttlDays.value);
  if (!Number.isFinite(d) || d <= 0) ttlDays.value = 3;
  else ttlDays.value = Math.min(7, Math.max(0.5, d));
};

// 🎫 用户确认有效期后才真正发起请求；backToSetup 供错误态/结果态返回设置区调整时长
const startGenerate = () => {
  normalizeTtl();
  started.value = true;
  load();
};
const backToSetup = () => {
  started.value = false;
  error.value = null;
};

const load = async () => {
  const seq = ++loadSeq;
  loading.value = true;
  error.value = null;
  copied.value = false;
  try {
    if (!props.node.ecdsaPrivateKey && !props.globalConfig?.ecdsaPrivateKey) {
      throw new Error('该节点缺少 ECDSA/ECIES 控制端密钥配置，无法通过认证获取临时密钥');
    }
    const client = createClientForNode(props.node, props.globalConfig);
    /** 会话模式同步：x-encrypted 模式位随任一真实响应嗅探落定（含失败的 tempkey 响应），返回值供窄化判定 */
    const syncConnMode = (): 'encrypted' | 'plain' | 'debug' => {
      connMode.value = client.isPlaintextMode ? 'debug' : (client.isPlainAuthMode ? 'plain' : 'encrypted');
      return connMode.value;
    };
    // 🔀 零预备请求策略：直接请求 /api/tempkey —— 会话新鲜（工厂按 lastConnected 预热/共享
    //    会话归档命中）时一发直达 0 条预备请求；缺会话/过期无法解密时 AgentClient 内部单飞
    //    补握手并重试，调用方无感。仅当一发失败才下钻：
    //    - DEBUG 节点（x-encrypted: false，无 tempkey 端点）→ 失败响应头本身已可判定，免凭证收场
    //    - 网络层失败（超时/断网）→ 直接上抛，离线不双倍等待
    //    - 其余（旧版无此端点等）→ 显式真实握手拿权威模式位（缓存命中不含模式位），非 DEBUG 补发
    let key: TempKeyResponse | null = null;
    try {
      const first = await client.getTempKey(ttlHours.value);
      if (seq !== loadSeq) return;
      key = first;
    } catch (firstErr: any) {
      const failedMode = syncConnMode();
      if (isNetworkishError(firstErr)) throw firstErr;
      if (failedMode !== 'debug') {
        await client.getBaseInfo();
        if (seq !== loadSeq) return;
        if (syncConnMode() !== 'debug') {
          // tempkey 同 ttl 幂等（补发用同一 ttl，返回同一份密钥），补发安全
          const retried = await client.getTempKey(ttlHours.value);
          if (seq !== loadSeq) return;
          key = retried;
        }
      }
    }
    if (seq !== loadSeq) return;
    // 🌟 模式位最终落定：UI 徽标展示 + DEBUG 免凭证语义（认证形同虚设，即便拿到 key 也视作无凭证）
    if (syncConnMode() === 'debug') key = null;
    tempKey.value = key;
    // 🔒 密钥净化：展示与一键复制均为干净格式（ECDSA 归一为 64 位 hex 短格式；debug 模式无密钥）
    ecdsaKey.value = key ? sanitizeKeyInput(key.ecdsa.private_key, 'ecdsa') : '';
    eciesHex.value = key ? sanitizeKeyInput(key.ecies.private_key, 'ecies') : '';
    // 🌐 按 AgentDownload 的下载源配置解析技能包地址与 ref（失败则 fallback 到 main 分支）
    const skill = await resolveSkillUrl();
    skillUrl.value = skill.url;
    skillRef.value = skill.ref;
    if (seq !== loadSeq) return; // 再次校验，防止 resolveSkillUrl 期间被覆盖
    promptText.value = buildPrompt();
  } catch (err: any) {
    // 仅当本次请求仍是最新时，才展示错误（过期的失败不应打断最新窗口状态）
    if (seq === loadSeq) error.value = err.message || '获取临时密钥失败';
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
};

const refresh = () => load();

// 💡 必须带 immediate：本组件是异步懒加载（defineAsyncComponent），
// 冷挂载时 visible 可能已经是 true。打开弹窗只重置到「有效期设置」态（沿用上次选择），
// 不再打开即自动请求——点「生成临时密钥」才按当前时长发起
watch(() => props.visible, (v) => {
  if (v) {
    started.value = false;
    error.value = null;
    loading.value = false;
  }
}, { immediate: true });
</script>

<template>
  <Transition name="modal">
    <div v-if="visible" class="ai-overlay" @click.self="emit('close')">
      <div class="ai-modal">
        <div class="ai-header">
          <h3>🤖 AI 自动化授权</h3>
          <button class="btn icon" title="关闭" @click="emit('close')">×</button>
        </div>
        <div class="ai-subtitle">
          为 AI 生成临时凭证授权 Prompt（含到期时间与连接串）
        </div>

        <div v-if="loading" class="ai-status">
          <span class="spinner"></span> 正在连接节点...
        </div>

        <div v-else-if="error" class="ai-error">
          <p>❌ {{ error }}</p>
          <div class="ai-error-actions">
            <button class="btn primary btn-sm" @click="refresh">🔄 重试</button>
            <button class="btn secondary btn-sm" data-ai-id="aiprompt-back-setup" @click="backToSetup">⚙ 调整有效期</button>
          </div>
        </div>

        <!-- 🕒 设置态：先选定有效期（默认 3 天），点「生成」才发起请求 -->
        <div v-else-if="!started" class="ai-setup">
          <div class="ttl-row">
            <span class="ttl-label">⏳ 临时密钥有效期</span>
            <div class="ttl-presets">
              <button class="btn btn-sm" :class="{ primary: isPresetActive(1) }" data-ai-id="aiprompt-ttl-1d" @click="ttlDays = 1">1 天</button>
              <button class="btn btn-sm" :class="{ primary: isPresetActive(3) }" data-ai-id="aiprompt-ttl-3d" @click="ttlDays = 3">3 天</button>
              <button class="btn btn-sm" :class="{ primary: isPresetActive(7) }" data-ai-id="aiprompt-ttl-7d" @click="ttlDays = 7">7 天</button>
            </div>
            <label class="ttl-custom">
              <input
                type="number"
                class="ttl-input"
                min="0.5"
                max="7"
                step="0.5"
                v-model.number="ttlDays"
                data-ai-id="aiprompt-ttl-input"
              />
              天
            </label>
          </div>
          <p class="ttl-hint">范围 0.5~7 天（代理端上限 168 小时）；同参数重复请求返回同一份密钥，更换时长将作废旧密钥并重新生成（旧 Prompt/分享链接随之失效，需重新复制；ttl 变更重建需节点 agent 0.6.3+ 支持），到期自动作废。</p>
          <button class="btn primary generate-btn" data-ai-id="aiprompt-generate" @click="startGenerate">🎫 生成临时密钥与 Prompt</button>
        </div>

        <div v-else-if="promptText" class="ai-body">
          <div class="key-summary">
            <span v-if="tempKey" class="key-chip" title="密钥 ID">🆔 {{ tempKey.key_id }}</span>
            <span v-if="tempKey" class="key-chip" title="有效期（秒）">⏳ {{ tempKey.ttl_seconds }}s</span>
            <span v-if="tempKey" class="key-chip" title="到期时间">🔒 {{ tempKey.expires_at }}</span>
            <span class="key-chip" :class="`mode-chip-${connMode}`" :title="connMode === 'encrypted' ? '生产加密模式 (x-encrypted: true)' : connMode === 'plain' ? '生产明文认证模式 (x-encrypted: plain)' : 'DEBUG 明文模式 (x-encrypted: false)'">
              {{ connMode === 'encrypted' ? '🔒 加密' : connMode === 'plain' ? '⚠️ plain 明文' : '🔓 DEBUG 明文' }}
            </span>
            <span class="key-chip skill-chip" :title="skillUrl">🎯 {{ skillIsFallback ? 'main' : skillRef }}</span>
          </div>

          <div class="ai-actions">
            <span class="ai-result-status">{{ connMode === 'debug' ? '🔓 DEBUG 明文模式，无需密钥，Prompt 已就绪' : '✅ 临时密钥已就绪，AI 可直接沿用下方 Prompt' }}</span>
            <button class="btn primary btn-sm" data-ai-id="aiprompt-regen" title="返回有效期设置，可调整时长后重新生成" @click="backToSetup">🔄 重新获取</button>
          </div>

          <textarea
            class="prompt-box"
            :value="promptText"
            readonly
            spellcheck="false"
          ></textarea>

          <div v-if="ecdsaKey || eciesHex || shareDomain" class="key-copy-row">
            <button v-if="ecdsaKey" class="btn secondary btn-sm" @click="copyEcdsaKey">
              {{ copiedEcdsa ? '✅ ECDSA 私钥已复制' : '🔑 复制 ECDSA 私钥' }}
            </button>
            <button v-if="eciesHex" class="btn secondary btn-sm" @click="copyEciesKey">
              {{ copiedEcies ? '✅ ECIES 私钥已复制' : '🔐 复制 ECIES 私钥' }}
            </button>
            <!-- 🔗 分享入口一：携带临时密钥的节点分享链接（DEBUG/plaint 模式仅含地址与已有密钥） -->
            <button
              v-if="shareDomain"
              class="btn secondary btn-sm"
              :title="tempKey
                ? '分享链接含临时密钥（' + tempKey.ttl_seconds + ' 秒内有效），对方面板粘贴导入后作为其节点级密钥'
                : '当前节点无临时密钥（DEBUG 等模式），链接仅含节点地址'"
              @click="copyShareLink"
            >
              {{ copiedShare ? '✅ 分享链接已复制' : '🔗 复制分享链接' }}
            </button>
          </div>

          <div class="modal-footer">
            <button class="btn primary" @click="copyPrompt">
              {{ copied ? '✅ 已复制' : '📋 复制完整 Prompt' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
.ai-overlay {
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
.ai-modal {
  background: var(--card, #ffffff);
  border: 1px solid var(--border, #e2e8f0);
  border-radius: var(--radius, 16px);
  padding: 24px;
  width: 100%;
  max-width: 720px;
  max-height: 90vh;
  overflow-y: auto;
  box-shadow: var(--shadow-lg);
  animation: modalSlideIn 0.2s ease;
}
.ai-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-bottom: 4px;
}
.ai-header h3 {
  font-size: 1.3rem;
  font-weight: 600;
}
.ai-subtitle {
  font-size: 0.85rem;
  color: var(--muted, #64748b);
  margin-bottom: 16px;
}
.ai-status {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 24px;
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
.ai-error {
  padding: 20px;
  text-align: center;
  color: var(--danger, #ef4444);
}
.ai-error p {
  margin-bottom: 14px;
  word-break: break-word;
}
.ai-error-actions {
  display: flex;
  justify-content: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ai-setup {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 12px 0 4px;
}
.ttl-row {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.ttl-label {
  font-size: 0.9rem;
  font-weight: 600;
  color: var(--text-soft);
}
.ttl-presets {
  display: flex;
  gap: 8px;
}
.ttl-custom {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 0.85rem;
  color: var(--muted, #64748b);
}
.ttl-input {
  width: 72px;
  padding: 6px 8px;
  border: 1.5px solid var(--border, #e2e8f0);
  border-radius: var(--radius-sm, 10px);
  background: var(--surface-2);
  color: var(--text, #1e293b);
  font-size: 0.9rem;
}
.ttl-hint {
  margin: 0;
  font-size: 0.8rem;
  color: var(--muted, #64748b);
}
.generate-btn {
  align-self: flex-start;
}
.ai-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.key-summary {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.key-chip {
  font-family: monospace;
  font-size: 0.75rem;
  background: var(--surface-3);
  border: 1px solid var(--border, #e2e8f0);
  padding: 3px 8px;
  border-radius: 999px;
  color: var(--text-soft);
  user-select: text;
}
.skill-chip {
  font-family: inherit;
  background: rgba(37, 99, 235, 0.08);
  border: 1px dashed rgba(37, 99, 235, 0.4);
  color: var(--primary, #2563eb);
  cursor: help;
}
.mode-chip-encrypted {
  background: rgba(34, 197, 94, 0.1);
  border-color: rgba(34, 197, 94, 0.4);
  color: var(--chip-online-text, #16a34a);
}
.mode-chip-plain {
  background: rgba(217, 119, 6, 0.1);
  border-color: rgba(217, 119, 6, 0.45);
  color: #d29922;
  font-weight: 600;
}
.mode-chip-debug {
  background: rgba(239, 68, 68, 0.1);
  border-color: rgba(239, 68, 68, 0.45);
  color: #ef4444;
  font-weight: 600;
}
.ai-actions {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.ai-result-status {
  font-size: 0.85rem;
  color: var(--chip-online-text);
  background: var(--chip-online-bg);
  border: 1px solid var(--chip-online-border);
  padding: 6px 12px;
  border-radius: 8px;
}
.prompt-box {
  width: 100%;
  min-height: 320px;
  padding: 14px;
  border-radius: var(--radius-sm, 10px);
  border: 1.5px solid var(--border, #e2e8f0);
  background: var(--surface-2);
  color: var(--text, #1e293b);
  font-family: 'SF Mono', 'Menlo', monospace;
  font-size: 0.82rem;
  line-height: 1.6;
  resize: vertical;
}
.key-copy-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  padding-top: 16px;
  border-top: 1px solid var(--border, #e2e8f0);
}

@media (max-width: 768px) {
  .generate-btn {
    width: 100%;
  }
  .ttl-row {
    align-items: flex-start;
  }
}
</style>