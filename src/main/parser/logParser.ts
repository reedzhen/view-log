import { pickLocaleText } from '../../shared/locale'
import { isErrorFileName } from '../../shared/logEntry'
import type { HttpErrorMeta, LogEntry, LogLevel } from '../../shared/types'
import { formatLocalDateTime } from '../../shared/utils'

export interface NumberedLine {
  lineNo: number
  text: string
  isMatch?: boolean
}

const TS_PREFIX = String.raw`(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)`
const KNOWN_ASCII_LEVELS =
  'ERROR|ERRO|EROR|ERR|FATAL|FATA|FTL|CRIT|CRITICAL|SEVERE|PANIC|EMERGENCY|EMERG|ALERT|WARN|WARNING|WRN|NOTICE|NOTI|INFO|INF|INFORMATION|DEBUG|DEBU|DBG|DBUG|TRACE|TRAC|TRC|TRCE|VERBOSE|FINE|FINER|FINEST|FAIL'

// 2026-11-26T09:29:24.218+08:00 [ERRO] {traceId} message
const STRUCTURED_SERVICE_RE = new RegExp(
  `^${TS_PREFIX}\\s+\\[(${KNOWN_ASCII_LEVELS})\\]\\s+(?:\\{([a-fA-F0-9_-]{8,64})\\}\\s+)?(.*)$`,
  'i'
)

// HTTP body: `200 "POST https api.example.com /api/v1/upload HTTP/1.1" 4534.385, 198.51.100.22, ...`
// Shared by the plain-text header below and the JSON `content` field
const HTTP_BODY_SRC = String.raw`(\d{3})\s+"([^"]+)"\s+(.*)`
const HTTP_BODY_RE = new RegExp(`^${HTTP_BODY_SRC}$`)

// 2026-11-26T09:29:24.218+08:00 {traceId} 200 "POST https api.example.com /api/v1/upload HTTP/1.1" ...
const STRUCTURED_HTTP_RE = new RegExp(
  `^${TS_PREFIX}\\s+(?:\\{([a-fA-F0-9_-]{8,64})\\}\\s+)?${HTTP_BODY_SRC}$`
)

// Broad ISO / slash / comma-ms / bracketed timestamp (Java Log4j/Logback/Spring, PHP Monolog/Laravel, C# Serilog/NLog, Python, Go, Nginx)
// e.g. `[2026-11-27 10:04:00] production.ERROR: ...`, `2026-11-27 10:04:00,123 ERROR ...`, `2026/11/27 10:04:00 [error] ...`, `2026-11-27 10:04:00.123 +08:00 [ERR] ...`
const BROAD_DATE_TS_RE =
  /^\[?(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)\]?\s+(.*)$/

// Compact timestamp + bracketed module + glued level without spaces
// e.g. `2026-11-27 08:34:46[网络]warn连接断开` or `2026-11-27 08:35:17[指标]info任务事件 seq=236`
const COMPACT_MODULE_LEVEL_RE =
  /^(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?)\[([^\]\r\n]{1,32})\](critical|warning|error|fatal|debug|trace|notice|info|warn|erro|crit|debu|err|wrn|inf|dbg|trc|错误|致命|严重|警告|告警|信息|提示|调试|跟踪|追踪)\s*(.*)$/i

// Sequence-prefixed ring-buffer / embedded logs:
// `#4 2026-11-27 08:21:06 系统/信息 状态文件: ...`
// `#1 时间未校准 · 开机 00:00:20 启动/信息 启动 SampleNode ...`
const SEQ_DATED_HEADER_RE =
  /^#\d+\s+(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)\s+(.*)$/
const SEQ_UPTIME_HEADER_RE =
  /^#\d+\s+((?:时间未校准\s*[·•-]\s*)?开机\s*(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,3})?))\s+(.*)$/

// Leading `module/level` (supports Chinese and English levels, e.g. `网络/信息`, `任务/错误`, `指标/警告`, `net/WARN`)
const SLASH_MODULE_LEVEL_RE =
  /^([^\s/]{1,24})\/(信息|提示|警告|告警|注意|错误|致命|严重|失败|调试|跟踪|追踪|详细|CRITICAL|WARNING|ERROR|FATAL|SEVERE|PANIC|NOTICE|INFO|WARN|ERRO|CRIT|DEBU|DEBUG|TRACE|ERR|WRN|INF|DBG|TRC|FTL)(?:\s+(.*)|$)/i

// Leading `[module] level` when `[module]` is not itself a level tag
const BRACKET_MODULE_LEVEL_RE =
  /^\[([^\]\r\n]{1,32})\]\s*(critical|warning|error|fatal|debug|trace|notice|info|warn|erro|crit|debu|err|wrn|inf|dbg|trc|错误|致命|严重|警告|告警|信息|提示|调试|跟踪|追踪)(?:\s+(.*)|(?=[^A-Za-z0-9_])(.*))$/i

