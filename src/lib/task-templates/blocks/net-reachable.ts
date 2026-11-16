// src/lib/task-templates/blocks/net-reachable.ts
// 🧩 条件积木：网络连通性
// 只产出「一条判断表达式」（符合 types.ts 的拼装铁律 1），函数本体用 ctx.declare 声明。
//
// 探测策略：curl → wget → nc → bash /dev/tcp（HTTP 模式优先 curl/wget 发真请求）。
// 但把「HTTP 请求探测」与「纯 TCP 连接探测」分开：
//   写了协议（http/https）→ 发请求看能否拿到响应（退出码非 0 即视为不可达）
//   只写 host:port        → 只判端口连通性，不假设协议（避免用错协议得出错误结论）
//
// 「连续失败 N 次才触发」：阈值 failThreshold（默认 1 = 单次失败即触发）；
// N>1 时走公共状态机（shell.ts consecutiveThresholdCall）计数，状态落在节点本地文件
// （跨任务运行持久化，中间出现一次成功即清零，连续失败 N 次才触发）。
//
// ⚠️ 探针函数已参数化（模式/URL/host/port/超时）：同一个块出现在多个执行单元时靠实参区分。

import type { BlockDecl } from '../types'
import { parseEndpoint } from '../../endpoint'
import { consecutiveThresholdCall } from '../shell'

/** 由解析结果生成探测函数源码。导出以便单测直接校验生成的 shell 片段 */
export function buildReachableFunction(): string {
  return `target_reachable() {
  _net_mode="$1"
  _net_url="$2"
  _net_host="$3"
  _net_port="$4"
  _net_timeout="$5"
  if [ "$_net_mode" = "http" ]; then
    if command -v curl >/dev/null 2>&1; then
      curl -s -o /dev/null --connect-timeout "$_net_timeout" --max-time "$_net_timeout" "$_net_url"
      return $?
    fi
    if command -v wget >/dev/null 2>&1; then
      wget -q -T "$_net_timeout" -t 1 -O /dev/null "$_net_url"
      return $?
    fi
    # 有协议但缺 curl/wget：退回纯端口探测，并在日志里说明
    echo "[$(date '+%F %T')] 未找到 curl/wget，改用 TCP 端口探测" >&2
  fi
  if command -v nc >/dev/null 2>&1; then
    nc -z -w "$_net_timeout" "$_net_host" "$_net_port" >/dev/null 2>&1
    return $?
  fi
  if command -v bash >/dev/null 2>&1; then
    # ⚠️ /dev/tcp 只有 bash 认：当前 shell 可能是 dash/sh，对它来说 "host:port"
    # 是个普通文件名——exec 3<> 直接把这个文件创建出来并返回 0，于是关闭端口
    # 也被判「可达」（且在工作目录留下杂散文件）。所以必须显式落到 bash。
    # /dev/tcp 的 IPv6 用裸地址（实测 bash 不接受 [::1] 这种带方括号的写法）。
    if [ -n "$BASH_VERSION" ]; then
      (exec 3<>"/dev/tcp/$_net_host/$_net_port") 2>/dev/null || return 1
      exec 3<&- 3>&-
      return 0
    fi
    bash -c 'exec 3<>"/dev/tcp/$1/$2"' _ "$_net_host" "$_net_port" >/dev/null 2>&1
    return $?
  fi
  echo "[$(date '+%F %T')] 无可用探测工具 (curl / wget / nc / bash)，判定为不可达" >&2
  return 1
}`
}

