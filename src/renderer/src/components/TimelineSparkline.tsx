import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { PushPin, X } from '@phosphor-icons/react'
import { hasAnyDynamicField } from '../../../shared/logFields'
import type { FieldPickMode } from '../../../shared/searchQuery'
import { buildTimelineStats, type TimelineBucket } from '../../../shared/timeline'
import type { LogEntry, LogLevel } from '../../../shared/types'
import { useI18n } from '../i18n'
import { getLevelStyle } from '../utils/constants'
import { FieldStatsPopover } from './FieldStatsPopover'

export interface ActiveTimeBucket {
  key: string
  label: string
  startSec: number
  endSec: number
}

interface TimelineSparklineProps {
  entries: LogEntry[]
  activeBucket: ActiveTimeBucket | null
  selectedLevels?: readonly LogLevel[]
  pinnedFields?: readonly string[]
  onToggleLevel?: (level: LogLevel) => void
  onTogglePinField?: (field: string) => void
  timeJumpSlot?: ReactNode
  onSelectBucket: (bucket: ActiveTimeBucket | null) => void
  onPickFieldValue: (value: string, mode: FieldPickMode) => void
}

function summarizeBucketSlice(
  buckets: readonly TimelineBucket[],
  rawLo: number,
  rawHi: number
): { label: string; startSec: number; endSec: number; total: number; erro: number; warn: number } | null {
  if (buckets.length === 0) return null
  const lastIdx = buckets.length - 1
  const lo = Math.max(0, Math.min(lastIdx, rawLo))
  const hi = Math.max(lo, Math.min(lastIdx, rawHi))
  const first = buckets[lo]
  const last = buckets[hi]
  const firstStart = first.label.split(' ~ ')[0] ?? first.label
  const lastEnd = last.label.split(' ~ ')[1] ?? last.label
  let total = 0
  let erro = 0
  let warn = 0
  for (let i = lo; i <= hi; i++) {
    total += buckets[i].total
    erro += buckets[i].erro
    warn += buckets[i].warn
  }
  return {
    label: lo === hi ? first.label : `${firstStart} ~ ${lastEnd}`,
    startSec: first.startSec,
    endSec: last.endSec,
    total,
    erro,
    warn
  }
}

