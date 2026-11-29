import { useEffect, useRef, useState } from 'react'
import {
  BellRinging,
  BellSimple,
  SpeakerHigh,
  SpeakerSlash,
  Trash,
  Waveform
} from '@phosphor-icons/react'
import { isValidRegex } from '../../../shared/logEntry'
import type { SentinelConfig, SentinelHit } from '../../../shared/sentinel'
import type { LogLevel } from '../../../shared/types'
import { useAnimatedPresence } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'
import { SENTINEL_WATCH_LEVELS } from '../utils/constants'
import { SwitchToggle } from './SlideOverDrawer'

interface TailSentinelPopoverProps {
  config: SentinelConfig
  hits: SentinelHit[]
  onChangeConfig: (next: SentinelConfig) => void
  onTestNotify: () => void
  onSelectHit: (entryId: string) => void
  onClearHits: () => void
}

export function TailSentinelPopover({
  config,
  hits,
  onChangeConfig,
  onTestNotify,
  onSelectHit,
  onClearHits
}: TailSentinelPopoverProps): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const { mounted, visible } = useAnimatedPresence(open, 160)

  const invalidRegex = config.isRegex && !isValidRegex(config.keyword)

  useEffect(() => {
    if (!open) return
    const onDocClick = (e: MouseEvent): void => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        setOpen(false)
      }
    }
    window.addEventListener('mousedown', onDocClick)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onDocClick)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])

  const toggleLevel = (lvl: LogLevel): void => {
    const next = config.levels.includes(lvl)
      ? config.levels.filter((l) => l !== lvl)
      : [...config.levels, lvl]
    onChangeConfig({ ...config, levels: next })
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="sentinel-popover-trigger"
        onClick={() => setOpen((v) => !v)}
        title={
          config.enabled && config.keyword.trim()
            ? `${t('sentinel.button')} · ${config.levels.join('/')} · ${config.keyword.trim()}`
            : t('sentinel.buttonTitle')
        }
        className="flex h-7 items-center gap-1.5 rounded-md border px-2 text-xs font-medium transition"
        style={
          config.enabled
            ? {
                borderColor: 'var(--vl-warn)',
                backgroundColor: 'var(--vl-warn-bg)',
                color: 'var(--vl-warn)'
              }
            : config.sonar
              ? {
                  borderColor: 'var(--vl-ctx)',
                  backgroundColor: 'var(--vl-ctx-bg)',
                  color: 'var(--vl-ctx)'
                }
              : {
                  borderColor: 'var(--vl-border)',
                  backgroundColor: 'var(--vl-bg)',
                  color: 'var(--vl-text-secondary)'
                }
        }
      >
        {config.enabled ? <BellRinging size={13} weight="fill" /> : <BellSimple size={13} />}
        <span>{t('sentinel.button')}</span>
        {config.enabled && config.keyword.trim() && (
          <span className="max-w-[132px] truncate font-mono text-[11px] opacity-90">
            · {config.keyword.trim()}
          </span>
        )}
        {config.sonar && <Waveform size={12} weight="bold" />}
        {hits.length > 0 && (
          <span
            className="rounded-full px-1.5 font-mono text-[10px] font-bold"
            style={{ backgroundColor: 'var(--vl-erro)', color: '#ffffff' }}
          >
            {hits.length > 99 ? '99+' : hits.length}
          </span>
        )}
      </button>

      {mounted && (
        <div
          className={`vl-ease-spring absolute top-full right-0 z-50 mt-1.5 w-[310px] origin-top-right rounded-xl border border-[var(--vl-border)] bg-[var(--vl-surface)] p-3 shadow-2xl transition-all duration-160 ${
            visible ? 'translate-y-0 scale-100 opacity-100' : '-translate-y-1 scale-95 opacity-0'
          }`}
        >
          {/* Header toggle */}
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold text-[var(--vl-text)]">{t('sentinel.title')}</p>
              <p className="text-[10.5px] text-[var(--vl-text-dim)]">{t('sentinel.subtitle')}</p>
            </div>
            <SwitchToggle
              checked={config.enabled}
              testId="sentinel-enabled-toggle"
              onChange={() => onChangeConfig({ ...config, enabled: !config.enabled })}
            />
          </div>

          {/* Level selector */}
          <div className="mt-3 space-y-1.5">
            <span className="block text-[10.5px] font-medium text-[var(--vl-text-muted)]">
              {t('sentinel.levelsLabel')}
            </span>
            <div className="flex items-center gap-1.5">
              {SENTINEL_WATCH_LEVELS.map(({ level, label, colorVar, bgVar }) => {
                const active = config.levels.includes(level)
                return (
                  <button
                    key={level}
                    type="button"
                    onClick={() => toggleLevel(level)}
                    className="h-6 rounded border px-2 font-mono text-[10.5px] font-semibold transition"
                    style={
                      active
                        ? { borderColor: colorVar, backgroundColor: bgVar, color: colorVar }
                        : {
                            borderColor: 'var(--vl-border)',
                            backgroundColor: 'var(--vl-bg)',
                            color: 'var(--vl-text-muted)'
                          }
                    }
                  >
                    {label}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Keyword input */}
          <div className="mt-2.5 space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[10.5px] font-medium text-[var(--vl-text-muted)]">
                {t('sentinel.keywordLabel')}
              </span>
              <button
                type="button"
                onClick={() => onChangeConfig({ ...config, isRegex: !config.isRegex })}
                className="rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold transition"
                style={
                  config.isRegex
                    ? { backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }
                    : { color: 'var(--vl-text-muted)' }
                }
              >
                {t('sentinel.regexToggle')}
              </button>
            </div>
            <input
              type="text"
              data-testid="sentinel-keyword-input"
              value={config.keyword}
              onChange={(e) => onChangeConfig({ ...config, keyword: e.target.value })}
              aria-invalid={invalidRegex || undefined}
              title={invalidRegex ? t('toolbar.invalidRegex') : undefined}
              placeholder={t('sentinel.keywordPlaceholder')}
              style={invalidRegex ? { borderColor: 'var(--vl-erro)' } : undefined}
              className="h-7 w-full rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 font-mono text-[11px] text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] focus:border-[var(--vl-accent)] focus:outline-none"
            />
            {invalidRegex && (
              <p className="text-[10px]" style={{ color: 'var(--vl-erro)' }}>
                {t('toolbar.invalidRegex')}
              </p>
            )}
          </div>

          {/* Sound + Cooldown + Test */}
          <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--vl-border-subtle)] pt-2.5">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onChangeConfig({ ...config, sound: !config.sound })}
                className="flex h-6 items-center gap-1 rounded border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-[10.5px] text-[var(--vl-text-secondary)] hover:bg-[var(--vl-hover)]"
              >
                {config.sound ? <SpeakerHigh size={12} /> : <SpeakerSlash size={12} />}
                <span>{config.sound ? t('sentinel.soundOn') : t('sentinel.soundOff')}</span>
              </button>

              <select
                value={config.cooldownSec}
                onChange={(e) =>
                  onChangeConfig({ ...config, cooldownSec: Number(e.target.value) || 5 })
                }
                title={t('sentinel.cooldownTitle')}
                className="h-6 rounded border border-[var(--vl-border)] bg-[var(--vl-bg)] px-1.5 text-[10.5px] text-[var(--vl-text-secondary)] focus:outline-none"
              >
                <option value={3}>{t('sentinel.cooldownOpt', { sec: 3 })}</option>
                <option value={5}>{t('sentinel.cooldownOpt', { sec: 5 })}</option>
                <option value={15}>{t('sentinel.cooldownOpt', { sec: 15 })}</option>
                <option value={30}>{t('sentinel.cooldownOpt', { sec: 30 })}</option>
              </select>
            </div>

            <button
              type="button"
              onClick={onTestNotify}
              className="h-6 rounded px-2 text-[10.5px] font-medium transition hover:opacity-90"
              style={{ backgroundColor: 'var(--vl-accent-soft)', color: 'var(--vl-accent-text)' }}
            >
              {t('sentinel.testButton')}
            </button>
          </div>

          {/* Live Tail Audio Sonar */}
          <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-[var(--vl-border-subtle)] pt-2.5">
            <div className="flex min-w-0 items-start gap-1.5">
              <Waveform
                size={14}
                className="mt-0.5 shrink-0"
                style={{ color: config.sonar ? 'var(--vl-ctx)' : 'var(--vl-text-muted)' }}
              />
              <div className="min-w-0">
                <p className="text-[11px] font-medium text-[var(--vl-text)]">
                  {t('sentinel.sonarTitle')}
                </p>
                <p className="text-[10px] leading-snug text-[var(--vl-text-dim)]">
                  {t('sentinel.sonarDesc')}
                </p>
              </div>
            </div>
            <SwitchToggle
              checked={config.sonar}
              activeColor="var(--vl-ctx)"
              testId="sentinel-sonar-toggle"
              onChange={() => onChangeConfig({ ...config, sonar: !config.sonar })}
            />
          </div>

          {/* Recent hits */}
          {hits.length > 0 && (
            <div className="mt-2.5 border-t border-[var(--vl-border-subtle)] pt-2">
              <div className="mb-1 flex items-center justify-between">
                <span className="text-[10.5px] font-medium text-[var(--vl-text-muted)]">
                  {t('sentinel.recentHits', { count: hits.length })}
                </span>
                <button
                  type="button"
                  onClick={onClearHits}
                  className="flex items-center gap-0.5 text-[10px] text-[var(--vl-text-dim)] hover:text-[var(--vl-text)]"
                >
                  <Trash size={10} />
                  <span>{t('sentinel.clearHits')}</span>
                </button>
              </div>
              <div className="max-h-[150px] space-y-1 overflow-y-auto">
                {hits.slice(0, 12).map((hit) => (
                  <button
                    key={hit.id}
                    type="button"
                    onClick={() => {
                      onSelectHit(hit.entryId)
                      setOpen(false)
                    }}
                    className="flex w-full items-start gap-1.5 rounded bg-[var(--vl-bg)] px-2 py-1 text-left transition hover:bg-[var(--vl-hover)]"
                  >
                    <span
                      className="mt-0.5 shrink-0 font-mono text-[9.5px] font-bold"
                      style={{
                        color: hit.level === 'ERRO' ? 'var(--vl-erro)' : 'var(--vl-warn)'
                      }}
                    >
                      {hit.level}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-mono text-[10.5px] text-[var(--vl-text)]">
                        {hit.summary}
                      </p>
                      <p className="font-mono text-[9.5px] text-[var(--vl-text-dim)]">{hit.time}</p>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  )
}
