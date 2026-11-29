import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, GitBranch, ShieldCheck, Sparkle } from '@phosphor-icons/react'
import { compileHighlightRegex, desensitizeText, getEntryRawText } from '../../../shared/logEntry'
import type { LogEntry, TraceSearchResponse } from '../../../shared/types'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'
import { LogEntryRow } from './LogEntryRow'
import { SlideOverDrawer } from './SlideOverDrawer'
import { VirtualLogList } from './VirtualLogList'

interface TraceDrawerProps {
  open: boolean
  traceId: string
  date: string
  loading: boolean
  data: TraceSearchResponse | null
  error: string | null
  canOpenInIde?: boolean
  preferredIdeLabel?: string
  onOpenCodeLocation?: (codeLocation: string) => void
  onCopyForAi?: () => Promise<boolean>
  onClose: () => void
  onAfterClose?: () => void
}

function formatTraceTimeSpan(entries: LogEntry[]): string {
  let first = ''
  let last = ''
  for (const e of entries) {
    if (!e.displayTime) continue
    if (!first) first = e.displayTime
    last = e.displayTime
  }
  if (!first || !last || first === last) return ''
  const shortFirst = first.slice(0, 8)
  const shortLast = last.slice(0, 8)
  return shortFirst !== shortLast ? `${shortFirst} ~ ${shortLast}` : `${first} ~ ${last}`
}

