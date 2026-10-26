<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue';
import { WebDavClient, loadWebDavConfig, saveWebDavConfig, clearWebDavConfig } from '../lib/webdav';
import { runConfigSync } from '../lib/configsync';
// ⚙️ 云同步自动轮询的开关与周期（session 本地运行态，读写走 task-daemon 单例）
import { taskDaemon } from '../lib/task-daemon';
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

// ⚙️ 云同步自动轮询开关与周期：与全局任务中心页脚「后台轮询」同款芯片摆法，
//    即改即生效（写 kisama_task_poll_prefs 并即时重启/停用循环）。同页原先只有
//    「立即同步/登录首同步」这类显式动作，这里补齐该页缺失的开关管辖入口。
//    cs 两个字段的唯一写入方是本组件，挂载时读一次 daemon（其 start() 已对账存储）即可，
//    无需在 visible 打开时再 hydrate。
const POLL_MINUTE_OPTIONS = [1, 2, 3, 5, 10, 15, 30, 60];
const csPolling = ref(taskDaemon.getPollPrefs().configSyncEnabled);
const csIntervalMin = ref(taskDaemon.getPollPrefs().configSyncIntervalMin);
const csToggleTitle = computed(() =>
  `⚡ 云同步自动轮询（周期 ${csIntervalMin.value} 分钟，另含「改动后数秒自动上云」与切页前冲刷）——开关为总闸：` +
  '关闭则三通道一并停止，重新开启时自动补一轮对齐；「☁️ 立即同步」与登录首同步为显式动作，不受本开关影响'
);
watch(csPolling, (on) => {
  taskDaemon.applyPollPrefs({ configSyncEnabled: on });
  showToast(
    on
      ? '已开启云同步自动轮询（启动即拉补齐停用期间积压的对齐）'
      : '已停用云同步自动轮询（周期/变更驱动/切页冲刷一并停止；☁️ 立即同步与登录不受影响）',
    on ? 'success' : 'info'
  );
});
watch(csIntervalMin, (min) => {
  taskDaemon.applyPollPrefs({ configSyncIntervalMin: min });
  showToast(`已应用：云同步周期改为每 ${min} 分钟一轮（下一节拍起生效）`, 'success');
});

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

// 🔗 分享链接导入：粘贴 kisama://dav?... 链接自动填充表单，后续仍走「测试连接 → 登录」校验链路。
// 💡 该输入框兼作「复制链接」的备用载体：HTTP 页面 navigator.clipboard 不可用（剪贴板 API
//    仅限安全上下文）时，分享链接会落在这里形成可全选、可 Ctrl+C 手工复制的纯文本；
//    因此解析成功后不再清空原文（清空会连带抹掉备用链接）。
const davImportText = ref('');
const davImportInputRef = ref<HTMLInputElement | null>(null);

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
  if (!text) return; // 空输入直接忽略（避免重复触发时误报）
  if (!applyDavShareLink(text)) showToast('无法识别的 WebDAV 分享链接', 'error');
  // 💡 解析成功也不清空原文：输入框兼作备用复制链接的可见载体（HTTP 页面剪贴板受限场景）
};

const handleDavImportPaste = (e: ClipboardEvent) => {
  const text = e.clipboardData?.getData('text') || '';
  if (!text) return;
  applyDavShareLink(text);
  // 💡 不 preventDefault、不清原文：粘贴后的链接文字留在输入框（备用复制载体），被覆盖的
  //    表单值已填充；解析失败同样保留，用户可手动点「解析」或核对内容
};

