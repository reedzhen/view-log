import { isSearchableText } from './searchQuery'
import type { LogEntry } from './types'
import { normalizeHttpPathForCluster } from './utils'

export const MAX_PINNED_FIELDS = 3
const MAX_FIELD_VALUE_LEN = 160
const MAX_DYNAMIC_FIELDS = 12

// Core envelope fields already rendered in the row header or too noisy for field distribution
const SKIP_FIELD_KEYS: ReadonlySet<string> = new Set([
  'time',
  'timestamp',
  'ts',
  '@t',
  '@timestamp',
  'datetime',
  'date',
  'level',
  'lvl',
  'severity',
  '@l',
  'msg',
  'message',
  '@m',
  '@mt',
  'stack',
  'stacktrace',
  'stack_trace',
  'backtrace',
  'exception',
  'caller',
  'logger'
])

// Discrete identifier / status keys that happen to contain digits but should not produce latency percentiles
const NON_METRIC_EXACT_KEYS: ReadonlySet<string> = new Set([
  'status',
  'statuscode',
  'status_code',
  'http_status',
  'httpstatus',
  'code',
  'bizcode',
  'biz_code',
  'errcode',
  'err_code',
  'errorcode',
  'error_code',
  'errno',
  'port',
  'pid',
  'ppid',
  'tid',
  'uid',
  'gid',
  'id',
  'version',
  'ver',
  'line',
  'lineno'
])

const NON_METRIC_SUFFIX_RE = /(?:^|_)(?:id|code|status|port|pid|uid|no|num|key)$/i
const CAMEL_NON_METRIC_SUFFIX_RE = /(?:Id|ID|Code|Status|Port|Pid|Uid)$/
const LOGFMT_PAIR_RE = /(?:^|\s)([a-zA-Z_][\w.-]{0,39})=(?:"([^"\r\n]{1,160})"|([^\s"'\r\n]{1,160}))/g
const METRIC_VALUE_RE = /^(-?\d+(?:\.\d+)?)\s*(ms|s|us|µs|μs|ns|B|KB|MB|GB|%)?$/i

interface DynamicFieldMeta {
  name: string
  count: number
}

export interface NumericFieldSummary {
  count: number
  unit: string
  min: number
  avg: number
  p50: number
  p95: number
  p99: number
  max: number
}

interface DynamicFieldStats {
  withField: number
  items: { value: string; count: number }[]
  numeric: NumericFieldSummary | null
}

const dynamicFieldCache = new WeakMap<LogEntry, Record<string, string>>()

/** Parse a JSON-encoded string field (`"{...}"` / `"[...]"`) into its structured value when valid. */
export function tryParseNestedJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return value
    }
  }
  return value
}

function isSkippedKey(key: string): boolean {
  const leaf = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key
  return SKIP_FIELD_KEYS.has(key.toLowerCase()) || SKIP_FIELD_KEYS.has(leaf.toLowerCase())
}

/**
 * Single source of truth for whether a JSON field path & scalar value can be extracted and pinned
 * to the inline row column (prevents pinning envelope keys or oversized values that extract to empty).
 */
export function isPinnableField(fieldPath: string, rawValue: string | undefined): boolean {
  if (!fieldPath || fieldPath.length > 89 || !rawValue || isSkippedKey(fieldPath)) return false
  const trimmed = rawValue.trim()
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_FIELD_VALUE_LEN &&
    !trimmed.includes('\n') &&
    !trimmed.includes('\r')
  )
}

function formatScalarValue(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.length > MAX_FIELD_VALUE_LEN || trimmed.includes('\n') || trimmed.includes('\r')) {
      return null
    }
    return trimmed
  }
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? String(raw) : null
  }
  if (typeof raw === 'boolean') {
    return String(raw)
  }
  return null
}

function extractJsonFields(rawHeader: string): Record<string, string> {
  const out: Record<string, string> = {}
  let parsed: unknown
  try {
    parsed = JSON.parse(rawHeader.trim())
  } catch {
    return out
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return out

  for (const [k, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    if (!k || k.length > 48 || isSkippedKey(k)) continue
    const val = tryParseNestedJson(rawVal)
    const scalar = formatScalarValue(val)
    if (scalar !== null) {
      out[k] = scalar
      continue
    }
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      for (const [nk, nv] of Object.entries(val as Record<string, unknown>)) {
        if (!nk || nk.length > 40) continue
        const path = `${k}.${nk}`
        if (isSkippedKey(path)) continue
        const nestedScalar = formatScalarValue(nv)
        if (nestedScalar !== null) {
          out[path] = nestedScalar
        }
      }
    }
  }
  return out
}

function extractLogfmtFields(source: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!source.includes('=')) return out
  LOGFMT_PAIR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = LOGFMT_PAIR_RE.exec(source)) !== null) {
    const key = match[1]
    const value = (match[2] ?? match[3] ?? '').trim()
    if (!key || !value || isSkippedKey(key)) continue
    if (value.length <= MAX_FIELD_VALUE_LEN && !(key in out)) {
      out[key] = value
    }
  }
  return out
}

