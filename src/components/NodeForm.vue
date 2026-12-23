<!-- src/components/NodeForm.vue -->
<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue'
import { validatePemKey } from '../lib/validatePemKey'
import { isShzDomain } from '../lib/shz-resolver'
import { useToast } from '../composables/useToast'
import { sanitizeKeyInput } from '../lib/key-normalize'
import { buildNodeShareLink, parseNodeShareLink } from '../lib/share-link'

const { showToast } = useToast()
import type { NodeFormData, NodeRelayMode } from '../types' // [新增] 引入刚刚定义的公共类型

const props = defineProps<{
  // [修改] 直接复用 NodeFormData，并补充 id (因为编辑时可能需要)
  modelValue?: NodeFormData
  isEdit?: boolean
  // [新增] 全局密钥配置：分享链接导入时比对密钥去重、编辑模式生成分享链接时兜底
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string }
}>()

const emit = defineEmits<{
  // [修改] 提交时直接抛出 NodeFormData 数据结构
  (e: 'submit', data: NodeFormData): void
  (e: 'cancel'): void
}>()

// [修改] 也可以顺手给 form 指定类型，获得更好的代码提示
const form = ref<NodeFormData>({
  name: '',
  domain: '',
  eciesPrivateKey: '',
  ecdsaPrivateKey: '',
  forceNoiseWss: false,
  incognitoMode: true, // 无痕模式默认开启
  relayMode: 'auto' // 中转模式默认跟随全局
})

// <select> 的 v-model 只产 string，用 computed 做一次收窄转换保证类型安全
const relayModeModel = computed<string>({
  get: () => form.value.relayMode ?? 'auto',
  set: (v) => { form.value.relayMode = v as NodeRelayMode }
})

const errors = ref({
  ecies: '',
  ecdsa: ''
})

const showAdvanced = ref(false)

watch(
  () => props.modelValue,
  (newVal) => {
    if (newVal) {
      form.value = {
        name: newVal.name || '',
        domain: newVal.domain || '',
        eciesPrivateKey: newVal.eciesPrivateKey || '',
        ecdsaPrivateKey: newVal.ecdsaPrivateKey || '',
        // [优化] 对于布尔值，推荐使用 ?? (空值合并运算符) 替代 ||
        forceNoiseWss: newVal.forceNoiseWss ?? false,
        incognitoMode: newVal.incognitoMode ?? true, // 无痕模式未配置时默认开启
        relayMode: newVal.relayMode ?? 'auto' // 中转模式未配置时跟随全局
      }
      // 如果编辑时已有密钥内容、开启了强制加密或配置了节点级中转，自动展开高级设置
      if (newVal.eciesPrivateKey || newVal.ecdsaPrivateKey || newVal.forceNoiseWss || (newVal.relayMode && newVal.relayMode !== 'auto')) {
        showAdvanced.value = true
      }
    } else {
      form.value = { name: '', domain: '', eciesPrivateKey: '', ecdsaPrivateKey: '', forceNoiseWss: false, incognitoMode: true, relayMode: 'auto' }
      showAdvanced.value = false
    }
    errors.value = { ecies: '', ecdsa: '' }
    // 🧹 切换/重开弹窗时重置分享链接框的接管状态：编辑模式重新回到实时镜像预览，
    //    上一节点留下的导入文本一并清掉（避免把他节点的旧链接当成本节点分享出去）
    shareImportText.value = ''
    importBoxTaken.value = false
  },
  { immediate: true }
)

const handleSubmit = () => {
  if (!form.value.name.trim() || !form.value.domain.trim()) {
    showToast('请填写节点名称和 Domain', 'info')
    return
  }

  const ecdsaResult = validatePemKey(form.value.ecdsaPrivateKey || '', 'ecdsa')
  if (!ecdsaResult.valid) {
    errors.value.ecdsa = ecdsaResult.error || '无效的 ECDSA 私钥'
    return
  } else {
    errors.value.ecdsa = ''
  }

  if (form.value.eciesPrivateKey) {
    const eciesResult = validatePemKey(form.value.eciesPrivateKey || '', 'ecies')
    if (!eciesResult.valid) {
      errors.value.ecies = eciesResult.error || '无效的 ECIES 私钥'
      return
    } else {
      errors.value.ecies = ''
    }
  }

  emit('submit', {
    ...form.value,
    // auto 归一化为缺省：落库不写冗余值，与历史节点数据保持一致
    relayMode: form.value.relayMode === 'auto' ? undefined : form.value.relayMode
  })
}

