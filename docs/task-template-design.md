# 全局任务中心：从模板创建任务 —— 设计方案（未动代码）

> **状态更新：已按本方案实现（2026-10-13）。** 落地文件与「怎么加新块/新模板」见文末 §10；
> §9 的四个待拍板项按以下默认值实现：入口=新增卡片内的「创建方式」下拉、落盘=生成到命令框（可再手改）、
> 探测工具=保持 curl → wget → nc → bash 四级链（缺工具只告警不失败）、token=不落面板本地凭据表（每次填写）。

> 目标：在「全局任务中心」里增加 **从模板创建任务**，内置 **GitHub 任务触发模板**（含网络连通性触发条件），
> 并且**块可拼装**：换触发条件、换动作、加模板都是"加一个数据文件"，不改 UI。

---

## 0. 三条硬约束（决定了整个架构）

| 事实 | 来源 | 设计后果 |
|---|---|---|
| 一条任务在传输层就是**一个字符串**：启动任务 `string[]`，定时任务 `Record<cron表达式, string>` | [agent-client.ts:928-931](src/lib/agent-client.ts#L928-L931) | 模板**必须在面板侧渲染成纯 shell 文本**，节点侧零新增概念。不做占位符下发、不做节点侧模板引擎。 |
| 节点侧清单与面板镜像是**单向同步**（面板 → 节点），远端为空才回灌 | [task-daemon.ts:269-283](src/lib/task-daemon.ts#L269-L283) | 模板元信息（用的哪个模板/块）**不能塞进任务字符串**，否则污染执行内容、破坏比对。元信息存面板本地。 |
| 启动任务语义：**0.5.7+ 代理仅首次设置时执行** | [GlobalTaskCenter.vue:808-810](src/components/GlobalTaskCenter.vue#L808-L810) | 本模板默认落**定时任务**（cron），启动任务只是「运行时机」的一个选项。 |

**一句话架构**：模板 = 面板侧的数据 + 纯函数；产物 = 一段可直接编辑的 shell 文本；节点侧完全不知道模板存在。

---

## 1. 块模型

把一段任务拆成三层，层与层之间只有一个契约：**文本**。

```
┌─ 运行时机 Runner ────────────────────────────┐  不产生 shell 代码
│  cron（默认 0 8 * * *，已有 5 个预设） / 启动任务   │  → 决定写进 cronTasks 还是 onetimeTasks
└──────────────────────────────────────────────┘
┌─ 前置条件 Preflight[] ───────────────────────┐  每个块产出一条「判断表达式」
│  网络连通性(可访问/不可访问) · 时间段 · 磁盘剩余  │  → 全部 && 串联成一个 if 条件
└──────────────────────────────────────────────┘
┌─ 动作 Step[] ────────────────────────────────┐  每个块产出一段「执行语句」
│  GitHub 触发 workflow · Webhook 通知 · 执行脚本  │  → 条件成立时按顺序执行
└──────────────────────────────────────────────┘
```

渲染结果（固定骨架，任何模板都长这样）：

```sh
#!/bin/sh
# ===== 任务：<模板名> · 由面板模板生成 <时间戳> =====

# ---- 依赖与前置检查 ----
command -v curl >/dev/null 2>&1 || { echo '缺少依赖: curl' >&2; exit 1; }

# ---- 前置条件 ----
target_reachable() { ... }        # 各条件块声明的函数（自动去重）
in_time_window()  { ... }
if target_reachable && in_time_window; then
  # ---- 动作 ----
  ...                             # 各动作块的语句，按顺序
else
  echo "[$(date '+%F %T')] 条件不满足，跳过"
fi
```

### 拼装规则（写进类型里，防止后期跑偏）

1. 前置条件块**只允许产出表达式**（函数调用或单条测试），不产出控制流。
   - 原因：`A && if ...; then` 会破坏 if 结构，拼装语义直接崩。
2. 动作块按顺序插入 `then` 分支，块内自带 `if`/`for` 是允许的（它已经是完整语句）。
3. 需要「二选一」的场景（例如"通了报平安 / 不通就触发"）**不靠拼装**，用同一个块的一个枚举字段表达
   （见下方 `when` 字段）——形状固定，代码生成才有唯一解。
4. 函数/片段去重：`ctx.declare(name)` 登记，重复声明自动跳过。

---

## 2. 类型（草案）

```ts
// src/lib/task-templates/types.ts
export type FieldType = 'text' | 'number' | 'select' | 'secret' | 'textarea'

export interface FieldSpec {
  key: string
  label: string
  type: FieldType
  placeholder?: string
  hint?: string
  default?: string | number
  required?: boolean
  options?: Array<{ label: string; value: string }>
  pattern?: string          // 正则（字符串形式，便于模板文件纯数据化）
  patternHint?: string      // 校验失败提示，例如「格式：owner/repo」
}

/** 渲染上下文：字段值 + 依赖收集 + 生成代码回执 */
export interface RenderCtx {
  v(key: string): string                                  // 取字段值（trim 后）
  n(key: string): number                                  // 取数字字段
  sh(value: string): string                               // shell 单引号转义（'  →  '\''）
  json(value: string): string                             // JSON 值 + shell 转义，用于 -d 载荷
  declare(name: string, code: string): void               // 声明函数/片段，重复自动去重
  requires(cmds: string[], extra?: string[]): void        // 声明依赖命令（curl、nc…）
  note(text: string): void                                // 生成后提示（例如"token 明文存节点"）
}

export interface BlockDecl {
  id: string
  title: string
  desc?: string
  /** condition：产出一条判断表达式；step：产出一段执行语句 */
  kind: 'condition' | 'step'
  fields: FieldSpec[]
  /** 默认关闭时的预填值 */
  defaults?: Record<string, string | number>
  render(ctx: RenderCtx): string
}

export interface TemplateDecl {
  id: string
  name: string
  desc: string
  /** 默认运行时机；UI 可改 */
  runner?: { type: 'cron' | 'onetime'; expr?: string }
  /** 动作块（至少一个） */
  steps: BlockDecl[]
  /** 可选前置条件块（默认勾选其中若干） */
  conditions?: Array<BlockDecl & { defaultOn?: boolean }>
  /** 生成后的说明/警示 */
  warnings?: string[]
}
```

注册表（新增模板 = 新增一个 `blocks/*.ts` + 在 `registry.ts` 的数组里加一行）：

```ts
// src/lib/task-templates/registry.ts
import { githubWorkflowDispatch } from './blocks/github-dispatch'
import { netReachable } from './blocks/net-reachable'
import { timeWindow } from './blocks/time-window'

export const CONDITION_BLOCKS: BlockDecl[] = [netReachable, timeWindow]   // 跨模板复用的条件积木
export const TEMPLATES: TemplateDecl[] = [githubTriggerTemplate]          // 模板
```

---

## 3. 实例：GitHub 任务触发模板

### 3.1 组成

| 层 | 块 | 关键字段（默认值） |
|---|---|---|
| 运行时机 | cron（默认） | `0 8 * * *`（复用已有预设列表框） |
| 前置条件 | **网络连通性 → 不可访问时触发** | `目标地址`（默认 `77.90.52.212`）、`端口` 26891、`协议` http、`超时` 3s、`判定`= 连接失败即通过、`探测路径` `/` |
| 动作 | **GitHub 触发 workflow_dispatch** | `仓库` `liveqte/renew_tasks`、`工作流文件` `ryft.yml`、`分支` `main`、`Token`（secret）、`事件类型`（留空）、`附加载荷`（留空） |
| 动作 | 日志输出（可选，默认开） | 正常/异常两行时间戳日志 |

### 3.2 生成的脚本（默认参数展开）

```sh
#!/bin/sh
# ===== 任务：GitHub 任务触发 · 由面板模板生成 =====
# 生成时间: 2026-02-14 10:03:21

# ---- 依赖与前置检查 ----
command -v curl >/dev/null 2>&1 || { echo '缺少依赖: curl' >&2; exit 1; }

# ---- 前置条件 ----
# [1] 网络连通性：不可访问时通过
TARGET_URL='http://77.90.52.212:26891/'
TARGET_HOST='77.90.52.212'
TARGET_PORT='26891'
PROBE_TIMEOUT='3'

target_reachable() {
  if command -v curl >/dev/null 2>&1; then
    curl -s -o /dev/null --connect-timeout "$PROBE_TIMEOUT" --max-time "$PROBE_TIMEOUT" "$TARGET_URL"
    return $?
  fi
  if command -v wget >/dev/null 2>&1; then
    wget -q -T "$PROBE_TIMEOUT" -t 1 -O /dev/null "$TARGET_URL"
    return $?
  fi
  if command -v nc >/dev/null 2>&1; then
    nc -z -w "$PROBE_TIMEOUT" "$TARGET_HOST" "$TARGET_PORT" >/dev/null 2>&1
    return $?
  fi
  if [ -n "$BASH_VERSION" ] || [ -x /bin/bash ]; then
    (exec 3<>"/dev/tcp/$TARGET_HOST/$TARGET_PORT") 2>/dev/null || return 1
    exec 3<&- 3>&-
    return 0
  fi
  echo '[条件] 无可用探测工具 (curl / wget / nc / bash)，判定为不可访问' >&2
  return 1
}

# ---- 判定 ----
if target_reachable; then
  _condition_ok=1
else
  _condition_ok=0
fi
# 判定=不可访问时触发
[ "$_condition_ok" -eq 1 ] && _pass=0 || _pass=1
[ "$_pass" -eq 1 ] || { echo "[$(date '+%F %T')] 前置条件不满足，跳过"; exit 0; }

# ---- 动作 ----
# [1] GitHub 触发 workflow：liveqte/renew_tasks / ryft.yml @ main
DISPATCH_TOKEN='ghp_xxx'
DISPATCH_RESP=$(
  curl -sS -o /dev/null -w '%{http_code}' -X POST \
    -H "Authorization: Bearer $DISPATCH_TOKEN" \
    -H 'Accept: application/vnd.github+json' \
    -H 'X-GitHub-Api-Version: 2022-11-28' \
    -H 'Content-Type: application/json' \
    -d '{"ref":"main"}' \
    'https://api.github.com/repos/liveqte/renew_tasks/actions/workflows/ryft.yml/dispatches'
)
if [ "$DISPATCH_RESP" = "204" ]; then
  echo "[$(date '+%F %T')] 已触发 liveqte/renew_tasks/ryft.yml @ main"
else
  echo "[$(date '+%F %T')] 触发失败，HTTP $DISPATCH_RESP" >&2
  exit 1
fi
```

### 3.3 相对你原始脚本的 6 处修正（全是真实会咬人的点）

| # | 原脚本 | 问题 | 生成器 |
|---|---|---|---|
| 1 | `-d '{"ref":"main"}'` 但**没有 `Content-Type: application/json`** | GitHub 会 400 解析失败 | 固定带上 `Content-Type: application/json` |
| 2 | `#!/bin/sh` + `/dev/tcp` 兜底 | `/dev/tcp` 是 bash 特性；命令由代理拉起时，shebang 未必生效，`$BASH_VERSION` 在 dash 下为空。**dash 更坑：`exec 3<>"host:port"` 对它只是个文件名，会直接建出这个文件并返回 0 → 关闭端口被判「可达」** | 当前 shell 是 bash 才走 `/dev/tcp`；否则显式 `bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$host" "$port"` 起子 shell。`/dev/tcp` 的 IPv6 用**裸地址**（bash 不认 `[::1]` 这种带方括号写法），所以传 host/port 而不是 authority |
| 3 | `-H "Accept: application/vnd.github.v3+json"` | 老写法，仍可用；官方现行是 `application/vnd.github+json` | 换成现行头，并加 `X-GitHub-Api-Version` |
| 4 | `curl -X POST` 无 `-sS` | 失败时无错误信息（默认静默），日志里查不出原因 | `-sS` + `-w '%{http_code}'`，按 **204** 判成功 |
| 5 | 探测用 `curl` 不管 HTTP 状态，只看退出码 | 语义其实是"连得上/连不上"，这是**对的**（你关心可达性），但要显式写清 | `-o /dev/null` 丢弃正文，只用退出码；把"判定"做成可选（可达时触发 / 不可达时触发） |
| 6 | `exec 3<&-` 分配失败时没有防御 | `3<>/dev/tcp` 失败后 `exec 3<&-` 会对未打开的描述符操作 | 子 shell 里 `exec 3<>...` 后判返回码，成功才关闭 |

### 3.4 Token 处理（安全上的诚实说明）

- 无论怎么设计，**token 最终都以明文躺在这条任务里，并被写进节点**（你的原脚本 `ghp_xx` 就是内联的）。
  模板化不会让这件事变得更糟，但可以做两件让它更好的事：
  1. `secret` 字段在面板里显示为 `ghp_••••`，**且记住值**（面板本地凭据表），下次新建直接复用 → 减少到处粘贴明文；
  2. 生成后弹一条 `warning`：「Token 将以明文写入节点任务配置，请使用**最小权限、仅 actions:write** 的 fine-grained PAT，并设置有效期」。

> 顺带提醒：你贴出的这个 `ghp_xx` 如果就是真实 token 的前缀，建议**立刻吊销重建**（fine-grained，仅 `liveqte/renew_tasks` 的 Actions: write），再填进模板。

---

## 4. 交互方案（尽量少的 UI 改动）

复用现有 `editor-card` 形态，不新增弹窗（弹窗已有一层 `DialogModal` 叠加，不再加层）：

```
[工具条]  ➕ 新增定时任务   ▾ 从模板创建…      ← 新增一个下拉/按钮（与「新增」并排）
              │
              └─ 选中「GitHub 任务触发」后，新增卡片变成：

┌ ➕ 新增定时任务 · 模板：GitHub 任务触发 ─────────────────────────┐
│ 指派节点: [host-ship ▾]                                         │
│ 运行时机: [● 定时  0 8 * * * ▾] [○ 启动任务]   ← 复用已有 cron 预设框 │
│ ── 前置条件 ──────────────────────────────────────                │
│ ☑ 网络连通性   地址[77.90.52.212] 端口[26891] 协议[http▾] 超时[3]s │
│                判定[连接失败时触发 ▾]                             │
│ ☐ 时间段限制   从[00:00] 到[23:59]                                │
│ ── 动作 ──────────────────────────────────────────                │
│ ☑ GitHub 触发  仓库[liveqte/renew_tasks] 工作流[ryft.yml] 分支[main]│
│                Token[ghp_••••]（已记住） 事件类型[ ] 载荷[ ]        │
│ ☑ 输出日志                                                       │
│ ──────────────────────────────────────────────────                │
│ 生成预览 ▸（可折叠，只读高亮）                                     │
│ [👁 生成到编辑框]  [💾 直接保存]  [取消]                          │
└──────────────────────────────────────────────────────────────────┘
```

**关键取舍**：点「生成到编辑框」后，脚本**进入你已有的命令编辑框**（可改可看），再按你已有的「💾 保存」走原流程。

- 好处：**只加一个入口和一张卡片，保存/推送/离线待同步/去重校验全走现有代码路径**，风险最小；
- 满足"像积木一样拼"：勾选/取消块 → 重新生成即得到不同脚本；
- 同一模板可反复实例化（改参数重新生成），不会产生第二套写盘逻辑。

---

## 5. 元信息（可选，但推荐）

新增一个**完全独立**的本地表，不碰 `AgentNode`（避免污染云同步与 `nodeStableSignature`）：

```ts
// src/lib/task-templates/meta.ts
// localStorage: kisama_task_template_meta_v1
interface TaskTemplateMeta {
  nodeId: string
  kind: 'onetime' | 'cron'
  key: string            // onetime 用内容指纹（idx 不稳），cron 用表达式
  templateId: string
  templateName: string
  values: Record<string, string | number>
  blocks: string[]       // 勾选的块 id
  scriptHash: string     // 生成时脚本指纹；与当前内容不一致 → 标「已手改」
  createdAt: number
}
```

用途（纯展示层，删了不影响功能）：

- 任务行上挂 `🧩 GitHub 任务触发` 徽章 + 「已手改」标记；
- 「✏️ 用模板重编辑」：还原表单 → 改参数 → 重新生成（不手编 shell）；
- 「🔁 复制到其他节点」时同样可复用（现有转移功能之外的增量）。

---

## 6. 新增一个模板要付多少成本

| 场景 | 要做的事 | 需要改 UI 吗 |
|---|---|---|
| 已有块换参数（别的仓库/别的机器） | 无，用现成模板改字段 | 否 |
| 新增**条件**积木（磁盘剩余、进程存活、时间段） | 写 1 个 `blocks/xxx.ts`（约 30 行），加进 `CONDITION_BLOCKS` | 否 |
| 新增**模板**（例如「Webhook 通知」「证书到期检查」「日志清理」） | 写 1 个 `templates/xxx.ts`，加进 `TEMPLATES` | 否 |
| 新增字段类型（例如"文件选择器"） | 改 `FieldSpec.type` + 渲染器一处 `v-if` | 是（可控的增量） |

---

## 7. 文件落点与验收

```
src/lib/task-templates/
  types.ts              类型与契约
  shell.ts              sh()/json()/依赖检查/日志/骨架渲染 renderScript()
  registry.ts           块与模板注册表（唯一需要手改的"索引"）
  blocks/net-reachable.ts      条件积木：网络连通性（本次要的）
  blocks/time-window.ts        条件积木：时间段（示范第二个条件）
  blocks/github-dispatch.ts    动作积木：workflow_dispatch
  blocks/log-line.ts           动作积木：日志输出
  templates/github-trigger.ts  模板：GitHub 任务触发
  meta.ts               （阶段 3）本地元信息
src/components/
  GlobalTaskCenter.vue  只改「新增」入口 + 卡片渲染（预计 +120 行，含样式）
```

**验收清单**

1. 新建卡片里选「GitHub 任务触发」→ 默认参数 → 生成脚本能直接在节点跑通（`204`，Actions 里出现新 run）；
2. 把"判定"改成**可达时触发** → 重新生成，脚本语义随之反向；
3. 取消勾选「输出日志」→ 重新生成，脚本里对应段落消失，其余不变；
4. 关掉「网络连通性」条件 → 脚本变为无条件触发（回归到你原始脚本的行为）；
5. 生成后手动改一行 → 保存 → 任务行标「已手改」，模板元信息不覆盖内容；
6. 新增一个条件积木（时间段）→ 只改 2 个文件，UI 无需改动即可出现新勾选项。

---

## 8. 实施阶段（每阶段都可单独验收）

| 阶段 | 内容 | 预估 |
|---|---|---|
| P1 | `types.ts` + `shell.ts` + 网络连通性/GitHub 两个块 + 模板 + 卡片渲染 + 「生成到编辑框」 | ~1 天 |
| P2 | 块勾选/参数校验/折叠预览 + 时间段块（证明可扩展） | ~0.5 天 |
| P3 | 元信息表 + 行徽章 + 「用模板重编辑」 | ~0.5 天 |
| P4 | 凭据记忆（secret 复用）+ 更多模板（Webhook、证书到期） | 按需 |

---

## 9. 需要你拍板的 4 件事

1. **入口形态**：工具条下拉「从模板创建…」够用，还是要一个独立的「模板库」弹窗（可浏览/预览/收藏）？
2. **落盘方式**：生成到编辑框（可改，推荐）／直接保存（少一步）／两者都给？
3. **Token 记忆**：允许面板本地记住 token 复用（方便，但 localStorage 明文）？默认只记不显、可一键清除；不同意就每次手填。
4. **探测工具优先级**：保持你原脚本的 `curl → wget → nc → bash/dev/tcp`，还是**只用 curl**（更简单、行为更确定，缺 curl 就直接失败）？

---

## 10. 已实现（落地说明）

### 实际文件

```
src/lib/endpoint.ts                  地址解析（IP/域名/IPv6 × 端口 × 协议）
src/lib/github.ts                    repo / workflow / ref / token 形态识别
src/lib/task-templates/
  types.ts      shell.ts      render.ts      registry.ts
  blocks/net-reachable.ts    blocks/tunnel-domain.ts   blocks/time-window.ts
  blocks/github-dispatch.ts  blocks/log-line.ts
  templates/github-trigger.ts
scripts/task-templates/              校验脚本（npm run check:task-templates）
src/components/GlobalTaskCenter.vue  新增卡片内的模板配置区（块勾选 + 动态字段 + 预览）
```

### 一个输入框吃掉所有写法（实测 55 项断言全过）

| 输入 | 解析结果 | 探测方式 |
|---|---|---|
| `77.90.52.212:26891` | tcp / 26891 | nc 或 bash `/dev/tcp`（不假设协议） |
| `http://77.90.52.212:26891` | http / 26891 | curl、wget 依次请求 |
| `https://77.90.52.212:26891` | https / 26891 | curl、wget 依次请求 |
| `http://domain.com` | http / 80 | curl、wget 依次请求 |
| `https://domain.com` | https / 443 | curl、wget 依次请求 |

附带识别：`domain.com:8443`、`https://domain.com:8443/path?q=1`（保留路径）、`[2001:db8::1]:443`（IPv6 自动补方括号）。
拒绝并给出可读原因：缺端口的裸 IP、`ftp://`、端口越界/非数字、含空格、IPv6 缺右括号。

### 加新条件 / 新模板的步骤（UI 无需改动）

```ts
// 1) 新建 src/lib/task-templates/blocks/disk-free.ts
export const diskFree: BlockDecl = {
  id: 'disk-free', title: '磁盘剩余', kind: 'condition', defaultOn: false,
  fields: [{ key: 'minMB', label: '最小剩余(MB)', type: 'number', default: 500 }],
  render(ctx) { return `[ "$(df -Pm / | awk 'NR==2{print $4}')" -ge ${ctx.n('minMB')} ]` }
}

// 2) 在 registry.ts 的 CONDITION_BLOCKS 里加一行
export const CONDITION_BLOCKS = [netReachable, timeWindow, diskFree]

// 3) 若要让某个模板默认带上它：在该模板的 conditions 数组里引用并给 defaultOn: true
```

新模板同理：写 `templates/xxx.ts`（声明 `conditions` / `steps` / `runner` / `warnings`）→ 加进 `TEMPLATES`。
组件不感知任何具体块或模板，字段表单按 `BlockDecl.fields` 声明式渲染。

### 验证方式（可复跑）

```bash
npm run check:task-templates     # 119 项：解析/校验/渲染/注入安全/状态码判定实跑/Telegram 载荷/sh -n
```

`.tmp/` 为临时验证目录，未纳入版本控制。

---

## 11. 追加：隧道域名检查（与网络连通性互为替代）

同一个模板里现在有两个**互斥**的连通性判据（`group: 'reachability'`，UI 里勾选其一即自动取消另一个）：

| 判据 | 逻辑 | 适用 |
|---|---|---|
| 网络连通性 | 有响应就算通（**不看状态码**） | 判断「网络到不到得了」 |
| **隧道域名检查** | 必须**显式 2xx**，4xx/5xx/连不上都算异常 | 判断「隧道后面的服务活着没有」 |

区别是实质性的：Cloudflare 隧道挂掉时通常返回 502/530 **错误页**，对「只看有没有响应」的判据来说依然是「通」——
所以用网络连通性做「服务异常则触发 workflow」会漏报，必须用本块。

### 判定策略（默认仅 2xx）

| 状态码 | 判定 |
|---|---|
| 2xx | 正常（唯一默认认可） |
| 401 / 403 | 默认异常；勾选「把 401/403 也算正常」后视为正常（隧道活着但被 CF Access 挡住） |
| 3xx | 按「跟随重定向」开关处理：跟随时自己跟跳（最多 5 跳）后按最终码判定，跳转环=异常；不跟随时 3xx 即异常 |
| 4xx / 5xx | 异常 |
| 000（连不上 / 无状态码） | 异常 |

### 三个实现决策（都有踩坑记录）

1. **不用 `nc` 兜底**：拿不到状态码就是异常，这正是本块的语义。仅 curl / wget，二者都缺时返回 000 → 异常。
2. **不用 `curl -L`，自己跟跳**：这样才能把「跳转环 / 超过 5 跳」与「最终 2xx」区分开，并把每一跳写进节点日志。
3. **不拼 shell 字符串、不用 `eval`**：附加请求头写入节点临时文件，探测函数用 `set --` 逐行读成 argv。
   原因：变量展开不做引号移除，`$VARS` 里的引号会变成字面量；而拼进 `eval` 既难懂又是注入面。
   实测覆盖：含 `'`、含 `"`、含连续空格的请求头都能原样作为**单个**参数传给 curl。

### 由此发现并修掉的一个真问题

测试暴露：生成期提示（如「附加请求头『xxx』不是名: 值格式」）原本会作为注释写进脚本头部，
**把用户填错的原文带进了节点任务配置**。现在 `render.ts` 把提示分拣为两类：
`scriptNotes`（中性描述，写进脚本注释）与 `uiNotes`（校验类，只给面板看）。

---

## 12. 追加：执行单元模型（取代早期的「块勾选」模型）

§1–§9 描述的是最初的「条件块 + 动作块各自勾选」方案。实际落地演进成了**执行单元**模型，以此为准：

```
模板 = 若干执行单元
每个单元 = 条件[]（AND） + 动作[]（顺序执行）
无条件单元 = 只有动作，直接执行
```

- **运行时机不再单独选择**：在哪个 Tab 操作就是哪种任务（启动任务 / 定时任务）。
- **输入界面默认只有一个条件 + 一个动作**，需要时再「➕ 加条件」「➕ 加动作」「➕ 再加一个执行单元」。
- **字段不预填默认值**：必填项只用灰色占位符给示例（`FieldSpec.sample` 不参与生成），
  仅「次要配置项」（超时、跟随重定向、请求方法）带默认值，避免界面变成一堆空框。
- **字段表单是自动栅格**（`FieldSpec.width` = half / quarter / full），hint 走 `ⓘ` 悬浮提示，
  条件区与动作区宽屏并排 —— 这两点把表单高度压掉了大半。

### 现有预设组合（`customTemplate.presets`）

| 预设 | 条件 | 动作 |
|---|---|---|
| GitHub 任务触发（默认） | 隧道域名检查 | GitHub 触发 workflow |
| 网络不通时执行自定义脚本 | 网络连通性 | 自定义脚本 |

### 现有积木

- 条件：`tunnel-domain`（隧道域名检查，要求显式 2xx）、`net-reachable`（网络连通性，只看连得上）、
  `time-window`（时间段限制）。前两者互斥（`group: 'reachability'`）。
- 动作：`github-dispatch`（workflow_dispatch，按 204 判成功）、
  `telegram-notify`（Bot API sendMessage，按 `"ok":true` 判成功）、
  `log-line`（时间戳日志）、`custom-script`（任意 shell 兜底）。

### Telegram 通知动作的两个关键取舍

1. **正文用 `--data-urlencode` 承载 JSON**，不手拼 URL：URL 编码与 shell 转义都交给工具链，
   消息里出现引号、`&`、`#`、中文都不会破坏请求（手拼 URL 是这类集成最常见的坑）。
2. **多行消息压成字面 `\n`**：JSON 里的 `\n` 由 Telegram 还原成真实换行，从而避免在单引号
   shell 字符串里塞真实换行带来的转义地狱。

成功判据是响应 JSON 里的 `"ok":true`，失败时把响应体前 300 字节打进节点日志便于定位
（常见失败：401 无效 token、400 chat not found、403 bot 不在该群/频道）。