/**
 * Lazily extract dynamic JSON / logfmt scalar fields from a LogEntry with WeakMap memoization.
 * Keeps `LogEntry` lean across Electron IPC while allowing O(1) lookups during rendering and stats.
 */
export function extractEntryDynamicFields(entry: LogEntry): Record<string, string> {
  const cached = dynamicFieldCache.get(entry)
  if (cached) return cached

  let fields: Record<string, string>
  if (entry.isJson && entry.rawHeader) {
    fields = extractJsonFields(entry.rawHeader)
  } else {
    const src = entry.rawHeader || entry.message
    fields = src ? extractLogfmtFields(src) : {}
  }
  dynamicFieldCache.set(entry, fields)
  return fields
}

export function getEntryFieldValue(entry: LogEntry, field: string): string | undefined {
  return extractEntryDynamicFields(entry)[field]
}

/** Fast O(1) bounded sample check to decide whether the Fields trigger should appear on non-HTTP logs. */
export function hasAnyDynamicField(entries: readonly LogEntry[]): boolean {
  const len = entries.length
  if (len === 0) return false
  const headEnd = Math.min(len, 40)
  for (let i = 0; i < headEnd; i++) {
    if (Object.keys(extractEntryDynamicFields(entries[i])).length > 0) return true
  }
  const tailStart = Math.max(headEnd, len - 40)
  for (let i = tailStart; i < len; i++) {
    if (Object.keys(extractEntryDynamicFields(entries[i])).length > 0) return true
  }
  return false
}

/**
 * Discover the most informative dynamic fields across loaded entries.
 * Filters out one-off noisy keys and prefers high-coverage fields.
 */
export function discoverDynamicFields(
  entries: readonly LogEntry[],
  maxFields = MAX_DYNAMIC_FIELDS
): DynamicFieldMeta[] {
  const total = entries.length
  if (total === 0) return []

  const minCount = total >= 20 ? Math.max(2, Math.ceil(total * 0.03)) : 1
  const counts = new Map<string, number>()

  for (const entry of entries) {
    const fields = extractEntryDynamicFields(entry)
    for (const key of Object.keys(fields)) {
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }

  const out: DynamicFieldMeta[] = []
  for (const [name, count] of counts.entries()) {
    if (count < minCount) continue
    out.push({ name, count })
  }

  out.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count
    return a.name.localeCompare(b.name)
  })
  return out.slice(0, maxFields)
}

function isNonMetricFieldName(field: string): boolean {
  const leaf = field.includes('.') ? field.slice(field.lastIndexOf('.') + 1) : field
  const low = leaf.toLowerCase()
  if (NON_METRIC_EXACT_KEYS.has(low)) return true
  return NON_METRIC_SUFFIX_RE.test(leaf) || CAMEL_NON_METRIC_SUFFIX_RE.test(leaf)
}

interface ParsedMetric {
  value: number
  /** Normalized unit family (`time` -> ms, `bytes` -> B, `pct` -> %, `plain` -> '') */
  family: 'time' | 'bytes' | 'pct' | 'plain'
  isLargeInteger: boolean
}

function parseMetricSample(raw: string): ParsedMetric | null {
  const m = METRIC_VALUE_RE.exec(raw.trim())
  if (!m) return null
  const num = Number(m[1])
  if (!Number.isFinite(num)) return null
  const rawUnit = m[2] ?? ''
  const unitLow = rawUnit.toLowerCase()

  if (unitLow === 'ms') return { value: num, family: 'time', isLargeInteger: false }
  if (unitLow === 's') return { value: num * 1000, family: 'time', isLargeInteger: false }
  if (unitLow === 'us' || rawUnit === 'µs' || rawUnit === 'μs') {
    return { value: num / 1000, family: 'time', isLargeInteger: false }
  }
  if (unitLow === 'ns') return { value: num / 1_000_000, family: 'time', isLargeInteger: false }
  if (unitLow === 'b') return { value: num, family: 'bytes', isLargeInteger: false }
  if (unitLow === 'kb') return { value: num * 1024, family: 'bytes', isLargeInteger: false }
  if (unitLow === 'mb') return { value: num * 1024 * 1024, family: 'bytes', isLargeInteger: false }
  if (unitLow === 'gb') return { value: num * 1024 * 1024 * 1024, family: 'bytes', isLargeInteger: false }
  if (rawUnit === '%') return { value: num, family: 'pct', isLargeInteger: false }

  const isLargeInteger = Number.isInteger(num) && Math.abs(num) >= 10_000_000 && !m[1].includes('.')
  return { value: num, family: 'plain', isLargeInteger }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  if (sorted.length === 1) return sorted[0]
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[idx]
}

