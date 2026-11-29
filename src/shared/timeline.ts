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
const entrySecondsCache = new WeakMap<LogEntry, number | null>()

function parseEntrySecondsOfDay(entry: LogEntry): number | null {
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
