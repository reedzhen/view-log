import { useEffect, useState } from 'react'
import { Pause, Play, Trash } from './icons'
import type { SentinelConfig, SentinelHit } from '../../../shared/sentinel'
import { useI18n } from '../i18n'
import { getLevelChipSpec } from '../utils/constants'
import { TailSentinelPopover } from './TailSentinelPopover'

interface TailWatchPillProps {
  tailRunning: boolean
  tailPaused: boolean
  sentinelConfig: SentinelConfig
  sentinelHits: SentinelHit[]
  onSentinelConfigChange: (next: SentinelConfig) => void
  onSelectSentinelHit: (entryId: string) => void
  onClearSentinelHits: () => void
  onTogglePause: () => void
  onClearTailBuffer: () => void
}

/**
 * Compact inline control bar for Live Tail mode.
 */
export function TailWatchPill({
  tailRunning,
  tailPaused,
  sentinelConfig,
  sentinelHits,
  onSentinelConfigChange,
  onSelectSentinelHit,
  onClearSentinelHits,
  onTogglePause,
  onClearTailBuffer
}: TailWatchPillProps): React.JSX.Element {
  const { t } = useI18n()
  const [pageHidden, setPageHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false
  )

  useEffect(() => {
    const onVisibility = (): void => setPageHidden(document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  const isWatching = sentinelConfig.enabled
  const isAnimating = tailRunning && !tailPaused && !pageHidden
  const dotColor = tailPaused
    ? 'var(--vl-text-dim)'
    : isWatching
      ? 'var(--vl-warn)'
      : 'var(--vl-ctx)'
  const keyword = sentinelConfig.keyword.trim()
  const latestHit = sentinelHits[0]

  const statusText = isWatching
    ? tailPaused
      ? t('sentinel.pillPaused')
      : t('sentinel.pillWatching')
    : tailPaused
      ? t('sentinel.pillTailPaused')
      : t('sentinel.pillTailLive')

  return (
    <div
      data-testid="tail-watch-pill"
      className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--vl-border)] bg-[var(--vl-surface)] px-3 py-1 text-xs @[720px]:px-3.5"
    >
      {/* Left: Live status, active watch rule & hit jump badge */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1.5 font-medium">
          <span
            className={`inline-flex h-2 w-2 rounded-full ${isAnimating ? 'vl-live-dot' : ''}`}
            style={{ backgroundColor: dotColor }}
          />
          <span
            style={{
              color: tailPaused ? 'var(--vl-text-muted)' : 'var(--vl-text)'
            }}
          >
            {statusText}
          </span>
        </span>

        {isWatching && sentinelConfig.levels.length > 0 && (() => {
          const primaryLevel = sentinelConfig.levels.includes('ERRO')
            ? 'ERRO'
            : sentinelConfig.levels.includes('WARN')
              ? 'WARN'
              : sentinelConfig.levels[0]
          const chip = getLevelChipSpec(primaryLevel)
          return (
            <span
              className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold"
              style={{ backgroundColor: chip.bgVar, color: chip.colorVar }}
            >
              {sentinelConfig.levels.join('/')}
            </span>
          )
        })()}

        {isWatching && keyword && (
          <span
            title={keyword}
            className="max-w-[220px] truncate rounded border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--vl-text-secondary)]"
          >
            {keyword}
          </span>
        )}

        {isWatching && latestHit && (
          <button
            type="button"
            onClick={() => onSelectSentinelHit(latestHit.entryId)}
            title={t('sentinel.pillJumpHitTitle')}
            className="shrink-0 rounded-full px-2 py-0.5 font-mono text-[10.5px] font-semibold transition hover:opacity-85"
            style={{ backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }}
          >
            {t('sentinel.pillHits', { count: sentinelHits.length })}
          </button>
        )}
      </div>

      {/* Right: Alerts popover + Pause + Clear */}
      <div className="flex shrink-0 items-center gap-1.5">
        <TailSentinelPopover
          config={sentinelConfig}
          hits={sentinelHits}
          onChangeConfig={onSentinelConfigChange}
          onSelectHit={onSelectSentinelHit}
          onClearHits={onClearSentinelHits}
        />

        <button
          type="button"
          onClick={onTogglePause}
          className="flex h-6 items-center gap-1 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-[11px] font-medium text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
        >
          {tailPaused ? <Play size={11} weight="fill" /> : <Pause size={11} weight="fill" />}
          <span>{tailPaused ? t('toolbar.resume') : t('toolbar.pause')}</span>
        </button>

        <button
          type="button"
          onClick={onClearTailBuffer}
          title={t('toolbar.clearTailBufferTitle')}
          className="flex h-6 items-center gap-1 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-[11px] text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
        >
          <Trash size={11} />
          <span>{t('toolbar.clearTailBuffer')}</span>
        </button>
      </div>
    </div>
  )
}
