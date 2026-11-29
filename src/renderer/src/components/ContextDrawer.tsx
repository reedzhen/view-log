import { useEffect, useMemo, useRef } from 'react'
import { ListMagnifyingGlass } from '@phosphor-icons/react'
import { compileHighlightRegex } from '../../../shared/logEntry'
import type { ContextResponse } from '../../../shared/types'
import { useI18n } from '../i18n'
import { LogEntryRow } from './LogEntryRow'
import { SlideOverDrawer } from './SlideOverDrawer'

interface ContextDrawerProps {
  open: boolean
  loading: boolean
  data: ContextResponse | null
  error: string | null
  highlightQuery: string
  isRegex?: boolean
  caseSensitive?: boolean
  canOpenInIde?: boolean
  preferredIdeLabel?: string
  onOpenCodeLocation?: (codeLocation: string) => void
  onClose: () => void
  onAfterClose?: () => void
  onCrossFileTrace: (traceId: string) => void
}

export function ContextDrawer({
  open,
  loading,
  data,
  error,
  highlightQuery,
  isRegex = false,
  caseSensitive = false,
  canOpenInIde = false,
  preferredIdeLabel = 'IDE',
  onOpenCodeLocation,
  onClose,
  onAfterClose,
  onCrossFileTrace
}: ContextDrawerProps): React.JSX.Element | null {
  const { t } = useI18n()
  const listRef = useRef<HTMLDivElement | null>(null)
  const highlightRegex = useMemo(
    () => compileHighlightRegex(highlightQuery, { isRegex, caseSensitive }),
    [highlightQuery, isRegex, caseSensitive]
  )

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
      onAfterClose={onAfterClose}
      headerLeft={
        <>
          <div className="flex items-center gap-2">
            <ListMagnifyingGlass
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
                highlightQuery={highlightQuery}
                highlightRegex={highlightRegex}
                isRegex={isRegex}
                caseSensitive={caseSensitive}
                globalExpandStacks={isFocused}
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
