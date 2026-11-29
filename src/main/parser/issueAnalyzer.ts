import { extractPrimaryCodeLocation } from '../../shared/codeLocation'
import { pickLocaleText, type Locale } from '../../shared/locale'
import { desensitizeText, getEntryRawText } from '../../shared/logEntry'
import type { AnalyzeSampleMode, FileIssueReport, IssueCluster, LogEntry } from '../../shared/types'

export { desensitizeText, extractPrimaryCodeLocation }

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_ID_RE = /^[0-9a-f]{16,64}$/i
const PURE_INT_RE = /^\d+$/
// Generic leading context token wrapped in braces, e.g. `{worker-3}` or `{DEV2026000001}` (excludes JSON objects)
const LEADING_CTX_TOKEN_RE = /^\{([A-Za-z0-9_.:-]{4,48})\}\s+(.+)$/
// Trailing parenthesized key-value / context metadata common across Java, C#, PHP, Go, Python logs
const TRAILING_PAREN_META_RE = /\s+(\((?:[^()]{1,120}(?:=|: )[^()]*|\{[^{}]*\})\).*)$/
// Trailing inline JSON context (e.g. PHP Monolog / Laravel / structured loggers)
const TRAILING_JSON_CTX_RE = /\s+(\{"[^"]+"\s*:.*)$/
// Trailing key=value parameters (supports ASCII & CJK keys like `elapsed=100ms`, `耗时=10000ms`, `seq=12`)
const TRAILING_KV_RE = /\s+((?:[\p{L}_][\p{L}0-9_.-]{0,24})=(?:[^\s,)]+).*)$/u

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

/**
 * Normalize dynamic values inside a log message strictly for clustering keys (never shown raw to users).
 * Designed to work across Go, Java, C#, PHP, Python, Node.js, and Rust log formats.
 */
