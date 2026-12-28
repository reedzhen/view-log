import { getActiveLocale, pickLocaleText, type Locale } from './locale'
import type { DateGroup } from './types'

export const CANCELLED_SUPERSEDED_MSG = 'Remote command superseded by newer request'
export const CANCELLED_CLOSED_MSG = 'Remote command cancelled because connection closed'
/** Directory filter value meaning "files directly under the log root". */
export const GLOBAL_SEARCH_ROOT_DIR = '__ROOT__'

export const MCP_TOOL_NAMES = [
  'viewlog_get_status',
  'viewlog_list_files',
  'viewlog_analyze_file',
  'viewlog_search',
  'viewlog_read_context',
  'viewlog_trace',
  'viewlog_resolve_code_location'
] as const

export type McpPromptName =
  | 'daily_bug_triage'
  | 'investigate_top_errors'
  | 'trace_request'
  | 'release_regression_check'

export interface McpPromptTextArgs {
  date?: string
  file?: string
  traceId?: string
}

/**
 * Single source of truth for ViewLog MCP scenario prompts shared by
 * MCP `prompts/get` (main process) and the Settings copy cards (renderer).
 */
export function buildMcpPromptText(
  name: McpPromptName,
  args: McpPromptTextArgs = {},
  locale: Locale = getActiveLocale()
): string {
  const date = args.date?.trim() || ''
  const file = args.file?.trim() || ''
  const traceId = args.traceId?.trim() || ''
  const dateParam = date ? `date: ${JSON.stringify(date)}, ` : ''

  switch (name) {
    case 'daily_bug_triage':
      return pickLocaleText(
        [
          `请使用 ViewLog MCP 对${date ? `日期 ${date}` : '今天（最新日期）'}的日志做一次每日 Bug 巡检：`,
          `1. 先调用 viewlog_analyze_file(${dateParam}compareWithYesterday: true) 分析核心报错日志；若返回的 otherFilesInDate 中还有其他 error/service 日志，也一并做昨日对比分析。`,
          '2. 将去重后的异常按严重程度分为 P0（阻断/5xx 激增/核心链路失败）、P1（高频业务报错/今日新增异常）、P2（低频警告/可延后观察）。',
          '3. 每条标注：出现次数、较昨日变化或「今日新增」、影响接口/上下文、疑似本地源码路径（如有）以及建议修复动作。',
          '4. 最后给出今天优先处理的 Top 3 待办清单。'
        ].join('\n'),
        [
          `Use ViewLog MCP to run a daily bug triage on ${date ? `date ${date}` : 'today (latest date)'}:`,
          `1. Call viewlog_analyze_file(${dateParam}compareWithYesterday: true) on the primary log; also inspect other error/service files listed in otherFilesInDate.`,
          '2. Classify deduplicated issues into P0 (outage / 5xx spike / core path failure), P1 (high-frequency error / newly introduced today), and P2 (low-frequency warning).',
          '3. For each item, include count, delta vs yesterday or "NEW", affected endpoint/context, mapped local source path (if any), and suggested fix.',
          '4. End with the Top 3 priority action items for today.'
        ].join('\n'),
        locale
      )
    case 'investigate_top_errors': {
      const fileLiteral = file ? JSON.stringify(file) : ''
      return pickLocaleText(
        [
          `请使用 ViewLog MCP 排查${file ? `日志文件 ${fileLiteral}` : '当前最新核心日志'}中频次最高的前 3 个异常：`,
          `1. 调用 viewlog_analyze_file(${file ? `file: ${fileLiteral}` : ''}) 获取去重异常聚类。`,
          '2. 对前 3 个高优异常，按需调用 viewlog_read_context 补充上下文，并结合本地代码定位具体根因。',
          '3. 按「现象 -> 根因 -> 影响范围 -> 最小修复方案」输出结论。'
        ].join('\n'),
        [
          `Use ViewLog MCP to investigate the top 3 most frequent errors in ${file ? `file ${fileLiteral}` : 'the latest primary log'}:`,
          `1. Call viewlog_analyze_file(${file ? `file: ${fileLiteral}` : ''}) to fetch deduplicated issue clusters.`,
          '2. For the top 3 issues, call viewlog_read_context as needed and inspect the mapped local source code.',
          '3. Summarize each issue as Symptom -> Root Cause -> Impact -> Minimal Fix.'
        ].join('\n'),
        locale
      )
    }
    case 'trace_request': {
      const effectiveTrace = traceId || pickLocaleText('<粘贴 TraceId>', '<paste traceId>', locale)
      const traceLiteral = JSON.stringify(effectiveTrace)
      const dateArg = date ? `, date: ${JSON.stringify(date)}` : ''
      return pickLocaleText(
        [
          `请使用 ViewLog MCP 追踪请求 traceId ${traceLiteral}${date ? `（日期 ${date}）` : ''}：`,
          `1. 调用 viewlog_trace(traceId: ${traceLiteral}${dateArg}) 获取跨文件时间线。`,
          '2. 如需更多前后日志，调用 viewlog_read_context 查看首个出错或耗时异常行的上下文。',
          '3. 按时间顺序梳理完整调用链，明确指出首个失败/异常节点、错误原因及建议修复点。'
        ].join('\n'),
        [
          `Use ViewLog MCP to trace request ${traceLiteral}${date ? ` on ${date}` : ''}:`,
          `1. Call viewlog_trace(traceId: ${traceLiteral}${dateArg}) to build the cross-file timeline.`,
          '2. Use viewlog_read_context around the first failing or slow log line when extra context helps.',
          '3. Walk through the chronological call chain and pinpoint the first failing step, root cause, and suggested fix.'
        ].join('\n'),
        locale
      )
    }
    case 'release_regression_check':
      return pickLocaleText(
        [
          `请使用 ViewLog MCP 对${date ? `日期 ${date}` : '今日'}日志做发版后回归核对：`,
          `1. 调用 viewlog_analyze_file(${dateParam}compareWithYesterday: true) 对比今日与前一日同类日志；如有其他 error/service 文件也一并检查。`,
          '2. 重点列出「今日新增异常（isNew）」和「报错量显著上升（countDelta > 0）」的条目，忽略已解决或无变化的低频告警。',
          '3. 结合映射的本地代码路径判断是否为近期发版引入的回归，并给出是否需要回滚或热修的建议。'
        ].join('\n'),
        [
          `Use ViewLog MCP to run a post-release regression check on ${date ? `date ${date}` : 'today'}:`,
          `1. Call viewlog_analyze_file(${dateParam}compareWithYesterday: true) and inspect other error/service files if present.`,
          '2. Focus on newly introduced clusters (`isNew`) and significant spikes (`countDelta > 0`), skipping unchanged low-noise warnings.',
          '3. Correlate with mapped local source files to judge whether this is a release regression and recommend rollback vs hotfix.'
        ].join('\n'),
        locale
      )
  }
}

