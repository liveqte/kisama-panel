<script lang="ts">
// 💾 会话级路径记忆：节点实际域名 → 最近一次浏览的目录。
// 模块级单例 —— FileManager 在 App.vue 中 v-if 真卸载，实例级 currentPath 关闭即销毁，
// 必须放模块作用域才能在重开时取回；刻意不落 localStorage，刷新页面即清零（临时记录）
const lastPathByDomain = new Map<string, string>()
</script>

<script setup lang="ts">
import { ref, shallowRef, computed, watch, nextTick, type Ref } from 'vue'
import { AgentClient, createClientForNode, effectiveNodeDomain, summarizeFileMutationResponse, summarizeFileDeleteResponse, summarizeFileAuthorityResponse, type FileAuthQueryResponse, type FileOperationSummary } from '../lib/agent-client'
import { assertUploadResponse, getUploadChunkSize, uploadFileInChunks } from '../lib/upload-chunk'
import { useDirPicker, getParentPath, normalizePanelPath, getBaseName, isAbsoluteRootPath } from '../composables/useDirPicker'
import { isVersionAtLeast } from '../lib/version'
import { formatBytes } from '../lib/format'
import type { AgentNode } from '../types'
import DialogModal from './DialogModal.vue'
import FileViewer from './FileViewer.vue'
import { isMobile, isTouch } from '../composables/useViewport'

// 💡 ✨【核心更替：对接全局组合式通知】
import { useToast } from '../composables/useToast'
const { showToast } = useToast()

const props = defineProps<{
  node: AgentNode
  visible: boolean
  globalConfig?: { ecdsaPrivateKey?: string; eciesPrivateKey?: string }
}>()

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void
  (e: 'close'): void
}>()

const isUploading = ref(false)
const uploadProgress = ref(0)
const currentChunk = ref(0)
const totalChunksCount = ref(0)
const uploadSpeed = ref('')

// 💡 shallowRef：AgentClient 是含私有字段的类实例，ref 的深解包会破坏其类型；
//    客户端对象也无需深层响应式
const client = shallowRef<AgentClient | null>(null)
const lastNodeDomain = ref<string>('')
const loading = ref(false)
const loadError = ref('')
const currentPath = ref('./')
const pathHistory = ref<string[]>([])
const files = ref<any[]>([])
const selectedFiles = ref<Set<string>>(new Set())
const agentVersion = ref<string>('')

const isQueryingAuth = ref(false)
const authDetails = ref<{ readable?: boolean; writable?: boolean; executable?: boolean; mount_readonly?: boolean }>({})
const editableContent = ref('')

const isPreviewEditable = computed(() => {
  if (!fileContentPath.value) return false
  const name = getBaseName(fileContentPath.value)
  const ext = name.split('.').pop()?.toLowerCase() || ''
  
  // 🎯 1. 新增：特殊系统配置文件名全量绝对匹配（不区分大小写，完美支持 .bashrc 等隐藏文件）
  const textNames = [
    '.bashrc', '.bash_profile', '.profile', '.zshrc', '.zprofile',
    '.gitignore', '.dockerignore', 'dockerfile', 'makefile'
  ]
  if (textNames.includes(name.toLowerCase())) return true

  // 📝 2. 传统文件后缀名匹配
  const textExts = [
    'txt', 'md', 'markdown', 'js', 'ts', 'vue', 'py', 'json',
    'css', 'html', 'htm', 'xml', 'yaml', 'yml', 'sh', 'bash', 'bashrc',
    'log', 'conf', 'ini', 'env', 'go', 'rs', 'php', 'java'
  ]
  return textExts.includes(ext)
})

const previewTitle = computed(() => {
  const name = getBaseName(fileContentPath.value)
  return name ? `${name} 文件内容预览` : '文件内容预览'
})

type MediaKind = 'image' | 'video' | 'audio'