// Tomcat / JUL / Apache / Syslog month-name timestamps
// e.g. `27-Nov-2026 10:04:00.123 SEVERE [main] ...` or `Nov 27 10:04:00 host svc[12]: ...`
const MONTH_NAME_TS_RE =
  /^\[?((?:\d{1,2}-[A-Za-z]{3}-\d{4}|[A-Za-z]{3}\s+\d{1,2})\s+\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\]?\s+(.*)$/

// Log4j / Java thread-prefix + time-only header (with or without space after `]`)
// e.g. `[http-nio-8090-exec-10]11:22:43  Method: com.acme.Svc.run(Svc.java:706)`
const THREAD_TIME_RE =
  /^\[([^\]\r\n]{1,80})\]\s*(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+(.*)$/

// Serilog / console `[HH:mm:ss ERR] message` or `HH:mm:ss.123 [ERROR] message`
const BRACKET_TIME_LEVEL_RE =
  /^\[(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+([A-Za-z]{3,9})\]\s+(.*)$/
const TIME_ONLY_LEVEL_RE =
  /^(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+\[?(ERROR|ERRO|ERR|FATAL|FTL|CRIT|CRITICAL|SEVERE|PANIC|WARN|WARNING|WRN|INFO|INF|DEBUG|DEBU|DBG|TRACE|TRC)\]?[\s:-]+(.*)$/i

// ASP.NET Core / Microsoft.Extensions.Logging console prefix: `fail: MyApp.OrderService[0]`
const DOTNET_LEVEL_RE = /^(crit|fail|warn|info|dbug|trce):\s+(.*)$/i

// Leading level extractors after a timestamp
const PHP_MONOLOG_LEVEL_RE = /^([A-Za-z0-9_-]+)\.(EMERGENCY|ALERT|CRITICAL|ERROR|WARNING|NOTICE|INFO|DEBUG):\s*(.*)$/i
const LEADING_BRACKET_LEVEL_RE = new RegExp(`^\\[(${KNOWN_ASCII_LEVELS})\\]\\s*(.*)$`, 'i')
const LEADING_BARE_LEVEL_RE = new RegExp(
  `^(${KNOWN_ASCII_LEVELS})(?:\\s+-\\s+|\\s*[:|]\\s*|\\s+)(.*)$`,
  'i'
)
const FAST_DATE_HEADER_RE =
  /^\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?\s/
const DISPLAY_TIME_RE = /(?:^|[T \[:])(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,3})?)/
const BRACED_TRACE_RE = /\{([a-fA-F0-9_-]{8,64})\}/
const FALLBACK_LEVEL_RE =
  /\b(ERROR|ERRO|ERR|FATAL|FTL|CRITICAL|CRIT|SEVERE|PANIC|WARNING|WARN|WRN|INFO|DEBUG|DEBU|DBG|TRACE)\b/i

// Standalone timeless exception headers across Java, C#, Python, PHP, Node.js
const STANDALONE_EXCEPTION_RE =
  /^(?:(?:[a-z_][a-z0-9_]*\.)+[A-Z][A-Za-z0-9_$]*(?:Exception|Error|Throwable)(?:\s*:.*|\s*$)|(?:Unhandled exception\.?\s*)?(?:[A-Z][A-Za-z0-9_]*\.)+[A-Z][A-Za-z0-9_]*(?:Exception|Error)\b.*|Traceback\s+\(most recent call last\):$|(?:PHP\s+)?(?:Fatal error|Uncaught\s+\S+|Parse error):\s+.+|(?:Uncaught\s+)?(?:TypeError|ReferenceError|RangeError|SyntaxError|URIError|EvalError|AggregateError|Error):\s+.+)$/

// Stack continuation lines (for folding orphan slices at 256 KB chunk boundaries & detecting error blocks)
const STACK_CONTINUATION_RE =
  /^(?:\s+at\s+\S|\s*\.\.\.\s+\d+\s+(?:more|common frames omitted)|Caused by:\s+|Suppressed:\s+|\s+File\s+"[^"]+",\s+line\s+\d+|#\d+\s+(?:\/|[A-Za-z]:\\|\{main\}|\[internal function\])|\s+---\s+End of inner exception|goroutine\s+\d+\s+\[[A-Za-z0-9 ,]+\]:$|\s*\d+\)\.\s+[A-Za-z0-9_./*()-]+$|(?:\t| {2,})(?:\/|[A-Za-z]:\\)\S+\.go:\d+(?:\s+\+0x[0-9a-fA-F]+)?$)/

const EXCEPTION_INDICATOR_RE =
  /(?:(?:[A-Za-z_][A-Za-z0-9_.]*(?:Exception|Error|Throwable))(?:\s*:|\s*$)|^Caused by:|^Traceback\s+\(|^(?:PHP\s+)?Fatal error:|^\s+at\s+\S+\([^)]*\)$)/

const METADATA_ONLY_HEADER_RE = /^(?:Method:|Class:|Logger:|Location:)\s+\S+$/i
const JSON_LOG_HEADER_RE =
  /"(?:time|ts|timestamp|@t|level|lvl|severity|@l|content|msg|message|@mt|traceId|trace_id)"\s*:\s*(?:"|\d)/

// Nginx / Apache Common & Combined Access Log (optional vhost prefix, IPv4/IPv6, optional trailing fields)
// e.g. `198.51.100.12 - - [27/Nov/2026:10:04:00 +0800] "POST /api/orders HTTP/1.1" 502 157 "-" "curl/8.4"`
const ACCESS_LOG_RE =
  /^(?:([A-Za-z0-9._-]+(?::\d+)?)\s+)?([0-9a-fA-F:.]+|-)\s+(\S+)\s+(\S+)\s+\[(\d{1,2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2}(?:\s+[+-]\d{4})?)\]\s+"([^"]*)"\s+(\d{3})\s+(\d+|-)(?:\s+(.*))?$/

const CLF_TS_RE =
  /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}:\d{2}:\d{2})(?:\s+([+-])(\d{2})(\d{2}))?$/

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12'
}

const TRACE_IN_TEXT_RE =
  /(?:\{([a-fA-F0-9_-]{8,64})\}|\b(?:trace_id|traceId|traceID|request_id|requestId|req_id)[=:]"?([A-Za-z0-9_-]{8,64})"?)/

const GREP_LINE_RE = /^(\d+)([:-])(.*)$/

export function normalizeLevel(raw: string): LogLevel {
  const trimmed = raw.trim()
  if (trimmed === '错误' || trimmed === '致命' || trimmed === '严重' || trimmed === '失败') {
    return 'ERRO'
  }
  if (trimmed === '警告' || trimmed === '告警' || trimmed === '注意') {
    return 'WARN'
  }
  if (trimmed === '信息' || trimmed === '提示') {
    return 'INFO'
  }
  if (trimmed === '调试' || trimmed === '跟踪' || trimmed === '追踪' || trimmed === '详细') {
    return 'DEBU'
  }

  const upper = trimmed.toUpperCase()
  if (
    upper.startsWith('ERR') ||
    upper === 'EROR' ||
    upper.startsWith('FAT') ||
    upper === 'FTL' ||
    upper.startsWith('CRI') ||
    upper.startsWith('PAN') ||
    upper.startsWith('SEV') ||
    upper === 'FAIL' ||
    upper.startsWith('EMERG') ||
    upper === 'ALERT'
  ) {
    return 'ERRO'
  }
  if (upper.startsWith('WAR') || upper === 'WRN' || upper.startsWith('NOT')) {
    return 'WARN'
  }
  if (upper.startsWith('INF')) {
    return 'INFO'
  }
  if (
    upper.startsWith('DEB') ||
    upper === 'DBG' ||
    upper === 'DBUG' ||
    upper.startsWith('TRA') ||
    upper === 'TRC' ||
    upper === 'TRCE' ||
    upper.startsWith('VERB') ||
    upper.startsWith('FIN')
  ) {
    return 'DEBU'
  }
  return 'INFO'
}

function extractDisplayTime(timestamp: string): string {
  const m = DISPLAY_TIME_RE.exec(timestamp)
  return m ? m[1].replace(',', '.') : timestamp
}

function extractBracedTraceId(text: string): string | undefined {
  if (!text.includes('{')) return undefined
  const m = BRACED_TRACE_RE.exec(text)
  return m ? m[1] : undefined
}