/** Build a paste-ready instruction prompt so an AI coding agent can configure ViewLog MCP automatically. */
export function buildMcpSetupPrompt(endpoint: string, token: string, locale?: Locale): string {
  return pickLocaleText(
    [
      '请帮我配置名为 viewlog 的本地只读 MCP 服务（用于读取我当前在 ViewLog 中连接的日志）：',
      '- 名称：viewlog',
      '- 传输方式：Streamable HTTP',
      `- URL：${endpoint}`,
      `- 请求头：Authorization: Bearer ${token}`,
      '',
      '请自动写入你当前客户端对应的 MCP 配置（保留已有其他 MCP 项，不要覆盖）。配好后调用一次 viewlog_get_status 验证连通并告诉我结果。'
    ].join('\n'),
    [
      'Please configure a local read-only MCP server named viewlog (for reading the active log session in ViewLog):',
      '- Name: viewlog',
      '- Transport: Streamable HTTP',
      `- URL: ${endpoint}`,
      `- Header: Authorization: Bearer ${token}`,
      '',
      "Add it to your current client's MCP configuration without overwriting existing MCP servers. After configuring, call viewlog_get_status once to verify connectivity and report the result."
    ].join('\n'),
    locale
  )
}

/**
 * Safely parse and clamp an integer within `[min, max]`, preserving explicit `0`
 * (unlike `Number(v) || fallback`) and falling back only when input is missing/non-finite.
 */
export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') {
    return Math.min(max, Math.max(min, Math.floor(fallback)))
  }
  const num = Number(value)
  if (!Number.isFinite(num)) {
    return Math.min(max, Math.max(min, Math.floor(fallback)))
  }
  return Math.min(max, Math.max(min, Math.floor(num)))
}

