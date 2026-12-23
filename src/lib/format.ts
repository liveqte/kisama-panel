// src/lib/format.ts
// 📐 通用格式化工具（原先 FileManager 与 NodePreview 各持一份 formatBytes）

// 🧮 二进制单位阶梯（1 KB = 1024 B），覆盖到 YB：K8s 等容器的 `none` 根挂载经 df 报出
// 8.0E（8 EiB），旧阶梯只到 TB，索引越界取到 undefined，面板会显示成「8 undefined」。
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB'];

/** 字节数人性化展示：0 → '0 B'，1536 → '1.5 KB'，8 EiB → '8 EB'；
 *  缺失/非法/负数按 '0 B' 兜底（旧代理缺 disk_total 时不再拼出 'undefined' 之类脏值） */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), BYTE_UNITS.length - 1);
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + BYTE_UNITS[i];
}


// ==================== 轻量 Markdown 渲染（AI 助手答复展示，零依赖、先转义防 XSS） ====================
// 仅覆盖模型答复常用语法：标题 / 段落换行 / 粗斜体 / 删除线 / 行内代码 / 代码块 / 列表 / 引用 /
// 分隔线 / 链接 / GFM 管道表格。原始 HTML 一律转义，链接仅放行 http/https/mailto。

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
};

function escapeHtmlText(s: string): string {
  return s.replace(/[&<>"']/g, ch => HTML_ESCAPE_MAP[ch]);
}

const MD_TOKEN_OPEN = '\uE000';
const MD_TOKEN_CLOSE = '\uE001';
const MD_PIPE_TOKEN = '\uE005';
const MD_TOKEN_RE = new RegExp(`${MD_TOKEN_OPEN}(\\d+)${MD_TOKEN_CLOSE}`, 'g');
const MD_UL_RE = /^\s{0,3}[-*+]\s+(.*)$/;
const MD_OL_RE = /^\s{0,3}(\d+)[.)]\s+(.*)$/;
const MD_HR_RE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;

/** 行内语法：先抽离行内代码/链接为占位符，转义后再套用强调规则，最后还原占位符 */
function renderMarkdownInline(raw: string): string {
  if (!raw) return '';
  const tokens: string[] = [];
  const stash = (html: string) => {
    const idx = tokens.length;
    tokens.push(html);
    return `${MD_TOKEN_OPEN}${idx}${MD_TOKEN_CLOSE}`;
  };
  let text = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${escapeHtmlText(code)}</code>`));
  text = escapeHtmlText(text);
  text = text.replace(/\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/gi, (_m, label: string, url: string) =>
    stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`));
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_\n]+?)__/g, '<strong>$1</strong>');
  text = text.replace(/~~([^~\n]+?)~~/g, '<del>$1</del>');
  text = text.replace(/(^|[^\w*])\*([^*\n]+?)\*(?!\*)/g, '$1<em>$2</em>');
  text = text.replace(/(^|[^\w_])_([^_\n]+?)_(?=[^\w_]|$)/g, '$1<em>$2</em>');
  return text.replace(MD_TOKEN_RE, (_m, idx: string) => tokens[Number(idx)] ?? '');
}

/** 拆分 GFM 表格行：支持首尾省略竖线与 \| 转义 */
function splitMarkdownTableRow(line: string): string[] {
  let s = line.trim().replace(/\\\|/g, MD_PIPE_TOKEN);
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map(c => c.split(MD_PIPE_TOKEN).join('|').trim());
}

/** 表格分隔行：| --- | :---: | ---: |（允许单列与省略首尾竖线） */
function isMarkdownTableSeparator(line: string): boolean {
  if (!line.includes('|') || !line.includes('-')) return false;
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  const cells = s.split('|');
  if (!cells.length) return false;
  return cells.every(c => /^\s*:?-+:?\s*$/.test(c));
}

type MarkdownAlign = 'left' | 'center' | 'right' | null;

function markdownTableAligns(sepLine: string): MarkdownAlign[] {
  return splitMarkdownTableRow(sepLine).map(cell => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return null;
  });
}

function isMarkdownTableStart(lines: string[], idx: number): boolean {
  return !!lines[idx] && lines[idx].includes('|')
    && idx + 1 < lines.length && isMarkdownTableSeparator(lines[idx + 1]);
}