function normalizeClfTimestamp(raw: string): string {
  const m = CLF_TS_RE.exec(raw.trim())
  if (!m) return raw
  const [, dayStr, monStr, year, hms, tzSign, tzH, tzM] = m
  const month = MONTH_MAP[monStr.toLowerCase()]
  if (!month) return raw
  const day = dayStr.padStart(2, '0')
  if (tzSign && tzH && tzM) {
    return `${year}-${month}-${day}T${hms}${tzSign}${tzH}:${tzM}`
  }
  return `${year}-${month}-${day} ${hms}`
}

/**
 * O(N) strict logfmt tokenizer. Returns null if the line contains unkeyed prose or invalid syntax.
 */
function parseLogfmtPairs(line: string): Array<[string, string]> | null {
  const len = line.length
  let i = 0
  const pairs: Array<[string, string]> = []
  while (i < len) {
    while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i++
    if (i >= len) break

    const keyStart = i
    const firstCode = line.charCodeAt(i)
    const validFirst =
      (firstCode >= 65 && firstCode <= 90) ||
      (firstCode >= 97 && firstCode <= 122) ||
      firstCode === 95 ||
      firstCode === 64
    if (!validFirst) return null

    while (i < len) {
      const c = line.charCodeAt(i)
      const isKeyChar =
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        (c >= 48 && c <= 57) ||
        c === 95 ||
        c === 46 ||
        c === 45 ||
        c === 58 ||
        c === 64
      if (!isKeyChar) break
      i++
    }
    if (i === keyStart || i >= len || line.charCodeAt(i) !== 61) return null
    const key = line.slice(keyStart, i)
    i++ // skip '='

    let value = ''
    if (i < len && line.charCodeAt(i) === 34) {
      // Double-quoted value with backslash escape handling
      i++
      let closed = false
      let segStart = i
      while (i < len) {
        const c = line.charCodeAt(i)
        if (c === 92 && i + 1 < len) {
          value += line.slice(segStart, i)
          const next = line[i + 1]
          if (next === 'n') value += '\n'
          else if (next === 'r') value += '\r'
          else if (next === 't') value += '\t'
          else value += next
          i += 2
          segStart = i
          continue
        }
        if (c === 34) {
          value += line.slice(segStart, i)
          i++
          closed = true
          break
        }
        i++
      }
      if (!closed) return null
      if (i < len && line.charCodeAt(i) !== 32 && line.charCodeAt(i) !== 9) return null
    } else if (i < len && line.charCodeAt(i) === 39) {
      // Single-quoted value
      i++
      const valStart = i
      const closeIdx = line.indexOf("'", valStart)
      if (closeIdx === -1) return null
      value = line.slice(valStart, closeIdx)
      i = closeIdx + 1
      if (i < len && line.charCodeAt(i) !== 32 && line.charCodeAt(i) !== 9) return null
    } else {
      const valStart = i
      while (i < len && line.charCodeAt(i) !== 32 && line.charCodeAt(i) !== 9) i++
      value = line.slice(valStart, i)
    }

    pairs.push([key, value])
  }

  return pairs.length >= 2 ? pairs : null
}

function hasLogfmtSignature(pairs: Array<[string, string]>): boolean {
  let hasTimeOrLevel = false
  for (const [rawKey] of pairs) {
    const k = rawKey.toLowerCase()
    if (
      k === 'time' ||
      k === 'ts' ||
      k === 'timestamp' ||
      k === 't' ||
      k === '@timestamp' ||
      k === 'level' ||
      k === 'lvl' ||
      k === 'severity' ||
      k === 'log.level'
    ) {
      hasTimeOrLevel = true
      break
    }
  }
  return hasTimeOrLevel
}

/**
 * Fast check used by LocalLogSource streaming scanner to decide if a line begins a new log entry.
 * Avoids `JSON.parse` on `{...}` lines via `JSON_LOG_HEADER_RE` and delegates all other formats to `parseHeaderLine`.
 */
export function isLogHeaderStart(line: string): boolean {
  if (line.length === 0) return false
  const c0 = line.charCodeAt(0)
  if (c0 === 32 || c0 === 9) {
    const trimmed = line.trimStart()
    return trimmed.startsWith('{') && trimmed.endsWith('}') && JSON_LOG_HEADER_RE.test(trimmed)
  }
  if (c0 === 123) {
    return (
      (line.charCodeAt(line.length - 1) === 125 || line.trimEnd().endsWith('}')) &&
      JSON_LOG_HEADER_RE.test(line)
    )
  }
  if (c0 >= 48 && c0 <= 57) {
    return (
      FAST_DATE_HEADER_RE.test(line) ||
      COMPACT_MODULE_LEVEL_RE.test(line) ||
      MONTH_NAME_TS_RE.test(line) ||
      TIME_ONLY_LEVEL_RE.test(line) ||
      (line.includes('] "') && ACCESS_LOG_RE.test(line))
    )
  }
  return parseHeaderLine(line, false) !== null
}

function parseHttpMeta(statusStr: string, requestPart: string, tailPart: string): HttpErrorMeta {
  const statusCode = Number(statusStr) || 0
  const tokens = requestPart.trim().split(/\s+/)
  const method = tokens[0] ?? ''
  const meta: HttpErrorMeta = {
    statusCode,
    method,
    path: tokens.length >= 5 ? tokens[3] : tokens.length >= 2 ? tokens[1] : ''
  }
  if (tokens.length >= 5) {
    if (tokens[1]) meta.scheme = tokens[1]
    if (tokens[2]) meta.host = tokens[2]
  }
  const ipMatch = /^\s*[\d.]+\s*,\s*([0-9a-fA-F:.]+)\s*,/.exec(tailPart)
  if (ipMatch?.[1]) {
    meta.clientIp = ipMatch[1]
  }
  const bizMatch = /,\s*(-?\d+)\s*,\s*"((?:[^"\\]|\\.)*)"\s*(?:,\s*"(?:[^"\\]|\\.)*"\s*)?$/.exec(
    tailPart.trim()
  )
  if (bizMatch) {
    // Business code `0` means success: omit it so it is neither badged nor treated as an error
    if (bizMatch[1] !== '0') meta.bizCode = bizMatch[1]
    if (bizMatch[2]) meta.bizMessage = bizMatch[2]
  }
  return meta
}