/** 🌐 HTTPS 之外兜底：把分享链接置入下方导入输入框并全选聚焦，用户 Ctrl+C 即得（不依赖剪贴板 API） */
const backupLinkToImportBox = (link: string): void => {
  davImportText.value = link;
  nextTick(() => {
    const el = davImportInputRef.value;
    if (!el) return;
    el.focus();
    el.select();
  });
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
    // 🌐 navigator.clipboard 仅在安全上下文可用（HTTP 面板/受限浏览器）——兜底把链接置入
    //    下方导入输入框（自动全选聚焦），Ctrl+C 手工复制即可，无需任何权限
    backupLinkToImportBox(link);
    showToast('浏览器剪贴板不可用（HTTP 页面受限），链接已置入下方输入框——全选后 Ctrl+C 手动复制（含账号密码明文，请妥善保管）', 'info');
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

        <!-- ⚙️ 云同步自动轮询开关与周期：仅在已登录时展示（未登录引擎本就零开销跳过）；
             与全局任务中心页脚「后台轮询」同款芯片摆法，即改即生效（设备本地设置） -->
        <div v-if="loggedIn" class="sync-poll-row animate-fade">
          <label class="daemon-poll-toggle" :title="csToggleTitle">
            <input
              v-model="csPolling"
              type="checkbox"
              data-ai-id="ai-webdav-cs-toggle"
            />
            <span>{{ csPolling ? '⚡ 云同步自动轮询：进行中' : '⏸️ 云同步自动轮询：已停用' }}</span>
          </label>
          <label
            class="daemon-poll-toggle daemon-interval-box"
            title="⏱️ 云同步周期轮询间隔（可调）：选择即生效重排节拍，欠账时间戳保留；「改动后数秒自动上云」不受此周期影响"
          >
            <span>⏱️</span>
            <select
              v-model.number="csIntervalMin"
              data-ai-id="ai-webdav-cs-interval"
              class="daemon-interval-select"
              :disabled="!csPolling"
            >
              <option v-for="m in POLL_MINUTE_OPTIONS" :key="m" :value="m">每 {{ m }} 分钟</option>
            </select>
          </label>
          <span class="sync-poll-hint">变更即时上云、登录首同步与「☁️ 立即同步」不受开关影响</span>
        </div>

        <p class="hint">用于配置文件的云端备份与同步。账号与密码仅保存在本机浏览器中，不会上传到任何第三方。</p>

        <!-- 🔗 分享链接导入：粘贴 kisama:// WebDAV 链接自动填充表单；
             💡 兼作「分享链接」的备用复制载体（HTTP 页面剪贴板受限时链接自动落在这里，
             全选 Ctrl+C 手工复制），故解析后不清空原文 -->
        <div class="share-import">
          <input
            ref="davImportInputRef"
            v-model="davImportText"
            type="text"
            placeholder="粘贴 kisama:// WebDAV 分享链接，自动填充下方表单"
            title="粘贴导入；兼作复制链接备用区——剪贴板受限（HTTP 页面）时「🔗 分享链接」会把链接置入此处，全选后 Ctrl+C 即可"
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

/* ⚙️ 云同步自动轮询芯片行：开关 + 周期选择器 + 静态说明（观感对齐全局任务中心页脚） */
.sync-poll-row {
  display: flex;
  align-items: center;
  gap: 8px 10px;
  flex-wrap: wrap;
  margin: 0 0 12px;
}
.sync-poll-hint {
  font-size: 0.75rem;
  color: var(--muted);
}
.daemon-poll-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  font-size: 0.8rem;
  color: var(--text);
  background: var(--surface-3);
  border: 1px solid var(--border);
  border-radius: 999px;
  cursor: pointer;
  user-select: none;
}
.daemon-poll-toggle input {
  flex-shrink: 0;
  cursor: pointer;
}
.daemon-poll-toggle.paused {
  color: var(--muted);
  background: transparent;
  border-style: dashed;
}
.daemon-interval-box {
  gap: 4px;
}
.daemon-interval-select {
  background: transparent;
  border: none;
  color: inherit;
  font: inherit;
  font-size: 0.8rem;
  cursor: pointer;
  padding: 0 2px;
  outline: none;
  max-width: 120px;
}
.daemon-interval-select:disabled {
  cursor: not-allowed;
  opacity: 0.65;
}
.daemon-interval-select option {
  color: var(--text);
  background: var(--surface-2);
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
  /* ⚙️ 云同步轮询芯片行：窄屏下说明文字独占一行，控件达到 36px 触控目标 */
  .sync-poll-row { gap: 6px; }
  .sync-poll-hint { flex-basis: 100%; }
  .daemon-poll-toggle { min-height: 36px; }
  .daemon-interval-select { min-height: 36px; min-width: 128px; }
}
</style>
