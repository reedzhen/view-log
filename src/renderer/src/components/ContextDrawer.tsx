import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, MagnifyingGlass, Rows, X } from '@phosphor-icons/react'
import { compileHighlightRegex, getEntryRawText } from '../../../shared/logEntry'
import {
  MAX_CONTEXT_SIDE_LINES,
  type ContextResponse,
  type LogEntry
} from '../../../shared/types'
import { useAsyncDrawer } from '../hooks/useAsyncDrawer'
import { useI18n } from '../i18n'
import { LogEntryRow } from './LogEntryRow'
import { SlideOverDrawer } from './SlideOverDrawer'

type ContextSide = 'before' | 'after'
const CONTEXT_INITIAL_LINES = 30
const CONTEXT_PAGE_LINES = 100

export interface ContextTarget {
  file: string
  line: number
  highlightOverride?: RegExp | null
}

interface ContextDrawerProps {
  open: boolean
  target: ContextTarget | null
  highlightRegex?: RegExp | null
  onClose: () => void
}

type ContextRow = { entry: LogEntry } | { foldKey: string; count: number }

const containsLine = (entry: LogEntry, line: number): boolean =>
  line >= entry.startLine && line <= entry.endLine

export function ContextDrawer({
  open,
  target,
  highlightRegex = null,
  onClose
}: ContextDrawerProps): React.JSX.Element | null {
  const { t } = useI18n()
  const drawer = useAsyncDrawer<{ response: ContextResponse; before: number; after: number }>()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const centeredKeyRef = useRef('')
  // Scroll position captured before loading earlier lines, so the rows in view stay put
  const scrollAnchorRef = useRef<{ height: number; top: number } | null>(null)
  const [filter, setFilter] = useState('')
  const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<string>>(() => new Set())

  const state = drawer.data
  const data = state?.response ?? null
  const loading = drawer.loading
  const error = drawer.error
  const effectiveHighlight =
    target?.highlightOverride !== undefined ? target.highlightOverride : highlightRegex

  const needle = filter.trim().toLowerCase()
  const focusKey = data ? `${data.file}:${data.focusLine}` : ''

  const clearFilter = (): void => {
    setFilter('')
    setExpandedFolds(new Set())
  }

  useEffect(() => {
    if (!open || !target) return
    centeredKeyRef.current = ''
    scrollAnchorRef.current = null
    clearFilter()
    void drawer.run(async () => ({
      response: await window.viewLog.readContext({
        file: target.file,
        line: target.line,
        before: CONTEXT_INITIAL_LINES,
        after: CONTEXT_INITIAL_LINES
      }),
      before: CONTEXT_INITIAL_LINES,
      after: CONTEXT_INITIAL_LINES
    }))
  }, [open, target, drawer.run])

  useEffect(() => {
    if (!open) {
      drawer.close()
      centeredKeyRef.current = ''
      scrollAnchorRef.current = null
      clearFilter()
    }
  }, [open, drawer.close])

  const loadMoreLines: Record<ContextSide, number> = state
    ? {
        before:
          state.response.startLine > 1
            ? Math.min(
                CONTEXT_PAGE_LINES,
                MAX_CONTEXT_SIDE_LINES - state.before,
                state.response.startLine - 1
              )
            : 0,
        after:
          state.response.endLine >= state.response.focusLine + state.after
            ? Math.min(CONTEXT_PAGE_LINES, MAX_CONTEXT_SIDE_LINES - state.after)
            : 0
      }
    : { before: 0, after: 0 }

  const handleLoadMore = useCallback(
    (side: ContextSide) => {
      if (!state) return
      const scroller = rootRef.current?.parentElement
      scrollAnchorRef.current =
        side === 'before' && scroller ? { height: scroller.scrollHeight, top: scroller.scrollTop } : null
      const before =
        side === 'before'
          ? Math.min(MAX_CONTEXT_SIDE_LINES, state.before + CONTEXT_PAGE_LINES)
          : state.before
      const after =
        side === 'after'
          ? Math.min(MAX_CONTEXT_SIDE_LINES, state.after + CONTEXT_PAGE_LINES)
          : state.after
      void drawer.run(
        async () => ({
          response: await window.viewLog.readContext({
            file: state.response.file,
            line: state.response.focusLine,
            before,
            after
          }),
          before,
          after
        }),
        { preserveData: true }
      )
    },
    [state, drawer.run]
  )

  const { rows, hits } = useMemo(() => {
    if (!data) return { rows: [], hits: 0 }
    const entries = data.entries
    if (!needle) return { rows: entries.map((entry): ContextRow => ({ entry })), hits: 0 }
    const out: ContextRow[] = []
    let folded: LogEntry[] = []
    let hitCount = 0
    const flush = (): void => {
      if (folded.length === 0) return
      const key = folded[0].id
      if (expandedFolds.has(key)) out.push(...folded.map((entry) => ({ entry })))
      else out.push({ foldKey: key, count: folded.length })
      folded = []
    }
    for (const entry of entries) {
      const matched = getEntryRawText(entry).toLowerCase().includes(needle)
      if (matched) hitCount++
      // The focused entry always stays visible so the position is never lost
      if (matched || containsLine(entry, data.focusLine)) {
        flush()
        out.push({ entry })
      } else {
        folded.push(entry)
      }
    }
    flush()
    return { rows: out, hits: hitCount }
  }, [data, needle, expandedFolds])

  const rowHighlight = useMemo(
    () => (needle ? compileHighlightRegex(filter) : effectiveHighlight),
    [needle, filter, effectiveHighlight]
  )

  useLayoutEffect(() => {
    if (error) {
      scrollAnchorRef.current = null
      return
    }
    const anchor = scrollAnchorRef.current
    const scroller = rootRef.current?.parentElement
    if (!anchor || !scroller || !data) return
    scrollAnchorRef.current = null
    scroller.scrollTop = anchor.top + (scroller.scrollHeight - anchor.height)
  }, [data, error])

  useEffect(() => {
    if (!open || !focusKey) return
    if (centeredKeyRef.current === focusKey) return
    centeredKeyRef.current = focusKey
    const raf = requestAnimationFrame(() => {
      const target = rootRef.current?.querySelector<HTMLElement>('[data-focused-row="true"]')
      target?.scrollIntoView({ behavior: 'instant', block: 'center' })
    })
    return () => cancelAnimationFrame(raf)
  }, [open, focusKey])

  const renderLoadMore = (side: ContextSide): React.JSX.Element | null =>
    loadMoreLines[side] > 0 ? (
      <button
        type="button"
        disabled={loading}
        onClick={() => handleLoadMore(side)}
        className="mx-3 my-2 flex w-[calc(100%-1.5rem)] items-center justify-center gap-1 rounded-md border border-dashed border-[var(--vl-border)] py-1 text-[11px] text-[var(--vl-text-muted)] transition enabled:hover:border-[var(--vl-accent)] enabled:hover:text-[var(--vl-accent-text)] disabled:opacity-50"
      >
        {side === 'before' ? <ArrowUp size={11} /> : <ArrowDown size={11} />}
        {t(side === 'before' ? 'context.loadBefore' : 'context.loadAfter', {
          count: loadMoreLines[side]
        })}
      </button>
    ) : null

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
      {loading && !data ? (
        <div className="space-y-2 p-4">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-12 animate-pulse rounded-md bg-[var(--vl-surface-2)]" />
          ))}
        </div>
      ) : error && !data ? (
        <div className="p-4 text-xs" style={{ color: 'var(--vl-erro)' }}>
          {error}
        </div>
      ) : !data || data.entries.length === 0 ? (
        <div className="p-10 text-center text-xs text-[var(--vl-text-muted)]">
          {t('context.empty')}
        </div>
      ) : (
        <div ref={rootRef}>
          <div className="sticky top-0 z-10 border-b border-[var(--vl-border-subtle)] bg-[var(--vl-surface)] px-3 py-2">
            <div className="flex h-7 items-center gap-1.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] pr-1 pl-2.5 focus-within:border-[var(--vl-accent)]">
              <MagnifyingGlass size={13} className="shrink-0 text-[var(--vl-text-dim)]" />
              <input
                type="text"
                data-testid="context-filter-input"
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value)
                  setExpandedFolds(new Set())
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && filter) {
                    e.preventDefault()
                    clearFilter()
                  }
                }}
                placeholder={t('context.filterPlaceholder')}
                className="h-full min-w-0 flex-1 bg-transparent font-mono text-xs text-[var(--vl-text)] placeholder:font-sans placeholder:text-[var(--vl-text-dim)] focus:outline-none"
              />
              {needle && (
                <span className="shrink-0 text-[10.5px] tabular-nums text-[var(--vl-text-muted)]">
                  {t('context.filterHits', { hits, total: data.entries.length })}
                </span>
              )}
              {filter && (
                <button
                  type="button"
                  onClick={clearFilter}
                  title={t('toolbar.clearEsc')}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--vl-text-muted)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>

          {error && (
            <div
              className="border-b border-[var(--vl-border-subtle)] px-3 py-1.5 text-[11px]"
              style={{ color: 'var(--vl-erro)', backgroundColor: 'var(--vl-erro-bg)' }}
            >
              {error}
            </div>
          )}

          {renderLoadMore('before')}
          {rows.map((row) => {
            if ('foldKey' in row) {
              return (
              <button
                key={`fold-${row.foldKey}`}
                type="button"
                onClick={() => setExpandedFolds((prev) => new Set(prev).add(row.foldKey))}
                className="flex w-full items-center gap-2 px-3 py-0.5 text-[10.5px] text-[var(--vl-text-dim)] transition hover:text-[var(--vl-accent-text)]"
              >
                <span className="flex-1 border-t border-dashed border-[var(--vl-border)]" />
                {t('context.folded', { count: row.count })}
                <span className="flex-1 border-t border-dashed border-[var(--vl-border)]" />
              </button>
              )
            }
            const isFocused = containsLine(row.entry, data.focusLine)
            return (
              <LogEntryRow
                key={row.entry.id}
                entry={row.entry}
                highlightRegex={rowHighlight}
                globalExpandStacks={isFocused || null}
                isFocused={isFocused}
              />
            )
          })}
          {renderLoadMore('after')}
        </div>
      )}
    </SlideOverDrawer>
  )
}
