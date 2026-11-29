import { memo, useMemo, useState } from 'react'
import { Pulse, X } from '@phosphor-icons/react'
import { buildTimelineStats, type TimelineBucket } from '../../../shared/timeline'
import type { LogEntry } from '../../../shared/types'
import { useI18n } from '../i18n'

export interface ActiveTimeBucket {
  key: string
  label: string
  startSec: number
  endSec: number
}

interface TimelineSparklineProps {
  entries: LogEntry[]
  activeBucket: ActiveTimeBucket | null
  onSelectBucket: (bucket: ActiveTimeBucket | null) => void
}

export const TimelineSparkline = memo(function TimelineSparkline({
  entries,
  activeBucket,
  onSelectBucket
}: TimelineSparklineProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [hovered, setHovered] = useState<TimelineBucket | null>(null)
  const stats = useMemo(() => buildTimelineStats(entries), [entries])

  if (!stats) return null

  return (
    <div
      data-testid="timeline-sparkline"
      className="flex h-7 shrink-0 items-center gap-2.5 border-b border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-3 select-none @[720px]:gap-3 @[720px]:px-4"
    >
      {/* Left summary / hover readout */}
      <div className="flex w-[146px] shrink-0 items-center gap-1.5 overflow-hidden text-[11px] @[720px]:w-[168px]">
        <Pulse
          size={12}
          weight="regular"
          className="shrink-0"
          style={{ color: stats.totalErro > 0 ? 'var(--vl-erro)' : 'var(--vl-accent-text)' }}
        />
        {hovered ? (
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums">
            <span className="truncate font-medium text-[var(--vl-text)]">{hovered.label}</span>
            <span className="shrink-0 text-[var(--vl-text-muted)]">
              {t('sparkline.countUnit', { count: hovered.total })}
            </span>
            {hovered.erro > 0 && (
              <span className="shrink-0 font-semibold" style={{ color: 'var(--vl-erro)' }}>
                E:{hovered.erro}
              </span>
            )}
            {hovered.warn > 0 && (
              <span className="shrink-0 font-semibold" style={{ color: 'var(--vl-warn)' }}>
                W:{hovered.warn}
              </span>
            )}
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums text-[var(--vl-text-muted)]">
            <span className="truncate">{stats.spanLabel}</span>
            {stats.totalErro > 0 && (
              <span
                className="shrink-0 rounded px-1 py-0.2 text-[10px] font-semibold"
                style={{ backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }}
              >
                {stats.totalErro} E
              </span>
            )}
            {stats.totalWarn > 0 && (
              <span
                className="shrink-0 rounded px-1 py-0.2 text-[10px] font-semibold"
                style={{ backgroundColor: 'var(--vl-warn-bg)', color: 'var(--vl-warn)' }}
              >
                {stats.totalWarn} W
              </span>
            )}
          </div>
        )}
      </div>

      {/* Sparkline bars */}
      <div
        className="flex h-4 min-w-0 flex-1 items-end gap-[2px]"
        onMouseLeave={() => setHovered(null)}
      >
        {stats.buckets.map((bucket) => {
          const isSelected = activeBucket?.key === bucket.key
          const hasData = bucket.total > 0
          const heightPct = hasData ? Math.max(20, Math.round((bucket.total / stats.maxTotal) * 100)) : 10
          const erroRatio = hasData ? bucket.erro / bucket.total : 0
          const warnRatio = hasData ? bucket.warn / bucket.total : 0

          return (
            <button
              key={bucket.key}
              type="button"
              disabled={!hasData}
              onMouseEnter={() => setHovered(bucket)}
              onClick={() => {
                if (!hasData) return
                if (isSelected) {
                  onSelectBucket(null)
                } else {
                  onSelectBucket({
                    key: bucket.key,
                    label: bucket.label,
                    startSec: bucket.startSec,
                    endSec: bucket.endSec
                  })
                }
              }}
              title={
                hasData
                  ? t('sparkline.bucketTooltip', {
                      label: bucket.label,
                      total: bucket.total,
                      erro: bucket.erro,
                      warn: bucket.warn
                    })
                  : t('sparkline.emptyTooltip', { label: bucket.label })
              }
              className={`group relative flex h-full min-w-[3px] flex-1 items-end rounded-[2px] transition-opacity ${
                !hasData
                  ? 'cursor-default opacity-35'
                  : isSelected
                    ? 'cursor-pointer opacity-100'
                    : activeBucket
                      ? 'cursor-pointer opacity-35 hover:opacity-85'
                      : 'cursor-pointer opacity-78 hover:opacity-100'
              }`}
            >
              <div
                className="flex w-full flex-col justify-end overflow-hidden rounded-[2px] transition-all duration-150"
                style={{
                  height: `${heightPct}%`,
                  outline: isSelected ? '1.5px solid var(--vl-accent)' : undefined,
                  outlineOffset: isSelected ? '1px' : undefined,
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
      </div>

      {/* Active time slice chip */}
      {activeBucket && (
        <button
          type="button"
          onClick={() => onSelectBucket(null)}
          title={t('sparkline.clearFilter')}
          className="flex h-5 shrink-0 items-center gap-1 rounded px-1.5 font-mono text-[10.5px] font-medium transition hover:opacity-85"
          style={{
            backgroundColor: 'var(--vl-accent-soft)',
            color: 'var(--vl-accent-text)'
          }}
        >
          <span>{activeBucket.label}</span>
          <X size={10} weight="bold" />
        </button>
      )}
    </div>
  )
})
