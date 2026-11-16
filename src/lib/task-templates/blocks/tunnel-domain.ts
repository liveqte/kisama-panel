// src/lib/task-templates/blocks/tunnel-domain.ts
// 🧩 条件积木：隧道域名检查
//
// 与「网络连通性」的区别（这是本块存在的理由）：
//   网络连通性 只要 TCP 连得上 / HTTP 有响应就算「通」——Cloudflare 隧道挂了返回 502/530 页面，
//              在它眼里依然是「通」，因为它不看状态码。
//   隧道域名检查 必须显式拿到 2xx（或用户允许的额外码），4xx / 5xx / 无响应一律判「异常」。
//   → 想判断「隧道后面的服务到底活着没有」用这个块；只想判断「网络到不到得了」用网络连通性。
//
// 实现要点：
//   - 只用 curl / wget 拿状态码，不用 nc 兜底：拿不到状态码就是「异常」，这正是本块的语义；
//   - 需要跟随重定向时自己跟（不用 curl -L）：这样才能分辨「跳转环 / 跳转次数超限」与「最终 2xx」；
//   - 判定阈值是字段（2xx / 允许 401·403），可随服务形态调整；
//   - 附加请求头写入节点临时文件，探测函数逐行读成参数（set -- 建 argv）：不需要 eval，也没有词分割隐患；
//   - ⚠️ 函数已参数化（用「后缀」间接引用各单元的变量）：多个执行单元引用同一块时靠实参区分。

import type { BlockDecl } from '../types'
import { parseEndpoint } from '../../endpoint'
import { consecutiveThresholdCall } from '../shell'

/**
 * 判定策略（与服务端实现的 case 语句一一对应，改动需同步）：
 *   2xx            → 正常（默认唯一认可的状态码区间）
 *   401 / 403      → 仅在勾选「把 401/403 也算正常」时认可（隧道活着但要求鉴权）
 *   3xx            → 跟随重定向后按最终码判定；不跟随时视为异常
 *   4xx / 5xx      → 异常（含 Cloudflare 隧道挂掉时的 502 / 530 错误页）
 *   000（连不上）  → 异常
 */
export function policySummary(allowAuth: boolean): string {
  return allowAuth ? '2xx / 401 / 403 视为正常，其余异常' : '仅 2xx 正常，4xx / 5xx / 连不上均为异常'
}

/**
 * 生成的探测函数源码（导出以便单测校验片段）。
 *
 * 设计要点（都来自踩过的坑）：
 *  - **不使用 eval 做变量间接引用**：`eval "x=\$TUNNEL_URL$_sfx"` 会展开成 `$TUNNEL_URL0`
 *    （后缀被并进变量名）→ 取到空串 → 状态码恒为空、判定恒失败。转义层层叠加还极易写错。
 *    改用「函数名带单元后缀 + 变量直接引用 + 位置参数」：每个执行单元生成自己的一份函数，
 *    变量名在生成期就写死，运行时零动态查找。
 *  - allowCodes 是生成期字面量写进 case 模式：`case x in $VAR)` 在部分 shell（msys/bash）
 *    里会把 | 当命令分隔。
 *  - callHeaders：是否生成读头文件的代码，避免无用代码。
 *  - **探测结果必须 echo 到 stdout**：tunnel_fetch_code 用 $( tunnel_probe_url_x … ) 捕获输出，
 *    而 $( ) 是子 shell——函数内赋值的全局变量（_tp_code）回不到调用方；只写变量不回显，
 *    上游就永远拿到空串，状态码恒为空、「正常时触发」的判定恒不成立（端到端测试兜底）。
 */