function buildHttpSummary(
  statusStr: string,
  requestPart: string,
  tailPart: string,
  isErrFile: boolean
): { level: LogLevel; message: string; http: HttpErrorMeta } {
  const http = parseHttpMeta(statusStr, requestPart, tailPart)
  let level: LogLevel = 'HTTP'
  if (isErrFile || http.statusCode >= 500 || http.bizCode) {
    level = 'ERRO'
  } else if (http.statusCode >= 400) {
    level = 'WARN'
  }
  const summaryParts: string[] = []
  if (http.method || http.path) {
    summaryParts.push(`${http.method} ${http.path}`.trim())
  }
  if (http.bizCode && http.bizMessage) {
    summaryParts.push(`[${http.bizCode}] ${http.bizMessage}`)
  } else {
    summaryParts.push(http.bizMessage || tailPart.trim())
  }
  return { level, message: summaryParts.join(' -- '), http }
}

interface ParsedHeader {
  timestamp: string
  displayTime: string
  level: LogLevel
  levelExplicit?: boolean
  traceId?: string
  ctx?: string
  message: string
  http?: HttpErrorMeta
  isJson?: boolean
  isTimelessException?: boolean
  multilineBody?: string[]
  embeddedStackLines?: string[]
}

function stringifyPrimitive(val: unknown): string | undefined {
  if (typeof val === 'string') return val.trim() || undefined
  if (typeof val === 'number' || typeof val === 'boolean') return String(val)
  return undefined
}

function formatEpochTimestamp(num: number): string {
  const ms = num > 1e12 ? num : num * 1000
  return formatLocalDateTime(ms, true) || String(num)
}

const JSON_SUMMARY_SKIP_KEYS = new Set([
  'time',
  'ts',
  'timestamp',
  '@t',
  'level',
  'lvl',
  'severity',
  '@l',
  'traceId',
  'trace_id',
  'ctx',
  'stack',
  '@x'
])

function parseJsonLogLine(line: string, isErrFile: boolean): ParsedHeader | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const obj = parsed as Record<string, unknown>

  const isScalarStr = (v: unknown): boolean => typeof v === 'string'
  const isScalarTime = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number'
  const hasLogSignature =
    isScalarTime(obj.time) ||
    isScalarTime(obj.ts) ||
    isScalarTime(obj.timestamp) ||
    isScalarTime(obj['@t']) ||
    isScalarStr(obj.level) ||
    isScalarStr(obj.lvl) ||
    isScalarStr(obj.severity) ||
    isScalarStr(obj['@l']) ||
    isScalarStr(obj.content) ||
    isScalarStr(obj.msg) ||
    isScalarStr(obj.message) ||
    isScalarStr(obj['@mt']) ||
    isScalarStr(obj.traceId) ||
    isScalarStr(obj.trace_id)

  if (!hasLogSignature) return null

  const rawTime = obj.time ?? obj.timestamp ?? obj.ts ?? obj['@t']
  let timestamp = ''
  if (typeof rawTime === 'string') {
    timestamp = rawTime
  } else if (typeof rawTime === 'number') {
    timestamp = formatEpochTimestamp(rawTime)
  }

  const rawLevel = stringifyPrimitive(obj.level ?? obj.lvl ?? obj.severity ?? obj['@l'])
  const traceId = stringifyPrimitive(
    obj.traceId ?? obj.trace_id ?? obj.trace ?? obj.requestId ?? obj.request_id
  )
  const ctx = stringifyPrimitive(obj.ctx ?? obj.context ?? obj.sn ?? obj.deviceSn ?? obj.logger)

  const contentVal = obj.content ?? obj.msg ?? obj.message ?? obj['@mt']
  let contentStr =
    typeof contentVal === 'string'
      ? contentVal
      : contentVal !== undefined && contentVal !== null
        ? JSON.stringify(contentVal)
        : ''

  const errVal = stringifyPrimitive(obj.error ?? obj.err)
  if (errVal && !contentStr.includes(errVal)) {
    contentStr = contentStr ? `${contentStr} | error: ${errVal}` : errVal
  }

  const embeddedStackLines: string[] = []
  const stackField = obj.stack ?? obj.stacktrace ?? obj.stack_trace ?? obj.exception ?? obj['@x']
  if (typeof stackField === 'string' && stackField.trim()) {
    const lines = stackField.replace(/\r\n/g, '\n').split('\n')
    if (lines[0]?.trim() !== 'Stack:') {
      embeddedStackLines.push('Stack:')
    }
    embeddedStackLines.push(...lines)
  }

  // Split embedded `Stack:\n...` inside JSON `content`
  const stackMarkerIdx = contentStr.indexOf('\nStack:\n')
  if (stackMarkerIdx !== -1) {
    const stackPart = contentStr.slice(stackMarkerIdx + 1)
    contentStr = contentStr.slice(0, stackMarkerIdx)
    embeddedStackLines.push(...stackPart.replace(/\r\n/g, '\n').split('\n'))
  } else if (contentStr.startsWith('Stack:\n')) {
    embeddedStackLines.push(...contentStr.replace(/\r\n/g, '\n').split('\n'))
    contentStr = '(Stack trace)'
  }

  while (
    embeddedStackLines.length > 0 &&
    embeddedStackLines[embeddedStackLines.length - 1].trim() === ''
  ) {
    embeddedStackLines.pop()
  }

  const normalizedContent = contentStr.replace(/\r\n/g, '\n')
  let message = normalizedContent.trim()
  let multilineBody: string[] | undefined

  if (normalizedContent.includes('\n')) {
    const bodyLines = normalizedContent.split('\n')
    while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift()
    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop()

    if (bodyLines.length > 1) {
      multilineBody = bodyLines
      const firstMeaningful =
        bodyLines.find((l) => !/^[-|+= ]+$/.test(l.trim()) && l.trim().length > 0) ?? bodyLines[0]
      message = `${firstMeaningful.trim()} ${pickLocaleText(`（共 ${bodyLines.length} 行）`, `(${bodyLines.length} lines)`)}`
    } else if (bodyLines.length === 1) {
      message = bodyLines[0].trim()
    }
  }

  if (!message) {
    const summaryKeys = Object.keys(obj).filter((k) => !JSON_SUMMARY_SKIP_KEYS.has(k))
    message = summaryKeys.length > 0 ? summaryKeys.map((k) => `${k}=${JSON.stringify(obj[k])}`).join(' ') : trimmed
  }

  // `content` carrying the plain-text HTTP body gets the same structured summary as the non-JSON format
  const httpBody = multilineBody ? null : HTTP_BODY_RE.exec(message)
  const httpSummary = httpBody ? buildHttpSummary(httpBody[1], httpBody[2], httpBody[3], isErrFile) : undefined
  if (httpSummary) message = httpSummary.message

  let level: LogLevel
  if (rawLevel) {
    level = normalizeLevel(rawLevel)
  } else if (httpSummary) {
    level = httpSummary.level
  } else if (errVal || embeddedStackLines.length > 0 || isErrFile) {
    level = 'ERRO'
  } else {
    level = 'INFO'
  }

  return {
    timestamp,
    displayTime: extractDisplayTime(timestamp),
    level,
    levelExplicit: Boolean(rawLevel),
    traceId,
    ctx,
    message,
    http: httpSummary?.http,
    isJson: true,
    multilineBody,
    embeddedStackLines: embeddedStackLines.length > 0 ? embeddedStackLines : undefined
  }
}

