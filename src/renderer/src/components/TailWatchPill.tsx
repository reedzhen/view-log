import { useEffect, useState } from 'react'
import { Pause, Play, Stop } from '@phosphor-icons/react'
import type { SentinelConfig, SentinelHit } from '../../../shared/sentinel'
import { useI18n } from '../i18n'

interface TailWatchPillProps {
  fileKey: string
  tailRunning: boolean
  tailPaused: boolean
  sentinelConfig: SentinelConfig
  sentinelHits: SentinelHit[]
  onTogglePause: () => void
  onStopTail: () => void
  onJumpLatestHit: (entryId: string) => void
}

function formatElapsed(totalSec: number): string {
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function TailWatchPill({
  fileKey,
  tailRunning,
  tailPaused,
  sentinelConfig,
  sentinelHits,
  onTogglePause,
  onStopTail,
  onJumpLatestHit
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
      className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4"
    >
      <div
        className="pointer-events-auto relative flex max-w-full items-center gap-2.5 overflow-hidden rounded-full border px-3.5 py-1.5 text-xs shadow-2xl backdrop-blur-md transition-colors"
        style={{
          backgroundColor: 'color-mix(in srgb, var(--vl-surface) 92%, transparent)',
          borderColor: tailPaused
            ? 'var(--vl-border)'
            : `color-mix(in srgb, ${accentVar} 48%, var(--vl-border))`
        }}
      >
        {isAnimating && (
          <div
            aria-hidden="true"
            className="vl-watch-scan pointer-events-none absolute top-0 left-0 h-[1.5px] w-1/2"
            style={{
              background: `linear-gradient(90deg, transparent, ${accentVar}, transparent)`
            }}
          />
        )}

        {/* Radar pulse indicator */}
        <span className="relative flex h-2.5 w-2.5 shrink-0 items-center justify-center">
          {isAnimating && (
            <span
              className="vl-watch-radar absolute inline-flex h-full w-full rounded-full"
              style={{ backgroundColor: accentVar }}
            />
          )}
          <span
            className="relative inline-flex h-2 w-2 rounded-full"
            style={{
              backgroundColor: tailPaused ? 'var(--vl-text-dim)' : accentVar
            }}
          />
        </span>

        <span
          className="shrink-0 font-medium"
          style={{ color: tailPaused ? 'var(--vl-text-muted)' : accentVar }}
        >
          {statusText}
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
            className="max-w-[180px] truncate font-mono text-[11.5px] text-[var(--vl-text)]"
          >
            {keyword}
          </span>
        )}

        {isWatching &&
          (latestHit ? (
            <button
              type="button"
              onClick={() => onJumpLatestHit(latestHit.entryId)}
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

        <span aria-hidden="true" className="h-3 w-px shrink-0 bg-[var(--vl-border)]" />

        <button
          type="button"
          onClick={onTogglePause}
          className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-[var(--vl-text-secondary)] transition hover:text-[var(--vl-text)]"
        >
          {tailPaused ? <Play size={11} weight="fill" /> : <Pause size={11} weight="fill" />}
          <span>{tailPaused ? t('toolbar.resume') : t('toolbar.pause')}</span>
        </button>

        <button
          type="button"
          onClick={onStopTail}
          className="flex shrink-0 items-center gap-1 text-[11px] font-medium text-[var(--vl-text-muted)] transition hover:text-[var(--vl-erro)]"
        >
          <Stop size={11} weight="fill" />
          <span>{t('sentinel.pillStop')}</span>
        </button>
      </div>
    </div>
  )
}
