import { useEffect, useState } from 'react'
import { Pause, Play, Stop, Trash } from '@phosphor-icons/react'
import type { SentinelConfig, SentinelHit } from '../../../shared/sentinel'
import { useI18n } from '../i18n'
import { TailSentinelPopover } from './TailSentinelPopover'

interface TailWatchPillProps {
  fileKey: string
  tailRunning: boolean
  tailPaused: boolean
  sentinelConfig: SentinelConfig
  sentinelHits: SentinelHit[]
  onSentinelConfigChange: (next: SentinelConfig) => void
  onTestSentinel: () => void
  onSelectSentinelHit: (entryId: string) => void
  onClearSentinelHits: () => void
  onTogglePause: () => void
  onClearTailBuffer: () => void
  onStopTail: () => void
}

function formatElapsed(totalSec: number): string {
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

/**
 * Single-point inline control bar for Live Tail mode (replaces duplicate toolbar + bottom pill controls).
 */
export function TailWatchPill({
  fileKey,
  tailRunning,
  tailPaused,
  sentinelConfig,
  sentinelHits,
  onSentinelConfigChange,
  onTestSentinel,
  onSelectSentinelHit,
  onClearSentinelHits,
  onTogglePause,
  onClearTailBuffer,
  onStopTail
}: TailWatchPillProps): React.JSX.Element {
  const { t } = useI18n()
  const [elapsedSec, setElapsedSec] = useState(0)
  const [pageHidden, setPageHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false
  )

  useEffect(() => {
    setElapsedSec(0)
  }, [fileKey])

  useEffect(() => {
    const onVisibility = (): void => setPageHidden(document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  useEffect(() => {
    if (!tailRunning || tailPaused) return
    const timer = window.setInterval(() => {
      setElapsedSec((prev) => prev + 1)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [tailRunning, tailPaused])

  const isWatching = sentinelConfig.enabled
  const isAnimating = tailRunning && !tailPaused && !pageHidden
  const accentVar = isWatching ? 'var(--vl-warn)' : 'var(--vl-ctx)'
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
      className="flex min-h-9 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-3 py-1 text-xs transition-colors @[720px]:px-3.5"
      style={{
        backgroundColor: tailPaused
          ? 'var(--vl-surface)'
          : `color-mix(in srgb, ${accentVar} 7%, var(--vl-surface))`,
        borderColor: tailPaused
          ? 'var(--vl-border)'
          : `color-mix(in srgb, ${accentVar} 28%, var(--vl-border))`
      }}
    >
      {/* Left: Live status, active watch filter, hits jump & elapsed timer */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="inline-flex shrink-0 items-center gap-1.5 font-medium">
          <span
            className={`inline-flex h-2 w-2 rounded-full ${isAnimating ? 'vl-live-dot' : ''}`}
            style={{ backgroundColor: tailPaused ? 'var(--vl-text-dim)' : accentVar }}
          />
          <span style={{ color: tailPaused ? 'var(--vl-text-muted)' : accentVar }}>
            {statusText}
          </span>
        </span>

        {isWatching && sentinelConfig.levels.length > 0 && (
          <span
            className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold"
            style={
              sentinelConfig.levels.includes('ERRO')
                ? { backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }
                : { backgroundColor: 'var(--vl-warn-bg)', color: 'var(--vl-warn)' }
            }
          >
            {sentinelConfig.levels.join('/')}
          </span>
        )}

        {isWatching && keyword && (
          <span
            title={keyword}
            className="max-w-[200px] truncate rounded bg-[var(--vl-bg)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--vl-text)]"
          >
            {keyword}
          </span>
        )}

        {isWatching &&
          (latestHit ? (
            <button
              type="button"
              onClick={() => onSelectSentinelHit(latestHit.entryId)}
              title={t('sentinel.pillJumpHitTitle')}
              className="shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10.5px] font-semibold transition hover:opacity-85"
              style={{ backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }}
            >
              {t('sentinel.pillHits', { count: sentinelHits.length })}
            </button>
          ) : (
            <span className="hidden shrink-0 text-[11px] text-[var(--vl-text-muted)] @[620px]:inline">
              · {t('sentinel.pillWaiting')}
            </span>
          ))}

        <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--vl-text-dim)]">
          {formatElapsed(elapsedSec)}
        </span>
      </div>

      {/* Right: Single-point controls (Alerts popover + Pause + Clear + Stop) */}
      <div className="flex shrink-0 items-center gap-1.5">
        <TailSentinelPopover
          config={sentinelConfig}
          hits={sentinelHits}
          onChangeConfig={onSentinelConfigChange}
          onTestNotify={onTestSentinel}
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

        <button
          type="button"
          onClick={onStopTail}
          className="flex h-6 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition hover:opacity-85"
          style={{ backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }}
        >
          <Stop size={11} weight="fill" />
          <span>{t('sentinel.pillStop')}</span>
        </button>
      </div>
    </div>
  )
}