function parseRestWithLevel(
  timestamp: string,
  rest: string,
  isErrFile: boolean,
  extraCtx?: string,
  displayTimeOverride?: string
): ParsedHeader {
  const trimmedRest = rest.trimStart()
  const traceId = extractBracedTraceId(trimmedRest)
  const displayTime = displayTimeOverride ?? extractDisplayTime(timestamp)

  // Device / structured `module/level` prefix: `云端上行/信息 ...`, `维护/错误 ...`, `net/WARN ...`
  const slashMod = SLASH_MODULE_LEVEL_RE.exec(trimmedRest)
  if (slashMod) {
    return {
      timestamp,
      displayTime,
      level: normalizeLevel(slashMod[2]),
      levelExplicit: true,
      ctx: extraCtx || slashMod[1],
      traceId,
      message: (slashMod[3] ?? '').trimEnd()
    }
  }

  // PHP Laravel / Monolog: `production.ERROR: message`
  const monolog = PHP_MONOLOG_LEVEL_RE.exec(trimmedRest)
  if (monolog) {
    return {
      timestamp,
      displayTime,
      level: normalizeLevel(monolog[2]),
      levelExplicit: true,
      ctx: extraCtx || monolog[1],
      traceId,
      message: monolog[3].trimEnd()
    }
  }

  // Leading bracket level: `[ERROR] ...` / `[ERR] ...` / `[WARN] ...`
  const bracketLvl = LEADING_BRACKET_LEVEL_RE.exec(trimmedRest)
  if (bracketLvl) {
    return {
      timestamp,
      displayTime,
      level: normalizeLevel(bracketLvl[1]),
      levelExplicit: true,
      ctx: extraCtx,
      traceId,
      message: bracketLvl[2].trimEnd()
    }
  }

  // Leading `[module] level message`: `[云端接入] warn MQTT 连接断开` or `[main] ERROR Svc - failed`
  const bracketMod = BRACKET_MODULE_LEVEL_RE.exec(trimmedRest)
  if (bracketMod) {
    return {
      timestamp,
      displayTime,
      level: normalizeLevel(bracketMod[2]),
      levelExplicit: true,
      ctx: extraCtx || bracketMod[1],
      traceId,
      message: (bracketMod[3] ?? bracketMod[4] ?? '').trimEnd()
    }
  }

  // Leading bare level: `ERROR 12345 --- [main] c.a.Svc : msg` / `ERROR - mod - msg` / `SEVERE [main] ...`
  const bareLvl = LEADING_BARE_LEVEL_RE.exec(trimmedRest)
  if (bareLvl) {
    return {
      timestamp,
      displayTime,
      level: normalizeLevel(bareLvl[1]),
      levelExplicit: true,
      ctx: extraCtx,
      traceId,
      message: bareLvl[2].trimEnd()
    }
  }

  // Fallback level keyword anywhere in header line
  const fallbackLvl = FALLBACK_LEVEL_RE.exec(trimmedRest)
  return {
    timestamp,
    displayTime,
    level: fallbackLvl
      ? normalizeLevel(fallbackLvl[1])
      : isErrFile
        ? 'ERRO'
        : 'INFO',
    levelExplicit: Boolean(fallbackLvl),
    ctx: extraCtx,
    traceId,
    message: trimmedRest.trimEnd()
  }
}

const LOGFMT_TIME_KEYS = new Set(['time', 'ts', 'timestamp', 't', '@timestamp'])
const LOGFMT_LEVEL_KEYS = new Set(['level', 'lvl', 'severity', 'log.level'])
const LOGFMT_TRACE_KEYS = new Set(['trace_id', 'traceid', 'trace', 'request_id', 'requestid', 'req_id'])
const LOGFMT_CTX_KEYS = new Set(['service', 'component', 'logger', 'module', 'ctx', 'sn'])
const LOGFMT_MSG_KEYS = new Set(['msg', 'message', 'content', 'event'])
const LOGFMT_ERR_KEYS = new Set(['err', 'error'])
const LOGFMT_STACK_KEYS = new Set(['stack', 'stacktrace', 'stack_trace'])

function parseAccessLogLine(line: string): ParsedHeader | null {
  if (!line.includes('] "')) return null
  const m = ACCESS_LOG_RE.exec(line)
  if (!m) return null

  const [, vhost, rawIp, , , rawTs, reqLine, statusStr, bytesStr, extra] = m
  const timestamp = normalizeClfTimestamp(rawTs)
  const statusCode = Number(statusStr) || 0

  let level: LogLevel = 'HTTP'
  if (statusCode >= 500) {
    level = 'ERRO'
  } else if (statusCode >= 400) {
    level = 'WARN'
  }

  const trimmedReq = reqLine.trim()
  const tokens = trimmedReq ? trimmedReq.split(/\s+/) : []
  let method = ''
  let reqPath = trimmedReq || '-'
  if (tokens.length >= 2 && /^[A-Z]+$/.test(tokens[0])) {
    method = tokens[0]
    reqPath = tokens[1]
  }

  const clientIp = rawIp && rawIp !== '-' ? rawIp : undefined
  const traceMatch = extra ? TRACE_IN_TEXT_RE.exec(extra) : null
  const traceId = traceMatch ? traceMatch[1] || traceMatch[2] : undefined

  const sizeSuffix = bytesStr && bytesStr !== '-' ? ` (${bytesStr}B)` : ''
  const reqSummary = method ? `${method} ${reqPath}` : reqPath
  const message = `${reqSummary} -> ${statusCode}${sizeSuffix}`

  return {
    timestamp,
    displayTime: extractDisplayTime(timestamp),
    level,
    levelExplicit: statusCode >= 400,
    traceId,
    message,
    http: {
      statusCode,
      method,
      host: vhost || undefined,
      path: reqPath,
      clientIp
    }
  }
}