export function buildTunnelCheckFunction(
  fnSuffix: string,
  allowCodes: string,
  callHeaders: boolean,
  varName: (base: string) => string
): string {
  const u = fnSuffix
  const headerArgsCurl = `    if [ -f "$_tp_headers" ]; then
      while IFS= read -r _tp_h || [ -n "$_tp_h" ]; do
        [ -n "$_tp_h" ] || continue
        set -- "$@" -H "$_tp_h"
      done < "$_tp_headers"
    fi
`
  const headerArgsWget = `    if [ -f "$_tp_headers" ]; then
      while IFS= read -r _tp_h || [ -n "$_tp_h" ]; do
        [ -n "$_tp_h" ] || continue
        set -- "$@" --header="$_tp_h"
      done < "$_tp_headers"
    fi
`
  const urlVar = varName('TUNNEL_URL')
  const timeoutVar = varName('TUNNEL_TIMEOUT')
  const followVar = varName('TUNNEL_FOLLOW')
  const followMaxVar = varName('TUNNEL_FOLLOW_MAX')
  const methodVar = varName('TUNNEL_METHOD')
  const headersVar = varName('TUNNEL_HEADERS_FILE')

  return `# 隧道域名检查：返回 HTTP 状态码（000 表示连不上或工具缺失）
# 跟随重定向时自行跟跳，便于分辨跳转环与最终状态码
# 函数名带单元后缀（_${u}），每个执行单元一份，变量直接引用、无 eval 间接查找。
# 结果通过 stdout 返回：默认模式是「状态码 重定向数 最终URL」，location 模式是跳转目标。
# ⚠️ 探测结果必须 echo，上游靠 $( ) 捕获——$( ) 里是子 shell，赋值的全局变量回不到调用方。
tunnel_probe_url_${u}() {
  _tp_code="000"
  _tp_url="$1"
  _tp_mode="$2"
  _tp_timeout=$${timeoutVar}
  _tp_method=$${methodVar}
  _tp_headers=$${headersVar}
  if command -v curl >/dev/null 2>&1; then
    _tp_fmt='%{http_code} %{num_redirects} %{url_effective}'
    [ "$_tp_mode" = "location" ] && _tp_fmt='%{redirect_url}'
    set -- -sS -o /dev/null --connect-timeout "$_tp_timeout" --max-time "$_tp_timeout"
${callHeaders ? headerArgsCurl : ''}    # ⚠️ 不能用「curl || code=000」兜底：curl 退出码的语义是「请求是否完成」，
    # 而 -w 已经把真实状态码打到 stdout；某些 curl 构建（如 msys 版）在
    # %{url_effective} 与 HTTP 错误码组合时会返回非 0 退出码，用 || 覆盖会把
    # 已取到的状态码整段吞掉。拿不到输出（空串）时下面自然回落为 000。
    _tp_code=$(curl "$@" -w "$_tp_fmt" -X "$_tp_method" "$_tp_url" 2>/dev/null)
    if [ "$_tp_mode" = "location" ]; then
      # location 模式拿的是跳转目标：为空表示「没有跳转目标」，原样交给调用方（不作 000 兜底）
      echo "$_tp_code"
      return 0
    fi
    [ -n "$_tp_code" ] || _tp_code="000"
    echo "$_tp_code"
    return 0
  fi
  if command -v wget >/dev/null 2>&1; then
    if [ "$_tp_mode" = "location" ]; then
      set -- -S -T "$_tp_timeout" -t 1 --max-redirect=0
    else
      set -- -S -T "$_tp_timeout" -t 1 --max-redirect="$${followMaxVar}"
    fi
${callHeaders ? headerArgsWget : ''}    # --spider 发 HEAD（不下载正文）；部分服务不允许 HEAD 会返回 405，此时改用 GET 取头
    # 输出只抓一份到变量：状态码与跳转目标（location 模式）都从这份内容解析，不重复发请求
    _tp_out=$(wget "$@" --spider "$_tp_url" 2>&1)
    _tp_code=$(printf '%s\\n' "$_tp_out" | sed -n 's/.*HTTP\\/[0-9.]* \\([0-9][0-9][0-9]\\).*/\\1/p' | tail -n 1)
    if [ "$_tp_code" = "405" ]; then
      _tp_out=$(wget "$@" -O /dev/null "$_tp_url" 2>&1)
      _tp_code=$(printf '%s\\n' "$_tp_out" | sed -n 's/.*HTTP\\/[0-9.]* \\([0-9][0-9][0-9]\\).*/\\1/p' | tail -n 1)
    fi
    if [ "$_tp_mode" = "location" ]; then
      # location 模式：剥出 Location 行（wget 行尾带 [following] 标记，一并去掉）；
      # 取不到就留空——调用方把空/含空格当「无可靠跳转目标」，按当前状态码判定
      _tp_code=$(printf '%s\\n' "$_tp_out" | sed -n 's/.*[Ll]ocation:[[:space:]]*//p' | tail -n 1 | sed 's/[[:space:]]*\\[[^]]*\\][[:space:]]*$//')
      echo "$_tp_code"
      return 0
    fi
    [ -n "$_tp_code" ] || _tp_code="000"
    # 默认模式回传「状态码 0 原始URL」三段式：wget 拿不到重定向计数，补 0 供跟随逻辑使用
    echo "$_tp_code 0 $_tp_url"
    return 0
  fi
  echo "[$(date '+%F %T')] 隧道域名检查需要 curl 或 wget，二者都不可用" >&2
  echo "000"
  return 0
}

tunnel_fetch_code_${u}() {
  _tc_url="$${urlVar}"
  _tc_follow="$${followVar}"
  _tc_code="000"
  _tc_count=0
  while [ "$_tc_count" -lt 6 ]; do
    _tc_out=$(tunnel_probe_url_${u} "$_tc_url" full)
    _tc_code=\${_tc_out%% *}
    _tc_rest=\${_tc_out#* }
    _tc_redirs=\${_tc_rest%% *}
    _tc_effective=\${_tc_rest#* }
    # 终止条件：非 3xx，或用户选择不跟随，或工具已自行跟过重定向
    case "$_tc_code" in 3??) ;; *) break ;; esac
    [ "$_tc_follow" = "1" ] || break
    [ "$_tc_redirs" = "0" ] || break
    _tc_location=$(tunnel_probe_url_${u} "$_tc_url" location)
    # 空或含空格（多值）说明拿不到可靠的跳转目标，停止跟跳并按当前状态码判定
    case "$_tc_location" in ''|*' '*) break ;; esac
    case "$_tc_location" in
      http://*|https://*) _tc_url="$_tc_location" ;;
      /*) _tc_url="$(printf '%s' "$_tc_effective" | sed 's|^\\([a-zA-Z][a-zA-Z0-9+.-]*://[^/]*\\).*|\\1|')$_tc_location" ;;
      *) _tc_url="$_tc_effective" ;;
    esac
    _tc_count=$((_tc_count + 1))
    echo "[$(date '+%F %T')] 跟随重定向($_tc_count): $_tc_code -> $_tc_url" >&2
  done
  if [ "$_tc_count" -ge 6 ] && [ "$_tc_follow" = "1" ]; then
    echo "[$(date '+%F %T')] 重定向次数超过上限，判定为异常" >&2
    echo "000"
    return 0
  fi
  echo "$_tc_code"
  return 0
}

# 判定：显式 2xx（或按需允许 401/403）才算健康
tunnel_domain_healthy_${u}() {
  _td_code=$(tunnel_fetch_code_${u})
  echo "[$(date '+%F %T')] 隧道域名健康检查返回 HTTP \${_td_code:-空}" >&2
  case "$_td_code" in
    2??${allowCodes ? `|${allowCodes}` : ''}) return 0 ;;
  esac
  return 1
}`
}

