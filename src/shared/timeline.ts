import type { LogEntry } from './types'
import { normalizeHttpPathForCluster } from './utils'

export interface TimelineBucket {
  key: string
  label: string
  startSec: number
  endSec: number
  total: number
  erro: number
  warn: number
  other: number
}

interface TimelineStats {
  buckets: TimelineBucket[]
  maxTotal: number
  totalErro: number
  totalWarn: number
  bucketSec: number
  spanLabel: string
}

const TIME_RE = /(\d{2}):(\d{2}):(\d{2})/
const FULL_TS_RE =
  /(\d{4})[-/](\d{2})[-/](\d{2})[T\s]+(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?/
const TIME_MS_RE = /(\d{2}):(\d{2}):(\d{2})(?:[.,](\d{1,6}))?/
const entrySecondsCache = new WeakMap<LogEntry, number | null>()

function parseFracMs(frac: string | undefined): number {
  if (!frac) return 0
  return Number(frac.slice(0, 3).padEnd(3, '0'))
}

export interface ParsedTimestampMs {
  ms: number
  /** True when parsed from a full date+time (Unix epoch ms); false for time-of-day ms only. */
  hasDate: boolean
}

/**
 * Parse a log entry's timestamp to milliseconds for relative step-duration diffs in Trace view.
 * Distinguishes full date+time (epoch ms) from time-of-day ms so mixed-format traces never subtract across scales.
 */
export function parseEntryTimestampMs(entry: LogEntry): ParsedTimestampMs | null {
  const fullSrc = entry.timestamp || ''
  if (fullSrc && !fullSrc.startsWith('+') && !fullSrc.includes('未校准')) {
    const m = FULL_TS_RE.exec(fullSrc)
    if (m) {
      const y = Number(m[1])
      const mo = Number(m[2])
      const d = Number(m[3])
      const h = Number(m[4])
      const mi = Number(m[5])
      const s = Number(m[6])
      if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h <= 23 && mi <= 59 && s <= 59) {
        return { ms: Date.UTC(y, mo - 1, d, h, mi, s, parseFracMs(m[7])), hasDate: true }
      }
    }
  }
  const timeSrc = entry.displayTime || fullSrc
  if (!timeSrc || timeSrc.startsWith('+') || fullSrc.includes('未校准')) return null
  const tm = TIME_MS_RE.exec(timeSrc)
  if (!tm) return null
  const h = Number(tm[1])
  const mi = Number(tm[2])
  const s = Number(tm[3])
  if (h > 23 || mi > 59 || s > 59) return null
  return { ms: (h * 3600 + mi * 60 + s) * 1000 + parseFracMs(tm[4]), hasDate: false }
}

/** Non-negative millisecond gap between two parsed timestamps of the same scale; returns null if incompatible or inverted. */
export function diffParsedTimestampMs(
  prev: ParsedTimestampMs,
  cur: ParsedTimestampMs
): number | null {
  if (prev.hasDate !== cur.hasDate || cur.ms < prev.ms) return null
  return cur.ms - prev.ms
}

/** Format an elapsed millisecond duration concisely (`+12ms`, `+2.84s`, `+1m 12s`). */
export function formatElapsedMs(ms: number, withPlus = true): string {
  const safe = Math.max(0, Math.round(ms))
  const prefix = withPlus && safe > 0 ? '+' : ''
  if (safe < 1000) return `${prefix}${safe}ms`
  if (safe < 10_000) return `${prefix}${(safe / 1000).toFixed(2)}s`
  if (safe < 60_000) return `${prefix}${(safe / 1000).toFixed(1)}s`
  const mins = Math.floor(safe / 60_000)
  const secs = Math.floor((safe % 60_000) / 1000)
  return secs > 0 ? `${prefix}${mins}m ${secs}s` : `${prefix}${mins}m`
}

export function parseEntrySecondsOfDay(entry: LogEntry): number | null {
  if (entrySecondsCache.has(entry)) {
    return entrySecondsCache.get(entry) ?? null
  }
  const src = entry.displayTime || entry.timestamp
  if (!src || src.startsWith('+') || entry.timestamp.includes('未校准')) {
    entrySecondsCache.set(entry, null)
    return null
  }
  const match = TIME_RE.exec(src)
  if (!match) {
    entrySecondsCache.set(entry, null)
    return null
  }
  const h = Number(match[1])
  const m = Number(match[2])
  const s = Number(match[3])
  const sec = h > 23 || m > 59 || s > 59 ? null : h * 3600 + m * 60 + s
  entrySecondsCache.set(entry, sec)
  return sec
}