/**
 * Returns true when `text` contains any Unicode character with distinct upper/lower case forms.
 * Strings without case-foldable characters (e.g. pure CJK, digits, symbols) can safely use
 * exact byte/substring matching even when case-insensitivity is requested.
 */
export function hasCaseFoldableChars(text: string): boolean {
  return text.toLowerCase() !== text.toUpperCase()
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatLocalYmd(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function formatLocalHms(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function formatLocalDateTime(ms: number, includeMs = false): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const base = `${formatLocalYmd(d)} ${formatLocalHms(d)}`
  return includeMs ? `${base}.${String(d.getMilliseconds()).padStart(3, '0')}` : base
}

function parseYmdToUtcMs(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd)
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

/**
 * Filter date-sorted (newest-first) DateGroups to the latest `days` window.
 * Anchors at today (local calendar date), or falls back to `groups[0].date` when inspecting
 * historical archive folders whose newest log is already outside the `days` window.
 */
export function filterDateGroupsByDays(
  groups: readonly DateGroup[],
  days: number,
  now: Date = new Date()
): DateGroup[] {
  if (groups.length === 0) return []
  const safeDays = Math.max(1, Math.floor(days))
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const latestFileUtc = parseYmdToUtcMs(groups[0].date)
  const anchorUtc =
    latestFileUtc !== null && todayUtc - latestFileUtc >= safeDays * 86_400_000
      ? latestFileUtc
      : todayUtc
  const cutoffUtc = anchorUtc - (safeDays - 1) * 86_400_000

  return groups.filter((g) => {
    const ts = parseYmdToUtcMs(g.date)
    return ts !== null && ts >= cutoffUtc
  })
}

const FULL_YMD_QUERY_RE = /^(20\d{2})[-/.]?(0[1-9]|1[0-2])[-/.]?(0[1-9]|[12]\d|3[01])$/
const YM_QUERY_RE = /^(20\d{2})[-/.](0?[1-9]|1[0-2])$/
const MD_QUERY_RE = /^(0?[1-9]|1[0-2])[-/.](0?[1-9]|[12]\d|3[01])$/

/**
 * Parse a user-entered date query (`2026-12-18`, `20261218`, `2026-12`, `12-18`, `12/5`)
 * into a canonical substring that matches `YYYY-MM-DD` date group keys.
 * Returns `null` for non-date queries (e.g. `error`, `1401`, `mqtt`).
 */
export function parseDateSearchToken(raw: string): string | null {
  const q = raw.trim()
  if (!q) return null
  const full = FULL_YMD_QUERY_RE.exec(q)
  if (full) return `${full[1]}-${full[2]}-${full[3]}`
  const ym = YM_QUERY_RE.exec(q)
  if (ym) return `${ym[1]}-${ym[2].padStart(2, '0')}`
  const md = MD_QUERY_RE.exec(q)
  if (md) return `-${md[1].padStart(2, '0')}-${md[2].padStart(2, '0')}`
  return null
}

export function matchesGlobalSearchDir(fileDir: string, filter: string): boolean {
  return !filter || fileDir === (filter === GLOBAL_SEARCH_ROOT_DIR ? '' : filter)
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_ID_RE = /^[0-9a-f]{16,64}$/i
const PURE_INT_RE = /^\d+$/

/**
 * Strip query string and hash from a URL path so cards show a clean endpoint
 * without long dynamic query parameters.
 */
export function stripHttpQuery(rawPath: string): string {
  const qIdx = rawPath.indexOf('?')
  const hIdx = rawPath.indexOf('#')
  let end = rawPath.length
  if (qIdx !== -1 && qIdx < end) end = qIdx
  if (hIdx !== -1 && hIdx < end) end = hIdx
  return rawPath.slice(0, end)
}

/**
 * Normalize dynamic path segments (numeric IDs, UUIDs, long hex tokens) for clustering keys.
 */
export function normalizeHttpPathForCluster(rawPath: string): string {
  const clean = stripHttpQuery(rawPath)
  if (!clean) return ''
  return clean
    .split('/')
    .map((seg) => {
      if (!seg) return seg
      if (UUID_RE.test(seg)) return ':uuid'
      if (PURE_INT_RE.test(seg)) return ':id'
      if (HEX_ID_RE.test(seg)) return ':hex'
      return seg
    })
    .join('/')
}