function parseLogfmtLine(line: string, isErrFile: boolean): ParsedHeader | null {
  const eqIdx = line.indexOf('=')
  if (eqIdx <= 0 || eqIdx > 32) return null
  const spIdx = line.search(/[ \t]/)
  if (spIdx === -1 || spIdx < eqIdx) return null

  const pairs = parseLogfmtPairs(line)
  if (!pairs || !hasLogfmtSignature(pairs)) return null

  let timestamp = ''
  let rawLevel: string | undefined
  let traceId: string | undefined
  let ctx: string | undefined
  let callerCtx: string | undefined
  let msg = ''
  let errText = ''
  const embeddedStackLines: string[] = []
  const extraParts: string[] = []

  for (const [key, val] of pairs) {
    const low = key.toLowerCase()
    if (!timestamp && LOGFMT_TIME_KEYS.has(low) && val) {
      if (/^\d{10,13}$/.test(val)) {
        timestamp = formatEpochTimestamp(Number(val))
      } else {
        timestamp = val
      }
      continue
    }
    if (!rawLevel && LOGFMT_LEVEL_KEYS.has(low) && val) {
      rawLevel = val
      continue
    }
    if (!traceId && LOGFMT_TRACE_KEYS.has(low) && val) {
      traceId = val
      continue
    }
    if (!ctx && LOGFMT_CTX_KEYS.has(low) && val) {
      ctx = val
      continue
    }
    if (!callerCtx && low === 'caller' && val) {
      callerCtx = val
      continue
    }
    if (!msg && LOGFMT_MSG_KEYS.has(low) && val) {
      msg = val
      continue
    }
    if (!errText && LOGFMT_ERR_KEYS.has(low) && val) {
      errText = val
      continue
    }
    if (embeddedStackLines.length === 0 && LOGFMT_STACK_KEYS.has(low) && val.includes('\n')) {
      const stackRows = val.replace(/\r\n/g, '\n').split('\n')
      if (stackRows[0]?.trim() !== 'Stack:') {
        embeddedStackLines.push('Stack:')
      }
      embeddedStackLines.push(...stackRows)
      continue
    }
    if (val !== '') {
      extraParts.push(/\s/.test(val) ? `${key}="${val}"` : `${key}=${val}`)
    }
  }

  let headline = msg.trim()
  const cleanErr = errText.trim()
  if (cleanErr && !headline.includes(cleanErr)) {
    headline = headline ? `${headline}: ${cleanErr}` : cleanErr
  }
  const message =
    headline && extraParts.length > 0
      ? `${headline} ${extraParts.join(' ')}`
      : headline || extraParts.join(' ') || line.trim()

  let level: LogLevel
  if (rawLevel) {
    level = normalizeLevel(rawLevel)
  } else if (cleanErr || embeddedStackLines.length > 0 || isErrFile) {
    level = 'ERRO'
  } else {
    level = 'INFO'
  }

  return {
    timestamp,
    displayTime: timestamp ? extractDisplayTime(timestamp) : '',
    level,
    levelExplicit: Boolean(rawLevel),
    traceId,
    ctx: ctx || callerCtx,
    message,
    embeddedStackLines: embeddedStackLines.length > 0 ? embeddedStackLines : undefined
  }
}

function parseHeaderLine(line: string, isErrFile: boolean): ParsedHeader | null {
  const len = line.length
  if (len === 0) return null

  const c0 = line.charCodeAt(0)

  // Fast path for indented continuation / stack frames (`\t` or space): only indented JSON can be a header
  if (c0 === 32 || c0 === 9) {
    const trimmed = line.trimStart()
    if (trimmed.length > 1 && trimmed.charCodeAt(0) === 123) {
      return parseJsonLogLine(trimmed, isErrFile)
    }
    return null
  }

  // Fast path for JSONL log lines (`{...}`)
  if (c0 === 123) {
    return parseJsonLogLine(line, isErrFile)
  }

  // Fast path for digit-leading lines (ISO/slash dates, HTTP logs, time-only, IPv4 Access Log)
  if (c0 >= 48 && c0 <= 57) {
    const svc = STRUCTURED_SERVICE_RE.exec(line)
    if (svc) {
      const [, timestamp, rawLevel, traceId, message] = svc
      return {
        timestamp,
        displayTime: extractDisplayTime(timestamp),
        level: normalizeLevel(rawLevel),
        levelExplicit: true,
        traceId: traceId || undefined,
        message: message.trimEnd()
      }
    }

    const http = STRUCTURED_HTTP_RE.exec(line)
    if (http) {
      const [, timestamp, traceId, statusStr, reqPart, tailPart] = http
      const summary = buildHttpSummary(statusStr, reqPart, tailPart, isErrFile)
      return {
        timestamp,
        displayTime: extractDisplayTime(timestamp),
        level: summary.level,
        levelExplicit: summary.level !== 'HTTP',
        traceId: traceId || undefined,
        message: summary.message,
        http: summary.http
      }
    }

    const broadDate = BROAD_DATE_TS_RE.exec(line)
    if (broadDate) {
      return parseRestWithLevel(broadDate[1], broadDate[2], isErrFile)
    }

    const compactMod = COMPACT_MODULE_LEVEL_RE.exec(line)
    if (compactMod) {
      const [, timestamp, modCtx, rawLevel, body] = compactMod
      return {
        timestamp,
        displayTime: extractDisplayTime(timestamp),
        level: normalizeLevel(rawLevel),
        levelExplicit: true,
        ctx: modCtx,
        traceId: extractBracedTraceId(body),
        message: body.trimEnd()
      }
    }

    const monthTs = MONTH_NAME_TS_RE.exec(line)
    if (monthTs) {
      return parseRestWithLevel(monthTs[1], monthTs[2], isErrFile)
    }

    const timeOnlyLvl = TIME_ONLY_LEVEL_RE.exec(line)
    if (timeOnlyLvl) {
      return {
        timestamp: timeOnlyLvl[1],
        displayTime: extractDisplayTime(timeOnlyLvl[1]),
        level: normalizeLevel(timeOnlyLvl[2]),
        levelExplicit: true,
        message: timeOnlyLvl[3].trimEnd()
      }
    }

    return parseAccessLogLine(line)
  }

  // Fast path for `#`-prefixed sequence logs (`#4 2026-11-27 08:21:06 系统/信息 ...`, `#1 时间未校准 · 开机 00:00:20 启动/信息 ...`)
  // Carefully avoids matching PHP stack frames like `#0 /var/www/app.php(42): ...`
  if (c0 === 35) {
    const seqDated = SEQ_DATED_HEADER_RE.exec(line)
    if (seqDated) {
      return parseRestWithLevel(seqDated[1], seqDated[2], isErrFile)
    }

    const seqUptime = SEQ_UPTIME_HEADER_RE.exec(line)
    if (seqUptime) {
      return parseRestWithLevel(
        seqUptime[1],
        seqUptime[3],
        isErrFile,
        undefined,
        `+${seqUptime[2].replace(',', '.')}`
      )
    }

    return null
  }

  // Fast path for `[`-prefixed lines (`[2026-...]`, `[11:22:43 ERR]`, `[http-nio-...]11:22:43 ...`)
  if (c0 === 91) {
    const broadDate = BROAD_DATE_TS_RE.exec(line)
    if (broadDate) {
      return parseRestWithLevel(broadDate[1], broadDate[2], isErrFile)
    }

    const monthTs = MONTH_NAME_TS_RE.exec(line)
    if (monthTs) {
      return parseRestWithLevel(monthTs[1], monthTs[2], isErrFile)
    }

    const bracketTimeLvl = BRACKET_TIME_LEVEL_RE.exec(line)
    if (bracketTimeLvl) {
      return {
        timestamp: bracketTimeLvl[1],
        displayTime: extractDisplayTime(bracketTimeLvl[1]),
        level: normalizeLevel(bracketTimeLvl[2]),
        levelExplicit: true,
        message: bracketTimeLvl[3].trimEnd()
      }
    }

    const threadTime = THREAD_TIME_RE.exec(line)
    if (threadTime) {
      const [, threadCtx, timeStr, rest] = threadTime
      return parseRestWithLevel(timeStr, rest, isErrFile, threadCtx)
    }

    return null
  }

  // IPv6 `::1` or `-` Access Log
  if (c0 === 58 || c0 === 45) {
    return parseAccessLogLine(line)
  }

  // Remaining headers: Month-name Syslog (`Nov 27 ...`), ASP.NET (`fail: ...`), vhost Access Log, or logfmt
  const monthTs = MONTH_NAME_TS_RE.exec(line)
  if (monthTs) {
    return parseRestWithLevel(monthTs[1], monthTs[2], isErrFile)
  }

  const dotnet = DOTNET_LEVEL_RE.exec(line)
  if (dotnet) {
    return {
      timestamp: '',
      displayTime: '',
      level: normalizeLevel(dotnet[1]),
      levelExplicit: true,
      message: dotnet[2].trimEnd()
    }
  }

  const accessParsed = parseAccessLogLine(line)
  if (accessParsed) {
    return accessParsed
  }

  return parseLogfmtLine(line, isErrFile)
}