export function TraceDrawer({
  open,
  traceId,
  date,
  loading,
  data,
  error,
  canOpenInIde = false,
  preferredIdeLabel = 'IDE',
  onOpenCodeLocation,
  onCopyForAi,
  onClose,
  onAfterClose
}: TraceDrawerProps): React.JSX.Element | null {
  const { t } = useI18n()
  const traceRegex = useMemo(() => compileHighlightRegex(traceId), [traceId])
  const { copiedKey: copiedMode, copy, markCopied, clear: clearCopy } =
    useCopyFeedback<'masked' | 'ai'>(1600)
  const [buildingAi, setBuildingAi] = useState(false)
  const [levelFilter, setLevelFilter] = useState<'ALL' | 'ERRO' | 'WARN'>('ALL')

  useEffect(() => {
    setLevelFilter('ALL')
  }, [traceId, date])

  const handleAfterClose = useCallback(() => {
    setLevelFilter('ALL')
    clearCopy()
    onAfterClose?.()
  }, [clearCopy, onAfterClose])

  const traceMeta = useMemo(() => {
    const entries = data?.entries ?? []
    let erroCount = 0
    let warnCount = 0
    const files = new Set<string>()
    for (const e of entries) {
      if (e.level === 'ERRO') erroCount++
      else if (e.level === 'WARN') warnCount++
      if (e.sourceFile) files.add(e.sourceFile)
    }
    return {
      total: entries.length,
      erroCount,
      warnCount,
      fileCount: files.size,
      timeSpan: formatTraceTimeSpan(entries)
    }
  }, [data?.entries])

  const levelBadges = useMemo(() => {
    const items = [
      {
        lvl: 'ERRO' as const,
        other: 'WARN' as const,
        count: traceMeta.erroCount,
        bg: 'var(--vl-erro-bg)',
        fg: 'var(--vl-erro)',
        ring: 'ring-[var(--vl-erro)]'
      },
      {
        lvl: 'WARN' as const,
        other: 'ERRO' as const,
        count: traceMeta.warnCount,
        bg: 'var(--vl-warn-bg)',
        fg: 'var(--vl-warn)',
        ring: 'ring-[var(--vl-warn)]'
      }
    ]
    return items.filter((b) => b.count > 0)
  }, [traceMeta.erroCount, traceMeta.warnCount])

  const visibleEntries = useMemo(() => {
    if (!data) return []
    if (levelFilter === 'ALL') return data.entries
    return data.entries.filter((e) => e.level === levelFilter)
  }, [data, levelFilter])

  const handleCopyMaskedTrace = (): void => {
    if (!data || data.entries.length === 0) return
    const text = data.entries
      .map((entry) => `[${entry.sourceFile}:${entry.startLine}]\n${desensitizeText(getEntryRawText(entry))}`)
      .join('\n\n')
    void copy('masked', text)
  }

  const handleCopyTraceForAi = async (): Promise<void> => {
    if (!onCopyForAi || buildingAi) return
    setBuildingAi(true)
    try {
      const ok = await onCopyForAi()
      if (ok) markCopied('ai')
    } finally {
      setBuildingAi(false)
    }
  }

  const renderTraceRow = useCallback(
    (entry: LogEntry) => (
      <LogEntryRow
        entry={entry}
        highlightQuery={traceId}
        highlightRegex={traceRegex}
        globalExpandStacks={true}
        showSourceBadge={true}
        canOpenInIde={canOpenInIde}
        preferredIdeLabel={preferredIdeLabel}
        onOpenCodeLocation={onOpenCodeLocation}
      />
    ),
    [traceId, traceRegex, canOpenInIde, preferredIdeLabel, onOpenCodeLocation]
  )

  return (
    <SlideOverDrawer
      open={open}
      widthClass="w-[780px] max-w-[92vw]"
      headerAlign="start"
      bodyClassName="@container flex flex-1 flex-col overflow-hidden bg-[var(--vl-bg)]"
      onClose={onClose}
      onAfterClose={handleAfterClose}
      headerLeft={
        <>
          <div className="flex items-center gap-2">
            <GitBranch
              size={16}
              weight="duotone"
              className="shrink-0"
              style={{ color: 'var(--vl-trace)' }}
            />
            <h3 className="text-sm font-semibold text-[var(--vl-text)]">{t('trace.title')}</h3>
            {date && (
              <span className="shrink-0 rounded bg-[var(--vl-surface-2)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--vl-text-muted)]">
                {date}
              </span>
            )}
          </div>

          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
            {traceId && (
              <code
                title={traceId}
                data-testid="trace-drawer-id"
                className="max-w-full cursor-text select-text truncate rounded bg-[var(--vl-bg)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--vl-text-secondary)]"
              >
                {traceId}
              </code>
            )}

            {data &&
              levelBadges.map((b) => {
                const canToggle = b.count < traceMeta.total
                const label = `${b.lvl} ${b.count}`
                return canToggle ? (
                  <button
                    key={b.lvl}
                    type="button"
                    onClick={() => setLevelFilter((prev) => (prev === b.lvl ? 'ALL' : b.lvl))}
                    title={t('trace.filterByLevelTitle', { level: b.lvl })}
                    className={`rounded px-1.5 py-0.5 font-mono font-semibold transition ${
                      levelFilter === b.other ? 'opacity-45 hover:opacity-80' : ''
                    } ${levelFilter === b.lvl ? `ring-1 ${b.ring}` : ''}`}
                    style={{ backgroundColor: b.bg, color: b.fg }}
                  >
                    {label}
                  </button>
                ) : (
                  <span
                    key={b.lvl}
                    className="rounded px-1.5 py-0.5 font-mono font-semibold"
                    style={{ backgroundColor: b.bg, color: b.fg }}
                  >
                    {label}
                  </span>
                )
              })}

            {data && (
              <span className="text-[var(--vl-text-muted)]">
                {t('trace.hitsCount', { count: traceMeta.total })}
                {traceMeta.fileCount > 1
                  ? ` · ${t('trace.filesCount', { count: traceMeta.fileCount })}`
                  : ''}
                {traceMeta.timeSpan ? ` · ${traceMeta.timeSpan}` : ''}
                {` · ${t('trace.duration', { ms: data.durationMs })}`}
              </span>
            )}
          </div>
        </>
      }
      headerRight={
        data && data.entries.length > 0 ? (
          <div className="inline-flex overflow-hidden rounded-md border border-[var(--vl-border)]">
            <button
              type="button"
              data-testid="trace-copy-masked-btn"
              onClick={handleCopyMaskedTrace}
              className="flex h-7 items-center gap-1.5 bg-[var(--vl-bg)] px-2.5 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            >
              {copiedMode === 'masked' ? (
                <>
                  <Check size={13} weight="bold" style={{ color: 'var(--vl-ctx)' }} />
                  <span>{t('trace.copiedMasked')}</span>
                </>
              ) : (
                <>
                  <ShieldCheck size={13} />
                  <span>{t('trace.maskedCopy')}</span>
                </>
              )}
            </button>
            {onCopyForAi && (
              <>
                <div className="w-px bg-[var(--vl-border)]" />
                <button
                  type="button"
                  data-testid="trace-copy-ai-btn"
                  disabled={buildingAi}
                  onClick={() => void handleCopyTraceForAi()}
                  title={t('trace.copyForAiTitle')}
                  className="flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-55"
                  style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
                >
                  {copiedMode === 'ai' ? (
                    <>
                      <Check size={13} weight="bold" />
                      <span>{t('trace.copiedForAi')}</span>
                    </>
                  ) : (
                    <>
                      <Sparkle size={13} weight="fill" />
                      <span>{t('trace.copyForAi')}</span>
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        ) : null
      }
    >
      {loading ? (
        <div className="space-y-2 p-4">
          {[1, 2, 3].map((n) => (
            <div key={n} className="h-14 animate-pulse rounded-md bg-[var(--vl-surface-2)]" />
          ))}
        </div>
      ) : error ? (
        <div className="p-4 text-xs" style={{ color: 'var(--vl-erro)' }}>
          {error}
        </div>
      ) : !data || data.entries.length === 0 ? (
        <div className="p-10 text-center text-xs text-[var(--vl-text-muted)]">
          {t('trace.empty')}
        </div>
      ) : (
        <VirtualLogList
          entries={visibleEntries}
          resetKey={`${date}:${traceId}:${levelFilter}`}
          renderRow={renderTraceRow}
        />
      )}
    </SlideOverDrawer>
  )
}