// 🔗 分享链接输入框（双用途、两种模式长驻顶部）：
//    添加模式＝粘贴 kisama://node?... 链接自动填充表单；
//    编辑模式额外兼任「🔗 复制分享链接」的手动复制载体——实时镜像当前表单生成的分享
//    链接，HTTP 页面 navigator.clipboard 不可用（剪贴板 API 仅限安全上下文）时全选后
//    Ctrl+C 手工复制得手。用户一旦人工输入/粘贴（接管），即转为纯导入框语义；
//    清空后自动解除接管，回到实时镜像。复用同一 <input>，不新增组件/锚点。
const shareImportText = ref('')
const importBoxTaken = ref(false)
const shareImportInputRef = ref<HTMLInputElement | null>(null)

// 密钥优先级（分享链接生成共用）：节点自身私钥优先，全局密钥兜底
const shareLinkKeyPair = () => ({
  ecdsaRaw: form.value.ecdsaPrivateKey?.trim() || props.globalConfig?.ecdsaPrivateKey || '',
  eciesRaw: form.value.eciesPrivateKey?.trim() || props.globalConfig?.eciesPrivateKey || ''
})

/** 编辑模式实时生成的分享链接（表单任意字段变更即时反映；仅编辑模式有意义） */
const editShareLink = computed(() => {
  if (!props.isEdit) return ''
  const { ecdsaRaw, eciesRaw } = shareLinkKeyPair()
  return buildNodeShareLink({
    name: form.value.name,
    domain: form.value.domain,
    ecdsaPrivateKey: ecdsaRaw ? sanitizeKeyInput(ecdsaRaw, 'ecdsa') : undefined,
    eciesPrivateKey: eciesRaw ? sanitizeKeyInput(eciesRaw, 'ecies') : undefined,
    forceNoiseWss: form.value.forceNoiseWss,
    incognitoMode: form.value.incognitoMode,
    relayMode: form.value.relayMode
  })
})

/** 输入框展示值：编辑模式未接管时镜像实时分享链接，其余场景跟随用户输入 */
const shareImportDisplay = computed(() => {
  if (props.isEdit && !importBoxTaken.value) return editShareLink.value
  return shareImportText.value
})

const handleImportTextInput = (e: Event) => {
  const val = (e.target as HTMLInputElement).value
  shareImportText.value = val
  // 清空输入框即解除接管（编辑模式回到实时镜像）；其余任何输入都算接管
  importBoxTaken.value = val.length > 0
}

const applyShareLink = (text: string): boolean => {
  const parsed = parseNodeShareLink(text)
  if (!parsed) return false
  form.value.name = parsed.name || form.value.name
  form.value.domain = parsed.domain
  // 密钥逐把与全局比对：与全局一致的钥匙不写入节点级字段（沿用全局密钥，避免冗余的两套密钥）
  const globalHit: string[] = []
  let wroteAdvanced = false
  if (parsed.ecdsaPrivateKey) {
    if (
      props.globalConfig?.ecdsaPrivateKey &&
      sanitizeKeyInput(parsed.ecdsaPrivateKey, 'ecdsa') === sanitizeKeyInput(props.globalConfig.ecdsaPrivateKey, 'ecdsa')
    ) {
      globalHit.push('ECDSA')
    } else {
      form.value.ecdsaPrivateKey = parsed.ecdsaPrivateKey
      wroteAdvanced = true
    }
  }
  if (parsed.eciesPrivateKey) {
    if (
      props.globalConfig?.eciesPrivateKey &&
      sanitizeKeyInput(parsed.eciesPrivateKey, 'ecies') === sanitizeKeyInput(props.globalConfig.eciesPrivateKey, 'ecies')
    ) {
      globalHit.push('ECIES')
    } else {
      form.value.eciesPrivateKey = parsed.eciesPrivateKey
      wroteAdvanced = true
    }
  }
  if (parsed.forceNoiseWss !== undefined) {
    form.value.forceNoiseWss = parsed.forceNoiseWss
    wroteAdvanced = true
  }
  if (parsed.incognitoMode !== undefined) form.value.incognitoMode = parsed.incognitoMode
  if (parsed.relayMode !== undefined) {
    form.value.relayMode = parsed.relayMode
    wroteAdvanced = true
  }
  // 仅当实际写入了高级字段（密钥/开关/中转）才展开高级设置
  if (wroteAdvanced) showAdvanced.value = true
  showToast(
    globalHit.length
      ? `已填充；${globalHit.join('/')}密钥与全局密钥一致，将沿用全局密钥`
      : '已从分享链接填充表单',
    'success'
  )
  return true
}

