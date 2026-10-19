// src/lib/task-templates/types.ts
// 🧩 任务模板契约：模板 = 面板侧的数据 + 纯函数，产物是一段可直接编辑的 shell 文本。
//
// 为什么是「生成文本」而不是「下发模板」：
//   任务在传输层就是一个字符串（启动任务 string[] / 定时任务 Record<cron, string>，
//   见 lib/agent-client.ts setOneTimeTasks / setCronTasks），节点侧没有模板概念，
//   也不该为面板的编排需求新增概念。模板元信息只存面板本地（见 meta.ts）。
//
// 编排模型：模板 = 若干「执行单元」(UnitSpec)，每个单元 = 条件[] + 动作[]。
//   单元内：条件全部成立（AND）→ 依次执行该单元的动作；条件不成立 → 跳过本单元、继续下一个单元。
//   于是「一个条件一个动作」是默认形态，「只有动作」（无条件）与「多条件多动作」都自然成立，
//   多个单元就是并列的多组判断，互不影响。
//
// 拼装铁律（后期加积木必须遵守，否则生成的 shell 结构会崩）：
//   1. kind='condition' 的块只能产出「判断表达式」（函数调用或单条 test），不得产出 if/for 等控制流；
//   2. kind='step' 的块产出完整语句，块内部自带 if/for 是允许的；
//   3. 「二选一」的场景不要靠两个块拼，用同一个块的枚举字段表达（形状固定，生成结果才唯一）；
//   4. 需要函数/全局片段时用 ctx.declare() 声明，由 ctx 自动去重；
//   5. 块的 shell 函数一律「参数化」：同一个块出现在多个执行单元时靠实参区分，避免互相覆盖；
//      块内声明的 shell 变量一律用 ctx.varName('X') 取带单元后缀的名字。

export type FieldType = 'text' | 'number' | 'select' | 'secret' | 'textarea' | 'checkbox'

export interface FieldSpec {
  key: string
  label: string
  type: FieldType
  /** 示例值：只作占位提示，不写进输入框、也不参与生成（用户填了才算数） */
  sample?: string
  /** 输入框占位文案（比 sample 更自由，例如“77.90.52.212:26891 / https://domain.com”） */
  placeholder?: string
  /** 字段说明（hover 提示）：不占版面，需要细节时才看 */
  hint?: string
  /** 允许预填的默认值：仅给「次要配置项」用，避免输入界面变成一堆空框 */
  default?: string | number
  required?: boolean
  options?: Array<{ label: string; value: string }>
  min?: number
  max?: number
  /**
   * 栅格宽度提示：表单用自动栅格排布，靠这个控制一行放几个字段。
   *  - 'half'（默认）：普通输入框，一行 2~3 个
   *  - 'quarter'：short 选项/数字，一行可放更多
   *  - 'full'：多行文本、长脚本，独占整行
   */
  width?: 'half' | 'quarter' | 'full'
}

/** shell 单引号转义等生成期工具（由 shell.ts 提供，块不得自行实现） */
export interface ShellEscape {
  sh(value: string): string
  json(value: unknown): string
}

export interface RenderCtx extends ShellEscape {
  /** 取本块的文本字段值（已 trim，缺省回落 default，但绝不回落 sample） */
  v(key: string): string
  /** 取本块的数字字段值（缺省回落 default，非法值回落 0） */
  n(key: string): number
  /** 读取其他块的字段值（跨块引用） */
  vOf(blockId: string, key: string): string
  /** 读取 checkbox 字段（'1'=勾选，'0'/空=未勾选） */
  isChecked(key: string): boolean
  /**
   * 变量名加单元后缀：同一块被多个执行单元使用时互不覆盖。
   * 例：unit='1' 时 varName('TUNNEL_URL') → TUNNEL_URL_1；无单元上下文时原样返回。
   */
  varName(base: string): string
  /** 当前执行单元标识（'0'、'1'…） */
  readonly unit: string
  /** 声明函数 / 全局片段（去重，首次声明写入脚本头部） */
  declare(name: string, code: string): void
  /** 声明依赖命令（curl / nc…），脚本头部统一生成缺失检查 */
  requires(cmds: string[], extra?: string[]): void
  /** 声明「可选依赖」：缺失只告警不退出（多级探测链场景） */
  softRequires(cmds: string[]): void
  /**
   * 追加提示（面板展示，不写进脚本）。
   * ⚠️ 校验类提示（含用户输入原文）必须走这里，避免把无效输入写进节点任务注释。
   */
  note(text: string): void
  /** 追加中性描述（会写进脚本头部注释；不得含用户输入原文） */
  scriptNote(text: string): void
}

export interface BlockDecl {
  id: string
  title: string
  desc?: string
  kind: 'condition' | 'step'
  fields: FieldSpec[]
  /**
   * 互斥组：同一组内的条件块只能同时启用一个（UI 勾选新的会自动取消旧的）。
   * 用于「同一件事的两种判据」——例如网络连通性(连得上) 与 隧道域名检查(服务好)。
   */
  group?: string
  /** 预登记将要 declare 的函数名，用于避免同名冲突与重复声明 */
  declares?: string[]
  render(ctx: RenderCtx): string
}

/** 执行单元：条件全部成立则依次执行动作 */
export interface UnitSpec {
  /** 条件块 id 列表（AND；空数组成员不启用，整体为空表示无条件） */
  conditions: string[]
  /** 动作块 id 列表（按顺序执行） */
  actions: string[]
}

/** 预设组合：相当于「模板自定义」的起手式，套用后仍可自由增删改 */
export interface UnitPreset {
  id: string
  name: string
  desc: string
  units: UnitSpec[]
}

export interface TemplateDecl {
  id: string
  name: string
  desc: string
  /** 默认运行时机：cron（默认给表达式）或启动任务 */
  runner?: { type: 'cron' | 'onetime'; expr?: string }
  /** 起手式列表（用户可以一个都不用，纯手搭） */
  presets: UnitPreset[]
  /** 生成后的通用说明（面板展示） */
  warnings?: string[]
}
