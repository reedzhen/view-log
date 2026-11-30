import { useEffect, useRef } from 'react'
import { Rows } from '@phosphor-icons/react'
import type { ContextResponse } from '../../../shared/types'
import { useI18n } from '../i18n'
import { LogEntryRow } from './LogEntryRow'
import { SlideOverDrawer } from './SlideOverDrawer'

interface ContextDrawerProps {
  open: boolean
  loading: boolean
  data: ContextResponse | null
  error: string | null
  highlightRegex?: RegExp | null
  syntaxHighlight: boolean
  canOpenInIde?: boolean
  preferredIdeLabel?: string
  onOpenCodeLocation?: (codeLocation: string) => void
  onClose: () => void
  onCrossFileTrace: (traceId: string, sourceFile: string) => void
}

export function ContextDrawer({
  open,
  loading,
  data,
  error,
  highlightRegex = null,
  syntaxHighlight,
  canOpenInIde = false,
  preferredIdeLabel = 'IDE',
  onOpenCodeLocation,
  onClose,
  onCrossFileTrace
}: ContextDrawerProps): React.JSX.Element | null {
  const { t } = useI18n()
  const listRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open || loading || !data) return
    const raf = requestAnimationFrame(() => {
      const target = listRef.current?.querySelector<HTMLElement>('[data-focused-row="true"]')
      target?.scrollIntoView({ behavior: 'instant', block: 'center' })
    })
    return () => cancelAnimationFrame(raf)
  }, [open, loading, data])

  return (
    <SlideOverDrawer
      open={open}
      onClose={onClose}
      headerLeft={
        <>
          <div className="flex items-center gap-2">
            <Rows
              size={15}
              className="shrink-0"
              style={{ color: 'var(--vl-accent-text)' }}
            />
            <h3 className="text-sm font-semibold text-[var(--vl-text)]">{t('context.title')}</h3>
            {data && (
              <span className="rounded bg-[var(--vl-surface-2)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--vl-text-secondary)]">
                {t('context.lineBadge', {
                  start: data.startLine,
                  end: data.endLine,
                  focus: data.focusLine
                })}
              </span>
            )}
          </div>
          {data && (
            <p className="mt-1 truncate font-mono text-xs text-[var(--vl-text-muted)]">
              {data.file}
            </p>
          )}
        </>
      }
    >
      {loading ? (
        <div className="space-y-2 p-4">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-12 animate-pulse rounded-md bg-[var(--vl-surface-2)]" />
          ))}
        </div>
      ) : error ? (
        <div className="p-4 text-xs" style={{ color: 'var(--vl-erro)' }}>
          {error}
        </div>
      ) : !data || data.entries.length === 0 ? (
        <div className="p-10 text-center text-xs text-[var(--vl-text-muted)]">
          {t('context.empty')}
        </div>
      ) : (
        <div ref={listRef}>
          {data.entries.map((entry) => {
            const isFocused = data.focusLine >= entry.startLine && data.focusLine <= entry.endLine
            return (
              <LogEntryRow
                key={entry.id}
                entry={entry}
                highlightRegex={highlightRegex}
                globalExpandStacks={isFocused || null}
                syntaxHighlight={syntaxHighlight}
                isFocused={isFocused}
                canOpenInIde={canOpenInIde}
                preferredIdeLabel={preferredIdeLabel}
                onOpenCodeLocation={onOpenCodeLocation}
                onCrossFileTrace={onCrossFileTrace}
              />
            )
          })}
        </div>
      )}
    </SlideOverDrawer>
  )
}
