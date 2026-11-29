import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ArrowSquareOut,
  BellRinging,
  CaretDown,
  CaretRight,
  Check,
  CheckCircle,
  CircleNotch,
  ClipboardText,
  Code,
  Copy,
  FirstAidKit,
  GitDiff,
  MagnifyingGlass,
  ShieldCheck,
  Sparkle,
  Stack,
  Tag
} from '@phosphor-icons/react'
import type { IssueBaselineDiff } from '../../../shared/issueDiff'
import {
  formatShiftBriefText,
  getClusterMaskedText,
  getClusterRawText,
  getReportMaskedText,
  getReportRawText
} from '../../../shared/logEntry'
import type {
  AnalyzeSampleMode,
  FileIssueReport,
  IssueCluster,
  LogFileItem
} from '../../../shared/types'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'
import { SlideOverDrawer } from './SlideOverDrawer'

interface IssueSummaryDrawerProps {
  open: boolean
  loading: boolean
  data: FileIssueReport | null
  error: string | null
  sampleMode: AnalyzeSampleMode
  sourceLabel?: string
  date?: string
  yesterdayCandidate?: LogFileItem | null
  baselineDiff?: IssueBaselineDiff | null
  comparingYesterday?: boolean
  canWatchRegression?: boolean
  canOpenInIde?: boolean
  preferredIdeLabel?: string
  onOpenCodeLocation?: (codeLocation: string) => void
  onChangeSampleMode?: (mode: AnalyzeSampleMode) => void
  onCompareYesterday?: () => void
  onWatchRegression?: (cluster: IssueCluster) => void
  onCopyForAi?: (cluster: IssueCluster) => Promise<boolean>
  onClose: () => void
  onAfterClose?: () => void
  onJumpToIssue: (cluster: IssueCluster) => void
}