function computeNumericSummary(field: string, rawValues: readonly string[]): NumericFieldSummary | null {
  if (rawValues.length < 2 || isNonMetricFieldName(field)) return null

  const parsed: ParsedMetric[] = []
  const familyCounts: Record<ParsedMetric['family'], number> = {
    time: 0,
    bytes: 0,
    pct: 0,
    plain: 0
  }
  let largeIntCount = 0

  for (const raw of rawValues) {
    const sample = parseMetricSample(raw)
    if (!sample) continue
    parsed.push(sample)
    familyCounts[sample.family]++
    if (sample.isLargeInteger) largeIntCount++
  }

  if (parsed.length < 2 || parsed.length / rawValues.length < 0.8) return null
  // Skip bare 8+ digit integers (e.g. snowflake IDs, Unix epochs, phone numbers)
  if (familyCounts.plain === parsed.length && largeIntCount / parsed.length >= 0.5) return null

  // Pick dominant unit family so mixed incompatible values are not averaged together
  const dominantFamily = (['time', 'bytes', 'pct', 'plain'] as const).reduce((best, cur) =>
    familyCounts[cur] > familyCounts[best] ? cur : best
  )
  const nums = parsed.filter((s) => s.family === dominantFamily).map((s) => s.value)
  if (nums.length < 2 || nums.length / rawValues.length < 0.8) return null

  nums.sort((a, b) => a - b)
  let sum = 0
  for (const n of nums) sum += n

  const unit =
    dominantFamily === 'time'
      ? 'ms'
      : dominantFamily === 'bytes'
        ? 'B'
        : dominantFamily === 'pct'
          ? '%'
          : ''

  return {
    count: nums.length,
    unit,
    min: nums[0],
    avg: sum / nums.length,
    p50: percentile(nums, 0.5),
    p95: percentile(nums, 0.95),
    p99: percentile(nums, 0.99),
    max: nums[nums.length - 1]
  }
}

function formatCompactNumber(n: number): string {
  if (Math.abs(n) >= 1000) return Math.round(n).toString()
  if (Number.isInteger(n)) return String(n)
  if (Math.abs(n) >= 100) return n.toFixed(1).replace(/\.0$/, '')
  return n.toFixed(2).replace(/\.?0+$/, '')
}

/** Format a numeric summary value concisely with its normalized unit (e.g. `12.4ms`, `1.82s`, `4.2KB`). */
export function formatMetricValue(value: number, unit: string): string {
  if (unit === 'ms') {
    if (Math.abs(value) >= 1000) return `${formatCompactNumber(value / 1000)}s`
    if (Math.abs(value) > 0 && Math.abs(value) < 1) return `${formatCompactNumber(value * 1000)}µs`
    return `${formatCompactNumber(value)}ms`
  }
  if (unit === 'B') {
    const abs = Math.abs(value)
    if (abs >= 1024 * 1024) return `${formatCompactNumber(value / (1024 * 1024))}MB`
    if (abs >= 1024) return `${formatCompactNumber(value / 1024)}KB`
    return `${Math.round(value)}B`
  }
  if (unit === '%') return `${formatCompactNumber(value)}%`
  return formatCompactNumber(value)
}

export const STATS_FIELDS = ['level', 'status', 'path', 'method', 'clientIp', 'bizCode', 'ctx'] as const
export type StatsField = (typeof STATS_FIELDS)[number]

function pickStatsField(entry: LogEntry, field: StatsField): string | undefined {
  const http = entry.http
  switch (field) {
    case 'level':
      return entry.level !== 'RAW' ? entry.level : undefined
    case 'status':
      return http ? String(http.statusCode) : undefined
    case 'path':
      return http ? normalizeHttpPathForCluster(http.path) || undefined : undefined
    case 'method':
      return http?.method
    case 'clientIp':
      return http?.clientIp
    case 'bizCode':
      return http?.bizCode
    case 'ctx':
      return entry.ctx
  }
}

function rankTopCounts(counts: ReadonlyMap<string, number>, limit: number): { value: string; count: number }[] {
  return Array.from(counts, ([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
}

/**
 * Top-N value distribution of one built-in field over loaded entries; entries without the field are skipped.
 */
export function computeFieldTopN(
  entries: readonly LogEntry[],
  field: StatsField,
  limit = 10
): { withField: number; items: { value: string; count: number }[] } {
  const counts = new Map<string, number>()
  let withField = 0
  for (const entry of entries) {
    const value = pickStatsField(entry, field)
    if (!value) continue
    withField++
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }
  return { withField, items: rankTopCounts(counts, limit) }
}

/**
 * Compute Top-N value distribution plus optional numeric percentiles (Min/Avg/P50/P95/P99/Max)
 * for a dynamic JSON / logfmt field across loaded entries.
 */
export function computeDynamicFieldStats(
  entries: readonly LogEntry[],
  field: string,
  limit = 10
): DynamicFieldStats {
  const counts = new Map<string, number>()
  const rawValues: string[] = []

  for (const entry of entries) {
    const value = getEntryFieldValue(entry, field)
    if (!value) continue
    rawValues.push(value)
    counts.set(value, (counts.get(value) ?? 0) + 1)
  }

  return {
    withField: rawValues.length,
    items: rankTopCounts(counts, limit),
    numeric: computeNumericSummary(field, rawValues)
  }
}

/** Guard against 1-character or bare short-digit tokens that cause noisy raw-line substring hits. */
export function isClickableDynamicValue(value: string): boolean {
  if (!isSearchableText(value)) return false
  if (value.length < 2) return false
  if (/^\d{1,2}$/.test(value)) return false
  return true
}