const handleImportInput = () => {
  const text = shareImportDisplay.value.trim()
  if (!text) return // 空输入直接忽略（避免重复触发时误报）
  // 编辑模式下解析的若正是“当前表单的实时链接”＝自应用（幂等无意义），直接跳过不弹提示
  if (props.isEdit && text === editShareLink.value.trim()) return
  if (!applyShareLink(text)) showToast('无法识别的节点分享链接', 'error')
  // 💡 解析成功也不清空原文：输入框兼作分享链接的手动复制载体（HTTP 剪贴板受限场景）
}

const handleImportPaste = (e: ClipboardEvent) => {
  const text = e.clipboardData?.getData('text') || ''
  if (!text) return
  importBoxTaken.value = true
  applyShareLink(text)
  // 💡 不 preventDefault、不清原文：粘贴后的链接文字自然留在输入框（手动复制载体），
  //    表单已同步填充；解析失败同样保留，用户可手动点「解析」或核对内容
}

/** 🌐 HTTPS 之外兜底：聚焦并全选上方分享链接框，用户 Ctrl+C 即得（不依赖剪贴板 API）。
 *     编辑模式未接管时框内正镜像实时链接；接管中被覆盖内容亦可接受（用户主动点了复制） */
const focusShareImportBox = (): void => {
  importBoxTaken.value = false
  shareImportText.value = ''
  nextTick(() => {
    const el = shareImportInputRef.value
    if (!el) return
    el.focus()
    el.select()
  })
}

// 🔗 编辑模式：生成分享链接并复制（剪贴板不可用→兜底全选上方输入框手工复制）
const handleCopyShareLink = async () => {
  const link = editShareLink.value
  if (!link) return
  const { ecdsaRaw, eciesRaw } = shareLinkKeyPair()
  try {
    await navigator.clipboard.writeText(link)
    showToast(
      ecdsaRaw || eciesRaw
        ? '分享链接已复制（含节点私钥，请妥善保管）'
        : '分享链接已复制（节点与全局均未配置私钥，链接仅含地址）',
      'success'
    )
  } catch {
    focusShareImportBox()
    const keyNote = ecdsaRaw || eciesRaw ? '（含节点私钥，请妥善保管）' : ''
    showToast(`浏览器剪贴板不可用（HTTP 页面受限），链接已在上输入框全选——按 Ctrl+C 手动复制${keyNote}`, 'info')
  }
}
</script>