const imageExts = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif']
const videoExts = ['mp4', 'webm', 'mkv', 'mov', 'avi', 'm4v', 'ogv']
const audioExts = ['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'opus']

function getMediaKind(name: string): MediaKind | null {
  const ext = name.split('.').pop()?.toLowerCase() || ''
  if (imageExts.includes(ext)) return 'image'
  if (videoExts.includes(ext)) return 'video'
  if (audioExts.includes(ext)) return 'audio'
  return null
}

const showFileViewer = ref(false)
const viewerSrc = ref('')
const viewerName = ref('')
const viewerKind = ref<MediaKind>('image')

async function viewMediaFile(file: any, kind: MediaKind) {
  if (file.size > 200 * 1024 * 1024) {
    showToast('文件大于200MB，无法预览', 'info')
    return
  }
  try {
    loading.value = true
    const res = await client.value!.downloadFile(file.path)
    if (viewerSrc.value) URL.revokeObjectURL(viewerSrc.value)
    viewerSrc.value = URL.createObjectURL(res.blob)
    viewerName.value = file.name
    viewerKind.value = kind
    showFileViewer.value = true
  } catch (err: any) {
    showToast(`读取失败: ${err.message}`, 'error')
  } finally {
    loading.value = false
  }
}

watch(showFileViewer, (val) => {
  if (!val && viewerSrc.value) {
    URL.revokeObjectURL(viewerSrc.value)
    viewerSrc.value = ''
  }
})

function openPreview(file: any) {
  const kind = getMediaKind(file.name)
  if (kind) {
    viewMediaFile(file, kind)
  } else {
    viewFileContent(file)
  }
}

const showNewFolderDialog = ref(false)
const showRenameDialog = ref(false)
const showPermissionDialog = ref(false)
const showFileContentDialog = ref(false)
const showNewFileEditor = ref(false)
const newFileNameEditor = ref('')
const newFileContentEditor = ref('')
// 新建文件 / 文件内容编辑两个弹窗共用同一套编辑器视觉，全屏状态共用（打开时重置）
// 📱 移动端编辑器默认全屏（large 形态下 body 有 min-width，窄屏不可用；可随时切换回窗口形态）
const editorFullscreen = ref(isMobile.value)

const newFolderName = ref('')
const renameTarget = ref<any>(null)
const newName = ref('')
const permissionTarget = ref<any>(null)
const permissionMode = ref('')
const fileContent = ref('')
const fileContentPath = ref('')

function contentStats(s: string) {
  return { lines: s.length === 0 ? 0 : s.split('\n').length, chars: s.length }
}
const newFileStats = computed(() => contentStats(newFileContentEditor.value))
const previewStats = computed(() => contentStats(isPreviewEditable.value ? editableContent.value : fileContent.value))

// 代码编辑器式行号栏：按行数生成 1..N 文本，滚动时与编辑区同步（编辑区已关闭软换行保证逐行对齐）
const newFileGutter = ref<HTMLElement | null>(null)
const previewGutter = ref<HTMLElement | null>(null)

function gutterText(lines: number): string {
  const nums: number[] = []
  for (let i = 1; i <= lines; i++) nums.push(i)
  return nums.join('\n')
}
function onEditorScroll(e: Event, gutter: HTMLElement | null) {
  if (gutter) gutter.scrollTop = (e.target as HTMLElement).scrollTop
}

const isDirectory = (file: any) => String(file?.type ?? '').trim().toLowerCase() === 'dir' || String(file?.type ?? '').trim().toLowerCase() === 'directory'

// 📦 ZIP 压缩/解压（/api/file/zip、/api/file/unzip）：0.5.4 起各语言版本（php/go/py）均可用
const canArchive = computed(() => isVersionAtLeast(agentVersion.value, '0.5.4'))
const isZipFile = (file: any) => !isDirectory(file) && (file.name || '').toLowerCase().endsWith('.zip')

async function saveNewFile() {
  const filename = newFileNameEditor.value.trim();
  const content = newFileContentEditor.value;
  const targetDir = currentPath.value;

  if (!filename) {
    showToast('文件名不能为空', 'error');
    return;
  }

  showNewFileEditor.value = false;

  try {
    await assertWritableTarget(targetDir)
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const res = await client.value!.uploadFileRaw({
      path: targetDir,
      filename: filename,
      content: blob
    });
    assertUploadResponse(res, true, '探针接收裸流异常');
    showToast(`文件 “${filename}” 创建成功`, 'success');
    refresh(); 
  } catch (err: any) {
    showToast(`创建失败: ${err.message || '网络或网关故障'}`, 'error');
    console.error('Upload failed:', err);
  }
}

// 📂 剪切/复制目标目录选择：共用一个动态弹窗（标题/确认文案随模式切换），导航逻辑走 useDirPicker
const destPicker = useDirPicker(() => client.value, (m) => showToast(m, 'error'))
const { currentPath: destPath, entries: destEntries, selectedDest: destSelected, goUp: destGoUp, enter: destEnter } = destPicker
const destDirs = computed(() => destEntries.value.filter(f => isDirectory(f)))

const showDestDialog = ref(false)
const destMode = ref<'cut' | 'copy' | 'unzip'>('cut')
const destTargets = ref<any[]>([])

const destDialogTitle = computed(() => destMode.value === 'cut' ? '选择目标目录' : destMode.value === 'unzip' ? '选择解压目标目录' : '复制到目录')
const destConfirmText = computed(() => destMode.value === 'cut' ? '移动到此处' : destMode.value === 'unzip' ? '解压到此处' : '复制到此处')

async function openDestPicker(mode: 'cut' | 'copy', targets: any[]) {
  destMode.value = mode
  destTargets.value = targets
  await destPicker.open(currentPath.value)
  showDestDialog.value = true
}

const sortKey = ref<'name' | 'size' | 'mode'>('mode')
const sortAsc = ref(false)

// 🌟 会话模式（以代理端 x-encrypted 模式位为准）：'unknown' | 'encrypted' | 'plain' | 'debug'
// doFetch 在首次 baseinfo 响应时嗅探模式头。isPlaintextMode/isPlainAuthMode 是实例上的
// 非响应式属性，computed 依赖 non-reactive 会被缓存不刷新，因此握手完成后主动落入响应式 ref。
const connMode = ref<'unknown' | 'encrypted' | 'plain' | 'debug'>('unknown')

const encryptionStatus = computed(() => {
  if (!client.value) return '未连接'
  // 🌟 以代理端 x-encrypted 模式位为准：DEBUG / plain 均为明文会话，醒目提示
  if (connMode.value === 'debug') return '🔓 明文会话 (DEBUG)'
  if (connMode.value === 'plain') return '🔓 明文会话 (plain)'
  return client.value?.Encryption ? '🔒 加密会话' : '🔓 明文会话'
})

/** 会话要素（版本/模式位）落定展示态：首个成功响应或预热会话后调用，驱动状态徽章显示 */
function syncSessionDisplayState() {
  if (!client.value) return
  if (client.value.knownAgentVersion) agentVersion.value = client.value.knownAgentVersion
  if (client.value.isPlaintextMode) connMode.value = 'debug'
  else if (client.value.isPlainAuthMode) connMode.value = 'plain'
  else connMode.value = 'encrypted'
}

async function initClient() {
  client.value = createClientForNode(props.node, props.globalConfig, { timeout: 600000 })
  // 🔀 零预备请求策略：不再预热 /api/baseinfo —— 会话新鲜（工厂按 lastConnected 预热/共享
  //    会话归档命中）时首个请求直达，0 条多余请求；缺会话/过期无法解密时 AgentClient 内部
  //    单飞补握手并重试一次，调用方无感。版本与模式位随预热会话/首个响应落定
  //    （loadFiles 成功后同步展示态）。
  syncSessionDisplayState()
}

async function loadFiles(path?: string) {
  if (!client.value) return
  const targetPath = normalizePanelPath(path ?? currentPath.value)
  loading.value = true
  loadError.value = ''
  try {
    const res = await client.value.listFiles(targetPath, false)
    assertFileResponseOk(res, '代理端未返回目录状态')
    // 版本/模式位随首个成功响应落定（响应头嗅探或预热会话），同步展示态
    syncSessionDisplayState()
    files.value = res.files || []
    currentPath.value = targetPath
    updatePathHistory(targetPath)
    selectedFiles.value.clear()
  } catch (err: any) {
    console.error(`[FileManager] 请求失败:`, err)
    loadError.value = err.message || '未知错误'
    showToast(`加载目录失败: ${loadError.value}`, 'error')
  } finally {  // 🎯 修正为 finally
    loading.value = false
  }
}

// 面包屑历史：根内沿用 './a/b'；根外保留 '../' 分段（'./' → '..' → '../..'）；
// 绝对路径按 '/' / 'C:/' 分段。数组项即点击后传给 loadFiles 的路径。
function updatePathHistory(fullPath: string) {
  const normalized = normalizePanelPath(fullPath)
  if (normalized === './') {
    pathHistory.value = ['./']
    return
  }
  const paths: string[] = []
  const driveMatch = normalized.match(/^([A-Za-z]:)\//)
  if (driveMatch) {
    const prefix = `${driveMatch[1]}/`
    const segs = normalized.slice(prefix.length).split('/').filter(Boolean)
    let acc = prefix
    paths.push(prefix)
    for (const seg of segs) {
      acc = acc.endsWith('/') ? acc + seg : `${acc}/${seg}`
      paths.push(acc)
    }
  } else if (normalized.startsWith('/')) {
    const segs = normalized.slice(1).split('/').filter(Boolean)
    let acc = ''
    paths.push('/')
    for (const seg of segs) {
      acc += `/${seg}`
      paths.push(acc)
    }
  } else {
    const segs = normalized.startsWith('./') ? normalized.slice(2).split('/') : normalized.split('/')
    let rel = ''
    paths.push('./')
    for (const seg of segs) {
      if (!seg) continue
      rel = rel ? `${rel}/${seg}` : seg
      paths.push(rel === '..' || rel.startsWith('../') ? rel : `./${rel}`)
    }
  }
  pathHistory.value = paths
}

function pathCrumbLabel(part: string): string {
  if (part === './' || part === '.') return '.'
  if (part === '/') return '根目录'
  if (/^[A-Za-z]:\/$/.test(part)) return part.slice(0, 2)
  return part.split('/').filter(Boolean).pop() || part
}

// 🧭 路径直达跳转：点击面包屑 ✏️ 图标或空白处，原位变输入框，回车直达
const showPathInput = ref(false)
const pathInput = ref('')
const pathInputRef = ref<HTMLInputElement | null>(null)

function openPathInput() {
  pathInput.value = currentPath.value
  showPathInput.value = true
  nextTick(() => {
    pathInputRef.value?.focus()
    pathInputRef.value?.select()
  })
}

function cancelPathInput() {
  showPathInput.value = false
}

// 兼容多种输入习惯：/var/www、var/www、./var/www、../outside、/var/www/html/..。
// FILE_ROOT 仅作相对路径基准：根内归一化为 './' 前缀相对路径，根外保留 '../' 前导段，
// 绝对路径保留 '/' / 'C:/' 系统语义（'..' 不越过绝对根）；空输入与 '.' 回到根 './'。
function confirmPathJump() {
  const target = normalizePanelPath(pathInput.value)
  showPathInput.value = false
  if (target === normalizePanelPath(currentPath.value)) return
  // loadFiles 仅在列目录成功后才更新 currentPath/面包屑，失败自动 toast 且原地不动
  loadFiles(target)
}

const sortedFiles = computed(() => {
  const list = [...files.value]
  list.sort((a, b) => {
    let valA: any, valB: any
    if (sortKey.value === 'name') {
      valA = a.name
      valB = b.name
    } else if (sortKey.value === 'size') {
      valA = a.size || 0
      valB = b.size || 0
    } else {
      valA = a.mode || ''
      valB = b.mode || ''
    }
    if (typeof valA === 'string' && typeof valB === 'string') {
      return sortAsc.value ? valA.localeCompare(valB) : valB.localeCompare(valA)
    }
    return sortAsc.value ? valA - valB : valB - valA
  })
  return list.sort((a, b) => {
    if (isDirectory(a) && !isDirectory(b)) return -1
    if (!isDirectory(a) && isDirectory(b)) return 1
    return 0
  })
})

function enterDirectory(dirPath: string) {
  loadFiles(dirPath)
}

function goBack() {
  // 上级目录按统一路径口径解析：根 './' 的上级是 '..'（可越出 FILE_ROOT），绝对根原地不动
  const parent = getParentPath(currentPath.value)
  if (parent === normalizePanelPath(currentPath.value)) return
  loadFiles(parent)
}

function refresh() {
  loadFiles(currentPath.value)
}

function toggleSelect(file: any) {
  const path = file.path
  const newSet = new Set(selectedFiles.value)
  if (newSet.has(path)) {
    newSet.delete(path)
  } else {
    newSet.add(path)
  }
  selectedFiles.value = newSet
}

// 📱 触屏行点按：已唯一选中的目录再次点按 = 进入（等价桌面双击语义，不改变多选/取消选中）
function handleRowTap(file: any) {
  if (isTouch.value && isDirectory(file) && selectedFiles.value.size === 1 && isSelected(file)) {
    enterDirectory(file.path)
    return
  }
  toggleSelect(file)
}

function toggleSelectAll(event: Event) {
  const checked = (event.target as HTMLInputElement).checked
  selectedFiles.value = checked ? new Set(files.value.map(f => f.path)) : new Set()
}

function isSelected(file: any): boolean {
  return selectedFiles.value.has(file.path)
}

function joinPath(base: string, name: string) {
  const b = base.endsWith('/') ? base : base + '/'
  return b + name
}

async function createNewFolder() {
  const folderName = newFolderName.value.trim()
  if (!folderName) {
    showNewFolderDialog.value = false
    return
  }
  showNewFolderDialog.value = false
  const targetPath = joinPath(currentPath.value, folderName)
  newFolderName.value = ''
  try {
    await assertWritableTarget(currentPath.value)
    const res = await client.value!.createDirectory(targetPath)
    assertFileResponseOk(res, '代理端未返回目录创建状态')
    refresh()
    showToast(`文件夹 “${folderName}” 创建成功`, 'success')
  } catch (err: any) {
    showToast(`创建失败：${err.message}`, 'error')
  }
}

const showDeleteConfirmDialog = ref(false)
const pendingDeletePaths = ref<string[]>([])
const pendingDeleteCount = computed(() => pendingDeletePaths.value.length)

const showOperationResultDialog = ref(false)
const operationResult = ref<{ title: string; summary: FileOperationSummary } | null>(null)

function fileResponseMessage(response: { message?: string; error?: string; reason?: string } | null | undefined, fallback: string): string {
  return response?.message || response?.error || response?.reason || fallback
}

function assertFileResponseOk(response: { status?: string; message?: string; error?: string; reason?: string } | null | undefined, fallback: string): void {
  if (!response || response.status !== 'ok') {
    throw new Error(fileResponseMessage(response, fallback))
  }
}

// 权限查询按统一路径口径匹配；绝对路径与根外路径在 agent 侧可能以相对显示路径返回
// （如请求 '/tmp/x' 返回 '../tmp/x'），单路径查询按响应顺序兜底取第一条。
function pickAuthorityEntry(response: FileAuthQueryResponse | null | undefined, requestedPath: string): any | undefined {
  if (!response || response.status !== 'ok' || !Array.isArray(response.files)) return undefined
  const target = normalizePanelPath(requestedPath)
  const matched = response.files.find(item => item && typeof item.path === 'string' && normalizePanelPath(item.path) === target)
  return matched || response.files[0]
}

async function assertWritableTarget(targetPath: string): Promise<void> {
  if (!client.value) return
  let response: FileAuthQueryResponse
  try {
    response = await client.value.queryFileAuthority([targetPath])
  } catch {
    return
  }
  const info = pickAuthorityEntry(response, targetPath)
  if (info?.mount_readonly === true) {
    throw new Error(`只读挂载，禁止写入：${targetPath}`)
  }
}

function operationResultMessage(title: string, summary: FileOperationSummary): string {
  const parts = [`${title}：成功 ${summary.success}/${summary.total}`]
  if (summary.failed) parts.push(`失败 ${summary.failed}`)
  if (summary.skipped) parts.push(`跳过 ${summary.skipped}`)
  if (summary.notFound) parts.push(`已不存在 ${summary.notFound}`)
  if (summary.unknown) parts.push(`未知 ${summary.unknown}`)
  if (summary.conclusion === 'unknown') parts.push('结果不可确认，请刷新核对')
  if (summary.message) parts.push(summary.message)
  return parts.join('，')
}

function finishFileOperation(title: string, summary: FileOperationSummary, successMessage: string): void {
  refresh()
  if (summary.conclusion === 'success') {
    showToast(successMessage, 'success')
    return
  }
  showToast(operationResultMessage(title, summary), summary.conclusion === 'partial' ? 'info' : 'error')
  operationResult.value = { title, summary }
  showOperationResultDialog.value = true
}

function permissionTag(value: boolean | undefined, positive: string, negative: string): { text: string; cls: string } {
  if (value === true) return { text: positive, cls: 'ok' }
  if (value === false) return { text: negative, cls: 'no' }
  return { text: '未知', cls: 'unknown' }
}

function deleteSelected() {
  const paths = Array.from(selectedFiles.value)
  if (!paths.length) return
  pendingDeletePaths.value = paths
  showDeleteConfirmDialog.value = true
}
async function confirmDelete() {
  if (!pendingDeletePaths.value.length) return
  showDeleteConfirmDialog.value = false
  const paths = [...pendingDeletePaths.value]
  const count = paths.length
  pendingDeletePaths.value = []
  try {
    // 🌟 PHP 代理优先 POST /api/file/delete 的路由决策已下沉至 AgentClient.deleteFiles
    // （依据 baseinfo/x-agent-version 识别 PHP），此处统一调用即可
    const res = await client.value!.deleteFiles(paths)
    const summary = summarizeFileDeleteResponse(res, count)
    const successMessage = `成功删除 ${summary.success} 个项目${summary.notFound ? `，${summary.notFound} 个已不存在` : ''}`
    finishFileOperation('删除', summary, successMessage)
  } catch (err: any) {
    showToast(`删除失败：${err.message}`, 'error')
  }
}
function deleteSingle(file: any) {
  pendingDeletePaths.value = [file.path]
  showDeleteConfirmDialog.value = true
}

function openRenameDialog(file: any) {
  renameTarget.value = file
  newName.value = file.name
  showRenameDialog.value = true
}
function openNewFileEditor() {
  newFileNameEditor.value = ''
  newFileContentEditor.value = ''
  // 每次打开重置窗口形态；移动端默认全屏（large 形态窄屏不可用）
  editorFullscreen.value = isMobile.value
  showNewFileEditor.value = true
}

async function doRename() {
  if (!renameTarget.value || !newName.value.trim()) {
    showRenameDialog.value = false
    return
  }
  const oldPath = renameTarget.value.path
  const oldName = renameTarget.value.name
  const newNameTrim = newName.value.trim()
  const parent = getParentPath(oldPath)
  const newPath = joinPath(parent, newNameTrim)

  showRenameDialog.value = false
  newName.value = ''

  if (oldPath === newPath) {
    showToast('文件名未改变', 'info', 2000)
    return
  }

  try {
    const res = await client.value!.moveFiles({ [oldPath]: newPath })
    const summary = summarizeFileMutationResponse(res, 1)
    finishFileOperation('重命名', summary, `重命名成功：${oldName} → ${newNameTrim}`)
  } catch (err: any) {
    showToast(`重命名失败：${err.message}`, 'error')
  } finally {
    renameTarget.value = null
  }
}

// 💡 下载反馈：blob 下载走 safeFetch，仅在整个响应收齐后才 resolve —— 大文件期间页面毫无动静。
//    点击即弹 toast「已开始下载」+ 持续覆盖层，让用户明确感知下载已启动与进行中
const downloadBusyText = ref('')

async function downloadFile(file: any) {
  if (isDirectory(file)) {
    showToast('暂不支持下载文件夹', 'info')
    return
  }
  const sizeText = file.size ? ` (${formatBytes(file.size)})` : ''
  showToast(`已开始下载 “${file.name}”${sizeText}，请耐心等待`, 'info')
  downloadBusyText.value = `正在下载 ${file.name}${sizeText} ...`
  try {
    const res = await client.value!.downloadFile(file.path)
    const blob = res.blob;
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = file.name
    a.click()
    URL.revokeObjectURL(url)
    showToast(`“${file.name}” 下载成功`, 'success')
  } catch (err: any) {
    showToast(`下载失败: ${err.message}`, 'error')
  } finally {
    downloadBusyText.value = ''
  }
}

const fileInputRef = ref<HTMLInputElement | null>(null)
function triggerUpload() {
  fileInputRef.value?.click()
}

// 💡 上传走共享引擎 uploadFileInChunks（upload-chunk.ts）：双通道分流、分片重试、
//    响应校验全部内聚；此处仅负责 UI 态（进度百分比、速度统计、toast）
async function handleUpload(e: Event) {
  const input = e.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return

  const CHUNK_SIZE = getUploadChunkSize(props.node.relayMode);

  try {
    loading.value = true
    isUploading.value = true
    uploadProgress.value = 0
    uploadSpeed.value = '0 B/s'
    currentChunk.value = 0
    totalChunksCount.value = 0

    if (file.size > CHUNK_SIZE) {
      totalChunksCount.value = Math.ceil(file.size / CHUNK_SIZE)
      showToast(`大文件自动建立裸字节切片(共 ${totalChunksCount.value} 块)...`, 'info', 3000)
    }

    // 💡 引擎入参是「完整文件路径」而非目录：目录须与文件名拼装后传入，
    //    引擎内部 parsePathAndFilename 会拆分出 X-File-Path / X-File-Name。
    //    直接传目录会导致 filename 拆成空串或目录名，agent 端 400 拒绝（史上回归点）
    const dir = currentPath.value === '.' ? './' : currentPath.value
    const targetFullPath = joinPath(dir, file.name)

    await assertWritableTarget(dir)
    await uploadFileInChunks(client.value!, targetFullPath, file, (p) => {
      currentChunk.value = p.currentChunk
      uploadProgress.value = p.progress
      if (p.chunkBytes && p.chunkMs) {
        uploadSpeed.value = formatBytes(p.chunkBytes / (p.chunkMs / 1000)) + '/s'
      }
    })

    if (file.size <= CHUNK_SIZE) {
      showToast(`文件 “${file.name}” 上传成功`, 'success')
    } else {
      showToast(`大文件 “${file.name}” 上传并最终安全合并！`, 'success')
    }
    refresh()
  } catch (err: any) {
    showToast(`上传失败: ${err.message || '网络或接口故障'}`, 'error')
    console.error('Upload Error:', err)
  } finally {
    input.value = ''
    loading.value = false
    setTimeout(() => { isUploading.value = false }, 1500)
  }
}

async function viewFileContent(file: any) {
  if (isDirectory(file)) return
  if (file.size > 1024 * 1024) {
    showToast('文件大于1MB，无法预览', 'info')
    return
  }
  try {
    const res = await client.value!.catFile(file.path)
    fileContent.value = res.content
    fileContentPath.value = file.path
    editableContent.value = res.content
    // 每次打开重置窗口形态；移动端默认全屏（large 形态窄屏不可用）
    editorFullscreen.value = isMobile.value
    showFileContentDialog.value = true
  } catch (err: any) {
    showToast(`读取失败: ${err.message}`, 'error')
  }
}

async function saveAndClosePreview() {
  if (!client.value || !fileContentPath.value) {
    showFileContentDialog.value = false
    return
  }
  const filename = getBaseName(fileContentPath.value) || 'untitled'
  const targetDir = getParentPath(fileContentPath.value)   
  try {
    await assertWritableTarget(fileContentPath.value)
    const blob = new Blob([editableContent.value], { type: 'text/plain;charset=utf-8' });
    const res = await client.value!.uploadFileRaw({
      path: targetDir,
      filename: filename,
      content: blob
    });
    assertUploadResponse(res, true, '保存裸数据异常');
    showToast(`文件 “${filename}” 保存成功`, 'success')
    refresh()                    
    showFileContentDialog.value = false
  } catch (err: any) {
    showToast(`保存失败: ${err.message}`, 'error')
  }
}

function cancelPreviewEdit() {
  showFileContentDialog.value = false
}

async function openPermissionDialog(file: any) {
  permissionTarget.value = file
  showPermissionDialog.value = true
  isQueryingAuth.value = true
  permissionMode.value = ''
  authDetails.value = {}

  try {
    if (!client.value) return
    const res = await client.value.queryFileAuthority([file.path])
    if (res.status === 'ok' && res.files && res.files.length > 0) {
      const info = pickAuthorityEntry(res, file.path)
      if (info) {
        if (info.mode_octal) {
          permissionMode.value = info.mode_octal.replace(/^0o/, '')
        } else {
          const match = info.mode?.match(/[0-7]{3,4}$/)
          permissionMode.value = match ? match[0] : '644'
        }
        authDetails.value = {
          readable: info.readable,
          writable: info.writable,
          executable: info.executable,
          mount_readonly: info.mount_readonly
        }
      }
    }
  } catch (err: any) {
    console.error('获取权限详情失败:', err)
    const match = file.mode?.match(/[0-7]{3,4}$/)
    permissionMode.value = match ? match[0] : '644'
  } finally {
    isQueryingAuth.value = false
  }
}

async function doSetPermission() {
  const target = permissionTarget.value
  const mode = permissionMode.value.trim()
  if (!target || !mode) {
    showPermissionDialog.value = false
    return
  }
  if (authDetails.value.mount_readonly === true) {
    showToast('只读挂载，禁止修改权限', 'error')
    return
  }
  showPermissionDialog.value = false
  try {
    const res = await client.value!.setFileAuthority({ [target.path]: mode })
    const summary = summarizeFileAuthorityResponse(res, 1)
    finishFileOperation('权限设置', summary, `权限设置成功：${target.name} → ${mode}`)
  } catch (err: any) {
    showToast(`权限设置失败：${err.message}`, 'error')
  }
}

async function openCutDialog() {
  if (selectedFiles.value.size === 0) return
  await openDestPicker('cut', files.value.filter(f => selectedFiles.value.has(f.path)))
}

async function doCut() {
  if (!destSelected.value || destTargets.value.length === 0) {
    showDestDialog.value = false
    return
  }
  const targets = [...destTargets.value]
  const dest = destSelected.value
  showDestDialog.value = false
  selectedFiles.value.clear()

  const mappings: Record<string, string> = {}
  for (const file of targets) {
    const destPath = joinPath(dest, file.name)
    if (file.path === destPath) {
      showToast('源路径与目标路径相同，操作取消', 'info', 2000)
      return
    }
    mappings[file.path] = destPath
  }
  try {
    const res = await client.value!.moveFiles(mappings)
    const summary = summarizeFileMutationResponse(res, targets.length)
    finishFileOperation('剪切', summary, `成功剪切 ${summary.success} 个项目到 ${dest}`)
  } catch (err: any) {
    showToast(`剪切失败：${err.message}`, 'error')
  }
}

async function openCopyDialog() {
  if (selectedFiles.value.size === 0) return
  await openDestPicker('copy', files.value.filter(f => selectedFiles.value.has(f.path)))
}

function generateCopyName(baseName: string, existingNames: string[]): string {
  const lastDotIndex = baseName.lastIndexOf('.')
  const nameWithoutExt = lastDotIndex > 0 ? baseName.slice(0, lastDotIndex) : baseName
  const ext = lastDotIndex > 0 ? baseName.slice(lastDotIndex) : ''
  let copyName = `${nameWithoutExt}_copy${ext}`
  let counter = 2
  while (existingNames.includes(copyName)) {
    copyName = `${nameWithoutExt}_copy${counter}${ext}`
    counter++
  }
  return copyName
}

async function doCopy() {
  if (!destSelected.value || destTargets.value.length === 0) {
    showDestDialog.value = false
    return
  }
  const targets = [...destTargets.value]
  const destDir = destSelected.value
  showDestDialog.value = false
  selectedFiles.value.clear()

  try {
    const destRes = await client.value!.listFiles(destDir, false)
    assertFileResponseOk(destRes, '无法读取目标目录')
    const existingNames = (destRes.files || []).map(f => f.name)
    const mappings: Record<string, string> = {}

    for (const file of targets) {
      let destName = file.name
      if (file.path === joinPath(destDir, file.name)) {
        destName = generateCopyName(file.name, existingNames)
        existingNames.push(destName)
      }
      mappings[file.path] = joinPath(destDir, destName)
    }
    const res = await client.value!.copyFiles(mappings)
    const summary = summarizeFileMutationResponse(res, targets.length)
    finishFileOperation('复制', summary, `成功复制 ${summary.success} 个项目到 ${destDir}`)
  } catch (err: any) {
    showToast(`复制失败：${err.message}`, 'error')
  }
}

function close() {
  emit('update:visible', false)
  emit('close')
}

watch(() => props.visible, async (val) => {
  if (!val) {
    closeContextMenu()
    return
  }
  // 缓存 key 用实际连接域名：shz 节点隧道地址轮换后重开窗口也能感知并重置状态
  const currentDomain = effectiveNodeDomain(props.node)
  if (lastNodeDomain.value !== currentDomain) {
    files.value = []
    selectedFiles.value.clear()
    agentVersion.value = ''
    lastNodeDomain.value = currentDomain
    // 💾 重开时回到上次浏览的目录（模块级会话记忆，刷新页面即清零）；
    //    无记录则从根目录开始。loadFiles 会同步重建面包屑 pathHistory
    currentPath.value = lastPathByDomain.get(currentDomain) || './'
    pathHistory.value = [currentPath.value]
    await initClient()
    loadFiles(currentPath.value)
  } else {
    await initClient()
    loadFiles(currentPath.value)
  }
}, { immediate: true })

// 💾 每次进入目录即写入记忆（组件可能随时被 v-if 卸载，不能依赖关闭时机补救）
watch(currentPath, (p) => {
  if (lastNodeDomain.value) lastPathByDomain.set(lastNodeDomain.value, p)
})

async function openCutDialogForSingle(file: any) {
  if (!client.value) return
  await openDestPicker('cut', [file])
}
function doDestConfirm() {
  if (destMode.value === 'cut') return doCut()
  if (destMode.value === 'unzip') return doUnzipTo()
  return doCopy()
}

// 📦 ZIP 压缩：从右键菜单或工具栏进入，弹窗确认包名后整包提交
const showCompressDialog = ref(false)
const compressZipName = ref('')
const compressTargets = ref<any[]>([])
const archiveBusyText = ref('')
function generateZipName(baseName: string, existingNames: string[]): string {
  const stem = baseName.replace(/\.zip$/i, '')
  let candidate = `${stem}.zip`
  let counter = 2
  while (existingNames.includes(candidate)) {
    candidate = `${stem}_${counter}.zip`
    counter++
  }
  return candidate
}

function openCompressDialog(targets: any[]) {
  if (!canArchive.value || targets.length === 0 || archiveBusyText.value) return
  compressTargets.value = targets
  // 默认包名自动避让当前目录同名文件（zip 路由对已存在目标会直接覆盖重建）
  const existing = files.value.map(f => f.name)
  const base = targets.length === 1 ? targets[0].name : 'archive'
  compressZipName.value = generateZipName(base, existing)
  showCompressDialog.value = true
}

async function doCompress() {
  const rawName = compressZipName.value.trim()
  if (!rawName || compressTargets.value.length === 0) {
    showCompressDialog.value = false
    return
  }
  if (rawName.includes('/')) {
    showToast('压缩包名不能包含路径分隔符', 'error')
    return
  }
  const targets = [...compressTargets.value]
  const name = rawName.toLowerCase().endsWith('.zip') ? rawName : `${rawName}.zip`
  const zipPath = joinPath(currentPath.value, name)
  showCompressDialog.value = false
  archiveBusyText.value = `正在压缩 ${name} ...`
  try {
    const res = await client.value!.zipItems(zipPath, targets.map(f => f.path))
    if (!res || res.status !== 'ok') throw new Error(res?.message || '代理端返回异常')
    refresh()
    showToast(`压缩完成：${res.entries} 个条目 · ${formatBytes(res.size)}`, 'success')
  } catch (err: any) {
    showToast(`压缩失败：${err.message}`, 'error')
  } finally {
    archiveBusyText.value = ''
  }
}

// 📂 ZIP 解压：「解压到此处」缺省 dest_path（agent 解压到 zip 所在目录）；「解压到...」复用目录选择器
function unzipDoneMessage(res: { extracted: number; skipped: number }): string {
  return `解压完成：成功 ${res.extracted} 个${res.skipped ? `，跳过 ${res.skipped} 个` : ''}`
}

async function unzipHere(file: any) {
  archiveBusyText.value = `正在解压 ${file.name} ...`
  try {
    const res = await client.value!.unzipFile(file.path)
    if (!res || res.status !== 'ok') throw new Error(res?.message || '代理端返回异常')
    refresh()
    showToast(unzipDoneMessage(res), 'success')
  } catch (err: any) {
    showToast(`解压失败：${err.message}`, 'error')
  } finally {
    archiveBusyText.value = ''
  }
}

const unzipTarget = ref<any>(null)
const unzipOverwrite = ref(true)

async function openUnzipDestPicker(file: any) {
  if (!client.value) return
  destMode.value = 'unzip'
  unzipTarget.value = file
  unzipOverwrite.value = true
  await destPicker.open(currentPath.value)
  showDestDialog.value = true
}

async function doUnzipTo() {
  const file = unzipTarget.value
  const dest = destSelected.value
  if (!file || !dest) {
    showDestDialog.value = false
    return
  }
  showDestDialog.value = false
  unzipTarget.value = null
  archiveBusyText.value = `正在解压 ${file.name} ...`
  try {
    const res = await client.value!.unzipFile(file.path, dest, unzipOverwrite.value)
    if (!res || res.status !== 'ok') throw new Error(res?.message || '代理端返回异常')
    refresh()
    showToast(unzipDoneMessage(res), 'success')
  } catch (err: any) {
    showToast(`解压失败：${err.message}`, 'error')
  } finally {
    archiveBusyText.value = ''
  }
}

// 🖱️ 右键上下文菜单：右击未选中行→单选该行；右击已选中行→保持多选，菜单作用于该选中集
const showContextMenu = ref(false)
const contextMenuX = ref(0)
const contextMenuY = ref(0)
const contextFiles = ref<any[]>([])
const contextMenuRef = ref<HTMLElement | null>(null)

function onContextKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') closeContextMenu()
}

function openContextMenu(e: MouseEvent, file: any) {
  openContextMenuAt(e.clientX, e.clientY, file)
}

function openContextMenuAt(x: number, y: number, file: any) {
  if (!selectedFiles.value.has(file.path)) {
    selectedFiles.value = new Set([file.path])
  }
  contextFiles.value = files.value.filter(f => selectedFiles.value.has(f.path))
  contextMenuX.value = x
  contextMenuY.value = y
  showContextMenu.value = true
  // 本次右击事件仍在向 window 冒泡，关闭监听延迟挂接，避免菜单刚打开即被同一次事件关闭；
  // 不挂 contextmenu 关闭监听：再次右击其他行时由 openContextMenu 自然重新定位
  setTimeout(() => {
    window.addEventListener('click', closeContextMenu)
    window.addEventListener('scroll', closeContextMenu, true)
    window.addEventListener('resize', closeContextMenu)
    window.addEventListener('keydown', onContextKeydown)
  }, 0)
  // 渲染后按菜单实际尺寸与视口边界收敛坐标，防止贴边溢出
  nextTick(() => {
    const menu = contextMenuRef.value
    if (!menu) return
    const rect = menu.getBoundingClientRect()
    if (contextMenuX.value + rect.width > window.innerWidth - 8) {
      contextMenuX.value = window.innerWidth - rect.width - 8
    }
    if (contextMenuY.value + rect.height > window.innerHeight - 8) {
      contextMenuY.value = window.innerHeight - rect.height - 8
    }
  })
}

// 📱 触屏长按（500ms）呼出上下文菜单：iOS Safari 不触发 contextmenu，长按是触屏唯一的菜单入口；
// Android 原生 contextmenu 也会触发 openContextMenu，与本定时器先后到达但坐标相同，重复打开无副作用
let longPressTimer: ReturnType<typeof setTimeout> | undefined = undefined
let longPressFired = false
let longPressStartX = 0
let longPressStartY = 0

function onRowTouchStart(e: TouchEvent, file: any) {
  if (!isTouch.value) return
  const t = e.touches[0]
  if (!t) return
  longPressStartX = t.clientX
  longPressStartY = t.clientY
  longPressFired = false
  clearTimeout(longPressTimer)
  longPressTimer = setTimeout(() => {
    longPressFired = true
    openContextMenuAt(longPressStartX, longPressStartY, file)
  }, 500)
}

function onRowTouchMove(e: TouchEvent) {
  if (longPressFired || !longPressTimer) return
  const t = e.touches[0]
  if (!t) return
  // 手指位移超过 10px 视为滚动意图，取消长按
  if (Math.abs(t.clientX - longPressStartX) > 10 || Math.abs(t.clientY - longPressStartY) > 10) {
    clearTimeout(longPressTimer)
    longPressTimer = undefined
  }
}

function onRowTouchEnd(e: TouchEvent) {
  if (longPressTimer) {
    clearTimeout(longPressTimer)
    longPressTimer = undefined
  }
  if (longPressFired) {
    // 菜单已呼出：拦截 touchend 后的合成 click，避免立即关闭菜单/误改选中态
    e.preventDefault()
    longPressFired = false
  }
}

function closeContextMenu() {
  if (!showContextMenu.value) return
  showContextMenu.value = false
  window.removeEventListener('click', closeContextMenu)
  window.removeEventListener('scroll', closeContextMenu, true)
  window.removeEventListener('resize', closeContextMenu)
  window.removeEventListener('keydown', onContextKeydown)
}

function handleContextAction(action: 'enter' | 'preview' | 'download' | 'rename' | 'permission' | 'compress' | 'unzipHere' | 'unzipTo' | 'cut' | 'copy' | 'delete') {
  const targets = [...contextFiles.value]
  const first = targets[0]
  closeContextMenu()
  switch (action) {
    case 'enter': enterDirectory(first.path); break
    case 'preview': openPreview(first); break
    case 'download': downloadFile(first); break
    case 'rename': openRenameDialog(first); break
    case 'permission': openPermissionDialog(first); break
    case 'compress': openCompressDialog(targets); break
    case 'unzipHere': unzipHere(first); break
    case 'unzipTo': openUnzipDestPicker(first); break
    // 剪切/复制/删除均直接作用于 selectedFiles（右击时已同步为菜单作用集）
    case 'cut': openCutDialog(); break
    case 'copy': openCopyDialog(); break
    case 'delete': deleteSelected(); break
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="visible" class="filemanager-overlay" @click.self="close">
        <div class="filemanager-modal" data-ai-id="ai-fm-modal">
          <div class="fm-header">
            <div class="fm-title">
              <span class="icon">📁</span>
              <span>{{ node.name }} - 文件管理</span>
            </div>
            <button class="close-btn" data-ai-id="ai-fm-close" @click="close">✕</button>
          </div>

          <div class="fm-toolbar">
            <button data-ai-id="ai-fm-back" @click="goBack" :disabled="isAbsoluteRootPath(currentPath)" title="返回上级">⬅️</button>
            <button data-ai-id="ai-fm-refresh" @click="refresh" title="刷新">🔄</button>
            <button data-ai-id="ai-fm-newdir" @click="showNewFolderDialog = true" title="新建文件夹">📂+</button>
            <button data-ai-id="ai-fm-newfile" @click="openNewFileEditor" title="新建文件">📄+</button>
            <button data-ai-id="ai-fm-upload" @click="triggerUpload" title="上传文件">⬆️</button>
            <button data-ai-id="ai-fm-delete" @click="deleteSelected" :disabled="selectedFiles.size === 0" title="删除">🗑️</button>
            <button data-ai-id="ai-fm-copy" @click="openCopyDialog" :disabled="selectedFiles.size === 0" title="复制到...">📋</button>
            <button data-ai-id="ai-fm-cut" @click="openCutDialog" :disabled="selectedFiles.size === 0" title="剪切到...">✂️</button>
            <button v-if="canArchive" data-ai-id="ai-fm-zip" @click="openCompressDialog(files.filter(f => selectedFiles.has(f.path)))" :disabled="selectedFiles.size === 0" title="压缩选中项为ZIP">📦</button>
            <span class="spacer"></span>
            <!-- 🧭 路径直达：点击 ✏️ 或面包屑空白处原位变输入框，回车跳转 / Esc 取消 -->
            <input
              v-if="showPathInput"
              ref="pathInputRef"
              v-model="pathInput"
              class="path-jump-input"
              data-ai-id="ai-fm-path-jump"
              placeholder="输入路径回车直达，支持 /、../ 与绝对路径"
              @keydown.enter.prevent="confirmPathJump"
              @keydown.esc="cancelPathInput"
              @blur="cancelPathInput"
            >
            <div v-else class="breadcrumb" title="点击段落跳转；点 ✏️ 或空白处可输入路径直达" @click="openPathInput">
              <template v-for="(part, idx) in pathHistory" :key="idx">
                <span @click.stop="loadFiles(part)" class="crumb">
                  {{ pathCrumbLabel(part) }}
                </span>
                <span v-if="idx < pathHistory.length - 1" class="separator">/</span>
              </template>
              <span class="crumb-edit" title="输入路径直达" @click.stop="openPathInput">✏️</span>
            </div>
          </div>

          <div class="fm-content-wrap">
          <div class="fm-content">
            <table class="file-table">
              <thead>
                <tr>
                  <th style="width: 30px">
                    <input type="checkbox"
                      :indeterminate="selectedFiles.size > 0 && selectedFiles.size < files.length"
                      :checked="selectedFiles.size === files.length && files.length > 0"
                      @change="toggleSelectAll"
                    >
                  </th>
                  <th @click="sortKey = 'name'; sortAsc = !sortAsc">名称 {{ sortKey === 'name' ? (sortAsc ? '↑' : '↓') : '' }}</th>
                  <th @click="sortKey = 'size'; sortAsc = !sortAsc" style="width: 128px">大小</th>
                  <th @click="sortKey = 'mode'; sortAsc = !sortAsc" style="width: 136px">权限</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(file, i) in sortedFiles" :key="file.path" :class="{ selected: isSelected(file) }"
                    :data-ai-item="String(i)" :data-ai-label="file.name"
                    @click="handleRowTap(file)" @dblclick="isDirectory(file) ? enterDirectory(file.path) : openPreview(file)"
                    @contextmenu.prevent="openContextMenu($event, file)"
                    @touchstart="onRowTouchStart($event, file)" @touchmove="onRowTouchMove"
                    @touchend="onRowTouchEnd" @touchcancel="onRowTouchEnd">
                  <td><input type="checkbox" :checked="isSelected(file)" @click.stop="toggleSelect(file)"></td>
                  <td class="file-name-cell" :title="file.name">
                    <span :class="['file-icon', isDirectory(file) ? 'dir' : 'file']">
                      {{ isDirectory(file) ? '📁' : '📄' }}
                    </span>
                    {{ file.name }}
                  </td>
                  <td>{{ isDirectory(file) ? '-' : formatBytes(file.size) }}</td>
                  <td>{{ file.mode }}</td>
                  <td>
                    <button class="action-btn" data-ai-id="ai-fm-rename" @click.stop="openRenameDialog(file)">✏️</button>
                    <button class="action-btn" data-ai-id="ai-fm-download" @click.stop="downloadFile(file)" v-if="!isDirectory(file)">⬇️</button>
                    <button class="action-btn" data-ai-id="ai-fm-preview" @click.stop="openPreview(file)" v-if="!isDirectory(file)">👁️</button>
                    <button class="action-btn" data-ai-id="ai-fm-permission" @click.stop="openPermissionDialog(file)">🔒</button>
                    <button class="action-btn" data-ai-id="ai-fm-cut-single" @click.stop="openCutDialogForSingle(file)">✂️</button>
                    <button class="action-btn delete-btn" data-ai-id="ai-fm-delete-single" @click.stop="deleteSingle(file)" title="删除">🗑️</button>
                  </td>
                </tr>
                <tr v-if="files.length === 0 && !loading && !loadError">
                  <td colspan="5" class="empty-msg">目录为空</td>
                </tr>
                <tr v-else-if="files.length === 0 && !loading && loadError">
                  <td colspan="5" class="empty-msg error-msg">目录加载失败：{{ loadError }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <!-- 忙碌遮罩（加载/压缩/下载）挂在不滚动的外层定位容器上：铺满列表可视区域并居中，
               不随列表内容滚走——放在滚动容器内时，列表滚动后遮罩会被卷出可视区而不可见 -->
          <!-- 🔄 目录加载遮罩：首次加载与后续刷新同样醒目，不受列表行数/滚动位置影响
               （原先的提示排在表格之后且无样式，列表非空时被推到视口外不可见） -->
          <div v-if="loading" class="archive-busy-overlay fm-loading-overlay" role="status" aria-live="polite">
            <span><i class="fm-loading-spinner" aria-hidden="true"></i>加载中...</span>
          </div>
          <div v-if="archiveBusyText" class="archive-busy-overlay"><span>⏳ {{ archiveBusyText }}</span></div>
          <div v-if="downloadBusyText" class="archive-busy-overlay"><span>⬇️ {{ downloadBusyText }}</span></div>
          </div>
          <div v-if="isUploading" class="upload-progress-wrapper">
            <div class="upload-progress-bar" :style="{ width: uploadProgress + '%' }"></div>
            <span class="upload-progress-percent">{{ uploadProgress }}%</span>
          </div>

          <div class="fm-footer">
            <span>{{ files.length }} 个项目</span>
            <span v-if="selectedFiles.size > 0">已选择 {{ selectedFiles.size }} 项</span>
            <span v-if="isTouch" class="touch-hint">💡 长按文件打开操作菜单</span>
            <div v-if="isUploading" class="upload-status-metrics">
              <span v-if="totalChunksCount > 0" class="chunk-badge">
                📦 分块: {{ currentChunk }} / {{ totalChunksCount }}
              </span>
              <span class="speed-badge">⚡ {{ uploadSpeed }}</span>
            </div>
            <span class="encryption-status" :class="{ encrypted: client?.Encryption && connMode === 'encrypted', plaintext: connMode === 'debug' || connMode === 'plain' }">
              {{ encryptionStatus }}
            </span>
          </div>
        </div>
      </div>
    </Transition>

    <DialogModal v-model="showNewFileEditor" title="新建文件" width="large" :fullscreen="editorFullscreen">
      <template #header-actions>
        <button class="fullscreen-btn" @click="editorFullscreen = !editorFullscreen" :title="editorFullscreen ? '退出全屏' : '全屏'">
          <svg v-if="!editorFullscreen" width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path d="M3 7V3H7M13 7V3H9M3 9V13H7M13 9V13H9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path d="M9 3H13V7M3 3H7V7M3 13H7V9M13 13H9V9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </template>
      <div class="preview-dialog-body" :class="{ fullscreen: editorFullscreen }">
        <div class="file-info" style="display: flex; align-items: center; gap: 15px; background: var(--surface-2); color: var(--text-soft); margin-bottom: 0;">
          <span style="font-weight: bold; white-space: nowrap;">📄 文件名:</span>
          <input v-model="newFileNameEditor" placeholder="例如: script.py 或 readme.md" style="flex: 1; height: 40px; font-size: 1rem; margin: 0; padding: 0 12px; border: 1px solid var(--border-strong); background: var(--btn-bg); color: var(--text);" />
        </div>
        <div class="preview-content">
          <div class="code-editor">
            <div v-if="newFileStats.lines > 0" ref="newFileGutter" class="line-gutter">{{ gutterText(newFileStats.lines) }}</div>
            <textarea v-model="newFileContentEditor" class="editable-textarea" placeholder="在此输入文件内容..." spellcheck="false" wrap="off" @scroll="onEditorScroll($event, newFileGutter)"></textarea>
          </div>
        </div>
      </div>
      <template #actions>
        <span class="editor-stats">{{ newFileStats.lines }} 行 · {{ newFileStats.chars }} 字符</span>
        <button class="btn secondary" data-ai-id="ai-fm-newfile-cancel" @click="showNewFileEditor = false">取消</button>
        <button class="btn primary" data-ai-id="ai-fm-newfile-save" @click="saveNewFile">创建并保存</button>
      </template>
    </DialogModal>
    
    <DialogModal v-model="showNewFolderDialog" title="新建文件夹" @confirm="createNewFolder">
      <div class="rename-dialog-body"><input v-model="newFolderName" data-ai-id="ai-fm-newfolder-name" placeholder="请输入文件夹名称" autofocus @keyup.enter="createNewFolder" /></div>
    </DialogModal>
    
    <DialogModal v-model="showRenameDialog" title="重命名" @confirm="doRename">
      <div class="rename-dialog-body"><input v-model="newName" data-ai-id="ai-fm-rename-name" placeholder="请输入新名称" autofocus /></div>
    </DialogModal>

    <DialogModal v-model="showPermissionDialog" title="设置权限" @confirm="doSetPermission">
      <div class="permission-dialog-body">
        <div class="file-info"><span>当前项目：</span><code>{{ permissionTarget?.path }}</code></div>
        <div class="input-group">
          <label>八进制权限（Octal）</label>
          <input v-model="permissionMode" data-ai-id="ai-fm-permission-mode" :placeholder="isQueryingAuth ? '正在同步云端权限...' : '例如：755 或 644'" :disabled="isQueryingAuth || authDetails.mount_readonly === true" autofocus />
        </div>
        <div v-if="authDetails.mount_readonly === true" class="mount-readonly-warning">只读挂载：权限位可写不代表文件系统可写，禁止修改权限。</div>
        <div v-if="!isQueryingAuth" class="status-tags">
          <div :class="['tag', permissionTag(authDetails.readable, '✔ 可读', '✘ 不可读').cls]">{{ permissionTag(authDetails.readable, '✔ 可读', '✘ 不可读').text }}</div>
          <div :class="['tag', permissionTag(authDetails.writable, '✔ 可写', '✘ 不可写').cls]">{{ permissionTag(authDetails.writable, '✔ 可写', '✘ 不可写').text }}</div>
          <div :class="['tag', permissionTag(authDetails.executable, '✔ 可执行', '✘ 不可执行').cls]">{{ permissionTag(authDetails.executable, '✔ 可执行', '✘ 不可执行').text }}</div>
        </div>
      </div>
    </DialogModal>

    <DialogModal v-model="showFileContentDialog" :title="previewTitle" width="large" :fullscreen="editorFullscreen">
      <template #header-actions>
        <button class="fullscreen-btn" @click="editorFullscreen = !editorFullscreen" :title="editorFullscreen ? '退出全屏' : '全屏'">
          <svg v-if="!editorFullscreen" width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path d="M3 7V3H7M13 7V3H9M3 9V13H7M13 9V13H9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <svg v-else width="16" height="16" viewBox="0 0 16 16" fill="none">
            <path d="M9 3H13V7M3 3H7V7M3 13H7V9M13 13H9V9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </template>
      <div class="preview-dialog-body" :class="{ fullscreen: editorFullscreen }">
        <div class="preview-content">
          <div class="code-editor">
            <template v-if="isPreviewEditable">
              <div v-if="previewStats.lines > 0" ref="previewGutter" class="line-gutter">{{ gutterText(previewStats.lines) }}</div>
              <textarea v-model="editableContent" class="editable-textarea" spellcheck="false" wrap="off" @scroll="onEditorScroll($event, previewGutter)"></textarea>
            </template>
            <template v-else>
              <div v-if="previewStats.lines > 0" ref="previewGutter" class="line-gutter">{{ gutterText(previewStats.lines) }}</div>
              <pre @scroll="onEditorScroll($event, previewGutter)">{{ fileContent }}</pre>
            </template>
          </div>
        </div>
      </div>
      <template #actions v-if="isPreviewEditable">
        <span class="editor-stats">{{ previewStats.lines }} 行 · {{ previewStats.chars }} 字符</span>
        <button class="btn secondary" data-ai-id="ai-fm-editor-cancel" @click="cancelPreviewEdit">取消</button>
        <button class="btn primary" data-ai-id="ai-fm-editor-save" @click="saveAndClosePreview">保存并关闭</button>
      </template>
      <template #actions v-else>
        <span class="editor-stats">{{ previewStats.lines }} 行 · {{ previewStats.chars }} 字符</span>
        <button class="btn primary" data-ai-id="ai-fm-editor-close" @click="showFileContentDialog = false">关闭</button>
      </template>
    </DialogModal>
    
    <DialogModal v-model="showDeleteConfirmDialog" title="确认删除" @confirm="confirmDelete" confirm-text="删除">
      <div class="delete-confirm-body">
        <p class="warning-icon">⚠️</p>
        <p>确定要删除 <strong>{{ pendingDeleteCount }}</strong> 个项目吗？</p>
        <p class="warning-text">此操作不可撤销。</p>
      </div>
    </DialogModal>

    <DialogModal
      v-model="showOperationResultDialog"
      :title="`${operationResult?.title || '文件操作'}结果`"
      width="large"
      auto-height
      confirm-text="知道了"
      @confirm="showOperationResultDialog = false"
    >
      <div v-if="operationResult" class="operation-result" data-ai-id="ai-fm-operation-result" data-ai-node="文件操作结果">
        <div class="operation-result-stats">
          <span>共 <strong>{{ operationResult.summary.total }}</strong></span>
          <span class="success">成功 <strong>{{ operationResult.summary.success }}</strong></span>
          <span v-if="operationResult.summary.failed" class="failed">失败 <strong>{{ operationResult.summary.failed }}</strong></span>
          <span v-if="operationResult.summary.skipped">跳过 <strong>{{ operationResult.summary.skipped }}</strong></span>
          <span v-if="operationResult.summary.notFound">已不存在 <strong>{{ operationResult.summary.notFound }}</strong></span>
          <span v-if="operationResult.summary.unknown">未知 <strong>{{ operationResult.summary.unknown }}</strong></span>
        </div>
        <p v-if="operationResult.summary.message" class="operation-result-message">{{ operationResult.summary.message }}</p>
        <p v-if="operationResult.summary.inconsistent" class="operation-result-message warning">响应计数与逐项结果不一致，请刷新目录核对。</p>
        <div class="operation-result-list" data-ai-id="ai-fm-operation-result-list">
          <div
            v-for="(item, index) in operationResult.summary.items"
            :key="`${item.path}-${index}`"
            class="operation-result-item"
            :data-ai-item="String(index)"
            :data-ai-label="`${item.path} ${item.status}${item.message ? ' ' + item.message : ''}`"
          >
            <code>{{ item.path }}</code>
            <span class="operation-result-status">{{ item.status }}</span>
            <p v-if="item.message">{{ item.message }}</p>
          </div>
          <div v-if="operationResult.summary.items.length === 0" class="operation-result-empty">代理端未返回逐项结果，请刷新目录核对。</div>
        </div>
      </div>
    </DialogModal>
    
    <DialogModal v-model="showDestDialog" :title="destDialogTitle" width="large" @confirm="doDestConfirm" :confirm-text="destConfirmText">
      <div class="picker-content">
        <div class="nav-bar">
          <button @click="destGoUp" :disabled="isAbsoluteRootPath(destPath)">⬆️ 上级目录</button>
          <span class="path-display">{{ destPath }}</span>
        </div>
        <div class="dir-list">
          <div v-for="dir in destDirs" :key="dir.path" class="dir-item" :class="{ selected: destSelected === dir.path }" @click="destSelected = dir.path" @dblclick="destEnter(dir.path)">
            <span>📁 {{ dir.name }}</span>
          </div>
        </div>
        <label v-if="destMode === 'unzip'" class="unzip-overwrite-row">
          <input type="checkbox" v-model="unzipOverwrite" data-ai-id="ai-fm-unzip-overwrite" />
          <span>覆盖已存在的文件</span>
        </label>
      </div>
    </DialogModal>
    <DialogModal v-model="showCompressDialog" title="压缩为 ZIP" @confirm="doCompress" confirm-text="开始压缩">
      <div class="compress-dialog-body">
        <div class="file-info"><span>压缩 {{ compressTargets.length }} 个项目到：</span><code>{{ currentPath }}</code></div>
        <div class="input-group">
          <label>压缩包名</label>
          <input v-model="compressZipName" data-ai-id="ai-fm-zip-name" placeholder="例如：backup.zip" autofocus @keyup.enter="doCompress" />
        </div>
        <p class="compress-hint">
          包含 {{ compressTargets.filter(f => isDirectory(f)).length }} 个文件夹、{{ compressTargets.filter(f => !isDirectory(f)).length }} 个文件，文件夹将递归打包。
        </p>
      </div>
    </DialogModal>

    <div v-if="showContextMenu" ref="contextMenuRef" class="context-menu" data-ai-id="ai-fm-context-menu"
         :style="{ left: contextMenuX + 'px', top: contextMenuY + 'px' }" @contextmenu.prevent>
      <template v-if="contextFiles.length === 1">
        <button v-if="isDirectory(contextFiles[0])" class="ctx-item" data-ai-id="ai-fm-ctx-enter" @click="handleContextAction('enter')">📁 进入</button>
        <button v-else class="ctx-item" data-ai-id="ai-fm-ctx-preview" @click="handleContextAction('preview')">👁️ 预览</button>
        <button v-if="!isDirectory(contextFiles[0])" class="ctx-item" data-ai-id="ai-fm-ctx-download" @click="handleContextAction('download')">⬇️ 下载</button>
        <button class="ctx-item" data-ai-id="ai-fm-ctx-rename" @click="handleContextAction('rename')">✏️ 重命名</button>
        <button class="ctx-item" data-ai-id="ai-fm-ctx-permission" @click="handleContextAction('permission')">🔒 权限</button>
      </template>
      <button v-if="canArchive" class="ctx-item" data-ai-id="ai-fm-ctx-zip" @click="handleContextAction('compress')">
        📦 {{ contextFiles.length > 1 ? `压缩 ${contextFiles.length} 项为 ZIP` : '压缩为 ZIP' }}
      </button>
      <template v-if="canArchive && contextFiles.length === 1 && isZipFile(contextFiles[0])">
        <button class="ctx-item" data-ai-id="ai-fm-ctx-unzip-here" @click="handleContextAction('unzipHere')">📂 解压到此处</button>
        <button class="ctx-item" data-ai-id="ai-fm-ctx-unzip-to" @click="handleContextAction('unzipTo')">📂 解压到...</button>
      </template>
      <div class="ctx-sep"></div>
      <button class="ctx-item" data-ai-id="ai-fm-ctx-cut" @click="handleContextAction('cut')">✂️ 剪切到...</button>
      <button class="ctx-item" data-ai-id="ai-fm-ctx-copy" @click="handleContextAction('copy')">📋 复制到...</button>
      <div class="ctx-sep"></div>
      <button class="ctx-item danger" data-ai-id="ai-fm-ctx-delete" @click="handleContextAction('delete')">🗑️ 删除</button>
    </div>

    <FileViewer v-model="showFileViewer" :src="viewerSrc" :name="viewerName" :kind="viewerKind" />
    <input type="file" ref="fileInputRef" style="display: none" @change="handleUpload" />
  </Teleport>
</template>

<style scoped>
/* 保持原有文件管理表格与弹窗样式，已剔除 .global-toast 等样式块 */
.filemanager-overlay { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.5); backdrop-filter: blur(8px); display: flex; align-items: center; justify-content: center; z-index: var(--z-modal-base); padding: 40px; }
.filemanager-modal { width: 100%; max-width: 1100px; height: 80vh; height: 80dvh; background: var(--card); border-radius: 16px; box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.25); display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--border); color: var(--text); }
/* 📱 小屏：贴边少留白，弹窗更高 */
@media (max-width: 768px) {
  .filemanager-overlay { padding: 12px; }
  .filemanager-modal { height: calc(100dvh - 24px); }
}
.fm-header { display: flex; justify-content: space-between; align-items: center; padding: 18px 24px; background: var(--header-bg); border-bottom: 1px solid var(--border); }
.fm-title { font-size: 1.1rem; font-weight: 700; color: var(--text); display: flex; align-items: center; gap: 10px; }
.fm-toolbar { display: flex; align-items: center; gap: 10px; padding: 12px 24px; background: var(--surface-2); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.fm-toolbar button { height: 36px; padding: 0 14px; border: 1px solid var(--border); border-radius: 8px; background: var(--btn-bg); color: var(--text-soft); cursor: pointer; font-size: 0.9rem; transition: all 0.2s; display: flex; align-items: center; justify-content: center; }
/* 📱 小屏：工具栏换行 + 触控目标加高，路径面包屑可横向滚动 */
@media (max-width: 768px) {
  .fm-toolbar { padding: 10px 14px; gap: 8px; }
  .fm-toolbar button { height: 40px; padding: 0 10px; }
  .breadcrumb { max-width: 100%; min-width: 0; overflow-x: auto; }
}
.fm-toolbar button:hover:not(:disabled) { background: var(--surface-3); border-color: var(--border-strong); color: var(--text); }
.breadcrumb { display: flex; align-items: center; gap: 6px; font-size: 0.9rem; background: var(--card); padding: 4px 12px; border-radius: 20px; border: 1px solid var(--border); color: var(--text-soft); }
/* 🧭 路径直达输入框：贴合面包屑胶囊视觉，原位替换出现 */
.path-jump-input {
  height: 30px;
  width: 300px;
  max-width: 100%;
  padding: 0 14px;
  border-radius: 20px;
  border: 1px solid var(--border-strong);
  background: var(--card);
  color: var(--text);
  font-family: 'JetBrains Mono', 'Fira Code', Consolas, monospace;
  font-size: 0.9rem;
  outline: none;
  transition: border-color 0.2s, box-shadow 0.2s;
}
.path-jump-input:focus { border-color: var(--primary); box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.2); }
/* ✏️ 直达入口图标：常态弱化不抢焦点，悬停点亮 */
.breadcrumb .crumb-edit { padding: 2px 6px; border-radius: 6px; cursor: pointer; font-size: 0.8rem; opacity: 0.5; transition: all 0.2s; }
.breadcrumb .crumb-edit:hover { opacity: 1; background: var(--chip-syncing-bg); }
/* 列表区：外层 .fm-content-wrap 负责定位并承载忙碌遮罩（不滚动），内层 .fm-content 负责滚动 */
.fm-content-wrap { flex: 1; min-height: 0; position: relative; display: flex; flex-direction: column; }
.fm-content { flex: 1; min-height: 0; overflow-y: auto; }
.file-table { width: 100%; table-layout: fixed; border-collapse: separate; border-spacing: 0; }
.file-table th { position: sticky; top: 0; z-index: 10; text-align: left; padding: 14px 16px; background: var(--surface-2); font-weight: 600; color: var(--muted); font-size: 0.85rem; border-bottom: 1px solid var(--border); text-transform: uppercase; letter-spacing: 0.05em; }
.file-table td { padding: 12px 16px; border-bottom: 1px solid var(--border); color: var(--text-soft); font-size: 0.95rem; }
/* 大小/权限/操作列：内容为不可断行的整体（"-rw-r--r--"、"1023.83 KB"、行内按钮组），列宽按内容实宽给定
   （含左右内边距），名称列吃剩余空间；nowrap 兜底——字体差异导致略超宽时溢入内边距，不折行顶高行高。
   操作列 6 个按钮实测约 179px；≤768px 窄屏空间不足，由下方媒体查询放开定宽与不折行 */
.file-table th:nth-child(3), .file-table th:nth-child(4), .file-table th:nth-child(5),
.file-table td:nth-child(3), .file-table td:nth-child(4), .file-table td:nth-child(5) { white-space: nowrap; }
.file-table th:nth-child(5) { width: 224px; }
.file-table tr:hover { background: var(--hover-bg); }
.file-table tr.selected { background: var(--chip-syncing-bg); }
.action-btn { padding: 6px; border-radius: 6px; transition: background 0.2s; border: none; background: transparent; cursor: pointer; color: var(--muted); }
.action-btn:hover { background: var(--surface-3); }
:deep(.dialog-body input), :deep(.dialog-content input) { width: 100%; height: 56px; padding: 0 24px; font-size: 1.25rem; font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace; color: var(--text); background-color: var(--surface-2); border: 2px solid var(--border); border-radius: 12px; transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1); box-sizing: border-box; margin: 12px 0; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.05); }
:deep(.dialog-body input:focus), :deep(.dialog-content input:focus) { background-color: var(--btn-bg); border-color: var(--primary); box-shadow: 0 0 0 5px rgba(59, 130, 246, 0.2); transform: translateY(-2px); }
.rename-dialog-body { padding: 32px 0 20px; min-width: 460px; text-align: center; }
.rename-dialog-body input { height: 64px !important; font-size: 1.35rem !important; font-weight: 600; text-align: center; }
.permission-dialog-body { padding: 24px 0; min-width: 480px; }
.permission-dialog-body .input-group { margin-bottom: 28px; }
.permission-dialog-body .input-group label { display: block; font-size: 1.1rem; font-weight: 700; color: var(--text-soft); margin-bottom: 10px; margin-left: 4px; }
.permission-dialog-body input { height: 68px !important; font-size: 1.85rem !important; font-weight: 700; letter-spacing: 8px; text-align: center; background-color: var(--surface-3); }
.file-info { background: var(--surface-3); padding: 16px 20px; border-radius: 12px; border-left: 5px solid var(--muted); font-size: 0.95rem; line-height: 1.6; word-break: break-all; margin-bottom: 24px; display: flex; align-items: center; gap: 10px; color: var(--text-soft); }
.file-info::before { content: "📍"; font-size: 1.3rem; }
.file-info code { color: var(--text-strong); font-weight: 700; background: var(--surface-2); padding: 3px 8px; border-radius: 6px; font-size: 1rem; }
.status-tags { display: flex; gap: 14px; margin-top: 24px; justify-content: space-between; }
.tag { flex: 1; text-align: center; font-size: 1.05rem; font-weight: 700; padding: 16px 0; border-radius: 12px; border: 2px solid transparent; display: flex; align-items: center; justify-content: center; gap: 8px; transition: all 0.25s ease; }
.tag.ok { background-color: var(--chip-online-bg); color: var(--chip-online-text); border-color: var(--chip-online-border); }
.tag.no { background-color: var(--chip-offline-bg); color: var(--chip-offline-text); border-color: var(--chip-offline-border); }
.tag.unknown { background-color: var(--surface-3); color: var(--muted); border-color: var(--border); }
.mount-readonly-warning { padding: 12px 16px; border: 1px solid var(--chip-error-border); border-radius: 10px; background: var(--hover-tint-red); color: var(--chip-error-text); line-height: 1.6; }
.error-msg { color: var(--chip-error-text); }
.operation-result { min-width: 0; }
.operation-result-stats { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 14px; }
.operation-result-stats span { padding: 8px 12px; border-radius: 9px; background: var(--surface-3); color: var(--text-soft); }
.operation-result-stats .success { color: var(--success); }
.operation-result-stats .failed { color: var(--chip-error-text); }
.operation-result-message { margin: 8px 0 14px; color: var(--text-soft); line-height: 1.6; overflow-wrap: anywhere; }
.operation-result-message.warning { color: var(--chip-warning-text, #d29922); }
.operation-result-list { max-height: 50vh; max-height: 50dvh; overflow-y: auto; border: 1px solid var(--border); border-radius: 12px; }
.operation-result-item { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 14px; padding: 12px 14px; border-bottom: 1px solid var(--border); }
.operation-result-item:last-child { border-bottom: none; }
.operation-result-item code { min-width: 0; color: var(--text); overflow-wrap: anywhere; word-break: break-word; }
.operation-result-status { color: var(--muted); font-weight: 700; text-transform: uppercase; }
.operation-result-item p { grid-column: 1 / -1; margin: 0; color: var(--chip-error-text); overflow-wrap: anywhere; }
.operation-result-empty { padding: 24px; text-align: center; color: var(--muted); }
@media (max-width: 480px) {
  .operation-result-stats { display: grid; grid-template-columns: 1fr 1fr; }
  .operation-result-item { grid-template-columns: minmax(0, 1fr); }
  .operation-result-status { justify-self: start; }
}
.preview-dialog-body { height: 100%; box-sizing: border-box; padding: 4px 0 12px; display: flex; flex-direction: column; gap: 10px; /* 桌面保持 1050px 最小宽；⚠️ 不能写 min(1050px, 100%)——百分比相对收缩适应的弹窗内容盒解析会塌缩为 0，导致桌面弹窗失去最小宽度；移动端由下方媒体查询收纳 */ min-width: 1050px; }
.preview-dialog-body.fullscreen { min-width: 0; }
/* 📱 弹窗体最小宽移动端收纳：桌面（>768px）保持原像素最小宽与视觉完全不变，
   弹窗本体已有 min-width: min(420px, 90vw)（DialogModal）兜底窄屏 */
@media (max-width: 768px) {
  .preview-dialog-body,
  .rename-dialog-body,
  .permission-dialog-body,
  .compress-dialog-body { min-width: 0; }
}
.editor-stats { margin-right: auto; align-self: center; font-size: 0.85rem; color: var(--muted); font-variant-numeric: tabular-nums; }
.fullscreen-btn { background: none; border: none; cursor: pointer; color: var(--muted); width: 24px; height: 24px; padding: 0; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; line-height: 1; transition: background-color 0.2s ease, color 0.2s ease; }
.fullscreen-btn:hover { background: var(--surface-3); color: var(--text); }
.preview-content { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--surface-2); border-radius: 12px; border: 2px solid var(--border); padding: 4px; overflow: hidden; box-shadow: inset 0 4px 12px rgba(0, 0, 0, 0.06); }
.code-editor { flex: 1; min-height: 0; display: flex; align-items: stretch; overflow: hidden; }
.line-gutter { flex: none; box-sizing: border-box; padding: 20px 10px 20px 14px; text-align: right; color: var(--muted); background: var(--surface-3); border-right: 1px solid var(--border); border-radius: 8px 0 0 8px; font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace; font-size: 1.05rem; line-height: 1.65; white-space: pre; user-select: none; overflow: hidden; }
.preview-content pre { flex: 1; min-width: 0; min-height: 0; margin: 0; padding: 20px; background: transparent; color: var(--text); font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace; font-size: 1.05rem; line-height: 1.65; white-space: pre; word-break: normal; overflow: auto; }
.editable-textarea { flex: 1; min-width: 0; min-height: 0; padding: 20px; background: transparent; color: var(--text); font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace; font-size: 1.05rem; line-height: 1.65; border: none; border-radius: 0 8px 8px 0; outline: none; resize: none; overflow: auto; box-shadow: none; }
.preview-content pre::-webkit-scrollbar, .editable-textarea::-webkit-scrollbar { width: 8px; height: 8px; }
.preview-content pre::-webkit-scrollbar-thumb, .editable-textarea::-webkit-scrollbar-thumb { background: var(--border-strong); border-radius: 10px; }
.preview-content pre::-webkit-scrollbar-track, .editable-textarea::-webkit-scrollbar-track { background: transparent; }
.preview-content pre:empty::before { content: '文件内容为空'; color: var(--muted); font-style: italic; display: block; text-align: center; padding: 80px 0; }
.empty-msg { text-align: center; padding: 60px 0; color: var(--muted); }
.fm-footer { padding: 12px 24px; background: var(--header-bg); border-top: 1px solid var(--border); font-size: 0.85rem; color: var(--muted); display: flex; justify-content: space-between; }
.spacer { flex-grow: 1; min-width: 20px; }
.breadcrumb .crumb { padding: 4px 10px; border-radius: 6px; cursor: pointer; transition: all 0.2s; }
.breadcrumb .crumb:hover { background: var(--chip-syncing-bg); color: var(--chip-syncing-text); }
.breadcrumb .crumb:last-child { font-weight: 600; color: var(--text); }
.fm-toolbar button[disabled] { opacity: 0.45; cursor: not-allowed; background-color: var(--surface-3); color: var(--muted); border-color: var(--border); box-shadow: none; }
.fm-toolbar button[disabled]:hover { background-color: var(--surface-3); transform: none; }
.picker-content { height: 100%; box-sizing: border-box; display: flex; flex-direction: column; }
.dir-list { flex: 1; min-height: 0; overflow-y: auto; border: 2px solid var(--border); border-radius: 12px; background: var(--card); margin-top: 10px; }
.dir-item { padding: 14px 18px; cursor: pointer; border-bottom: 1px solid var(--border); display: flex; align-items: center; gap: 12px; transition: all 0.2s ease; color: var(--text-soft); font-size: 0.95rem; }
.dir-item:hover { background-color: var(--surface-3); }
.dir-list .dir-item.selected { background-color: var(--chip-syncing-bg) !important; color: var(--primary) !important; border-left: 4px solid var(--primary) !important; font-weight: 600; padding-left: 22px; }
.dir-item span { pointer-events: none; }
.delete-confirm-body { text-align: center; padding: 20px 0; }
.action-btn.delete-btn:hover { background: var(--hover-tint-red); color: var(--chip-error-text); }
.warning-icon { font-size: 3rem; margin-bottom: 10px; }
.warning-text { color: var(--chip-error-text); font-size: 0.9rem; margin-top: 10px; }
.close-btn { background: transparent; border: none; font-size: 1.5rem; cursor: pointer; color: var(--muted); padding: 6px; border-radius: 8px; line-height: 1; display: inline-flex; align-items: center; justify-content: center; transition: background-color 0.2s ease; }
.close-btn:hover { background-color: var(--surface-3); }
.close-btn:active { background-color: var(--border-strong); }
.encryption-status { margin-left: auto; font-weight: 500; }
.encryption-status.encrypted { color: var(--success); }
.encryption-status.plaintext { color: #d29922; font-weight: bold; }
.file-name-cell { cursor: pointer; user-select: text; -webkit-user-select: text; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 📱 触屏适配：窄屏收纳低价值列；触屏上操作列由长按菜单全量承接（避免按钮挤压），
   行内容禁用系统文本选择，防止长按呼出菜单时弹出 iOS 选择放大镜 */
@media (max-width: 768px) {
  .file-table th:nth-child(4), .file-table td:nth-child(4) { display: none; }
  /* 📱 窄屏（非触屏）空间不足以让操作列保持单行：放开操作列定宽与不折行，让其按按钮组实宽自适应并可折行，
     名称列只吃剩余空间——既不被定宽操作列挤到不可读，也不会因百分比抢占把操作列压成竖排 */
  .file-table th:nth-child(5) { width: auto; }
  .file-table th:nth-child(5), .file-table td:nth-child(5) { white-space: normal; }
}
@media (max-width: 480px) {
  .file-table th:nth-child(3), .file-table td:nth-child(3) { display: none; }
}
@media (max-width: 768px) and (pointer: coarse) {
  .file-table th:nth-child(5), .file-table td:nth-child(5) { display: none; }
  .file-table tr { user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
}
.touch-hint { color: var(--muted); font-size: 0.8rem; }
@media (max-width: 768px) {
  .fm-footer { flex-wrap: wrap; gap: 6px; padding: 10px 14px; }
  .touch-hint { flex-basis: 100%; order: 10; }
}
.upload-progress-wrapper { position: relative; width: 100%; height: 6px; background: var(--surface-3); overflow: hidden; }
.upload-progress-bar { height: 100%; background: linear-gradient(90deg, var(--primary), #60a5fa); transition: width 0.2s cubic-bezier(0.4, 0, 0.2, 1); }
.upload-progress-percent { position: absolute; right: 16px; top: -18px; font-size: 0.75rem; font-weight: 700; color: var(--primary); background: var(--card); padding: 0 4px; border-radius: 4px; box-shadow: 0 1px 2px rgba(0,0,0,0.05); }
.upload-status-metrics { display: flex; align-items: center; gap: 12px; margin-left: 20px; }
.chunk-badge { background: var(--surface-3); color: var(--text-soft); padding: 2px 8px; border-radius: 6px; font-size: 0.8rem; font-weight: 600; border: 1px solid var(--border); }
.speed-badge { background: var(--chip-syncing-bg); color: var(--chip-syncing-text); padding: 2px 8px; border-radius: 6px; font-size: 0.8rem; font-weight: 600; border: 1px solid var(--chip-syncing-border); }
/* 📦 ZIP 压缩/解压：压缩弹窗、忙碌遮罩与右键菜单 */
.compress-dialog-body { padding: 24px 0; min-width: 460px; }
.compress-dialog-body .input-group { margin-bottom: 16px; }
.compress-dialog-body .input-group label { display: block; font-size: 1.1rem; font-weight: 700; color: var(--text-soft); margin-bottom: 10px; margin-left: 4px; }
.compress-hint { font-size: 0.9rem; color: var(--muted); margin: 0 4px; }
.archive-busy-overlay { position: absolute; inset: 0; z-index: 20; background: rgba(15, 23, 42, 0.35); backdrop-filter: blur(2px); display: flex; align-items: center; justify-content: center; }
.archive-busy-overlay span { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 24px; font-size: 1rem; font-weight: 700; color: var(--text); box-shadow: 0 10px 30px rgba(0, 0, 0, 0.2); }
/* 🔄 目录加载遮罩：沿用忙碌遮罩视觉；列表有内容时压暗蒙层让提示更醒目，旋转图标取主题主色 */
.fm-loading-overlay { z-index: 30; background: rgba(15, 23, 42, 0.45); }
.fm-loading-overlay span { display: inline-flex; align-items: center; gap: 10px; }
.fm-loading-spinner { width: 18px; height: 18px; flex: none; border-radius: 50%; border: 3px solid var(--primary); border-top-color: transparent; animation: fm-spin 0.8s linear infinite; }
@keyframes fm-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .fm-loading-spinner { animation-duration: 1.6s; } }
.context-menu { position: fixed; z-index: var(--z-dialog); min-width: 200px; background: var(--card); border: 1px solid var(--border-strong); border-radius: 10px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.25); padding: 6px; display: flex; flex-direction: column; }
.ctx-item { display: flex; align-items: center; gap: 8px; width: 100%; border: none; background: transparent; color: var(--text-soft); padding: 8px 12px; border-radius: 6px; font-size: 0.9rem; cursor: pointer; text-align: left; transition: background 0.15s; white-space: nowrap; }
.ctx-item:hover { background: var(--surface-3); color: var(--text); }
.ctx-item.danger:hover { background: var(--hover-tint-red); color: var(--chip-error-text); }
.ctx-sep { height: 1px; background: var(--border); margin: 4px 6px; }
.unzip-overwrite-row { display: flex; align-items: center; gap: 8px; margin-top: 10px; font-size: 0.9rem; color: var(--text-soft); cursor: pointer; user-select: none; }
.unzip-overwrite-row input[type="checkbox"] { width: 16px !important; height: 16px !important; margin: 0 !important; padding: 0 !important; font-size: inherit !important; font-family: inherit !important; border-radius: 4px !important; box-shadow: none !important; }
</style>