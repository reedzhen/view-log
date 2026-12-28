import { extractPrimaryCodeLocation } from '../../shared/codeLocation'
import {
  computeTemplateSimilarity,
  DRAIN_SIMILARITY_THRESHOLD,
  ISSUE_TEMPLATE_WILDCARD,
  mergeTemplateTokens,
  tokenizeIssueTemplate
} from '../../shared/issueDiff'
import { pickLocaleText, type Locale } from '../../shared/locale'
import { getEntryRawText } from '../../shared/logEntry'
import type { AnalyzeSampleMode, FileIssueReport, IssueCluster, LogEntry } from '../../shared/types'
import { normalizeHttpPathForCluster, stripHttpQuery } from '../../shared/utils'

// Generic leading context token wrapped in braces, e.g. `{worker-3}` or `{DEV2026000001}` (excludes JSON objects)
const LEADING_CTX_TOKEN_RE = /^\{([A-Za-z0-9_.:-]{4,48})\}\s+(.+)$/
// Trailing parenthesized key-value / context metadata common across Java, C#, PHP, Go, Python logs
const TRAILING_PAREN_META_RE = /\s+(\((?:[^()]{1,120}(?:=|: )[^()]*|\{[^{}]*\})\).*)$/
// Trailing inline JSON context (e.g. PHP Monolog / Laravel / structured loggers)
const TRAILING_JSON_CTX_RE = /\s+(\{"[^"]+"\s*:.*)$/
// Trailing key=value parameters (supports ASCII & CJK keys like `elapsed=100ms`, `耗时=10000ms`, `seq=12`)
const TRAILING_KV_RE = /\s+((?:[\p{L}_][\p{L}0-9_.-]{0,24})=(?:[^\s,)]+).*)$/u
// Trailing comma/semicolon-separated context metadata like `, url: /api/role/list, ip: 1.2.3.4`
const TRAILING_CONTEXT_KEYS =
  'url|uri|path|route|endpoint|method|ip|client_ip|clientIp|remote_addr|remoteAddr|host|ua|user_agent|userAgent|referer|trace_id|traceId|request_id|requestId|req_id|reqId|session_id|sessionId|user_id|userId|tenant_id|tenantId|device_id|deviceId|sn|client_id|clientId|topic|duration|elapsed|cost|latency|耗时'
const TRAILING_COLON_META_RE = new RegExp(
  `\\s*[,;，]\\s*((?:${TRAILING_CONTEXT_KEYS})\\s*:\\s*\\S.*)$`,
  'i'
)
// Guard: never peel a trailing tail that still carries a semantic error/cause/code field
const TAIL_CAUSE_OR_CODE_RE =
  /(?:^|[\s,;，])(?:error|err|msg|message|reason|cause|exception|code|errcode|error_code|bizcode|biz_code|status|statuscode|status_code|errno)\s*[:=]/i
const INLINE_URL_CTX_RE = /\b(?:url|uri|path|route|endpoint)\s*[:=]\s*([^\s,;)}\]"']+)/i
const ONLY_URL_DETAIL_RE = /^(?:url|uri|path|route|endpoint)\s*[:=]\s*[^\s,;)}\]"']+$/i
// Error-code keys whose numeric values carry semantic meaning and should not be collapsed into `<*>`
const PRESERVED_CODE_KEYS =
  'code|errcode|error_code|bizcode|biz_code|status|statuscode|status_code|errno|sqlstate|http'
const PRESERVED_CODE_KEY_RE = new RegExp(`(?:^|\\.)(?:${PRESERVED_CODE_KEYS})$`, 'i')
const PRESERVED_NUM_BEFORE_RE = new RegExp(
  `(?:\\b(?:${PRESERVED_CODE_KEYS})(?:\\s*[:=]\\s*-?)?|\\bHTTP\\/(?:\\d(?:\\.\\d)?)?|\\bSQLSTATE\\[?[\\w-]*\\]?\\s*\\[?)$`,
  'i'
)
// Semantic keys / exception classes whose values describe the failure cause itself
const PRESERVED_SEMANTIC_KEY_RE =
  /(?:^|[._-])(?:error|err|msg|message|reason|cause|detail|exception|type|kind|action|method|op|event|state|phase|stage|level|severity|service|module|component)$/i