function parseStandaloneExceptionHeader(line: string): ParsedHeader | null {
  const trimmed = line.trim()
  if (!trimmed || /^\s/.test(line)) return null
  if (/^(?:Caused by:|Suppressed:)/i.test(trimmed)) return null
  if (!STANDALONE_EXCEPTION_RE.test(trimmed)) return null
  return {
    timestamp: '',
    displayTime: '',
    level: 'ERRO',
    levelExplicit: true,
    message: trimmed,
    isTimelessException: true
  }
}

function pickSummaryFromContinuation(stackLines: string[]): { summary?: string; hasException: boolean } {
  let exceptionLine: string | undefined
  let firstPlainText: string | undefined
  let hasException = false

  for (const raw of stackLines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (EXCEPTION_INDICATOR_RE.test(trimmed)) {
      hasException = true
      if (!exceptionLine && !STACK_CONTINUATION_RE.test(raw)) {
        exceptionLine = trimmed
      }
      continue
    }
    if (STACK_CONTINUATION_RE.test(raw)) {
      hasException = true
      continue
    }
    // Prefer human-readable message lines over raw JSON parameter blobs
    if (!firstPlainText && !(trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      firstPlainText = trimmed
    }
  }

  return {
    summary: exceptionLine ?? firstPlainText,
    hasException
  }
}

function finalizeEntry(
  entry: LogEntry,
  levelExplicit: boolean,
  lastNonBlankLineNo: number
): LogEntry {
  const stack = entry.stackLines
  if (stack) {
    while (stack.length > 0 && stack[stack.length - 1].trim() === '') {
      stack.pop()
    }
  }
  const hasStack = Boolean(stack && stack.length > 0)
  if (entry.isJson || !hasStack) {
    entry.endLine = entry.startLine
  } else {
    entry.endLine = Math.max(entry.startLine, lastNonBlankLineNo)
  }

  if (hasStack && stack) {
    const { summary, hasException } = pickSummaryFromContinuation(stack)
    if (entry.level === 'HTTP') {
      entry.level = 'ERRO'
    } else if (hasException && !levelExplicit && entry.level !== 'WARN') {
      entry.level = 'ERRO'
    }
    // Promote body/exception headline when the header line only carried metadata (e.g. `Method: Foo.bar`)
    if (summary && (!entry.message || METADATA_ONLY_HEADER_RE.test(entry.message))) {
      entry.message = entry.message ? `${summary} -- ${entry.message}` : summary
    }
  }

  return entry
}

function parseLineSequence(
  count: number,
  getLineNo: (idx: number) => number,
  getText: (idx: number) => string,
  getIsMatch: (idx: number) => boolean,
  sourceFile: string
): LogEntry[] {
  if (count === 0) return []

  const isErrFile = isErrorFileName(sourceFile)
  const entries: LogEntry[] = []
  let current: LogEntry | null = null
  let currentLevelExplicit = false
  let currentIsTimeless = false
  let currentHasStackFrame = false
  let currentLastNonBlankLineNo = 0

  const flushCurrent = (): void => {
    if (!current) return
    entries.push(finalizeEntry(current, currentLevelExplicit, currentLastNonBlankLineNo))
    current = null
    currentLevelExplicit = false
    currentIsTimeless = false
    currentHasStackFrame = false
    currentLastNonBlankLineNo = 0
  }

  const createEntryFromHeader = (
    header: ParsedHeader,
    lineNo: number,
    isMatch: boolean,
    cleanText: string
  ): LogEntry => {
    // Only populate optional keys when defined so V8 & Electron Structured Clone omit empty slots
    const entry: LogEntry = {
      id: `${sourceFile}:${lineNo}`,
      sourceFile,
      startLine: lineNo,
      endLine: lineNo,
      timestamp: header.timestamp,
      displayTime: header.displayTime,
      level: header.level,
      message: header.message,
      rawHeader: cleanText
    }
    if (header.traceId) entry.traceId = header.traceId
    if (header.ctx) entry.ctx = header.ctx
    if (header.http) entry.http = header.http
    if (header.isJson) entry.isJson = true
    if (header.multilineBody && header.multilineBody.length > 1) {
      entry.multilineBody = header.multilineBody
    }
    if (header.embeddedStackLines && header.embeddedStackLines.length > 0) {
      entry.stackLines = header.embeddedStackLines
    }
    if (isMatch) entry.matchedLines = [lineNo]
    return entry
  }

  for (let idx = 0; idx < count; idx++) {
    const raw = getText(idx)
    const cleanText = raw.length > 0 && raw.charCodeAt(raw.length - 1) === 13 ? raw.slice(0, -1) : raw
    const lineNo = getLineNo(idx)
    const isMatch = getIsMatch(idx)
    const header = parseHeaderLine(cleanText, isErrFile)

    if (header) {
      flushCurrent()
      current = createEntryFromHeader(header, lineNo, isMatch, cleanText)
      currentLevelExplicit = Boolean(header.levelExplicit)
      currentIsTimeless = Boolean(header.isTimelessException)
      currentHasStackFrame = false
      currentLastNonBlankLineNo = lineNo
      continue
    }

    // Detect standalone timeless exceptions (e.g. raw `e.printStackTrace()`, Python Traceback)
    // Only split when no timestamped entry is active, OR when an active timeless exception already has frames
    if (!current || (currentIsTimeless && currentHasStackFrame)) {
      const exHeader = parseStandaloneExceptionHeader(cleanText)
      if (exHeader) {
        flushCurrent()
        current = createEntryFromHeader(exHeader, lineNo, isMatch, cleanText)
        currentLevelExplicit = true
        currentIsTimeless = true
        currentHasStackFrame = false
        currentLastNonBlankLineNo = lineNo
        continue
      }
    }

    if (current && !current.isJson) {
      const isBlank = cleanText.trim() === ''
      if (isBlank && (!current.stackLines || current.stackLines.length === 0)) {
        continue
      }
      if (!current.stackLines) {
        current.stackLines = [cleanText]
      } else {
        current.stackLines.push(cleanText)
      }
      if (!isBlank) {
        currentLastNonBlankLineNo = lineNo
      }
      if (!currentHasStackFrame && STACK_CONTINUATION_RE.test(cleanText)) {
        currentHasStackFrame = true
      }
      current.endLine = lineNo
      if (isMatch) {
        if (!current.matchedLines) {
          current.matchedLines = [lineNo]
        } else {
          current.matchedLines.push(lineNo)
        }
      }
      continue
    }

    if (cleanText.trim() === '') {
      continue
    }

    // Group leading orphan stack frames (e.g. chunk starting mid-stacktrace) into one foldable block
    if (!current && STACK_CONTINUATION_RE.test(cleanText)) {
      current = createEntryFromHeader(
        {
          timestamp: '',
          displayTime: '',
          level: 'ERRO',
          levelExplicit: true,
          message: cleanText.trim(),
          isTimelessException: true
        },
        lineNo,
        isMatch,
        cleanText
      )
      currentLevelExplicit = true
      currentIsTimeless = true
      currentHasStackFrame = true
      currentLastNonBlankLineNo = lineNo
      continue
    }

    flushCurrent()
    const rawEntry: LogEntry = {
      id: `${sourceFile}:${lineNo}`,
      sourceFile,
      startLine: lineNo,
      endLine: lineNo,
      timestamp: '',
      displayTime: '',
      level: 'RAW',
      message: cleanText,
      rawHeader: cleanText
    }
    if (isMatch) rawEntry.matchedLines = [lineNo]
    entries.push(rawEntry)
  }

  flushCurrent()
  return entries
}

/**
 * Parse a contiguous sequence of numbered lines into structured multi-line LogEntry blocks.
 * Handles timestamped multi-language logs, JSONL, standalone exception blocks, and orphan stack slices.
 */
export function parseNumberedLines(lines: NumberedLine[], sourceFile: string): LogEntry[] {
  return parseLineSequence(
    lines.length,
    (i) => lines[i].lineNo,
    (i) => lines[i].text,
    (i) => Boolean(lines[i].isMatch),
    sourceFile
  )
}

/**
 * Parse raw text content starting at 1-based startLine (zero intermediate NumberedLine allocations).
 */
export function parseRawText(text: string, sourceFile: string, startLine = 1): LogEntry[] {
  if (!text) return []
  const rawLines = text.split('\n')
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop()
  }
  return parseLineSequence(
    rawLines.length,
    (i) => startLine + i,
    (i) => rawLines[i],
    () => false,
    sourceFile
  )
}