export const TimelineSparkline = memo(function TimelineSparkline({
  entries,
  activeBucket,
  selectedLevels = [],
  pinnedFields = [],
  onToggleLevel,
  onTogglePinField,
  timeJumpSlot,
  onSelectBucket,
  onPickFieldValue
}: TimelineSparklineProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const [dragRange, setDragRange] = useState<{ start: number; end: number } | null>(null)
  const barsRef = useRef<HTMLDivElement | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)

  const stats = useMemo(() => buildTimelineStats(entries), [entries])
  const hasAnyField = useMemo(
    () =>
      entries.some((e) => Boolean(e.http || e.ctx || e.level !== 'RAW')) ||
      hasAnyDynamicField(entries),
    [entries]
  )

  // Cancel any in-progress drag whenever bucket boundaries recompute (e.g. live tail re-bucketing) or unmount
  useEffect(() => {
    dragCleanupRef.current?.()
    setHoveredIdx(null)
    return () => dragCleanupRef.current?.()
  }, [stats])

  // Attach window listeners synchronously on pointerdown so rapid taps never miss pointerup
  const startDrag = (startIdx: number): void => {
    if (!stats) return
    dragCleanupRef.current?.()
    const buckets = stats.buckets
    const count = buckets.length
    let current = { start: startIdx, end: startIdx }
    setDragRange(current)

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('blur', onCancel)
      if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null
      setDragRange(null)
    }
    const onCancel = (): void => {
      cleanup()
      setHoveredIdx(null)
    }
    const onPointerMove = (e: PointerEvent): void => {
      const rect = barsRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0 || count === 0) return
      const idx = Math.max(
        0,
        Math.min(count - 1, Math.floor(((e.clientX - rect.left) / rect.width) * count))
      )
      if (current.end === idx) return
      current = { start: current.start, end: idx }
      setDragRange(current)
    }
    const onPointerUp = (): void => {
      const { start, end } = current
      onCancel()
      const lo = Math.min(start, end)
      const hi = Math.max(start, end)
      const slice = summarizeBucketSlice(buckets, lo, hi)
      if (!slice || slice.total === 0) return
      const key = `${slice.startSec}-${slice.endSec}`
      if (lo === hi && activeBucket?.key === key) {
        onSelectBucket(null)
      } else {
        onSelectBucket({
          key,
          label: slice.label,
          startSec: slice.startSec,
          endSec: slice.endSec
        })
      }
    }
    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('blur', onCancel)
  }

  // Avoid rendering an empty strip when there is neither a timeline span nor time-jump/pinned controls
  if (!stats && !timeJumpSlot && pinnedFields.length === 0) {
    return null
  }

  const [startLabel, endLabel] = stats ? stats.spanLabel.split(' ~ ') : ['', '']
  const hasOtherLevels = stats ? stats.buckets.some((b) => b.other > 0) : false
  const showTotalErro = Boolean(
    stats && stats.totalErro > 0 && (stats.totalWarn > 0 || hasOtherLevels)
  )
  const showTotalWarn = Boolean(
    stats && stats.totalWarn > 0 && (stats.totalErro > 0 || hasOtherLevels)
  )
  const dragPreview =
    stats && dragRange
      ? summarizeBucketSlice(
          stats.buckets,
          Math.min(dragRange.start, dragRange.end),
          Math.max(dragRange.start, dragRange.end)
        )
      : null
  const hoveredBucket =
    stats && hoveredIdx !== null ? stats.buckets[hoveredIdx] ?? null : null
  const readout = dragPreview ?? hoveredBucket
  const readoutAnchorPct =
    stats && stats.buckets.length > 0
      ? dragRange
        ? (((Math.min(dragRange.start, dragRange.end) + Math.max(dragRange.start, dragRange.end) + 1) /
            2 /
            stats.buckets.length) *
            100)
        : hoveredIdx !== null
          ? ((hoveredIdx + 0.5) / stats.buckets.length) * 100
          : 50
      : 50

  return (
    <div
      data-testid="timeline-sparkline"
      className="flex h-6 shrink-0 items-center gap-2.5 border-b border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-3 select-none @[720px]:px-3.5"
    >
      {stats ? (
        <>
          {/* Left start timestamp (never truncated) */}
          <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[var(--vl-text-dim)]">
            {startLabel || stats.spanLabel}
          </span>

          {/* Sparkline bars (click single bucket or drag across multiple buckets) */}
          <div
            ref={barsRef}
            data-testid="sparkline-bars"
            className="relative flex h-3.5 min-w-0 flex-1 items-end gap-[2px]"
            onMouseLeave={() => setHoveredIdx(null)}
          >
            {stats.buckets.map((bucket, idx) => {
              const inDrag =
                dragRange !== null &&
                idx >= Math.min(dragRange.start, dragRange.end) &&
                idx <= Math.max(dragRange.start, dragRange.end)
              const inActive =
                activeBucket !== null &&
                bucket.startSec >= activeBucket.startSec &&
                bucket.endSec <= activeBucket.endSec
              const isHighlighted = dragRange !== null ? inDrag : inActive
              const hasSelection = dragRange !== null || activeBucket !== null
              const hasData = bucket.total > 0
              const heightPct = hasData
                ? Math.max(20, Math.round((bucket.total / stats.maxTotal) * 100))
                : 12
              const erroRatio = hasData ? bucket.erro / bucket.total : 0
              const warnRatio = hasData ? bucket.warn / bucket.total : 0

              return (
                <button
                  key={bucket.key}
                  type="button"
                  data-testid="sparkline-bucket"
                  onPointerDown={(e) => {
                    if (e.button !== 0) return
                    e.preventDefault()
                    startDrag(idx)
                  }}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter' && e.key !== ' ') return
                    e.preventDefault()
                    if (!hasData) return
                    const key = `${bucket.startSec}-${bucket.endSec}`
                    onSelectBucket(
                      activeBucket?.key === key
                        ? null
                        : { key, label: bucket.label, startSec: bucket.startSec, endSec: bucket.endSec }
                    )
                  }}
                  onPointerEnter={() => setHoveredIdx(idx)}
                  aria-label={
                    hasData
                      ? t('sparkline.bucketTooltip', {
                          label: bucket.label,
                          total: bucket.total,
                          erro: bucket.erro,
                          warn: bucket.warn
                        })
                      : t('sparkline.emptyTooltip', { label: bucket.label })
                  }
                  className={`group relative flex h-full min-w-[3px] flex-1 cursor-pointer items-end rounded-[2px] transition-opacity ${
                    isHighlighted
                      ? 'opacity-100'
                      : !hasData
                        ? 'opacity-30'
                        : hasSelection
                          ? 'opacity-30 hover:opacity-85'
                          : 'opacity-78 hover:opacity-100'
                  }`}
                >
                  <div
                    className="flex w-full flex-col justify-end overflow-hidden rounded-[2px] transition-all duration-150"
                    style={{
                      height: `${heightPct}%`,
                      outline: isHighlighted ? '1.5px solid var(--vl-accent)' : undefined,
                      outlineOffset: isHighlighted ? '1px' : undefined,
                      backgroundColor: hasData ? 'var(--vl-surface-2)' : 'var(--vl-border-subtle)'
                    }}
                  >
                    {bucket.erro > 0 && (
                      <div
                        style={{
                          height: `${Math.max(22, Math.round(erroRatio * 100))}%`,
                          backgroundColor: 'var(--vl-erro)'
                        }}
                      />
                    )}
                    {bucket.warn > 0 && (
                      <div
                        style={{
                          height: `${Math.max(18, Math.round(warnRatio * 100))}%`,
                          backgroundColor: 'var(--vl-warn)'
                        }}
                      />
                    )}
                    {bucket.other > 0 && (
                      <div
                        className="flex-1"
                        style={{ backgroundColor: 'var(--vl-info)', opacity: 0.45 }}
                      />
                    )}
                  </div>
                </button>
              )
            })}

            {/* Out-of-flow hover/drag readout so bar widths never shift under the pointer */}
            {readout && (
              <div
                data-testid="sparkline-hover-readout"
                className={`pointer-events-none absolute top-full z-40 mt-1.5 flex items-center gap-1.5 whitespace-nowrap rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] px-2 py-0.5 font-mono text-[10.5px] tabular-nums shadow-lg ${
                  readoutAnchorPct < 15
                    ? 'left-0'
                    : readoutAnchorPct > 85
                      ? 'right-0'
                      : '-translate-x-1/2'
                }`}
                style={
                  readoutAnchorPct >= 15 && readoutAnchorPct <= 85
                    ? { left: `${readoutAnchorPct}%` }
                    : undefined
                }
              >
                <span className="font-medium text-[var(--vl-text)]">{readout.label}</span>
                <span className="text-[var(--vl-text-muted)]">
                  {t('sparkline.countUnit', { count: readout.total })}
                </span>
                {readout.erro > 0 && (
                  <span className="font-semibold" style={{ color: 'var(--vl-erro)' }}>
                    E:{readout.erro}
                  </span>
                )}
                {readout.warn > 0 && (
                  <span className="font-semibold" style={{ color: 'var(--vl-warn)' }}>
                    W:{readout.warn}
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Right end timestamp / active time slice chip (layout width stays stable on hover) */}
          <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums">
            {activeBucket ? (
              <button
                type="button"
                data-testid="sparkline-active-chip"
                onClick={() => onSelectBucket(null)}
                title={t('sparkline.clearFilter')}
                className="flex h-4.5 items-center gap-1 rounded px-1.5 text-[10.5px] font-medium transition hover:opacity-85"
                style={{
                  backgroundColor: 'var(--vl-accent-soft)',
                  color: 'var(--vl-accent-text)'
                }}
              >
                <span>{activeBucket.label}</span>
                <X size={10} weight="bold" />
              </button>
            ) : (
              <>
                {endLabel && <span className="text-[var(--vl-text-dim)]">{endLabel}</span>}
                {(
                  [
                    [showTotalErro, 'ERRO', stats.totalErro, 'E', 'sparkline-erro-filter'],
                    [showTotalWarn, 'WARN', stats.totalWarn, 'W', 'sparkline-warn-filter']
                  ] as const
                ).map(([show, level, count, suffix, testId]) => {
                  if (!show) return null
                  const st = getLevelStyle(level)
                  return onToggleLevel ? (
                    <button
                      key={level}
                      type="button"
                      data-testid={testId}
                      onClick={() => onToggleLevel(level)}
                      title={t('row.levelClickTitle', { level })}
                      className="rounded px-1 font-semibold transition hover:opacity-85"
                      style={selectedLevels.includes(level) ? st : { color: st.color }}
                    >
                      {count}
                      {suffix}
                    </button>
                  ) : (
                    <span key={level} className="font-semibold" style={{ color: st.color }}>
                      {count}
                      {suffix}
                    </span>
                  )
                })}
              </>
            )}
          </div>
        </>
      ) : (
        <div className="flex-1" />
      )}

      {(pinnedFields.length > 0 || hasAnyField || timeJumpSlot) && (
        <div className="flex shrink-0 items-center gap-1">
          {pinnedFields.map((field) => (
            <button
              key={field}
              type="button"
              data-testid="pinned-field-chip"
              onClick={() => onTogglePinField?.(field)}
              title={t('fieldStats.unpinField', { field })}
              className="flex h-4.5 max-w-[110px] items-center gap-1 rounded border px-1.5 font-mono text-[10px] font-medium transition hover:opacity-85"
              style={{
                borderColor: 'color-mix(in srgb, var(--vl-accent) 45%, var(--vl-border))',
                backgroundColor: 'var(--vl-accent-soft)',
                color: 'var(--vl-accent-text)'
              }}
            >
              <PushPin size={9} weight="fill" className="shrink-0" />
              <span className="truncate">{field}</span>
              <X size={9} weight="bold" className="shrink-0" />
            </button>
          ))}
          {hasAnyField && (
            <FieldStatsPopover
              entries={entries}
              pinnedFields={pinnedFields}
              onTogglePinField={onTogglePinField}
              onToggleLevel={onToggleLevel}
              onPickValue={onPickFieldValue}
            />
          )}
          {timeJumpSlot}
        </div>
      )}
    </div>
  )
})