export const tunnelDomain: BlockDecl = {
  id: 'tunnel-domain',
  title: '隧道域名检查',
  desc: '要求 http/https 服务显式返回 2xx 才算正常；4xx / 5xx / 连不上都算异常。适合判断 Cloudflare 隧道后面的服务是否真的活着（网络连通性看的是「连得上」，本块看的是「服务好」）。',
  kind: 'condition',
  // 与「网络连通性」互斥：同一件事的两种判据，UI 里选其一即自动换掉另一个
  group: 'reachability',
  // 函数名带单元后缀，因此这里只登记「前缀」，实际声明由 render 逐个单元完成
  declares: [],
  fields: [
    {
      key: 'address',
      label: '隧道域名',
      type: 'text',
      required: true,
      width: 'half',
      sample: 'https://domain.com',
      placeholder: 'https://domain.com',
      hint: '必须写 http:// 或 https:// —— 判定依据是 HTTP 状态码，没有协议就没有状态码'
    },
    {
      key: 'when',
      label: '触发判定',
      type: 'select',
      default: 'unhealthy',
      width: 'half',
      options: [
        { label: '异常时触发（非 2xx 才触发）', value: 'unhealthy' },
        { label: '正常时触发（2xx 才触发）', value: 'healthy' }
      ]
    },
    {
      key: 'follow',
      label: '跟随重定向',
      type: 'checkbox',
      default: '1',
      width: 'quarter',
      placeholder: '自行跟跳（≤5 跳）',
      hint: '勾选：自己跟跳（最多 5 跳），按最终状态码判定，跳转环视为异常；不勾选：3xx 直接算异常'
    },
    {
      key: 'allowAuth',
      label: '401/403 也算正常',
      type: 'checkbox',
      default: '0',
      width: 'quarter',
      hint: '隧道被 Cloudflare Access / Basic Auth 挡住时服务其实是活的'
    },
    {
      key: 'method',
      label: '请求方法',
      type: 'select',
      default: 'GET',
      width: 'quarter',
      options: [
        { label: 'GET', value: 'GET' },
        { label: 'HEAD（只取响应头）', value: 'HEAD' }
      ]
    },
    {
      key: 'timeout',
      label: '超时(秒)',
      type: 'number',
      default: 8,
      min: 1,
      max: 60,
      width: 'quarter',
      hint: '隧道冷启动较慢，建议不小于 5 秒'
    },
    {
      key: 'failThreshold',
      label: '连续失败次数',
      type: 'number',
      default: 1,
      min: 1,
      max: 100,
      width: 'quarter',
      hint: '连续异常 N 次（中间无一次正常）才触发；1 次 = 单次异常即触发（默认）'
    },
    {
      key: 'headers',
      label: '附加请求头',
      type: 'textarea',
      width: 'full',
      sample: 'Host: example.com',
      placeholder: '每行一个「名: 值」，可留空',
      hint: '用于反代/回源校验等场景'
    }
  ],
  render(ctx) {
    const parsed = parseEndpoint(ctx.v('address'))
    if (!parsed.endpoint) {
      ctx.note(`隧道域名未通过解析：${parsed.error}`)
      return 'false'
    }
    const ep = parsed.endpoint
    if (ep.mode !== 'http') {
      ctx.note(`隧道域名检查需要 http:// 或 https:// 前缀（当前「${ep.input}」只有 host:port，无法取得状态码）`)
      return 'false'
    }
    const timeout = Math.min(Math.max(ctx.n('timeout') || 8, 1), 60)
    // ctx.n 对缺失字段回落 0；阈值必须先取原始字符串，空串回落默认 1
    const rawFailThreshold = ctx.v('failThreshold')
    const threshold = rawFailThreshold === '' ? 1 : Math.min(Math.max(Number(rawFailThreshold) || 1, 1), 100)
    const follow = ctx.isChecked('follow') ? '1' : '0'
    const allowAuth = ctx.isChecked('allowAuth')
    const method = ctx.v('method') === 'HEAD' ? 'HEAD' : 'GET'

    // 附加请求头：逐行校验，非法行在生成期丢弃并提示；合法行写入脚本内的头文件（每行一个）
    const headerLines = ctx.v('headers').split(/\r?\n/).map(l => l.trim()).filter(l => l.length > 0)
    const validHeaders: string[] = []
    for (const line of headerLines) {
      const idx = line.indexOf(':')
      if (idx <= 0) {
        ctx.note(`附加请求头「${line}」不是「名: 值」格式，已忽略`)
        continue
      }
      validHeaders.push(`${line.slice(0, idx).trim()}: ${line.slice(idx + 1).trim()}`)
    }
    const hasHeaders = validHeaders.length > 0
    const sfx = ctx.unit

    // 函数名带单元后缀：每个执行单元一份独立函数，变量在生成期写死，运行时不查表
    ctx.declare(
      `tunnel-domain:fn:${sfx}`,
      buildTunnelCheckFunction(sfx, allowAuth ? '401|403' : '', hasHeaders, base => ctx.varName(base))
    )

    const set = (base: string, value: string) => `${ctx.varName(base)}=${ctx.sh(value)}`
    const declLines = [
      set('TUNNEL_URL', ep.url),
      set('TUNNEL_TIMEOUT', String(timeout)),
      set('TUNNEL_FOLLOW', follow),
      set('TUNNEL_FOLLOW_MAX', follow === '1' ? '5' : '0'),
      set('TUNNEL_METHOD', method)
    ]
    if (hasHeaders) {
      // 头文件落在节点临时目录，任务结束清理；文件名带单元后缀，多单元互不干扰
      const fileVar = ctx.varName('TUNNEL_HEADERS_FILE')
      declLines.push(`${fileVar}="\${TMPDIR:-/tmp}/kisama_tunnel_headers_$$_${sfx || '0'}.txt"`)
      declLines.push(`trap 'rm -f "$${fileVar}"' EXIT`)
      // 头内容用 sh() 转义后交给 printf '%s\n' 还原（不会解释其中的 \ 转义）
      declLines.push(`printf '%s\\n' ${validHeaders.map(h => ctx.sh(h)).join(' ')} > "$${fileVar}"`)
    } else {
      // 未配置请求头时也给一个空值，函数体里 `[ -f "" ]` 恒假，行为一致且不易踩未初始化变量
      declLines.push(`${ctx.varName('TUNNEL_HEADERS_FILE')}=""`)
    }
    ctx.declare(`tunnel-domain:vars:${sfx}:${ep.authority}`, declLines.join('\n'))

    ctx.softRequires(['curl', 'wget'])
    ctx.scriptNote(`隧道域名检查目标：${ep.url}（${policySummary(allowAuth)}${follow === '1' ? '，自行跟随重定向' : '，不跟随重定向'}${threshold > 1 ? `，连续失败 ${threshold} 次才触发` : '，单次失败即触发'}）`)
    if (hasHeaders) ctx.scriptNote(`携带 ${validHeaders.length} 个附加请求头`)

    const call = `tunnel_domain_healthy_${sfx}`
    const probeExpr = ctx.v('when') === 'healthy' ? call : `! ${call}`
    if (threshold <= 1) return probeExpr
    // N>1：状态机计数触发侧的连续出现。状态机以「probe 返回 0」计数，因此：
    //   异常时触发 → probe 需返回 0 的「! healthy」，必须用包装函数翻转
    //   正常时触发 → probe 就是 healthy 本身，可直接传它的名字
    if (ctx.v('when') === 'healthy') {
      return consecutiveThresholdCall(ctx, {
        slug: 'tunnel',
        threshold,
        probeFn: call,
        label: `隧道域名检查 ${ep.url}（正常）`
      })
    }
    const wrapper = `__tunnel_probe_${sfx || '0'}() {
  ! ${call}
}`
    ctx.declare(`tunnel-domain:csp-probe:${sfx}`, wrapper)
    return consecutiveThresholdCall(ctx, {
      slug: 'tunnel',
      threshold,
      probeFn: `__tunnel_probe_${sfx || '0'}`,
      label: `隧道域名检查 ${ep.url}（异常）`
    })
  }
}