export const netReachable: BlockDecl = {
  id: 'net-reachable',
  title: '网络连通性',
  desc: '探测目标地址是否可达（只看连得上，不看 HTTP 状态码）。未写协议时只判端口连通性。',
  kind: 'condition',
  group: 'reachability',
  declares: ['target_reachable'],
  fields: [
    {
      key: 'address',
      label: '目标地址',
      type: 'text',
      required: true,
      width: 'half',
      sample: '77.90.52.212:26891',
      placeholder: '77.90.52.212:26891 / https://domain.com',
      hint: '支持 IP、域名、带端口，允许写 http:// 或 https://；不写协议则只做 TCP 端口探测'
    },
    {
      key: 'when',
      label: '触发判定',
      type: 'select',
      default: 'unreachable',
      width: 'half',
      options: [
        { label: '不可达时触发', value: 'unreachable' },
        { label: '可达时触发', value: 'reachable' }
      ]
    },
    {
      key: 'timeout',
      label: '超时(秒)',
      type: 'number',
      default: 3,
      min: 1,
      max: 60,
      width: 'quarter',
      hint: '连接超时；穿透受限的网络建议 5-10 秒'
    },
    {
      key: 'failThreshold',
      label: '连续失败次数',
      type: 'number',
      default: 1,
      min: 1,
      max: 100,
      width: 'quarter',
      hint: '连续失败 N 次（中间无一次成功）才触发；1 次 = 单次失败即触发（默认）'
    }
  ],
  render(ctx) {
    const parsed = parseEndpoint(ctx.v('address'))
    if (!parsed.endpoint) {
      // 字段校验在 UI 层拦下；此处保守返回 false，绝不生成危险的无条件执行
      ctx.note(`目标地址未通过解析：${parsed.error}`)
      return 'false'
    }
    const ep = parsed.endpoint
    const timeout = Math.min(Math.max(ctx.n('timeout') || 3, 1), 60)
    // ctx.n 对缺失字段回落 0；阈值必须先取原始字符串，空串回落默认 1
    const rawThreshold = ctx.v('failThreshold')
    const threshold = rawThreshold === '' ? 1 : Math.min(Math.max(Number(rawThreshold) || 1, 1), 100)
    const unreachable = ctx.v('when') !== 'reachable'

    ctx.declare('target_reachable', buildReachableFunction())
    // 探测链上的工具都是「有则用」，缺一个不该让整条任务失败
    ctx.softRequires(['curl', 'wget', 'nc', 'bash'])
    ctx.scriptNote(`连通性探测目标：${ep.authority}（${ep.mode === 'http' ? `${ep.scheme.toUpperCase()} 请求` : '纯 TCP 端口'}${threshold > 1 ? `，连续失败 ${threshold} 次才触发` : '，单次失败即触发'}）`)

    // 变量带执行单元后缀，多个单元引用同一块时互不覆盖
    const set = (base: string, value: string) => `${ctx.varName(base)}=${ctx.sh(value)}`
    ctx.declare(
      `net-reachable:vars:${ctx.unit}:${ep.authority}`,
      [
        set('NET_MODE', ep.mode),
        set('NET_URL', ep.url),
        set('NET_HOST', ep.host),
        set('NET_PORT', String(ep.port)),
        set('NET_TIMEOUT', String(timeout))
      ].join('\n')
    )

    const call = [
      'target_reachable',
      `"$${ctx.varName('NET_MODE')}"`,
      `"$${ctx.varName('NET_URL')}"`,
      `"$${ctx.varName('NET_HOST')}"`,
      `"$${ctx.varName('NET_PORT')}"`,
      `"$${ctx.varName('NET_TIMEOUT')}"`
    ].join(' ')

    // 「触发侧」表达式：不可达=「! call」，可达=「call」
    const probeExpr = unreachable ? `! ${call}` : call
    if (threshold <= 1) {
      return probeExpr
    }
    // N>1：生成无参包装函数（变量在生成期写死，状态机负责计数），条件表达式为状态机调用
    const wrapper = `__net_probe_${ctx.unit || '0'}() {
  ${probeExpr}
}`
    ctx.declare(`net-reachable:csp-probe:${ctx.unit}`, wrapper)
    return consecutiveThresholdCall(ctx, {
      slug: 'net',
      threshold,
      probeFn: `__net_probe_${ctx.unit || '0'}`,
      label: `网络连通性 ${ep.authority}（${unreachable ? '不可达' : '可达'}）`
    })
  }
}
