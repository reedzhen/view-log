import type { IssueBaselineDiff } from './issueDiff'
import { pickLocaleText, type Locale } from './locale'
import type { FileIssueReport, IssueCluster, LogEntry } from './types'

const ERROR_FILE_NAME_RE = /(?:^|[-_./])(?:err|error|fatal|panic)|(?<=[a-z])(?:Error|Fatal|Panic)/

export function isErrorFileName(fileName: string): boolean {
  return ERROR_FILE_NAME_RE.test(fileName)
}

/**
 * Reconstruct the exact verbatim raw log text for a LogEntry without storing duplicate arrays.
 * - JSON entries: `rawHeader` is the original JSON line.
 * - Plain / HTTP entries: `rawHeader` plus optional `stackLines` joined by `\n`.
 */
export function getEntryRawText(entry: LogEntry): string {
  if (entry.isJson || entry.endLine === entry.startLine) {
    return entry.rawHeader || entry.message
  }
  if (entry.stackLines && entry.stackLines.length > 0) {
    return `${entry.rawHeader}\n${entry.stackLines.join('\n')}`
  }
  return entry.rawHeader || entry.message
}

/**
 * Mask credentials, tokens, keys, phone numbers, and public IPs when user chooses masked copy.
 */
export function desensitizeText(text: string): string {
  return text
    .replace(
      /(["'])(deviceKey|device_key|password|passwd|secret|client_secret|clientSecret|token|access_token|accessToken|refresh_token|refreshToken|apiKey|api_key|Authorization)\1(\s*:\s*)(["'])(?:Bearer\s+)?[^"'\\]*(?:\\.[^"'\\]*)*\4/gi,
      '$1$2$1$3$4<REDACTED>$4'
    )
    .replace(
      /\b(deviceKey|device_key|password|passwd|secret|client_secret|clientSecret|token|access_token|accessToken|refresh_token|refreshToken|apiKey|api_key)\s*[:=]\s*["']?[^\s,"'&}]+["']?/gi,
      '$1=<REDACTED>'
    )
    .replace(/\b(Authorization)\s*:\s*(?:Bearer\s+)?[^\s,"'}]+/gi, '$1: <REDACTED>')
    .replace(/(Signature|OSSAccessKeyId|X-Amz-Signature)=[^&\s"']+/gi, '$1=<REDACTED>')
    .replace(/(?<!\d)(1[3-9]\d)\d{4}(\d{4})(?!\d)/g, '$1****$2')
    .replace(/\b(\d{1,3}\.\d{1,3})\.\d{1,3}\.\d{1,3}\b/g, '$1.*.*')
}

export function getClusterRawText(cluster: IssueCluster): string {
  return getEntryRawText(cluster.sampleEntry)
}

export function getClusterMaskedText(cluster: IssueCluster): string {
  return desensitizeText(getEntryRawText(cluster.sampleEntry))
}

export function getReportRawText(report: FileIssueReport): string {
  return report.clusters.map(getClusterRawText).join('\n\n')
}

export function getReportMaskedText(report: FileIssueReport): string {
  return report.clusters.map(getClusterMaskedText).join('\n\n')
}

/**
 * Format a compact, redacted 5--8 line shift/standup brief suitable for DingTalk / Lark / Slack.
 */
export function formatShiftBriefText(
  report: FileIssueReport,
  options?: {
    sourceLabel?: string
    date?: string
    diff?: IssueBaselineDiff | null
    locale?: Locale
    maxItems?: number
  }
): string {
  const locale = options?.locale
  const maxItems = Math.min(Math.max(options?.maxItems ?? 5, 1), 10)
  const newIdSet = new Set(options?.diff?.newClusterIds ?? [])

  const headerParts = [options?.sourceLabel, report.file, options?.date].filter(Boolean)
  const lines: string[] = [
    pickLocaleText(
      `【日志体检简报】${headerParts.join(' · ')}`,
      `[Log Health Brief] ${headerParts.join(' · ')}`,
      locale
    )
  ]

  if (report.clusters.length === 0) {
    lines.push(
      pickLocaleText(
        '状态：0 ERRO / 0 WARN，服务运行平稳。',
        'Status: 0 ERRO / 0 WARN -- all systems healthy.',
        locale
      )
    )
    return lines.join('\n')
  }

  const statParts: string[] = [
    `ERRO ${report.errorCount}${report.truncated && report.warnCount === 0 ? '+' : ''}`,
    `WARN ${report.warnCount}${report.truncated && report.errorCount === 0 ? '+' : ''}`,
    pickLocaleText(`归类 ${report.clusterCount} 种问题`, `${report.clusterCount} issue group(s)`, locale)
  ]
  if (options?.diff) {
    statParts.push(
      pickLocaleText(
        `较 ${options.diff.baselineDate} 新增 ${options.diff.newClusterIds.length} / 已消除 ${options.diff.resolvedCount}`,
        `vs ${options.diff.baselineDate}: +${options.diff.newClusterIds.length} new / ${options.diff.resolvedCount} resolved`,
        locale
      )
    )
  }
  lines.push(`${pickLocaleText('概览', 'Summary', locale)}：${statParts.join(' · ')}`)

  const topClusters = report.clusters.slice(0, maxItems)
  topClusters.forEach((cluster, idx) => {
    const newTag = newIdSet.has(cluster.id) ? '[NEW] ' : ''
    const endpoint = cluster.httpEndpoint ? `${cluster.httpEndpoint} -- ` : ''
    const cleanTitle = desensitizeText(cluster.title)
    const span =
      cluster.firstSeen && cluster.lastSeen
        ? cluster.firstSeen === cluster.lastSeen
          ? cluster.lastSeen
          : `${cluster.firstSeen}~${cluster.lastSeen}`
        : ''
    const loc = cluster.codeLocation ? ` @ ${cluster.codeLocation}` : ''
    lines.push(
      `${idx + 1}. ${newTag}[${cluster.level} ×${cluster.count}] ${endpoint}${cleanTitle}${loc}${span ? ` (${span})` : ''}`
    )
  })

  if (report.clusters.length > maxItems) {
    lines.push(
      pickLocaleText(
        `...其余 ${report.clusters.length - maxItems} 类低频异常已省略`,
        `...and ${report.clusters.length - maxItems} more lower-frequency issue(s)`,
        locale
      )
    )
  }

  return lines.join('\n')
}

interface HighlightSegment {
  text: string
  highlighted: boolean
}

export function isValidRegex(pattern: string): boolean {
  const trimmed = pattern.trim()
  if (!trimmed) return true
  try {
    new RegExp(trimmed)
    return true
  } catch {
    return false
  }
}

/**
 * Compile a global highlight RegExp once per query change so thousands of text spans
 * can reuse it without recompiling per cell.
 */
export function compileHighlightRegex(
  query: string | readonly string[],
  options: { isRegex?: boolean; caseSensitive?: boolean } = {}
): RegExp | null {
  const flags = options.caseSensitive ? 'g' : 'gi'
  try {
    if (Array.isArray(query)) {
      const terms = Array.from(new Set(query.map((t) => t.trim()).filter(Boolean))).sort(
        (a, b) => b.length - a.length
      )
      if (terms.length === 0) return null
      const pattern = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
      return new RegExp(pattern, flags)
    }
    const q = (query as string).trim()
    if (!q) return null
    const pattern = options.isRegex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(pattern, flags)
  } catch {
    return null
  }
}

export function splitHighlightWithRegex(text: string, regex: RegExp | null): HighlightSegment[] {
  if (!regex || !text) {
    return [{ text, highlighted: false }]
  }

  const gRegex = regex.global ? regex : new RegExp(regex.source, `${regex.flags}g`)
  gRegex.lastIndex = 0
  const segments: HighlightSegment[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  let guard = 0

  while ((match = gRegex.exec(text)) !== null && guard < 200) {
    guard++
    if (match[0].length === 0) {
      gRegex.lastIndex++
      continue
    }
    if (match.index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, match.index), highlighted: false })
    }
    segments.push({ text: match[0], highlighted: true })
    lastIndex = match.index + match[0].length
  }

  if (lastIndex === 0) {
    return [{ text, highlighted: false }]
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), highlighted: false })
  }
  return segments
}