/**
 * Parse `grep -n -B N -A M` or `rg -n -B N -A M` output into deduplicated multi-line LogEntry
 * items, keeping only entries that contain at least one matched line.
 */
export function parseGrepContextOutput(
  output: string,
  sourceFile: string,
  lineOffset = 0
): LogEntry[] {
  if (!output.trim()) return []

  const items: NumberedLine[] = []
  let ordered = true
  let lastLineNo = -1

  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine || rawLine === '--') continue
    const m = GREP_LINE_RE.exec(rawLine)
    if (!m) continue
    const rawLineNo = Number(m[1])
    if (!Number.isFinite(rawLineNo) || rawLineNo <= 0) continue
    const lineNo = rawLineNo + lineOffset
    const isMatch = m[2] === ':'
    if (lineNo === lastLineNo && items.length > 0) {
      const prev = items[items.length - 1]
      prev.isMatch = Boolean(prev.isMatch) || isMatch
      continue
    }
    if (lastLineNo !== -1 && lineNo < lastLineNo) {
      ordered = false
    }
    items.push({ lineNo, text: m[3], isMatch })
    lastLineNo = lineNo
  }

  if (items.length === 0) return []

  let normalized = items
  if (!ordered) {
    const byLine = new Map<number, NumberedLine>()
    for (const item of items) {
      const prev = byLine.get(item.lineNo)
      if (prev) prev.isMatch = Boolean(prev.isMatch) || Boolean(item.isMatch)
      else byLine.set(item.lineNo, { ...item })
    }
    normalized = Array.from(byLine.values()).sort((a, b) => a.lineNo - b.lineNo)
  }

  const matchedEntries: LogEntry[] = []
  let runStart = 0
  for (let i = 1; i <= normalized.length; i++) {
    if (i === normalized.length || normalized[i].lineNo > normalized[i - 1].lineNo + 1) {
      for (const entry of parseNumberedLines(normalized.slice(runStart, i), sourceFile)) {
        if (entry.matchedLines && entry.matchedLines.length > 0) {
          matchedEntries.push(entry)
        }
      }
      runStart = i
    }
  }
  return matchedEntries
}
