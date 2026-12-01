import { useCallback, useEffect, useMemo, useState } from 'react'
import { Eraser, FileCode, GitBranch } from '@phosphor-icons/react'
import { compileHighlightRegex, desensitizeText, getEntryRawText } from '../../../shared/logEntry'
import {
  diffParsedTimestampMs,
  formatElapsedMs,
  parseEntryTimestampMs,
  type ParsedTimestampMs
} from '../../../shared/timeline'
import type { LogEntry, TraceSearchResponse } from '../../../shared/types'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'
import { LogEntryRow } from './LogEntryRow'
import {
  CopyFeedbackButton,
  LevelCountBadges,
  SlideOverDrawer,
  type LevelBadgeItem
} from './SlideOverDrawer'
import { VirtualLogList } from './VirtualLogList'

interface TraceDrawerProps {
  open: boolean
  traceId: string
  date: string
  loading: boolean
  data: TraceSearchResponse | null
  error: string | null
  onCopyForAi: () => Promise<boolean>
  onClose: () => void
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
  onCopyForAi,
  onClose
}: TraceDrawerProps): React.JSX.Element | null {
  const { t } = useI18n()
  const traceRegex = useMemo(() => compileHighlightRegex(traceId), [traceId])
  const { copiedKey: copiedMode, copy, markCopied } =
    useCopyFeedback<'masked' | 'ai'>(1600)
  const [buildingAi, setBuildingAi] = useState(false)
  const [levelFilter, setLevelFilter] = useState<'ALL' | 'ERRO' | 'WARN'>('ALL')

  useEffect(() => {
    setLevelFilter('ALL')
  }, [traceId, date])

  const traceMeta = useMemo(() => {
    const entries = data?.entries ?? []
    let erroCount = 0
    let warnCount = 0
    const files = new Set<string>()
    let firstTs: ParsedTimestampMs | null = null
    let lastTs: ParsedTimestampMs | null = null
    let timedCount = 0
    for (const e of entries) {
      if (e.level === 'ERRO') erroCount++
      else if (e.level === 'WARN') warnCount++
      if (e.sourceFile) files.add(e.sourceFile)
      const ts = parseEntryTimestampMs(e)
      if (ts !== null) {
        if (firstTs === null) firstTs = ts
        lastTs = ts
        timedCount++
      }
    }
    const totalElapsedMs =
      timedCount > 1 && firstTs !== null && lastTs !== null
        ? diffParsedTimestampMs(firstTs, lastTs)
        : null
    return {
      total: entries.length,
      erroCount,
      warnCount,
      fileCount: files.size,
      timeSpan: formatTraceTimeSpan(entries),
      totalElapsedMs
    }
  }, [data?.entries])

  const levelBadges = useMemo<LevelBadgeItem[]>(
    () =>
      [
        {
          lvl: 'ERRO' as const,
          other: 'WARN' as const,
          count: traceMeta.erroCount,
          canToggle: traceMeta.erroCount < traceMeta.total,
          title: t('trace.filterByLevelTitle', { level: 'ERRO' })
        },
        {
          lvl: 'WARN' as const,
          other: 'ERRO' as const,
          count: traceMeta.warnCount,
          canToggle: traceMeta.warnCount < traceMeta.total,
          title: t('trace.filterByLevelTitle', { level: 'WARN' })
        }
      ].filter((b) => b.count > 0),
    [traceMeta.erroCount, traceMeta.warnCount, traceMeta.total, t]
  )

  const visibleEntries = useMemo(() => {
    if (!data) return []
    if (levelFilter === 'ALL') return data.entries
    return data.entries.filter((e) => e.level === levelFilter)
  }, [data, levelFilter])

  // Adjacent step durations between consecutive visible entries (ms); incompatible or inverted gaps are omitted
  const stepDeltaMsById = useMemo(() => {
    const map = new Map<string, number>()
    let prevTs: ParsedTimestampMs | null = null
    for (const entry of visibleEntries) {
      const curTs = parseEntryTimestampMs(entry)
      if (curTs !== null) {
        const delta = prevTs ? diffParsedTimestampMs(prevTs, curTs) : null
        if (delta !== null) {
          map.set(entry.id, delta)
        }
        prevTs = curTs
      }
    }
    return map
  }, [visibleEntries])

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
    (entry: LogEntry) => {
      const deltaMs = stepDeltaMsById.get(entry.id)
      const isSlow = deltaMs !== undefined && deltaMs >= 500
      const isVerySlow = deltaMs !== undefined && deltaMs >= 2000
      return (
        <div>
          {deltaMs !== undefined && (
            <div
              data-testid="trace-step-delta"
              className="flex items-center gap-2 bg-[var(--vl-bg)] px-3 py-0.5 font-mono text-[10px] select-none @[740px]:px-3.5"
            >
              <span className="w-10 shrink-0 text-right text-[var(--vl-text-dim)] opacity-60">↓</span>
              <span
                className={
                  isSlow ? 'rounded px-1.5 py-px font-semibold tabular-nums' : 'tabular-nums text-[var(--vl-text-dim)]'
                }
                style={
                  isVerySlow
                    ? { backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }
                    : isSlow
                      ? { backgroundColor: 'var(--vl-warn-bg)', color: 'var(--vl-warn)' }
                      : undefined
                }
              >
                {formatElapsedMs(deltaMs)}
              </span>
              <span className="flex-1 border-t border-dashed border-[var(--vl-border-subtle)]" />
            </div>
          )}
          <LogEntryRow
            entry={entry}
            highlightRegex={traceRegex}
            globalExpandStacks={true}
            showSourceBadge={true}
            allowCrossFileTrace={false}
          />
        </div>
      )
    },
    [stepDeltaMsById, traceRegex]
  )

  return (
    <SlideOverDrawer
      open={open}
      widthClass="w-[780px] max-w-[92vw]"
      headerAlign="start"
      bodyClassName="@container flex flex-1 flex-col overflow-hidden bg-[var(--vl-bg)]"
      onClose={onClose}
      headerLeft={
        <>
          <div className="flex items-center gap-2">
            <GitBranch
              size={16}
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

            {data && (
              <LevelCountBadges
                items={levelBadges}
                activeFilter={levelFilter}
                onToggle={(lvl) => setLevelFilter((prev) => (prev === lvl ? 'ALL' : lvl))}
              />
            )}

            {data && traceMeta.totalElapsedMs !== null && (
              <span
                data-testid="trace-total-elapsed"
                className="rounded px-1.5 py-0.5 font-mono font-semibold tabular-nums"
                style={
                  traceMeta.totalElapsedMs >= 2000
                    ? { backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }
                    : traceMeta.totalElapsedMs >= 500
                      ? { backgroundColor: 'var(--vl-warn-bg)', color: 'var(--vl-warn)' }
                      : { backgroundColor: 'var(--vl-surface-2)', color: 'var(--vl-text-secondary)' }
                }
              >
                {t('trace.totalElapsed', { elapsed: formatElapsedMs(traceMeta.totalElapsedMs, false) })}
              </span>
            )}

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
            <CopyFeedbackButton
              copied={copiedMode === 'masked'}
              testId="trace-copy-masked-btn"
              onClick={handleCopyMaskedTrace}
              icon={<Eraser size={13} />}
              label={t('trace.maskedCopy')}
              copiedLabel={t('trace.copiedMasked')}
              checkColor="var(--vl-ctx)"
              className="flex h-7 items-center gap-1.5 bg-[var(--vl-bg)] px-2.5 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
            />
            <div className="w-px bg-[var(--vl-border)]" />
            <CopyFeedbackButton
              copied={copiedMode === 'ai'}
              testId="trace-copy-ai-btn"
              disabled={buildingAi}
              onClick={() => void handleCopyTraceForAi()}
              title={t('trace.copyForAiTitle')}
              icon={<FileCode size={13} />}
              label={t('trace.copyForAi')}
              copiedLabel={t('trace.copiedForAi')}
              className="flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium transition hover:opacity-90 disabled:opacity-55"
              style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
            />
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
