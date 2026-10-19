<script setup lang="ts">
import { ref, watch } from 'vue';
import { WebDavClient, loadWebDavConfig, saveWebDavConfig, clearWebDavConfig } from '../lib/webdav';
import { runConfigSync } from '../lib/configsync';
import { readProxyConfig } from '../lib/proxy-health';
import { buildWebDavShareLink, parseWebDavShareLink } from '../lib/share-link';
import { useToast } from '../composables/useToast';

const { showToast } = useToast();

const props = defineProps<{
  visible: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void;
  (e: 'changed'): void;
  (e: 'logged-in'): void;
}>();

const form = ref({ serverUrl: '', username: '', password: '', basePath: '', proxyDomain: '' });
const showPassword = ref(false);
const testing = ref(false);
const loggedIn = ref(false);
// 高级设置折叠态：中转域名（CORS 解除）
const showAdvanced = ref(false);
// 与「⚙️ 设置 → 全局网络中转配置」联动的候选域名列表
const proxyPresets = ref<string[]>([]);
// 已登录横幅展示的地址：只在「登录通过校验」那一刻更新，
// 不与表单输入框实时联动，避免编辑未保存的地址误导登录状态显示
const loggedInServer = ref('');
// 最近一次「测试连接」成功的时间戳；0 表示尚无有效结果。
// 登录时可复用该结果免二次校验，任一参数被改动后立即失效，重新走真实校验
const testPassedAt = ref(0);

// 每次打开弹窗时回填已保存的配置，并刷新登录态
watch(() => props.visible, (val) => {
  if (!val) return;
  const saved = loadWebDavConfig();
  form.value = {
    serverUrl: saved?.serverUrl ?? '',
    username: saved?.username ?? '',
    password: saved?.password ?? '',
    basePath: saved?.basePath ?? '',
    proxyDomain: saved?.proxyDomain ?? '',
  };
  loggedIn.value = !!saved;
  loggedInServer.value = saved?.serverUrl ?? '';
  showAdvanced.value = !!saved?.proxyDomain;
  testPassedAt.value = 0;

  // 读取「设置 → 全局网络中转配置」维护的中转域名池，供下拉联想选择
  const parsed = readProxyConfig();
  proxyPresets.value = Array.isArray(parsed?.domains) ? parsed.domains : [];
});

const buildClient = (): WebDavClient =>
  new WebDavClient({
    serverUrl: form.value.serverUrl.trim(),
    username: form.value.username.trim(),
    password: form.value.password,
    basePath: form.value.basePath.trim(),
    proxyDomain: form.value.proxyDomain.trim(), // 🔁 测试连接必须与登录后的真实链路一致（含 CORS 中转）
  });

