// src/lib/task-templates/blocks/telegram-notify.ts
// 🧩 动作积木：Telegram 通知
//
// 用官方 Bot API 的 sendMessage 推送一条消息，成功判据是返回 JSON 里的 "ok":true。
// 关键取舍：
//   1. 载荷以 application/json 原样正文发送（--data + Content-Type 头）：sendMessage 只认
//      顶层的 chat_id/text 参数。⚠️ 不能把 JSON 塞进表单字段（如 --data-urlencode
//      'payload_json=…'）——Telegram 只当请求里没有 text 参数，恒报 "message text is empty"；
//      JSON 整体由 ctx.json 单引号承载，消息里的引号、$、&、中文都不会破坏 shell 请求；
//   2. 换行统一压成字面 "\\n"：textarea 的真实换行与手打的字面 \n 先归一，JSON.stringify
//      会把它们转成 JSON 的 \n 转义，由 Telegram 还原成真实换行，shell 侧始终是单行字符串
//      （那会引入转义地狱）；
//   3. 只依赖 curl，不引入 jq —— 判断成功只看响应里有没有 "ok":true。
//
// ⚠️ 变量名带执行单元后缀：多个单元可各自配置不同的 bot / chat。

import type { BlockDecl } from '../types'

/** Bot Token 形态：<bot_id>:<35+ 位 base64url>。仅作提示，不阻断（Telegram 以后可能变） */
export function tokenShapeHint(token: string): string | undefined {
  const raw = String(token ?? '').trim()
  if (!raw) return undefined
  if (!/^\d{5,}:[A-Za-z0-9_-]{30,}$/.test(raw)) {
    return 'Token 形态看起来不对：应为「<数字>:<35 位以上字符>」，可在 @BotFather 处重新获取'
  }
  return undefined
}

/** chat_id 校验：支持 -100 开头的群组 ID、@channelusername、纯数字用户 ID */
export function isValidChatId(chatId: string): boolean {
  const raw = String(chatId ?? '').trim()
  if (!raw) return false
  if (/^-?\d+$/.test(raw)) return true
  return /^@[A-Za-z][A-Za-z0-9_]{3,}$/.test(raw)
}

export const telegramNotify: BlockDecl = {
  id: 'telegram-notify',
  title: 'Telegram 通知',
  desc: '通过 Telegram Bot 推送一条消息（sendMessage）。成功判据是接口返回 "ok":true。',
  kind: 'step',
  fields: [
    {
      key: 'token',
      label: 'Bot Token',
      type: 'secret',
      required: true,
      width: 'half',
      sample: '1234567890:AAExxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx',
      placeholder: '1234567890:AAE…',
      hint: '找 @BotFather 创建 bot 获取；形如 <数字>:<35 位以上字符>'
    },
    {
      key: 'chatId',
      label: 'Chat ID',
      type: 'text',
      required: true,
      width: 'half',
      sample: '-1001234567890 或 @my_channel',
      placeholder: '-1001234567890 / @my_channel',
      hint: '群组/频道 ID 通常以 -100 开头；也可填 @channelusername（需 bot 在频道内且有发言权限）'
    },
    {
      key: 'message',
      label: '消息内容',
      type: 'textarea',
      required: true,
      width: 'full',
      sample: '隧道异常：$TARGET_URL 返回 $HTTP_CODE',
      placeholder: '支持多行；可用 \\n 显式指定换行（JSON 会自动还原）',
      hint: '消息正文原样发送，不做变量替换；需要节点信息请自行写入脚本'
    },
    {
      key: 'silent',
      label: '静默发送',
      type: 'checkbox',
      default: '0',
      width: 'quarter',
      placeholder: '不发提示音',
      hint: '对应 disable_notification=true：成员收到通知但不响铃'
    }
  ],
  render(ctx) {
    const token = ctx.v('token')
    const chatId = ctx.v('chatId')
    const message = ctx.v('message')

    if (!token) {
      ctx.note('Telegram Bot Token 为空，已跳过该动作')
      return `echo "[$(date '+%F %T')] [单元 ${Number(ctx.unit) + 1}] Telegram 通知跳过：未填写 Bot Token"`
    }
    if (!chatId) {
      ctx.note('Telegram Chat ID 为空，已跳过该动作')
      return `echo "[$(date '+%F %T')] [单元 ${Number(ctx.unit) + 1}] Telegram 通知跳过：未填写 Chat ID"`
    }
    if (!isValidChatId(chatId)) {
      // chat_id 形态错误时不要在节点上反复打无效请求
      ctx.note(`Chat ID「${chatId}」形态不对：应为数字 ID（可带负号）或 @channelusername`)
      return `echo "[$(date '+%F %T')] [单元 ${Number(ctx.unit) + 1}] Telegram 通知跳过：Chat ID 形态不正确" >&2`
    }

    const shape = tokenShapeHint(token)
    if (shape) ctx.note(shape)
    ctx.note('Bot Token 会随任务明文写入节点配置，建议用专用 bot 并定期轮换')
    ctx.requires(['curl'])
    ctx.scriptNote(`Telegram 通知：chat ${chatId}`)

    // 消息归一：真实换行与手打的字面 \n 统一压成换行符，再交给 JSON.stringify 转义成 \n
    // （shell 侧保持单行；Telegram 收到后还原成真实换行，与字段「可用 \n 指定换行」的提示一致）
    const text = String(message || '（空消息）').replace(/\r/g, '').replace(/\\n/g, '\n')

    // 载荷：JSON 原样正文直发，chat_id/text 是 sendMessage 的顶层参数
    const payload: Record<string, unknown> = {
      chat_id: chatId,
      text
    }
    if (ctx.isChecked('silent')) payload.disable_notification = true

    const jsonText = JSON.stringify(payload)

    const url = `https://api.telegram.org/bot${token}/sendMessage`
    const tmpFile = ctx.varName('TG_RESP_FILE')

    // 响应直接落临时文件：既判断成功，又能在失败时把原因打到节点日志里
    const lines: string[] = []
    lines.push(`${tmpFile}="\${TMPDIR:-/tmp}/kisama_tg_$$_${ctx.unit || '0'}.json"`)
    lines.push(`# JSON 原样正文直发：无 Content-Type 头会被 curl 当表单，sendMessage 只认顶层参数`)
    lines.push(`curl -sS -X POST ${ctx.sh(url)} \\`)
    lines.push(`  -H 'Content-Type: application/json' \\`)
    lines.push(`  --data ${ctx.sh(jsonText)} \\`)
    lines.push(`  --max-time 15 -o "$${tmpFile}" 2>/dev/null`)
    lines.push(`if grep -q '"ok":true' "$${tmpFile}" 2>/dev/null; then`)
    lines.push(`  echo "[$(date '+%F %T')] Telegram 通知已发送（chat ${chatId.replace(/"/g, '')}）"`)
    lines.push(`else`)
    lines.push(`  echo "[$(date '+%F %T')] Telegram 通知失败：$(head -c 300 "$${tmpFile}" 2>/dev/null)" >&2`)
    lines.push(`fi`)
    lines.push(`rm -f "$${tmpFile}"`)
    return lines.join('\n')
  }
}
