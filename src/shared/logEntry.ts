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

export function collectRegexMatchRanges(
  text: string,
  regex: RegExp | null,
  maxMatches = 200
): Array<[number, number]> {
  if (!regex || !text) return []
  const gRegex = regex.global ? regex : new RegExp(regex.source, `${regex.flags}g`)
  gRegex.lastIndex = 0
  const ranges: Array<[number, number]> = []
  let match: RegExpExecArray | null
  let guard = 0

  while ((match = gRegex.exec(text)) !== null && guard < maxMatches) {
    guard++
    if (match[0].length === 0) {
      gRegex.lastIndex++
      continue
    }
    ranges.push([match.index, match.index + match[0].length])
  }
  return ranges
}

export function splitHighlightWithRegex(text: string, regex: RegExp | null): HighlightSegment[] {
  if (!regex || !text) {
    return [{ text, highlighted: false }]
  }

  const ranges = collectRegexMatchRanges(text, regex)
  if (ranges.length === 0) {
    return [{ text, highlighted: false }]
  }

  const segments: HighlightSegment[] = []
  let lastIndex = 0
  for (const [start, end] of ranges) {
    if (start > lastIndex) {
      segments.push({ text: text.slice(lastIndex, start), highlighted: false })
    }
    segments.push({ text: text.slice(start, end), highlighted: true })
    lastIndex = end
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), highlighted: false })
  }
  return segments
}