const EXCEPTION_CLASS_KEY_RE = /(?:Error|Exception|Throwable|Warning)$/
// Common static protocol/encoding/version tokens that contain digits but are not dynamic entity IDs
const STATIC_TECH_TOKEN_RE =
  /^(?:v\d+(?:alpha\d*|beta\d*|rc\d*)?|http\d*|h2c?|ipv[46]|sha\d+|md5|utf\d+|es\d+|oauth\d*|base\d+|aes\d+|rsa\d+|tls\d*|k8s|s3|ec2|b2b|b2c|p2p|i18n|l10n|a11y|mp[34]|webp)$/i
const WILDCARD = ISSUE_TEMPLATE_WILDCARD
const MAX_NORM_KEY_LEN = 128

/**
 * Strip fragile `:line` suffix from a code location so code edits shifting line numbers
 * do not break deduplication or "Compare with Yesterday" baseline matching.
 */
function stripCodeLineNumber(codeLocation?: string): string {
  if (!codeLocation) return ''
  return codeLocation.replace(/:\d+$/, '')
}

function normalizePathSegments(rawPath: string): string {
  return rawPath
    .split('/')
    .map((seg) => {
      if (!seg) return seg
      if (STATIC_TECH_TOKEN_RE.test(seg)) return seg
      if (/^\d+$/.test(seg)) return WILDCARD
      if (/^[0-9a-f]{8,}$/i.test(seg)) return WILDCARD
      if (/[A-Za-z]/.test(seg) && /\d{2,}/.test(seg) && seg.length >= 4) return WILDCARD
      return seg
    })
    .join('/')
}

/**
 * Normalize dynamic values inside a log message strictly for clustering keys (never shown raw to users).
 * Designed to work across Go, Java, C#, PHP, Python, Node.js, Rust, MQTT, Nginx, and free-text logs.
 */
function normalizeIssueMessage(msg: string): string {
  return msg
    .replace(LEADING_CTX_TOKEN_RE, '$2')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, WILDCARD)
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, WILDCARD)
    .replace(/\bhttps?:\/\/[^\s,"')]+/gi, (url) => {
      const idx = url.indexOf('/', url.indexOf('://') + 3)
      const base = idx === -1 ? url : url.slice(0, idx)
      const pathPart = idx === -1 ? '' : normalizePathSegments(url.slice(idx).split('?')[0])
      return `${base}${pathPart}`
    })
    .replace(/([?&][A-Za-z0-9_.-]+=)[^&\s,"')]+/g, `$1${WILDCARD}`)
    .replace(
      /\b(sn|deviceSn|deviceKey|device_key|id|userId|orderId|messageId|requestId|traceId|sessionId|placeId|hotelId|roomId|clientId|client_id|topic|key|host|server|node|pod|worker)\s*[:=]\s*[^\s,)}"]+/gi,
      `$1=${WILDCARD}`
    )
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|µs|ns|s|kb|mb|gb|bytes?)\b/gi, WILDCARD)
    .replace(
      /(?:^|(?<=[\s,(:=]))\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.@-]+)+/g,
      (p) => normalizePathSegments(p)
    )
    .replace(/(?<!\w)(['"`])([^\s'"`\n]{1,64})\1(?!\w)/g, (full, quote: string, inner: string) => {
      if (inner.startsWith('/') && inner.includes('/', 1)) {
        return `${quote}${normalizePathSegments(inner)}${quote}`
      }
      if (STATIC_TECH_TOKEN_RE.test(inner)) return full
      if (/\d|@|^[0-9a-f]{8,}$/i.test(inner)) {
        return `${quote}${WILDCARD}${quote}`
      }
      return full
    })
    .replace(
      /\b([A-Za-z_][A-Za-z0-9_.-]{0,24})(\s*[:=]\s*)([^\s,)}"]+)/g,
      (full, key: string, sep: string, val: string) => {
        if (
          PRESERVED_CODE_KEY_RE.test(key) ||
          PRESERVED_SEMANTIC_KEY_RE.test(key) ||
          EXCEPTION_CLASS_KEY_RE.test(key)
        ) {
          return full
        }
        if (/\d/.test(val) || /^[0-9a-f]{12,}$/i.test(val)) {
          return `${key}${sep}${WILDCARD}`
        }
        return full
      }
    )
    .replace(/([\p{Script=Han}]+)\s*([:=])\s*\d+(?:\.\d+)?/gu, `$1$2${WILDCARD}`)
    .replace(/\b[0-9a-f]{16,64}\b/gi, WILDCARD)
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, WILDCARD)
    .replace(/\b(?!0x)[A-Za-z]+[-_.]?\d{3,}[A-Za-z0-9_.-]*\b/g, (tok) =>
      STATIC_TECH_TOKEN_RE.test(tok) ? tok : WILDCARD
    )
    .replace(/\b\d+(?:\.\d+)?(?:\/\d+)?\b/g, (num, offset: number, full: string) => {
      const before = full.slice(Math.max(0, offset - 24), offset).trimEnd()
      if (PRESERVED_NUM_BEFORE_RE.test(before)) {
        return num
      }
      return WILDCARD
    })
    .replace(/\s+/g, ' ')
    .trim()
}