function formatSec(sec: number, includeSeconds: boolean): string {
  const clamped = Math.max(0, Math.min(86399, Math.floor(sec)))
  const h = String(Math.floor(clamped / 3600)).padStart(2, '0')
  const m = String(Math.floor((clamped % 3600) / 60)).padStart(2, '0')
  if (!includeSeconds) return `${h}:${m}`
  const s = String(clamped % 60).padStart(2, '0')
  return `${h}:${m}:${s}`
}

function pickBucketSizeSeconds(spanSec: number): number {
  if (spanSec > 10 * 3600) return 1800
  if (spanSec > 4 * 3600) return 900
  if (spanSec > 90 * 60) return 300
  if (spanSec > 25 * 60) return 120
  if (spanSec > 5 * 60) return 60
  if (spanSec > 60) return 15
  return 5
}

/**
 * Bucketize log entries along the time axis for the ultra-slim Timeline Sparkline.
 */
export function buildTimelineStats(entries: LogEntry[]): TimelineStats | null {
  const timed: { entry: LogEntry; sec: number }[] = []
  let minSec = Infinity
  let maxSec = -Infinity

  for (const entry of entries) {
    const sec = parseEntrySecondsOfDay(entry)
    if (sec === null) continue
    timed.push({ entry, sec })
    if (sec < minSec) minSec = sec
    if (sec > maxSec) maxSec = sec
  }

  if (timed.length < 2 || minSec === Infinity) return null

  const spanSec = Math.max(1, maxSec - minSec)
  const bucketSec = pickBucketSizeSeconds(spanSec)
  const includeSeconds = bucketSec < 60

  const firstStart = Math.floor(minSec / bucketSec) * bucketSec
  const lastStart = Math.floor(maxSec / bucketSec) * bucketSec
  const rawBucketCount = Math.floor((lastStart - firstStart) / bucketSec) + 1

  if (rawBucketCount < 2) {
    const erro = timed.filter((t) => t.entry.level === 'ERRO').length
    const warn = timed.filter((t) => t.entry.level === 'WARN').length
    if (erro === 0 && warn === 0) return null
  }

  const effectiveBucketSec =
    rawBucketCount > 48 ? Math.ceil((lastStart - firstStart + 1) / 48) : bucketSec

  const alignedFirst = Math.floor(minSec / effectiveBucketSec) * effectiveBucketSec
  const alignedLast = Math.floor(maxSec / effectiveBucketSec) * effectiveBucketSec
  const totalSlots = Math.floor((alignedLast - alignedFirst) / effectiveBucketSec) + 1

  const buckets: TimelineBucket[] = []
  for (let i = 0; i < totalSlots; i++) {
    const startSec = alignedFirst + i * effectiveBucketSec
    const endSec = Math.min(86399, startSec + effectiveBucketSec - 1)
    buckets.push({
      key: `${startSec}-${endSec}`,
      label: `${formatSec(startSec, includeSeconds)} ~ ${formatSec(endSec, includeSeconds)}`,
      startSec,
      endSec,
      total: 0,
      erro: 0,
      warn: 0,
      other: 0
    })
  }

  let totalErro = 0
  let totalWarn = 0

  for (const { entry, sec } of timed) {
    const idx = Math.min(
      buckets.length - 1,
      Math.max(0, Math.floor((sec - alignedFirst) / effectiveBucketSec))
    )
    const b = buckets[idx]
    b.total++
    if (entry.level === 'ERRO') {
      b.erro++
      totalErro++
    } else if (entry.level === 'WARN') {
      b.warn++
      totalWarn++
    } else {
      b.other++
    }
  }

  const maxTotal = buckets.reduce((m, b) => Math.max(m, b.total), 1)
  const spanLabel = `${formatSec(minSec, includeSeconds)} ~ ${formatSec(maxSec, includeSeconds)}`

  return {
    buckets,
    maxTotal,
    totalErro,
    totalWarn,
    bucketSec: effectiveBucketSec,
    spanLabel
  }
}

export function isEntryInTimeRange(
  entry: LogEntry,
  range: { startSec: number; endSec: number }
): boolean {
  const sec = parseEntrySecondsOfDay(entry)
  if (sec === null) return false
  return sec >= range.startSec && sec <= range.endSec
}

export const STATS_FIELDS = ['status', 'path', 'method', 'clientIp', 'bizCode', 'ctx'] as const
export type StatsField = (typeof STATS_FIELDS)[number]

function pickStatsField(entry: LogEntry, field: StatsField): string | undefined {
  const http = entry.http
  switch (field) {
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

/**
 * Top-N value distribution of one field over already loaded entries; entries without the field are skipped.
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
  const items = Array.from(counts, ([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, limit)
  return { withField, items }
}