<template>
  <form @submit.prevent="handleSubmit" class="node-form">
    <!-- 🔗 分享链接输入框（双用途、长驻）：添加＝粘贴链接自动填充表单；
         编辑＝实时镜像本节点分享链接（手动复制载体，剪贴板受限时不失效）+ 导入替换 -->
    <div class="share-import">
      <input
        ref="shareImportInputRef"
        :value="shareImportDisplay"
        type="text"
        data-ai-id="ai-nodeform-share-import"
        data-ai-sensitive="true"
        :placeholder="isEdit ? '实时预览本节点分享链接，可全选 Ctrl+C 手动复制；也可粘贴其他链接导入替换' : '粘贴 kisama:// 节点分享链接，自动填充下方表单'"
        :title="isEdit ? '双用途：实时预览本节点分享链接（HTTP 页面剪贴板受限时可全选 Ctrl+C 强制复制）；也可粘贴其他 kisama:// 链接导入替换表单' : '粘贴 kisama:// 节点分享链接，自动填充下方表单'"
        @keydown.enter.prevent
        @paste="handleImportPaste"
        @keyup.enter="handleImportInput"
        @input="handleImportTextInput"
      />
      <button type="button" class="btn secondary" data-ai-id="ai-nodeform-share-parse" @click="handleImportInput">解析</button>
    </div>

    <!-- 基础字段 -->
    <div class="form-grid">
      <div class="form-group">
        <label>节点名称 <span class="required">*</span></label>
        <input v-model="form.name" type="text" data-ai-id="ai-nodeform-name" placeholder="例如: 生产环境-01" required />
      </div>
      <div class="form-group">
        <label>Domain / URL <span class="required">*</span></label>
        <input v-model="form.domain" type="text" data-ai-id="ai-nodeform-domain" placeholder="agent.example.com 或 shz.al/~xxx" required />
        <span v-if="isShzDomain(form.domain)" class="shz-hint">
          🔄 shz.al 动态域名节点：实际连接地址将在每次同步时自动从该页面解析
        </span>
      </div>
    </div>

    <!-- 高级设置折叠按钮 (H5 风格) -->
    <button type="button" class="advanced-toggle" data-ai-id="ai-nodeform-advanced" @click="showAdvanced = !showAdvanced">
      <span class="toggle-label">
        <span class="toggle-icon">⚙️</span>
        高级设置 (密钥配置)
      </span>
      <span class="chevron">{{ showAdvanced ? '▲' : '▼' }}</span>
    </button>

    <!-- 高级设置内容 -->
    <Transition name="slide-fade">
      <div v-if="showAdvanced" class="advanced-content">
        
        <!-- [新增] 强制 Noise 加密开关 -->
        <div class="form-group checkbox-group">
          <label class="checkbox-label">
            <input type="checkbox" v-model="form.forceNoiseWss" data-ai-id="ai-nodeform-force-noise" />
            <span class="checkbox-text">强制在 WSS 下使用 Noise 加密连接全能终端</span>
          </label>
        </div>

        <!-- [新增] 无痕模式开关 -->
        <div class="form-group checkbox-group">
          <label class="checkbox-label">
            <input type="checkbox" v-model="form.incognitoMode" data-ai-id="ai-nodeform-incognito" />
            <span class="checkbox-text">无痕模式（开启后终端历史命令不写入磁盘，默认开启）</span>
          </label>
        </div>

        <!-- [新增] 节点级网络中转模式 -->
        <div class="form-group checkbox-group relay-wide">
          <label class="relay-label">网络中转模式</label>
          <select v-model="relayModeModel" data-ai-id="ai-nodeform-relay-mode" class="relay-select">
            <option value="auto">跟随全局设置（默认）</option>
            <option value="force">强制走中转站点池（适用于证书无效的 HTTPS 节点）</option>
            <option value="direct">强制直连（即使全局中转已开启）</option>
          </select>
          <span class="relay-hint">
            仅在「通用设置」录入过中转站点后可选强制中转；强制中转不会中转节点自身——中转池中与该节点域名相同的站点会被自动剔除。
          </span>
        </div>

        <div class="form-group">
          <label>ECDSA 私钥 <span class="optional">(签名认证，64 位 hex 短格式 / PKCS#8)</span></label>
          <textarea
            v-model="form.ecdsaPrivateKey"
            data-ai-id="ai-nodeform-ecdsa"
            placeholder="64 位 hex 短格式（tempkey?format=short 下发，粘贴 PEM 自动转换）"
            rows="2"
            :class="{ 'input-error': errors.ecdsa }"
          ></textarea>
          <span v-if="errors.ecdsa" class="error-message">{{ errors.ecdsa }}</span>
        </div>

        <div class="form-group">
          <label>ECIES 私钥 <span class="optional">(解密响应，支持 ECIES secp256k1，可选)</span></label>
          <textarea
            v-model="form.eciesPrivateKey"
            data-ai-id="ai-nodeform-ecies"
            placeholder="请输入 64 位 Hex 字符串 (例如: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855)"
            rows="4"
            :class="{ 'input-error': errors.ecies }"
          ></textarea>
          <span v-if="errors.ecies" class="error-message">{{ errors.ecies }}</span>
        </div>
      </div>
    </Transition>

    <div class="form-actions">
      <!-- 🔗 编辑模式：按节点自身优先、全局兜底生成分享链接 -->
      <button v-if="isEdit" type="button" class="btn secondary share-btn" data-ai-id="ai-nodeform-share" @click="handleCopyShareLink">
        🔗 复制分享链接
      </button>
      <button type="button" class="btn secondary" data-ai-id="ai-nodeform-cancel" @click="$emit('cancel')">取消</button>
      <button type="submit" class="btn primary" data-ai-id="ai-nodeform-submit">
        {{ isEdit ? '保存修改' : '添加节点' }}
      </button>
    </div>
  </form>
</template>

<style scoped>
.node-form {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 20px;
  margin-bottom: 4px;
}

@media (max-width: 480px) {
  .form-grid {
    grid-template-columns: 1fr;
    gap: 12px;
  }
}

.form-group {
  margin-bottom: 0;
}

/* 🔗 分享链接导入行（仅添加模式） */
.share-import {
  display: flex;
  gap: 10px;
  margin-bottom: 10px;
}

.share-import input {
  flex: 1;
  min-width: 0;
  padding: 8px 12px;
  border: 1px dashed var(--border-strong, #d8e0ea);
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text);
  font-size: 0.85rem;
}

.share-import input:focus {
  outline: none;
  border-color: var(--primary);
  border-style: solid;
}

/* 编辑模式分享按钮靠左，与右侧取消/保存分隔 */
.share-btn {
  margin-right: auto;
}

.required {
  color: var(--danger);
  margin-left: 2px;
}

.optional {
  font-size: 0.8rem;
  font-weight: 400;
  color: var(--muted);
  margin-left: 6px;
}

/* shz 动态域名识别提示 */
.shz-hint {
  display: block;
  margin-top: 6px;
  font-size: 0.8rem;
  color: var(--muted);
}

/* 高级设置折叠按钮 - H5 风格 */
.advanced-toggle {
  display: flex;
  justify-content: space-between;
  align-items: center;
  width: 100%;
  padding: 12px 0;
  margin: 12px 0 4px;
  background: transparent;
  border: none;
  border-top: 1px solid var(--border);
  cursor: pointer;
  font-size: 0.95rem;
  font-weight: 500;
  color: var(--primary);
  transition: opacity 0.15s;
}

.advanced-toggle:hover {
  opacity: 0.75;
}

.toggle-label {
  display: flex;
  align-items: center;
  gap: 8px;
}

.toggle-icon {
  font-size: 1.1rem;
}

.chevron {
  font-size: 0.75rem;
  color: var(--muted);
}

/* 高级设置内容：宽屏双列布局（两个密钥框并排）压缩整体高度，避免按钮被挤出视口 */
.advanced-content {
  display: grid;
  grid-template-columns: 1fr 1fr;
  align-items: start;
  gap: 16px;
  padding: 16px 18px;
  margin-bottom: 8px;
  background: var(--surface-2);
  border-radius: 18px;
  border: 1px solid var(--border);
}

/* 中转模式带说明文字，独占一整行 */
.relay-wide {
  grid-column: 1 / -1;
}

@media (max-width: 640px) {
  .advanced-content {
    grid-template-columns: 1fr;
  }
}

/* 新增：复选框容器样式 */
.checkbox-group {
  background: var(--card); /* 白色背景凸显层级 */
  padding: 12px 14px;
  border-radius: 12px;
  border: 1px solid var(--border, #eef2f6);
  transition: border-color 0.2s;
}

.checkbox-group:hover {
  border-color: var(--primary);
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 10px;
  cursor: pointer;
  margin: 0;
}

.checkbox-label input[type="checkbox"] {
  width: 18px;
  height: 18px;
  margin: 0;
  cursor: pointer;
  accent-color: var(--primary); /* 使用主题色 */
}

.checkbox-text {
  font-size: 0.9rem;
  font-weight: 500;
  color: var(--text-soft);
}

/* 节点级网络中转模式下拉 */
.relay-label {
  display: block;
  font-size: 0.9rem;
  font-weight: 500;
  color: var(--text-soft);
  margin-bottom: 8px;
}

.relay-select {
  width: 100%;
  padding: 8px 12px;
  border: 1px solid var(--border, #eef2f6);
  border-radius: 8px;
  background: var(--surface-2, transparent);
  color: var(--text);
  font-size: 0.85rem;
  cursor: pointer;
}

.relay-select:focus {
  outline: none;
  border-color: var(--primary);
}

.relay-hint {
  display: block;
  margin-top: 8px;
  font-size: 0.78rem;
  line-height: 1.5;
  color: var(--muted);
}

/* 过渡动画 */
.slide-fade-enter-active {
  transition: all 0.2s ease-out;
}
.slide-fade-leave-active {
  transition: all 0.15s ease-in;
}
.slide-fade-enter-from,
.slide-fade-leave-to {
  transform: translateY(-10px);
  opacity: 0;
}

/* 错误状态 */
.input-error {
  border-color: var(--danger) !important;
  background-color: var(--chip-offline-bg) !important;
}

.error-message {
  color: var(--danger);
  font-size: 0.8rem;
  margin-top: 6px;
  display: flex;
  align-items: center;
  gap: 4px;
}

.error-message::before {
  content: '⚠️';
  font-size: 0.9rem;
}

/* 底部按钮：粘性固定在弹窗可视区底部，内容再高也无需滚动即可见 */
.form-actions {
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: flex;
  justify-content: flex-end;
  gap: 12px;
  margin: 24px -24px 0; /* 负外边距横向铺满弹窗；纵向交给下方阴影补齐，避免负边距收缩粘性约束盒留缝 */
  padding: 16px 24px 24px;
  border-top: 1px solid var(--border);
  background: var(--card);
  /* 实心阴影向下延伸 30px：无论粘性钉住还是滚动到底，都盖住弹窗底部内边距
     （粘性元素不能越过表单底边，钉住时距弹窗内底边约有 25px 缝隙），
     杜绝表单文字从按钮条下方穿出显示 */
  box-shadow: 0 30px 0 0 var(--card);
}
</style>