const validate = (): string => {
  const url = form.value.serverUrl.trim();
  if (!url) return '请填写服务器地址';
  if (!/^https?:\/\//i.test(url)) return '服务器地址必须以 http(s):// 开头';
  return '';
};

// 任一参数被编辑后立即失效测试缓存，确保登录校验永远针对当前表单内容
watch(form, () => { testPassedAt.value = 0; }, { deep: true });

/** 用当前表单参数真实探测一次远端（不落盘） */
const handleTest = async () => {
  const err = validate();
  if (err) {
    showToast(`❌ ${err}`, 'error');
    return;
  }
  testing.value = true;
  try {
    await buildClient().testConnection();
    testPassedAt.value = Date.now();
    showToast('✓ 连接成功，WebDAV 服务可达', 'success');
  } catch (e: any) {
    showToast(`连接失败: ${e.message || e}`, 'error');
  } finally {
    testing.value = false;
  }
};

/** 登录 = 先真实校验连接，校验通过才允许保存；随后交由父组件执行首次云端配置同步 */
const handleLogin = async () => {
  const err = validate();
  if (err) {
    showToast(`❌ ${err}`, 'error');
    return;
  }
  // 💡 刚点过「测试连接」且参数未再改动 → 复用结果，免二次校验；
  //    否则（含测试失败/未测过/参数有改动）登录前必须真实校验一次
  if (testPassedAt.value === 0) {
    testing.value = true;
    try {
      await buildClient().testConnection();
      testPassedAt.value = Date.now();
    } catch (e: any) {
      showToast(`连接校验失败，已阻止保存: ${e.message || e}`, 'error');
      return;
    } finally {
      testing.value = false;
    }
  } else {
    showToast('⚡ 参数未变，已复用刚才的连接测试结果', 'info');
  }
  saveWebDavConfig({
    serverUrl: form.value.serverUrl.trim(),
    username: form.value.username.trim(),
    password: form.value.password,
    basePath: form.value.basePath.trim(),
    proxyDomain: form.value.proxyDomain.trim(),
  });
  loggedIn.value = true;
  loggedInServer.value = form.value.serverUrl.trim();
  emit('changed');
  showToast('🎉 登录成功，正在执行首次云端配置同步...', 'success');
  emit('logged-in');
  emit('update:visible', false);
};

const handleLogout = () => {
  clearWebDavConfig();
  loggedIn.value = false;
  emit('changed');
  showToast('已退出登录并清除本地保存的 WebDAV 配置', 'info');
};

// ☁️ 立即同步：怀疑双机配置分叉时的人工一键收敛入口
// （平时靠变更即触发/定时轮询，此按钮用于"我现在就要对齐"的场景）
const syncingNow = ref(false);
const handleSyncNow = async () => {
  if (syncingNow.value) return;
  syncingNow.value = true;
  try {
    const outcome = await runConfigSync({ notify: (message, type) => showToast(message, type ?? 'info') });
    if (outcome === 'in-sync') showToast('✓ 云端与本机配置已一致', 'success');
    else if (outcome === 'busy') showToast('⏳ 上一轮同步尚未结束，请稍后再试', 'info');
    emit('changed'); // 同步结果会更新链路健康状态，刷新头部按钮展示
  } finally {
    syncingNow.value = false;
  }
};

// 🔗 分享链接导入：粘贴 kisama://dav?... 链接自动填充表单，后续仍走「测试连接 → 登录」校验链路
const davImportText = ref('');

const applyDavShareLink = (text: string): boolean => {
  const parsed = parseWebDavShareLink(text);
  if (!parsed) return false;
  form.value.serverUrl = parsed.serverUrl;
  form.value.username = parsed.username || '';
  form.value.password = parsed.password || '';
  form.value.basePath = parsed.basePath || '';
  form.value.proxyDomain = parsed.proxyDomain || '';
  if (parsed.proxyDomain) showAdvanced.value = true;
  testPassedAt.value = 0;
  showToast('已从分享链接填充，请测试连接后登录', 'success');
  return true;
};

const handleDavImport = () => {
  const text = davImportText.value.trim();
  if (!text) return; // 空输入直接忽略（避免重复触发时误报“无法识别”）
  if (applyDavShareLink(text)) {
    davImportText.value = '';
  } else {
    showToast('无法识别的 WebDAV 分享链接', 'error');
  }
};

const handleDavImportPaste = (e: ClipboardEvent) => {
  const text = e.clipboardData?.getData('text') || '';
  if (!text) return;
  if (applyDavShareLink(text)) {
    davImportText.value = '';
    e.preventDefault();
  }
  // 解析失败不拦截粘贴：原文留在输入框，用户可手动点「解析」或核对内容
};

// 🔗 分享：把已登录保存的 WebDAV 配置生成分享链接复制（含账号密码明文）
const handleCopyDavShareLink = async () => {
  const saved = loadWebDavConfig();
  if (!saved) return;
  const link = buildWebDavShareLink(saved);
  try {
    await navigator.clipboard.writeText(link);
    showToast('分享链接已复制（含账号密码明文，请妥善保管）', 'success');
  } catch {
    showToast('复制失败，请检查浏览器剪贴板权限', 'error');
  }
};
</script>

<template>
  <Transition name="modal">
    <div v-if="visible" class="modal-overlay" @click.self="emit('update:visible', false)">
      <div class="modal-content" style="max-width: 680px;">
        <div class="modal-header">
          <h3>{{ loggedIn ? '☁️ 云同步账号' : '🔑 登录 WebDAV' }}</h3>
          <button class="btn icon" @click="emit('update:visible', false)">×</button>
        </div>

        <div class="quick-actions" v-if="loggedIn">
          <span>✅ 已登录：{{ loggedInServer }}</span>
          <div class="quick-actions-btns">
            <!-- 🔗 分享：已登录配置生成 kisama:// WebDAV 分享链接 -->
            <button class="btn secondary btn-sm" title="复制含账号密码的分享链接，对方面板可直接粘贴导入" @click="handleCopyDavShareLink">
              🔗 分享链接
            </button>
            <!-- ☁️ 立即同步：人工一键收敛（怀疑双机配置分叉时使用） -->
            <button class="btn secondary btn-sm" :disabled="syncingNow" title="立即与云端核对并合并配置" @click="handleSyncNow">
              {{ syncingNow ? '⏳ 同步中...' : '☁️ 立即同步' }}
            </button>
            <button class="btn secondary btn-sm" @click="handleLogout">退出登录</button>
          </div>
        </div>

        <p class="hint">用于配置文件的云端备份与同步。账号与密码仅保存在本机浏览器中，不会上传到任何第三方。</p>

        <!-- 🔗 分享链接导入：粘贴 kisama:// WebDAV 链接自动填充表单 -->
        <div class="share-import">
          <input
            v-model="davImportText"
            type="text"
            placeholder="粘贴 kisama:// WebDAV 分享链接，自动填充下方表单"
            @paste="handleDavImportPaste"
            @keyup.enter="handleDavImport"
          />
          <button class="btn secondary" @click="handleDavImport">解析</button>
        </div>

        <div class="grid-form">
          <!-- 第一行：服务器地址 + 远端目录 -->
          <div class="form-row">
            <div class="form-group">
              <label>服务器地址</label>
              <input v-model="form.serverUrl" placeholder="https://dav.example.com/dav/" />
            </div>
            <div class="form-group">
              <label>远端目录（可选）</label>
              <input v-model="form.basePath" placeholder="/kisama/configs" />
            </div>
          </div>

          <!-- 第二行：账号 + 密码 -->
          <div class="form-row">
            <div class="form-group">
              <label>账号</label>
              <input v-model="form.username" placeholder="user@example.com" autocomplete="username" />
            </div>
            <div class="form-group">
              <label>密码 / 应用密码</label>
              <div class="input-wrap">
                <input
                  v-model="form.password"
                  :type="showPassword ? 'text' : 'password'"
                  placeholder="部分网盘需使用应用密码"
                  autocomplete="current-password"
                />
                <a class="pw-toggle" @click.prevent="showPassword = !showPassword">{{ showPassword ? '🙈 隐藏' : '👁 显示' }}</a>
              </div>
            </div>
          </div>
        </div>

        <!-- 高级设置：CORS 中转域名 -->
        <div class="toggle-link" @click="showAdvanced = !showAdvanced">
          {{ showAdvanced ? '▼ 收起高级设置' : '▶ 高级设置（CORS 中转）' }}
        </div>
        <div v-if="showAdvanced" class="advanced-panel animate-fade">
          <div class="form-group" style="margin-bottom: 0;">
            <label>中转域名（可选，留空直连）</label>
            <input
              v-model="form.proxyDomain"
              list="webdav-proxy-presets"
              placeholder="例如 https://relay.example.com"
            />
            <datalist id="webdav-proxy-presets">
              <option v-for="d in proxyPresets" :key="d" :value="d" />
            </datalist>
            <p class="forward-preview">
              转发格式：{{ form.proxyDomain.trim() || 'https://<中转域名>' }}/kisamaproxy/{{ form.serverUrl.trim() || 'https://<WebDAV地址>' }}
            </p>
          </div>
        </div>

        <div class="modal-footer">
          <button class="btn secondary" @click="handleTest" :disabled="testing">
            {{ testing ? '⏳ 测试中...' : '🔌 测试连接' }}
          </button>
          <button class="btn primary" @click="handleLogin" :disabled="testing">
            {{ testing ? '⏳ 校验中...' : '🔑 登录' }}
          </button>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
/* 已登录横幅右侧按钮组：分享 + 退出登录 */
.quick-actions-btns {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
}

/* 🔗 分享链接导入行 */
.share-import {
  display: flex;
  gap: 10px;
  margin-bottom: 14px;
}

.share-import input {
  flex: 1;
  min-width: 0;
  padding: 8px 12px;
  border: 1px dashed var(--border-strong, #d8e0ea);
  border-radius: var(--radius-sm, 8px);
  background: var(--surface-2);
  color: var(--text);
  font-size: 0.85rem;
}

.share-import input:focus {
  outline: none;
  border-color: var(--primary);
  border-style: solid;
}

/* 双列行布局：同一行的表单项平分宽度 */
.form-row {
  display: flex;
  gap: 14px;
}
.form-row .form-group {
  flex: 1;
  min-width: 0;
}

/* 密码框内嵌显示/隐藏切换，避免占用独立一行导致与账号栏错位 */
.input-wrap {
  position: relative;
}
.input-wrap input {
  padding-right: 64px;
}
.pw-toggle {
  position: absolute;
  right: 12px;
  top: 50%;
  transform: translateY(-50%);
  font-size: 0.75rem;
  color: var(--primary);
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
}
.pw-toggle:hover {
  opacity: 0.8;
}

/* 高级设置折叠面板 */
.advanced-panel {
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 14px;
  margin-top: 4px;
}
.forward-preview {
  font-size: 0.75rem;
  color: var(--muted);
  margin-top: 8px;
  margin-bottom: 0;
  word-break: break-all;
  font-family: 'SF Mono', 'Menlo', monospace;
}

@media (max-width: 560px) {
  /* 窄屏回落为单列，避免挤压 */
  .form-row {
    flex-direction: column;
    gap: 0;
  }
}
</style>