function normalizeIssueMessage(msg: string): string {
  return msg
    .replace(LEADING_CTX_TOKEN_RE, '$2')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<uuid>')
    .replace(/([?&][A-Za-z0-9_.-]+=)[^&\s,"')]+/g, '$1<val>')
    .replace(
      /\b(sn|deviceSn|deviceKey|device_key|id|userId|orderId|messageId|requestId|traceId|sessionId|placeId|hotelId|roomId)\s*[:=]\s*[^\s,)}"]+/gi,
      '$1=<val>'
    )
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|µs|ns|s)\b/gi, '<dur>')
    .replace(
      /\b(?!(?:code|errcode|error_code|bizcode|biz_code|status|statuscode|status_code|errno|sqlstate)\b)([A-Za-z_][A-Za-z0-9_]*)\s*([:=])\s*\d+\b/gi,
      '$1$2<num>'
    )
    .replace(/([\p{Script=Han}]+)\s*([:=])\s*\d+(?:\.\d+)?/gu, '$1$2<num>')
    .replace(/\b[0-9a-f]{16,64}\b/gi, '<hex>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '<ip>')
    .replace(/\b\d+\.\d+\b/g, '<num>')
    .replace(/\b\d{4,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
}

function isLikelyCodeFrameLine(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  // File path with line number (POSIX or Windows)
  if (/(?:^|\s)(?:\/|[A-Za-z]:\\)\S+\.[A-Za-z0-9]{1,6}:\d+/.test(trimmed)) return true
  // PHP stack frame: `#0 /var/www/...(42): ...` or `Stack trace:`
  if (/^(?:#\d+\s+|Stack trace:?$)/i.test(trimmed)) return true
  // Go / Java / Node symbol frame without spaces
  if (!/\s/.test(trimmed) && (trimmed.includes('/') || trimmed.includes('(*') || trimmed.includes('.go:'))) {
    return true
  }
  if (/^(at\s+|in\s+\/|File\s+"|goroutine\s+\d+|Traceback\s+\(|---\s+End of)/i.test(trimmed)) {
    return true
  }
  return false
}

/**
 * Extract the first human-readable error headline from multi-language stack traces
 * (GoFrame `1. ...`, Java/C#/PHP/Node exception lines, Python traceback final exception line).
 */
function extractStackHeadline(stackLines?: string[]): string | undefined {
  if (!stackLines || stackLines.length === 0) return undefined

  // Python traceback puts the actual exception on the last non-empty non-frame line
  const isPythonTraceback = stackLines.some((l) => /^Traceback\s+\(/i.test(l.trim()))
  if (isPythonTraceback) {
    for (let i = stackLines.length - 1; i >= 0; i--) {
      const trimmed = stackLines[i].trim()
      if (!trimmed || isLikelyCodeFrameLine(trimmed)) continue
      if (/^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Warning)\b/.test(trimmed)) {
        return trimmed
      }
    }
  }

  for (const rawLine of stackLines) {
    const trimmed = rawLine.trim()
    if (!trimmed || /^stack(?:\s+trace)?:?$/i.test(trimmed)) continue
    const numbered = /^1\.\s+(.+)$/.exec(trimmed)
    if (numbered) {
      const candidate = numbered[1].trim()
      if (candidate && !isLikelyCodeFrameLine(candidate)) {
        return candidate
      }
      continue
    }
    if (/^\d+\)\.\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) continue
    if (!isLikelyCodeFrameLine(trimmed)) {
      return trimmed
    }
  }
  return undefined
}

function splitLeadingContext(message: string): { leadingCtx?: string; body: string } {
  const m = LEADING_CTX_TOKEN_RE.exec(message.trim())
  if (!m) return { body: message.trim() }
  return { leadingCtx: m[1], body: m[2].trim() }
}

function extractCtx(entry: LogEntry, leadingCtx?: string): string | undefined {
  if (entry.ctx) return entry.ctx
  if (leadingCtx) return leadingCtx
  const snMatch = /\bsn[:=]([A-Za-z0-9_-]{4,40})/i.exec(entry.message)
  return snMatch ? snMatch[1] : undefined
}

function truncateText(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text
}

/**
 * Separate a human-readable headline from verbose trailing parameters/JSON context
 * without ever leaking synthetic `<val>` / `<uuid>` / `<num>` placeholders into the UI.
 */
function splitDisplayTitleAndDetail(rawBody: string): { title: string; detail?: string } {
  const singleLine = rawBody.replace(/\s+/g, ' ').trim()
  if (!singleLine) return { title: '' }

  const candidates: Array<{ idx: number; detail: string }> = []

  const jsonMatch = TRAILING_JSON_CTX_RE.exec(singleLine)
  if (jsonMatch && jsonMatch.index >= 8) {
    candidates.push({ idx: jsonMatch.index, detail: jsonMatch[1].trim() })
  }

  const parenMatch = TRAILING_PAREN_META_RE.exec(singleLine)
  if (parenMatch && parenMatch.index >= 8) {
    candidates.push({ idx: parenMatch.index, detail: parenMatch[1].trim() })
  }

  const kvMatch = TRAILING_KV_RE.exec(singleLine)
  if (kvMatch && kvMatch.index >= 8) {
    candidates.push({ idx: kvMatch.index, detail: kvMatch[1].trim() })
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.idx - b.idx)
    const earliest = candidates[0]
    const head = singleLine.slice(0, earliest.idx).replace(/[\s,;:-]+$/, '').trim()
    if (head.length >= 6) {
      return {
        title: truncateText(head, 130),
        detail: truncateText(earliest.detail, 180)
      }
    }
  }

  return { title: truncateText(singleLine, 140) }
}

function buildDisplayFields(
  entry: LogEntry,
  bodyWithoutLeadingCtx: string,
  locale?: Locale
): { title: string; detail?: string } {
  const stackHeadline = extractStackHeadline(entry.stackLines)

  if (entry.http?.bizMessage) {
    const cleanDetail =
      stackHeadline && stackHeadline !== entry.http.bizMessage && stackHeadline.length <= 140
        ? stackHeadline
        : undefined
    return {
      title: truncateText(entry.http.bizMessage, 130),
      detail: cleanDetail
    }
  }

  if (entry.http) {
    if (stackHeadline) {
      return splitDisplayTitleAndDetail(stackHeadline)
    }
    if (entry.http.bizCode && entry.http.bizCode !== '0') {
      return {
        title: pickLocaleText(
          `接口返回业务错误码 ${entry.http.bizCode}`,
          `Business error code ${entry.http.bizCode}`,
          locale
        )
      }
    }
    if (entry.http.statusCode >= 400) {
      return {
        title: pickLocaleText(
          `HTTP ${entry.http.statusCode} 请求异常`,
          `HTTP ${entry.http.statusCode} request error`,
          locale
        )
      }
    }
    return { title: pickLocaleText('接口请求异常', 'HTTP request error', locale) }
  }

  return splitDisplayTitleAndDetail(bodyWithoutLeadingCtx)
}

function extractSearchKeyword(
  entry: LogEntry,
  displayTitle: string,
  codeLocation?: string
): string {
  if (entry.http?.bizMessage && entry.http.bizMessage.length >= 2) {
    return entry.http.bizMessage
  }
  if (codeLocation) {
    const segs = codeLocation.split('/')
    const baseLoc = segs[segs.length - 1] ?? codeLocation
    const rawText = getEntryRawText(entry)
    if (rawText.includes(baseLoc)) {
      return baseLoc
    }
    const colonIdx = baseLoc.lastIndexOf(':')
    if (colonIdx > 0) {
      const fileName = baseLoc.slice(0, colonIdx)
      const lineNum = baseLoc.slice(colonIdx + 1)
      const pyNeedle = `${fileName}", line ${lineNum}`
      if (rawText.includes(pyNeedle)) return pyNeedle
      const pySingleNeedle = `${fileName}', line ${lineNum}`
      if (rawText.includes(pySingleNeedle)) return pySingleNeedle
      const phpParenNeedle = `${fileName}(${lineNum})`
      if (rawText.includes(phpParenNeedle)) return phpParenNeedle
    }
  }
  if (entry.http?.path) {
    const cleanPath = stripHttpQuery(entry.http.path)
    if (cleanPath) return cleanPath
  }
  const cleanTitle = displayTitle.replace(/\.\.\.$/, '').trim()
  if (cleanTitle.length >= 4) {
    return cleanTitle.slice(0, 48)
  }
  return entry.message.slice(0, 48)
}

const MAX_SAMPLE_STACK_LINES = 120

function compactSampleEntry(entry: LogEntry): LogEntry {
  const hasMatched = Boolean(entry.matchedLines)
  const stack = entry.stackLines
  const overStackCap = Boolean(stack && stack.length > MAX_SAMPLE_STACK_LINES)
  if (!hasMatched && !overStackCap) return entry
  const { matchedLines: _omitted, ...rest } = entry
  if (overStackCap && stack) {
    rest.stackLines = [
      ...stack.slice(0, MAX_SAMPLE_STACK_LINES),
      `... (${stack.length - MAX_SAMPLE_STACK_LINES} more lines)`
    ]
  }
  return rest
}

/**
 * Analyze a file's diagnostic log entries into deduplicated IssueClusters.
 * Clustering keys use aggressive normalization while display titles stay clean and human-readable.
 */
export function analyzeLogEntries(
  file: string,
  entries: LogEntry[],
  options: { truncated: boolean; durationMs: number; sampleFrom?: AnalyzeSampleMode; locale?: Locale }
): FileIssueReport {
  let errorCount = 0
  let warnCount = 0

  interface Accumulator {
    id: string
    level: 'ERRO' | 'WARN'
    count: number
    title: string
    detail?: string
    httpEndpoint?: string
    bizCode?: string
    codeLocation?: string
    firstSeen: string
    lastSeen: string
    ctxSet: Set<string>
    searchKeyword: string
    sampleEntry: LogEntry
  }

  const map = new Map<string, Accumulator>()

  for (const entry of entries) {
    if (entry.level !== 'ERRO' && entry.level !== 'WARN') continue
    if (entry.level === 'ERRO') errorCount++
    else warnCount++

    const stackLines = entry.stackLines ?? []
    const codeLocation = extractPrimaryCodeLocation(stackLines)
    const displayHttpPath = entry.http ? stripHttpQuery(entry.http.path) : undefined
    const clusterHttpPath = entry.http ? normalizeHttpPathForCluster(entry.http.path) : undefined
    const httpEndpoint = entry.http
      ? `${entry.http.method} ${displayHttpPath || entry.http.path}`.trim()
      : undefined
    const clusterHttpEndpoint = entry.http
      ? `${entry.http.method} ${clusterHttpPath || entry.http.path}`.trim()
      : undefined
    const bizCode = entry.http?.bizCode

    const { leadingCtx, body } = splitLeadingContext(entry.message)
    const { title, detail } = buildDisplayFields(entry, body, options.locale)
    const normKeyText = normalizeIssueMessage(title)

    const key = [
      entry.level,
      clusterHttpEndpoint ?? '',
      bizCode ?? '',
      codeLocation ?? '',
      normKeyText.slice(0, 96)
    ].join('|')

    const existing = map.get(key)
    const ctxVal = extractCtx(entry, leadingCtx)
    const timeVal = entry.displayTime || entry.timestamp

    if (existing) {
      existing.count++
      if (timeVal) {
        if (!existing.firstSeen || timeVal < existing.firstSeen) existing.firstSeen = timeVal
        if (!existing.lastSeen || timeVal > existing.lastSeen) existing.lastSeen = timeVal
      }
      if (ctxVal && existing.ctxSet.size < 8) {
        existing.ctxSet.add(ctxVal)
      }
      if (!existing.detail && detail) {
        existing.detail = detail
      }
      if ((existing.sampleEntry.stackLines?.length ?? 0) === 0 && stackLines.length > 0) {
        existing.sampleEntry = entry
      }
    } else {
      const ctxSet = new Set<string>()
      if (ctxVal) ctxSet.add(ctxVal)
      map.set(key, {
        id: key,
        level: entry.level,
        count: 1,
        title,
        detail,
        httpEndpoint,
        bizCode,
        codeLocation,
        firstSeen: timeVal,
        lastSeen: timeVal,
        ctxSet,
        searchKeyword: extractSearchKeyword(entry, title, codeLocation),
        sampleEntry: entry
      })
    }
  }

  const sortedAcc = Array.from(map.values()).sort((a, b) => {
    if (a.level !== b.level) return a.level === 'ERRO' ? -1 : 1
    if (b.count !== a.count) return b.count - a.count
    return b.lastSeen.localeCompare(a.lastSeen)
  })

  const clusters: IssueCluster[] = sortedAcc.map((acc) => ({
    id: acc.id,
    level: acc.level,
    count: acc.count,
    title: acc.title,
    detail: acc.detail,
    httpEndpoint: acc.httpEndpoint,
    bizCode: acc.bizCode,
    codeLocation: acc.codeLocation,
    firstSeen: acc.firstSeen,
    lastSeen: acc.lastSeen,
    affectedCtx: Array.from(acc.ctxSet),
    searchKeyword: acc.searchKeyword,
    sampleEntry: compactSampleEntry(acc.sampleEntry)
  }))

  return {
    file,
    totalIssues: errorCount + warnCount,
    errorCount,
    warnCount,
    clusterCount: clusters.length,
    truncated: options.truncated,
    sampleFrom: options.sampleFrom ?? 'head',
    durationMs: options.durationMs,
    clusters
  }
}