/** 特殊块起始行（段落收集时遇此中断） */
function isMarkdownBlockStart(lines: string[], idx: number): boolean {
  const line = lines[idx];
  if (line === undefined) return false;
  if (!line.trim()) return true;
  if (/^\s*```/.test(line)) return true;
  if (/^\s{0,3}#{1,6}\s+/.test(line)) return true;
  if (MD_HR_RE.test(line)) return true;
  if (/^\s{0,3}>\s?/.test(line)) return true;
  if (MD_UL_RE.test(line) || MD_OL_RE.test(line)) return true;
  if (isMarkdownTableStart(lines, idx)) return true;
  return false;
}

/** 轻量 Markdown → 安全 HTML（AI 助手消息气泡使用；输入按不可信文本处理） */
export function renderMarkdownLite(source: string): string {
  const lines = String(source ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\uE000\uE001\uE005]/g, '')
    .split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }

    // 围栏代码块（未闭合时把剩余内容视为代码，兼容流式输出中途）
    const fence = line.match(/^\s*```(.*)$/);
    if (fence) {
      const lang = fence[1].trim().split(/\s+/)[0].replace(/[^\w+-]/g, '');
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { code.push(lines[i]); i++; }
      if (i < lines.length) i++;
      out.push(`<pre><code${lang ? ` class="language-${lang}"` : ''}>${escapeHtmlText(code.join('\n'))}</code></pre>`);
      continue;
    }

    if (MD_HR_RE.test(line)) { out.push('<hr>'); i++; continue; }

    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderMarkdownInline(heading[2])}</h${level}>`);
      i++;
      continue;
    }

    if (isMarkdownTableStart(lines, i)) {
      const header = splitMarkdownTableRow(line);
      const aligns = markdownTableAligns(lines[i + 1]);
      const cols = Math.max(header.length, 1);
      const padCells = (cells: string[]) => {
        const c = cells.slice(0, cols);
        while (c.length < cols) c.push('');
        return c;
      };
      const cellAttr = (idx: number) => (aligns[idx] ? ` style="text-align:${aligns[idx]}"` : '');
      const headHtml = padCells(header)
        .map((c, idx) => `<th${cellAttr(idx)}>${renderMarkdownInline(c)}</th>`)
        .join('');
      i += 2;
      const bodyRows: string[] = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|') && !/^\s*```/.test(lines[i])) {
        const cells = padCells(splitMarkdownTableRow(lines[i]));
        bodyRows.push(`<tr>${cells.map((c, idx) => `<td${cellAttr(idx)}>${renderMarkdownInline(c)}</td>`).join('')}</tr>`);
        i++;
      }
      const tbody = bodyRows.length ? `<tbody>${bodyRows.join('')}</tbody>` : '';
      out.push(`<div class="ai-md-table-wrap"><table><thead><tr>${headHtml}</tr></thead>${tbody}</table></div>`);
      continue;
    }

    if (/^\s{0,3}>\s?/.test(line)) {
      const parts: string[] = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        parts.push(renderMarkdownInline(lines[i].replace(/^\s{0,3}>\s?/, '')));
        i++;
      }
      out.push(`<blockquote>${parts.join('<br>')}</blockquote>`);
      continue;
    }

    if (MD_UL_RE.test(line) || MD_OL_RE.test(line)) {
      const ordered = MD_OL_RE.test(line);
      const itemRe = ordered ? MD_OL_RE : MD_UL_RE;
      let startAttr = '';
      if (ordered) {
        const m = line.match(MD_OL_RE);
        if (m && Number(m[1]) !== 1) startAttr = ` start="${Number(m[1])}"`;
      }
      const items: string[] = [];
      while (i < lines.length) {
        const m = lines[i].match(itemRe);
        if (!m) break;
        const parts = [renderMarkdownInline(ordered ? m[2] : m[1])];
        i++;
        while (i < lines.length && lines[i].trim() && !itemRe.test(lines[i]) && !isMarkdownBlockStart(lines, i)) {
          parts.push(renderMarkdownInline(lines[i].trim()));
          i++;
        }
        items.push(`<li>${parts.join('<br>')}</li>`);
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}${startAttr}>${items.join('')}</${tag}>`);
      continue;
    }

    // 段落：连续普通行合并，单换行保留为 <br>
    const para: string[] = [];
    do {
      para.push(renderMarkdownInline(lines[i].trim()));
      i++;
    } while (i < lines.length && lines[i].trim() && !isMarkdownBlockStart(lines, i));
    out.push(`<p>${para.join('<br>')}</p>`);
  }

  return out.join('');
}
