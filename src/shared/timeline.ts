import type { LogEntry } from './types'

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

export function formatSecondsOfDay(sec: number, includeSeconds = true): string {
  const clamped = Math.max(0, Math.min(86399, Math.floor(sec)))
  const h = String(Math.floor(clamped / 3600)).padStart(2, '0')
  const m = String(Math.floor((clamped % 3600) / 60)).padStart(2, '0')
  if (!includeSeconds) return `${h}:${m}`
  const s = String(clamped % 60).padStart(2, '0')
  return `${h}:${m}:${s}`
}

/**
 * Parse user time input (`HH:MM`, `HH:MM:SS`, `HHMM`, or full-width `HH：MM`) into seconds of day (`0..86399`).
 */
export function parseTimeInputSeconds(raw: string): number | null {
  const clean = raw.trim().replace(/：/g, ':')
  if (!clean) return null
  const colonMatch = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(clean)
  let h: number
  let m: number
  let s = 0
  if (colonMatch) {
    h = Number(colonMatch[1])
    m = Number(colonMatch[2])
    s = colonMatch[3] ? Number(colonMatch[3]) : 0
  } else {
    const compactMatch = /^(\d{2})(\d{2})(\d{2})?$/.exec(clean)
    if (!compactMatch) return null
    h = Number(compactMatch[1])
    m = Number(compactMatch[2])
    s = compactMatch[3] ? Number(compactMatch[3]) : 0
  }
  if (h > 23 || m > 59 || s > 59) return null
  return h * 3600 + m * 60 + s
}

export interface TimeProbe {
  sec: number
  ms: number
  hasDate: boolean
}

export function extractEntryTimeProbe(entry: LogEntry): TimeProbe | null {
  const sec = parseEntrySecondsOfDay(entry)
  const parsedMs = parseEntryTimestampMs(entry)
  return sec !== null && parsedMs ? { sec, ms: parsedMs.ms, hasDate: parsedMs.hasDate } : null
}

/**
 * Resolve comparable numeric timeline scale and boundary status for jumping to `targetSeconds`
 * across single-day, cross-midnight, and multi-day dated logs.
 */
export function resolveTimeJumpScale(
  first: TimeProbe,
  last: TimeProbe,
  targetSeconds: number
): {
  useEpochMs: boolean
  firstVal: number
  lastVal: number
  targetVal: number
  probeVal: (p: TimeProbe) => number
  boundaryStatus: 'matched' | 'before_start' | 'after_end'
} {
  const useEpochMs =
    first.hasDate &&
    last.hasDate &&
    last.ms > first.ms &&
    Math.floor(first.ms / 86_400_000) !== Math.floor(last.ms / 86_400_000)
  const wrapsMidnight = !useEpochMs && first.sec > last.sec

  let firstVal: number
  let lastVal: number
  let targetVal: number
  let probeVal: (p: TimeProbe) => number

  if (useEpochMs) {
    firstVal = first.ms
    lastVal = last.ms
    const lastDayStart = Math.floor(last.ms / 86_400_000) * 86_400_000
    let candidate = lastDayStart + targetSeconds * 1000
    if (candidate > last.ms && candidate - 86_400_000 >= first.ms) {
      candidate -= 86_400_000
    }
    targetVal = candidate
    probeVal = (p) => p.ms
  } else if (wrapsMidnight) {
    const unwrap = (s: number): number => (s < first.sec ? s + 86400 : s)
    firstVal = first.sec
    lastVal = unwrap(last.sec)
    targetVal = unwrap(targetSeconds)
    probeVal = (p) => unwrap(p.sec)
  } else {
    firstVal = first.sec
    lastVal = last.sec
    targetVal = targetSeconds
    probeVal = (p) => p.sec
  }

  const boundaryStatus: 'matched' | 'before_start' | 'after_end' =
    targetVal < firstVal ? 'before_start' : targetVal > lastVal ? 'after_end' : 'matched'
  return { useEpochMs, firstVal, lastVal, targetVal, probeVal, boundaryStatus }
}

/**
 * Find the entry closest to `targetSeconds` in a chunk (prefers the first entry at or after target,
 * falling back to the nearest earlier timed entry). Handles cross-midnight chunks (`firstSec > lastSec`).
 */
export function findClosestEntryBySeconds(
  entries: readonly LogEntry[],
  targetSeconds: number
): LogEntry | null {
  const timed: { entry: LogEntry; sec: number }[] = []
  for (const entry of entries) {
    const sec = parseEntrySecondsOfDay(entry)
    if (sec !== null) timed.push({ entry, sec })
  }
  if (timed.length === 0) return null

  const firstSec = timed[0].sec
  const lastSec = timed[timed.length - 1].sec
  const wrapsMidnight = firstSec > lastSec
  const unwrap = (s: number): number => (wrapsMidnight && s < firstSec ? s + 86400 : s)

  let target = unwrap(targetSeconds)
  // On a cross-midnight chunk (e.g. 23:00..01:00), a midday target like 01:30 or 12:00 belongs after 01:00
  // rather than wrapping back behind 23:00, unless it is clearly closer to the pre-midnight start.
  if (wrapsMidnight && targetSeconds > lastSec && targetSeconds < firstSec) {
    target = targetSeconds - lastSec <= firstSec - targetSeconds ? targetSeconds + 86400 : targetSeconds
  }

  let firstAtOrAfter: LogEntry | null = null
  let firstAtOrAfterDiff = Infinity
  let nearestAny: LogEntry | null = null
  let nearestAnyDiff = Infinity

  for (const { entry, sec } of timed) {
    const uSec = unwrap(sec)
    const diff = uSec - target
    if (diff >= 0 && diff < firstAtOrAfterDiff) {
      firstAtOrAfterDiff = diff
      firstAtOrAfter = entry
    }
    const absDiff = Math.abs(diff)
    if (absDiff < nearestAnyDiff) {
      nearestAnyDiff = absDiff
      nearestAny = entry
    }
  }
  return firstAtOrAfter ?? nearestAny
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
      label: `${formatSecondsOfDay(startSec, includeSeconds)} ~ ${formatSecondsOfDay(endSec, includeSeconds)}`,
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
  const spanLabel = `${formatSecondsOfDay(minSec, includeSeconds)} ~ ${formatSecondsOfDay(maxSec, includeSeconds)}`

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
