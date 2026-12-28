import { useEffect, useRef, useState } from 'react'
import { Clock } from './icons'
import { formatSecondsOfDay, parseTimeInputSeconds } from '../../../shared/timeline'
import { useAnimatedPresence, usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useI18n } from '../i18n'
import { AnchoredPopoverPanel } from './SlideOverDrawer'

interface TimeJumpPopoverProps {
  /** Reference latest timestamp in seconds of day for relative `-15m/-1h/-3h` shortcuts. */
  referenceSeconds: number | null
  fileTimeSpan?: { start: string; end: string } | null
  crossesMidnight?: boolean
  jumping: boolean
  canJumpToLatest: boolean
  onJumpToSeconds: (targetSeconds: number) => Promise<boolean>
  onJumpToStart: () => Promise<void>
  onJumpToLatest: () => Promise<void>
}

const RELATIVE_OFFSETS = [
  { key: '15m', deltaSec: 15 * 60 },
  { key: '1h', deltaSec: 60 * 60 },
  { key: '3h', deltaSec: 3 * 60 * 60 }
] as const

export function TimeJumpPopover({
  referenceSeconds,
  fileTimeSpan,
  crossesMidnight = false,
  jumping,
  canJumpToLatest,
  onJumpToSeconds,
  onJumpToStart,
  onJumpToLatest
}: TimeJumpPopoverProps): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [input, setInput] = useState('')
  const [invalid, setInvalid] = useState(false)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const { mounted, visible } = useAnimatedPresence(open, 160)

  usePopoverDismiss(open, [containerRef], () => setOpen(false))

  useEffect(() => {
    if (!open) return
    setInvalid(false)
    const timer = window.setTimeout(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [open])

  const submitSeconds = async (sec: number): Promise<void> => {
    setInvalid(false)
    const ok = await onJumpToSeconds(sec)
    if (ok) setOpen(false)
  }

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault()
    if (jumping) return
    const sec = parseTimeInputSeconds(input)
    if (sec === null) {
      setInvalid(true)
      return
    }
    void submitSeconds(sec)
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-testid="time-jump-trigger"
        onClick={() => setOpen((v) => !v)}
        title={t('timeJump.buttonTitle')}
        className={`flex h-4.5 items-center gap-1 rounded px-1.5 font-sans text-vl-meta font-medium transition ${
          open
            ? ''
            : 'text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
        }`}
        style={
          open
            ? {
                backgroundColor: 'var(--vl-accent-soft)',
                color: 'var(--vl-accent-text)'
              }
            : undefined
        }
      >
        <Clock size={11} />
        <span>{t('timeJump.button')}</span>
      </button>

      {mounted && (
        <AnchoredPopoverPanel
          visible={visible}
          widthClass="w-[276px]"
          testId="time-jump-popover"
          className="p-3"
        >
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <p className="text-vl-body font-semibold text-[var(--vl-text)]">{t('timeJump.title')}</p>
            {fileTimeSpan && (
              <span
                data-testid="time-jump-span"
                className="truncate font-mono text-vl-meta tabular-nums text-[var(--vl-text-dim)]"
              >
                {fileTimeSpan.start.slice(0, 5)} ~ {fileTimeSpan.end.slice(0, 5)}
              </span>
            )}
          </div>

          <form onSubmit={handleSubmit} className="flex items-center gap-1.5">
            <input
              ref={inputRef}
              data-testid="time-jump-input"
              type="text"
              value={input}
              onChange={(e) => {
                setInput(e.target.value)
                if (invalid) setInvalid(false)
              }}
              placeholder={t('timeJump.placeholder')}
              aria-invalid={invalid || undefined}
              style={invalid ? { borderColor: 'var(--vl-erro)' } : undefined}
              className="h-7 min-w-0 flex-1 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 font-mono text-vl-body text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] focus:border-[var(--vl-accent)] focus:outline-none"
            />
            <button
              type="submit"
              data-testid="time-jump-submit"
              disabled={jumping || !input.trim()}
              className="h-7 shrink-0 rounded-md px-2.5 text-vl-body font-medium transition disabled:cursor-not-allowed disabled:opacity-45"
              style={{
                backgroundColor: 'var(--vl-accent)',
                color: 'var(--vl-accent-fg)'
              }}
            >
              {jumping ? t('timeJump.jumping') : t('timeJump.go')}
            </button>
          </form>

          {invalid && (
            <p className="mt-1 text-vl-meta" style={{ color: 'var(--vl-erro)' }}>
              {t('timeJump.invalidInput')}
            </p>
          )}

          <div className="mt-2.5 flex flex-wrap items-center gap-1 border-t border-[var(--vl-border-subtle)] pt-2">
            {referenceSeconds !== null &&
              RELATIVE_OFFSETS.map(({ key, deltaSec }) => {
                const rawTarget = referenceSeconds - deltaSec
                const target =
                  rawTarget >= 0 ? rawTarget : crossesMidnight ? (rawTarget + 86400) % 86400 : 0
                return (
                  <button
                    key={key}
                    type="button"
                    data-testid={`time-jump-rel-${key}`}
                    disabled={jumping}
                    title={formatSecondsOfDay(target, true)}
                    onClick={() => {
                      setInput(formatSecondsOfDay(target, true))
                      void submitSeconds(target)
                    }}
                    className="h-5 rounded border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-1.5 font-mono text-vl-meta text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-accent-text)] disabled:opacity-45"
                  >
                    -{key}
                  </button>
                )
              })}
            <button
              type="button"
              data-testid="time-jump-start"
              disabled={jumping}
              onClick={() => {
                void onJumpToStart().then(() => setOpen(false))
              }}
              className="h-5 rounded border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-1.5 text-vl-meta text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-accent-text)] disabled:opacity-45"
            >
              {t('timeJump.fileStart')}
            </button>
            {canJumpToLatest && (
              <button
                type="button"
                data-testid="time-jump-latest"
                disabled={jumping}
                onClick={() => {
                  void onJumpToLatest().then(() => setOpen(false))
                }}
                className="h-5 rounded border border-[var(--vl-border-subtle)] bg-[var(--vl-bg)] px-1.5 text-vl-meta text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-accent-text)] disabled:opacity-45"
              >
                {t('app.backToLatest')}
              </button>
            )}
          </div>
        </AnchoredPopoverPanel>
      )}
    </div>
  )
}