export function IssueSummaryDrawer({
  open,
  loading,
  data,
  error,
  sampleMode,
  sourceLabel,
  date,
  yesterdayCandidate = null,
  baselineDiff = null,
  comparingYesterday = false,
  canWatchRegression = false,
  canOpenInIde = false,
  preferredIdeLabel = 'IDE',
  onOpenCodeLocation,
  onChangeSampleMode,
  onCompareYesterday,
  onWatchRegression,
  onCopyForAi,
  onClose,
  onAfterClose,
  onJumpToIssue
}: IssueSummaryDrawerProps): React.JSX.Element | null {
  const { locale, t } = useI18n()
  const { copiedKey: copiedId, copy: copyFeedback, markCopied, clear: clearCopy } =
    useCopyFeedback<string>(1600)
  const [buildingAiId, setBuildingAiId] = useState<string | null>(null)
  const [expandedStacks, setExpandedStacks] = useState<Record<string, boolean>>({})
  const [levelFilter, setLevelFilter] = useState<'ALL' | 'ERRO' | 'WARN'>('ALL')
  const [onlyNewFilter, setOnlyNewFilter] = useState(false)

  useEffect(() => {
    setLevelFilter('ALL')
    setOnlyNewFilter(false)
    setExpandedStacks({})
  }, [data?.file, data?.sampleFrom])

  useEffect(() => {
    if (!baselineDiff) {
      setOnlyNewFilter(false)
    }
  }, [baselineDiff])

  const handleAfterClose = useCallback(() => {
    setExpandedStacks({})
    clearCopy()
    setLevelFilter('ALL')
    setOnlyNewFilter(false)
    onAfterClose?.()
  }, [clearCopy, onAfterClose])

  const copyText = (id: string, text: string): void => {
    void copyFeedback(id, text)
  }

  const handleCopyClusterForAi = async (cluster: IssueCluster): Promise<void> => {
    if (!onCopyForAi || buildingAiId === cluster.id) return
    setBuildingAiId(cluster.id)
    try {
      const ok = await onCopyForAi(cluster)
      if (ok) markCopied(`ai:${cluster.id}`)
    } finally {
      setBuildingAiId((prev) => (prev === cluster.id ? null : prev))
    }
  }

  const hasBothLevels = Boolean(data && data.errorCount > 0 && data.warnCount > 0)
  const showSampleSwitch = Boolean(
    data && onChangeSampleMode && (data.truncated || sampleMode === 'tail')
  )
  const newClusterIdSet = useMemo(
    () => new Set(baselineDiff?.newClusterIds ?? []),
    [baselineDiff]
  )
  const visibleClusters = useMemo(() => {
    if (!data) return []
    let list = data.clusters
    if (hasBothLevels && levelFilter !== 'ALL') {
      list = list.filter((c) => c.level === levelFilter)
    }
    if (onlyNewFilter && baselineDiff) {
      list = list.filter((c) => newClusterIdSet.has(c.id))
    }
    return list
  }, [data, hasBothLevels, levelFilter, onlyNewFilter, baselineDiff, newClusterIdSet])

  const levelBadges = data
    ? ([
        {
          lvl: 'ERRO' as const,
          other: 'WARN' as const,
          count: data.errorCount,
          plus: data.truncated && data.warnCount === 0,
          bg: 'var(--vl-erro-bg)',
          fg: 'var(--vl-erro)',
          ring: 'ring-[var(--vl-erro)]',
          filterTestId: 'issue-filter-erro',
          badgeTestId: 'issue-badge-erro'
        },
        {
          lvl: 'WARN' as const,
          other: 'ERRO' as const,
          count: data.warnCount,
          plus: data.truncated && data.errorCount === 0,
          bg: 'var(--vl-warn-bg)',
          fg: 'var(--vl-warn)',
          ring: 'ring-[var(--vl-warn)]',
          filterTestId: 'issue-filter-warn',
          badgeTestId: 'issue-badge-warn'
        }
      ] as const).filter((b) => b.count > 0)
    : []

  return (
    <SlideOverDrawer
      open={open}
      widthClass="w-[780px] max-w-[92vw]"
      headerAlign="start"
      bodyClassName="flex-1 overflow-y-auto bg-[var(--vl-bg)] p-3"
      onClose={onClose}
      onAfterClose={handleAfterClose}
      headerLeft={
        <>
          <div className="flex items-center gap-2">
            <FirstAidKit
              size={16}
              weight="duotone"
              className="shrink-0"
              style={{ color: 'var(--vl-accent-text)' }}
            />
            <h3 className="text-sm font-semibold text-[var(--vl-text)]">{t('issues.title')}</h3>
            {data && (
              <span className="truncate font-mono text-[11px] text-[var(--vl-text-muted)]">
                {data.file}
              </span>
            )}
          </div>

          {data && (
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
              {levelBadges.map((b) => {
                const label = `${b.lvl} ${b.count}${b.plus ? '+' : ''}`
                return hasBothLevels ? (
                  <button
                    key={b.lvl}
                    type="button"
                    data-testid={b.filterTestId}
                    onClick={() => setLevelFilter((prev) => (prev === b.lvl ? 'ALL' : b.lvl))}
                    title={t('issues.filterByLevelTitle', { level: b.lvl })}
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
                    data-testid={b.badgeTestId}
                    title={data.truncated ? t('issues.truncatedBadgeTitle') : undefined}
                    className="rounded px-1.5 py-0.5 font-mono font-semibold"
                    style={{ backgroundColor: b.bg, color: b.fg }}
                  >
                    {label}
                  </span>
                )
              })}

              {data.truncated && hasBothLevels && (
                <span
                  data-testid="issue-sampled-badge"
                  title={t('issues.truncatedBadgeTitle')}
                  className="rounded bg-[var(--vl-surface-2)] px-1.5 py-0.5 font-mono text-[10.5px] font-medium text-[var(--vl-text-secondary)]"
                >
                  {t('issues.sampledBadge', { count: data.totalIssues })}
                </span>
              )}

              <span data-testid="issue-summary-text" className="text-[var(--vl-text-muted)]">
                {t('issues.duration', { ms: data.durationMs })}
              </span>

              {yesterdayCandidate && !baselineDiff && onCompareYesterday && data.clusters.length > 0 && (
                <button
                  type="button"
                  data-testid="issue-compare-yesterday-btn"
                  disabled={loading || comparingYesterday}
                  onClick={onCompareYesterday}
                  title={t('issues.compareYesterdayTitle', {
                    date: yesterdayCandidate.date,
                    file: yesterdayCandidate.name
                  })}
                  className="inline-flex h-5 items-center gap-1 rounded border border-[var(--vl-border)] bg-[var(--vl-bg)] px-1.5 text-[10.5px] font-medium text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-accent-text)] disabled:opacity-50"
                >
                  {comparingYesterday ? (
                    <CircleNotch size={11} className="animate-spin" />
                  ) : (
                    <GitDiff size={11} />
                  )}
                  <span>
                    {comparingYesterday
                      ? t('issues.comparingYesterday')
                      : t('issues.compareYesterday')}
                  </span>
                </button>
              )}

              {baselineDiff && (
                <>
                  <button
                    type="button"
                    data-testid="issue-filter-new"
                    onClick={() => setOnlyNewFilter((prev) => !prev)}
                    title={t('issues.newCountFilterTitle', {
                      date: baselineDiff.baselineDate,
                      file: baselineDiff.baselineFile
                    })}
                    className={`inline-flex h-5 items-center gap-1 rounded px-1.5 font-mono text-[10.5px] font-semibold transition ${
                      onlyNewFilter ? 'ring-1 ring-[var(--vl-erro)]' : 'hover:opacity-90'
                    }`}
                    style={
                      baselineDiff.newClusterIds.length > 0
                        ? { backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }
                        : {
                            backgroundColor: 'var(--vl-surface-2)',
                            color: 'var(--vl-text-secondary)'
                          }
                    }
                  >
                    <GitDiff size={11} />
                    <span>
                      {t('issues.newCountBadge', { count: baselineDiff.newClusterIds.length })}
                    </span>
                  </button>

                  {baselineDiff.resolvedCount > 0 && (
                    <span
                      data-testid="issue-resolved-badge"
                      title={t('issues.resolvedCountTitle', { date: baselineDiff.baselineDate })}
                      className="rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium"
                      style={{ backgroundColor: 'var(--vl-ctx-bg)', color: 'var(--vl-ctx)' }}
                    >
                      {t('issues.resolvedCountBadge', { count: baselineDiff.resolvedCount })}
                    </span>
                  )}
                </>
              )}

              {showSampleSwitch && (
                <div
                  data-testid="issue-sample-switch"
                  className="inline-flex items-center overflow-hidden rounded border border-[var(--vl-border)] bg-[var(--vl-bg)] p-0.5"
                >
                  {(['head', 'tail'] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      data-testid={`issue-sample-${mode}`}
                      disabled={loading}
                      onClick={() => {
                        if (sampleMode !== mode) onChangeSampleMode?.(mode)
                      }}
                      title={t(mode === 'head' ? 'issues.sampleHeadTitle' : 'issues.sampleTailTitle')}
                      className={`rounded-[3px] px-1.5 py-0.5 text-[10.5px] leading-none transition disabled:opacity-50 ${
                        sampleMode === mode
                          ? 'bg-[var(--vl-accent-soft)] font-medium text-[var(--vl-accent-text)]'
                          : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                      }`}
                    >
                      {t(mode === 'head' ? 'issues.sampleHead' : 'issues.sampleTail')}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </>
      }
      headerRight={
        data ? (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="issue-copy-shift-brief-btn"
              onClick={() =>
                copyText(
                  '__SHIFT_BRIEF__',
                  formatShiftBriefText(data, {
                    sourceLabel,
                    date,
                    diff: baselineDiff,
                    locale
                  })
                )
              }
              title={t('issues.shiftBriefTitle')}
              className="flex h-7 items-center gap-1.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2.5 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-text)]"
            >
              {copiedId === '__SHIFT_BRIEF__' ? (
                <>
                  <Check size={13} weight="bold" style={{ color: 'var(--vl-ctx)' }} />
                  <span>{t('issues.shiftBriefCopied')}</span>
                </>
              ) : (
                <>
                  <ClipboardText size={13} />
                  <span>{t('issues.shiftBrief')}</span>
                </>
              )}
            </button>

            {data.clusters.length > 0 && (
              <div className="inline-flex overflow-hidden rounded-md border border-[var(--vl-border)]">
                <button
                  type="button"
                  onClick={() => copyText('__ALL_RAW__', getReportRawText(data))}
                  title={t('issues.copyAllRawTitle')}
                  className="flex h-7 items-center gap-1.5 bg-[var(--vl-bg)] px-2.5 text-xs font-medium text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                >
                  {copiedId === '__ALL_RAW__' ? (
                    <>
                      <Check size={13} weight="bold" style={{ color: 'var(--vl-ctx)' }} />
                      <span>{t('issues.copied')}</span>
                    </>
                  ) : (
                    <>
                      <Copy size={13} />
                      <span>{t('issues.copy')}</span>
                    </>
                  )}
                </button>
                <div className="w-px bg-[var(--vl-border)]" />
                <button
                  type="button"
                  onClick={() => copyText('__ALL_MASKED__', getReportMaskedText(data))}
                  title={t('issues.copyAllMaskedTitle')}
                  className="flex h-7 items-center gap-1.5 px-2.5 text-xs font-medium transition hover:opacity-90"
                  style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
                >
                  {copiedId === '__ALL_MASKED__' ? (
                    <>
                      <Check size={13} weight="bold" />
                      <span>{t('issues.copiedMasked')}</span>
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={13} weight="bold" />
                      <span>{t('issues.maskedCopy')}</span>
                    </>
                  )}
                </button>
              </div>
            )}
          </div>
        ) : null
      }
    >
      {loading ? (
        <div className="space-y-2.5 p-1">
          {[1, 2, 3, 4].map((n) => (
            <div
              key={n}
              className="h-24 animate-pulse rounded-lg border border-[var(--vl-border-subtle)] bg-[var(--vl-surface)]"
            />
          ))}
        </div>
      ) : error ? (
        <div className="p-4 text-xs" style={{ color: 'var(--vl-erro)' }}>
          {error}
        </div>
      ) : !data || data.clusters.length === 0 || visibleClusters.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 text-center text-xs text-[var(--vl-text-muted)]">
          <CheckCircle
            size={!data || data.clusters.length === 0 ? 36 : 32}
            weight="duotone"
            className="mb-2.5"
            style={{ color: 'var(--vl-ctx)' }}
          />
          <p className="text-sm font-medium text-[var(--vl-text)]">
            {data && data.clusters.length > 0 && onlyNewFilter && baselineDiff
              ? t('issues.noNewIssues', { date: baselineDiff.baselineDate })
              : t('issues.noIssues')}
          </p>
          {data && data.clusters.length === 0 ? (
            <p
              data-testid="issue-zero-delight"
              className="mt-1.5 max-w-[340px] text-[11.5px] leading-relaxed text-[var(--vl-text-muted)]"
            >
              {t('issues.zeroDelightSubtitle')}
            </p>
          ) : data && data.clusters.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setLevelFilter('ALL')
                setOnlyNewFilter(false)
              }}
              className="mt-2.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-text)]"
            >
              {t('issues.showAllClusters')}
            </button>
          ) : null}
        </div>
      ) : (
        <div className="space-y-2.5">
          {visibleClusters.map((cluster, idx) => {
            const isErr = cluster.level === 'ERRO'
            const stackOpen = Boolean(expandedStacks[cluster.id])
            const stackLines = cluster.sampleEntry.stackLines ?? []
            const hasStack = stackLines.length > 0
            const rawHttpFull = cluster.sampleEntry.http
              ? `${cluster.sampleEntry.http.method} ${cluster.sampleEntry.http.path}`.trim()
              : cluster.httpEndpoint
            const isNewCluster = Boolean(baselineDiff && newClusterIdSet.has(cluster.id))
            const countDelta = baselineDiff?.countDeltaById[cluster.id]

            return (
              <div
                key={cluster.id}
                data-testid="issue-cluster-card"
                className="rounded-lg border border-[var(--vl-border)] bg-[var(--vl-surface)] p-3 transition hover:border-[var(--vl-accent)]"
              >
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                    <span className="shrink-0 text-[var(--vl-text-dim)]">#{idx + 1}</span>
                    <span
                      className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold"
                      style={{
                        backgroundColor: isErr ? 'var(--vl-erro-bg)' : 'var(--vl-warn-bg)',
                        color: isErr ? 'var(--vl-erro)' : 'var(--vl-warn)'
                      }}
                    >
                      {cluster.level}
                    </span>
                    <span
                      className="shrink-0 rounded px-1.5 py-0.5 font-semibold"
                      style={{
                        backgroundColor: 'var(--vl-accent-soft)',
                        color: 'var(--vl-accent-text)'
                      }}
                    >
                      {t('issues.countTimes', { count: cluster.count })}
                    </span>
                    {isNewCluster && baselineDiff && (
                      <span
                        data-testid="issue-new-badge"
                        title={t('issues.newBadgeTitle', { date: baselineDiff.baselineDate })}
                        className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wide"
                        style={{ backgroundColor: 'var(--vl-erro)', color: '#ffffff' }}
                      >
                        NEW
                      </span>
                    )}
                    {!isNewCluster &&
                      baselineDiff &&
                      countDelta !== undefined &&
                      countDelta !== 0 && (
                        <span
                          data-testid="issue-delta-badge"
                          title={t('issues.deltaBadgeTitle', { date: baselineDiff.baselineDate })}
                          className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                          style={
                            countDelta > 0
                              ? { backgroundColor: 'var(--vl-warn-bg)', color: 'var(--vl-warn)' }
                              : { backgroundColor: 'var(--vl-ctx-bg)', color: 'var(--vl-ctx)' }
                          }
                        >
                          {countDelta > 0 ? `+${countDelta}` : String(countDelta)}
                        </span>
                      )}
                    {cluster.httpEndpoint && (
                      <span
                        title={rawHttpFull}
                        className="min-w-0 max-w-[340px] truncate font-medium"
                        style={{ color: 'var(--vl-path)' }}
                      >
                        {cluster.httpEndpoint}
                      </span>
                    )}
                    {cluster.bizCode && (
                      <span
                        className="shrink-0 rounded px-1.5 py-0.2 font-semibold"
                        style={{
                          backgroundColor: 'var(--vl-erro-bg)',
                          color: 'var(--vl-erro)'
                        }}
                      >
                        {cluster.bizCode}
                      </span>
                    )}
                    {(cluster.firstSeen || cluster.lastSeen) && (
                      <span className="ml-auto shrink-0 text-[var(--vl-text-dim)]">
                        {cluster.firstSeen === cluster.lastSeen
                          ? cluster.lastSeen
                          : `${cluster.firstSeen} ~ ${cluster.lastSeen}`}
                      </span>
                    )}
                  </div>

                  <p className="break-words text-[13px] font-medium leading-snug text-[var(--vl-text)]">
                    {cluster.title}
                  </p>

                  {cluster.detail && (
                    <p
                      title={cluster.detail}
                      className="truncate font-mono text-[11px] text-[var(--vl-text-muted)]"
                    >
                      {cluster.detail}
                    </p>
                  )}

                  {(cluster.codeLocation || cluster.affectedCtx.length > 0) && (
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {cluster.codeLocation && (
                        <div className="inline-flex items-center overflow-hidden rounded bg-[var(--vl-bg)]">
                          {onOpenCodeLocation ? (
                            <button
                              type="button"
                              onClick={() => onOpenCodeLocation(cluster.codeLocation!)}
                              title={
                                canOpenInIde
                                  ? t('issues.openInIde', {
                                      ide: preferredIdeLabel,
                                      loc: cluster.codeLocation!
                                    })
                                  : t('issues.bindIdeFirst', { loc: cluster.codeLocation! })
                              }
                              className="inline-flex items-center gap-1 px-2 py-0.5 font-mono text-[11px] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-accent-soft)] hover:text-[var(--vl-accent-text)]"
                            >
                              <Code size={12} style={{ color: 'var(--vl-path)' }} />
                              <span className="underline decoration-dotted underline-offset-2">
                                {cluster.codeLocation}
                              </span>
                              <ArrowSquareOut
                                size={11}
                                className={canOpenInIde ? 'opacity-75' : 'opacity-45'}
                              />
                            </button>
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 font-mono text-[11px] text-[var(--vl-text-secondary)]">
                              <Code size={12} style={{ color: 'var(--vl-path)' }} />
                              <span>{cluster.codeLocation}</span>
                            </span>
                          )}
                          <button
                            type="button"
                            onClick={() => copyText(`loc:${cluster.id}`, cluster.codeLocation!)}
                            title={t('issues.copyLocation')}
                            className="flex h-5 w-5 items-center justify-center border-l border-[var(--vl-border-subtle)] text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                          >
                            {copiedId === `loc:${cluster.id}` ? (
                              <Check size={11} style={{ color: 'var(--vl-ctx)' }} />
                            ) : (
                              <Copy size={11} className="opacity-65" />
                            )}
                          </button>
                        </div>
                      )}

                      {cluster.affectedCtx.map((ctx) => (
                        <span
                          key={ctx}
                          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10.5px]"
                          style={{
                            backgroundColor: 'var(--vl-ctx-bg)',
                            color: 'var(--vl-ctx)'
                          }}
                        >
                          <Tag size={10} />
                          <span>{ctx}</span>
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--vl-border-subtle)] pt-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => onJumpToIssue(cluster)}
                      className="flex h-6 items-center gap-1 rounded border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-text)]"
                    >
                      <MagnifyingGlass size={12} />
                      <span>{t('issues.locateLogs')}</span>
                    </button>

                    {onWatchRegression && (
                      <button
                        type="button"
                        data-testid="issue-watch-regression-btn"
                        disabled={!canWatchRegression}
                        onClick={() => onWatchRegression(cluster)}
                        title={
                          canWatchRegression
                            ? t('issues.watchRegressionTitle')
                            : t('toolbar.tailDisabledGzip')
                        }
                        className="flex h-6 items-center gap-1 rounded border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-warn)] hover:text-[var(--vl-warn)] disabled:cursor-not-allowed disabled:opacity-45"
                      >
                        <BellRinging size={12} />
                        <span>{t('issues.watchRegression')}</span>
                      </button>
                    )}

                    {hasStack && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedStacks((prev) => ({
                            ...prev,
                            [cluster.id]: !prev[cluster.id]
                          }))
                        }
                        className="flex h-6 items-center gap-1 rounded border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:text-[var(--vl-text)]"
                      >
                        {stackOpen ? <CaretDown size={11} /> : <CaretRight size={11} />}
                        <Stack size={12} />
                        <span>{t('issues.stack', { count: stackLines.length })}</span>
                      </button>
                    )}
                  </div>

                  <div className="inline-flex overflow-hidden rounded border border-[var(--vl-border)]">
                    <button
                      type="button"
                      onClick={() => copyText(`raw:${cluster.id}`, getClusterRawText(cluster))}
                      title={t('issues.copyCardRawTitle')}
                      className="flex h-6 items-center gap-1 bg-[var(--vl-bg)] px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                    >
                      {copiedId === `raw:${cluster.id}` ? (
                        <>
                          <Check size={11} weight="bold" style={{ color: 'var(--vl-ctx)' }} />
                          <span>{t('issues.copied')}</span>
                        </>
                      ) : (
                        <>
                          <Copy size={11} />
                          <span>{t('issues.copy')}</span>
                        </>
                      )}
                    </button>
                    <div className="w-px bg-[var(--vl-border)]" />
                    <button
                      type="button"
                      onClick={() => copyText(`mask:${cluster.id}`, getClusterMaskedText(cluster))}
                      title={t('issues.copyCardMaskedTitle')}
                      className="flex h-6 items-center gap-1 bg-[var(--vl-bg)] px-2 text-[11px] text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                      style={
                        copiedId === `mask:${cluster.id}`
                          ? { backgroundColor: 'var(--vl-ctx-bg)', color: 'var(--vl-ctx)' }
                          : undefined
                      }
                    >
                      {copiedId === `mask:${cluster.id}` ? (
                        <>
                          <Check size={11} weight="bold" />
                          <span>{t('issues.copiedMaskedShort')}</span>
                        </>
                      ) : (
                        <>
                          <ShieldCheck size={11} />
                          <span>
                            {onCopyForAi ? t('issues.maskedShort') : t('issues.maskedCopy')}
                          </span>
                        </>
                      )}
                    </button>
                    {onCopyForAi && (
                      <>
                        <div className="w-px bg-[var(--vl-border)]" />
                        <button
                          type="button"
                          data-testid="issue-copy-ai-btn"
                          disabled={buildingAiId === cluster.id}
                          onClick={() => void handleCopyClusterForAi(cluster)}
                          title={t('issues.copyForAiTitle')}
                          className="flex h-6 items-center gap-1 px-2 text-[11px] font-medium transition hover:opacity-90 disabled:opacity-55"
                          style={
                            copiedId === `ai:${cluster.id}`
                              ? { backgroundColor: 'var(--vl-ctx-bg)', color: 'var(--vl-ctx)' }
                              : {
                                  backgroundColor: 'var(--vl-accent-soft)',
                                  color: 'var(--vl-accent-text)'
                                }
                          }
                        >
                          {copiedId === `ai:${cluster.id}` ? (
                            <>
                              <Check size={11} weight="bold" />
                              <span>{t('issues.copiedForAi')}</span>
                            </>
                          ) : (
                            <>
                              <Sparkle size={11} weight="fill" />
                              <span>{t('issues.copyForAi')}</span>
                            </>
                          )}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {hasStack && stackOpen && (
                  <pre className="mt-2 max-h-[260px] overflow-auto rounded-md border border-[var(--vl-border)] bg-[var(--vl-code-bg)] p-2.5 font-mono text-[11px] leading-[1.5] text-[var(--vl-text-secondary)]">
                    {stackLines.join('\n')}
                  </pre>
                )}
              </div>
            )
          })}
        </div>
      )}
    </SlideOverDrawer>
  )
}