function isLikelyCodeFrameLine(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (/(?:^|\s)(?:\/|[A-Za-z]:\\)\S+\.[A-Za-z0-9]{1,6}:\d+/.test(trimmed)) return true
  if (/^(?:#\d+\s+|Stack trace:?$)/i.test(trimmed)) return true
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

function extractInlineUrlCtx(text: string): string | undefined {
  const m = INLINE_URL_CTX_RE.exec(text)
  if (!m) return undefined
  const raw = stripHttpQuery(m[1]).trim()
  if (!raw) return undefined
  if (/^https?:\/\//i.test(raw)) {
    const pathIdx = raw.indexOf('/', raw.indexOf('://') + 3)
    if (pathIdx === -1) return raw
    return raw.slice(pathIdx) || '/'
  }
  return raw.startsWith('/') ? raw : undefined
}

function truncateText(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen - 3)}...` : text
}

/**
 * Separate a human-readable headline from verbose trailing parameters/JSON context
 * without ever leaking synthetic placeholders into the UI.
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

  const colonMetaMatch = TRAILING_COLON_META_RE.exec(singleLine)
  if (
    colonMetaMatch &&
    colonMetaMatch.index >= 8 &&
    !TAIL_CAUSE_OR_CODE_RE.test(colonMetaMatch[1])
  ) {
    candidates.push({ idx: colonMetaMatch.index, detail: colonMetaMatch[1].trim() })
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => a.idx - b.idx)
    const earliest = candidates[0]
    const head = singleLine.slice(0, earliest.idx).replace(/[\s,;，:-]+$/, '').trim()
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
): { title: string; detail?: string; stackRootDetail?: string } {
  const stackHeadline = extractStackHeadline(entry.stackLines)

  if (entry.http?.bizMessage) {
    const cleanDetail =
      stackHeadline && stackHeadline !== entry.http.bizMessage && stackHeadline.length <= 140
        ? stackHeadline
        : undefined
    return {
      title: truncateText(entry.http.bizMessage, 130),
      detail: cleanDetail,
      stackRootDetail: cleanDetail
    }
  }

  if (entry.http) {
    if (stackHeadline) {
      return splitDisplayTitleAndDetail(stackHeadline)
    }
    if (entry.http.bizCode) {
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

/**
 * Extract the longest contiguous static span from a converged template so "Find in Log"
 * and "Watch Regression" match all occurrences in a cluster instead of only the first entity.
 */
function extractStaticTemplateKeyword(
  templateTokens: readonly string[],
  sampleRawText: string
): string | undefined {
  if (!templateTokens.some((tok) => tok.includes(WILDCARD))) return undefined

  let best = ''
  let run: string[] = []
  const flushRun = (): void => {
    if (run.length === 0) return
    const rawCandidate = run.join(' ').slice(0, 48).replace(/[\s,;:-]+$/, '').trim()
    run = []
    if (!rawCandidate) return
    const minLen = /[\p{Script=Han}]/u.test(rawCandidate) ? 4 : 6
    if (rawCandidate.length < minLen || rawCandidate.length <= best.length) return
    if (sampleRawText.includes(rawCandidate)) {
      best = rawCandidate
    }
  }

  for (const tok of templateTokens) {
    if (tok.includes(WILDCARD)) {
      flushRun()
    } else {
      run.push(tok)
    }
  }
  flushRun()
  return best || undefined
}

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
 * Uses structural anchoring (level / endpoint / bizCode / line-agnostic file) plus Drain-lite
 * template clustering while keeping display titles clean and human-readable.
 */
export function analyzeLogEntries(
  file: string,
  entries: LogEntry[],
  options: { truncated: boolean; sampleFrom?: AnalyzeSampleMode; locale?: Locale }
): FileIssueReport {
  let errorCount = 0
  let warnCount = 0

  interface ClusterEntry {
    scopeKey: string
    templateTokens: string[]
    normalizedText: string
    cluster: IssueCluster
    firstSortTime: string
    lastSortTime: string
  }

  const mergeClusterMetadata = (
    target: ClusterEntry,
    inc: {
      count: number
      firstSortTime: string
      firstSeen: string
      lastSortTime: string
      lastSeen: string
      ctxVals: readonly string[]
      detail?: string
      sampleEntry: LogEntry
    }
  ): void => {
    target.cluster.count += inc.count
    if (inc.firstSeen && (!target.firstSortTime || inc.firstSortTime < target.firstSortTime)) {
      target.firstSortTime = inc.firstSortTime
      target.cluster.firstSeen = inc.firstSeen
    }
    if (inc.lastSeen && (!target.lastSortTime || inc.lastSortTime > target.lastSortTime)) {
      target.lastSortTime = inc.lastSortTime
      target.cluster.lastSeen = inc.lastSeen
    }
    for (const ctxVal of inc.ctxVals) {
      if (target.cluster.affectedCtx.length < 8 && !target.cluster.affectedCtx.includes(ctxVal)) {
        target.cluster.affectedCtx.push(ctxVal)
      }
    }
    if (!target.cluster.detail && inc.detail) {
      target.cluster.detail = inc.detail
    }
    if (
      (target.cluster.sampleEntry.stackLines?.length ?? 0) === 0 &&
      (inc.sampleEntry.stackLines?.length ?? 0) > 0
    ) {
      target.cluster.sampleEntry = inc.sampleEntry
    }
  }

  const allClusters: ClusterEntry[] = []
  const exactMap = new Map<string, ClusterEntry>()
  const scopeBuckets = new Map<string, ClusterEntry[]>()

  for (const entry of entries) {
    if (entry.level !== 'ERRO' && entry.level !== 'WARN') continue
    if (entry.level === 'ERRO') errorCount++
    else warnCount++

    const stackLines = entry.stackLines ?? []
    const codeLocation = extractPrimaryCodeLocation(stackLines)
    const codeFile = stripCodeLineNumber(codeLocation)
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
    const { title, detail: rawDetail, stackRootDetail } = buildDisplayFields(
      entry,
      body,
      options.locale
    )
    const inlineUrlCtx = !entry.http ? extractInlineUrlCtx(body) : undefined
    const detail =
      rawDetail && inlineUrlCtx && ONLY_URL_DETAIL_RE.test(rawDetail) ? undefined : rawDetail
    const clusterSourceText = stackRootDetail ? `${title} ${stackRootDetail}` : title
    const normKeyText = normalizeIssueMessage(clusterSourceText).slice(0, MAX_NORM_KEY_LEN)
    const candidateTokens = tokenizeIssueTemplate(normKeyText)

    const scopeKey = [
      entry.level,
      clusterHttpEndpoint ?? '',
      bizCode ?? '',
      codeFile
    ].join('|')
    const exactKey = `${scopeKey}|${normKeyText}`

    let existing = exactMap.get(exactKey)
    if (!existing && candidateTokens.length >= 3) {
      const bucket = scopeBuckets.get(`${scopeKey}#${candidateTokens.length}`)
      if (bucket) {
        let bestScore = 0
        let bestCandidate: ClusterEntry | undefined
        for (const item of bucket) {
          const score = computeTemplateSimilarity(item.templateTokens, candidateTokens)
          if (score >= DRAIN_SIMILARITY_THRESHOLD && score > bestScore) {
            bestScore = score
            bestCandidate = item
          }
        }
        if (bestCandidate) {
          existing = bestCandidate
          bestCandidate.templateTokens = mergeTemplateTokens(
            bestCandidate.templateTokens,
            candidateTokens
          )
          bestCandidate.normalizedText = bestCandidate.templateTokens
            .join(' ')
            .slice(0, MAX_NORM_KEY_LEN)
          exactMap.set(exactKey, bestCandidate)
        }
      }
    }

    const primaryCtx = extractCtx(entry, leadingCtx)
    const ctxVals = [primaryCtx, inlineUrlCtx].filter((v): v is string => Boolean(v))
    const timeVal = entry.displayTime || entry.timestamp
    const sortTime = entry.timestamp || timeVal

    if (existing) {
      mergeClusterMetadata(existing, {
        count: 1,
        firstSortTime: sortTime,
        firstSeen: timeVal,
        lastSortTime: sortTime,
        lastSeen: timeVal,
        ctxVals,
        detail,
        sampleEntry: entry
      })
    } else {
      const initialCtx: string[] = []
      for (const ctxVal of ctxVals) {
        if (initialCtx.length < 8 && !initialCtx.includes(ctxVal)) {
          initialCtx.push(ctxVal)
        }
      }
      const cluster: IssueCluster = {
        id: '',
        level: entry.level,
        count: 1,
        title,
        firstSeen: timeVal,
        lastSeen: timeVal,
        affectedCtx: initialCtx,
        searchKeyword: extractSearchKeyword(entry, title, codeLocation),
        sampleEntry: entry
      }
      if (detail) cluster.detail = detail
      if (httpEndpoint) cluster.httpEndpoint = httpEndpoint
      if (bizCode) cluster.bizCode = bizCode
      if (codeLocation) cluster.codeLocation = codeLocation

      const created: ClusterEntry = {
        scopeKey,
        templateTokens: candidateTokens,
        normalizedText: normKeyText,
        cluster,
        firstSortTime: sortTime,
        lastSortTime: sortTime
      }
      allClusters.push(created)
      exactMap.set(exactKey, created)
      if (candidateTokens.length >= 3) {
        const bucketKey = `${scopeKey}#${candidateTokens.length}`
        const bucket = scopeBuckets.get(bucketKey)
        if (bucket) bucket.push(created)
        else scopeBuckets.set(bucketKey, [created])
      }
    }
  }

  // Finalize stable cluster IDs from converged templates (order-independent for baseline diffs)
  const finalById = new Map<string, ClusterEntry>()
  for (const item of allClusters) {
    const finalId = `${item.scopeKey}|${item.normalizedText}`
    const dup = finalById.get(finalId)
    if (dup) {
      mergeClusterMetadata(dup, {
        count: item.cluster.count,
        firstSortTime: item.firstSortTime,
        firstSeen: item.cluster.firstSeen,
        lastSortTime: item.lastSortTime,
        lastSeen: item.cluster.lastSeen,
        ctxVals: item.cluster.affectedCtx,
        detail: item.cluster.detail,
        sampleEntry: item.cluster.sampleEntry
      })
    } else {
      item.cluster.id = finalId
      finalById.set(finalId, item)
    }
  }

  const clusters = Array.from(finalById.values())
    .sort((a, b) => {
      if (a.cluster.level !== b.cluster.level) return a.cluster.level === 'ERRO' ? -1 : 1
      if (b.cluster.count !== a.cluster.count) return b.cluster.count - a.cluster.count
      return b.lastSortTime.localeCompare(a.lastSortTime)
    })
    .map(({ cluster, templateTokens }) => {
      if (
        !cluster.codeLocation &&
        !cluster.httpEndpoint &&
        !cluster.sampleEntry.http?.bizMessage
      ) {
        const staticKw = extractStaticTemplateKeyword(
          templateTokens,
          getEntryRawText(cluster.sampleEntry)
        )
        if (staticKw) {
          cluster.searchKeyword = staticKw
        }
      }
      cluster.sampleEntry = compactSampleEntry(cluster.sampleEntry)
      return cluster
    })

  return {
    file,
    totalIssues: errorCount + warnCount,
    errorCount,
    warnCount,
    clusterCount: clusters.length,
    truncated: options.truncated,
    sampleFrom: options.sampleFrom ?? 'head',
    clusters
  }
}
