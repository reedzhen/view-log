import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowSquareOut,
  BellRinging,
  CaretDown,
  CaretRight,
  Check,
  CheckCircle,
  CircleNotch,
  Copy,
  Eraser,
  FileCode,
  GitDiff,
  MagnifyingGlass
} from './icons'
import type { IssueBaselineDiff } from '../../../shared/issueDiff'
import {
  getClusterMaskedText,
  getReportMaskedText,
  getReportRawText
} from '../../../shared/logEntry'
import type {
  AnalyzeSampleMode,
  FileIssueReport,
  IssueCluster,
  LogFileItem
} from '../../../shared/types'
import { useAnimatedPresence, usePopoverDismiss } from '../hooks/useAnimatedPresence'
import { useCopyFeedback } from '../hooks/useCopyFeedback'
import { useI18n } from '../i18n'
import { useLogViewerContext } from './LogEntryRow'
import {
  AnchoredPopoverPanel,
  CopyFeedbackButton,
  LevelCountBadges,
  SlideOverDrawer,
  type LevelBadgeItem
} from './SlideOverDrawer'

function formatShortTime(ts?: string): string {
  if (!ts) return ''
  const match = ts.match(/(?:^|[T \[:])(\d{2}:\d{2})/)
  return match ? match[1] : ts
}

interface IssueSummaryDrawerProps {
  open: boolean
  loading: boolean
  data: FileIssueReport | null
  error: string | null
  sampleMode: AnalyzeSampleMode
  yesterdayCandidate: LogFileItem | null
  baselineDiff: IssueBaselineDiff | null
  comparingYesterday: boolean
  canWatchRegression: boolean
  onChangeSampleMode: (mode: AnalyzeSampleMode) => void
  onCompareYesterday: () => void
  onWatchRegression: (cluster: IssueCluster) => void
  onCopyForAi: (cluster: IssueCluster) => Promise<boolean>
  onClose: () => void
  onJumpToIssue: (cluster: IssueCluster) => void
}

export function IssueSummaryDrawer({
  open,
  loading,
  data,
  error,
  sampleMode,
  yesterdayCandidate,
  baselineDiff,
  comparingYesterday,
  canWatchRegression,
  onChangeSampleMode,
  onCompareYesterday,
  onWatchRegression,
  onCopyForAi,
  onClose,
  onJumpToIssue
}: IssueSummaryDrawerProps): React.JSX.Element | null {
  const { t } = useI18n()
  const { canOpenInIde, preferredIdeLabel, onOpenCodeLocation } = useLogViewerContext()
  const { copiedKey: copiedId, copy: copyFeedback, markCopied } =
    useCopyFeedback<string>(1600)
  const [buildingAiId, setBuildingAiId] = useState<string | null>(null)
  const [expandedStacks, setExpandedStacks] = useState<Record<string, boolean>>({})
  const [levelFilter, setLevelFilter] = useState<'ALL' | 'ERRO' | 'WARN'>('ALL')
  const [onlyNewFilter, setOnlyNewFilter] = useState(false)
  const [copyMenuOpen, setCopyMenuOpen] = useState(false)
  const copyMenuRef = useRef<HTMLDivElement>(null)
  const { mounted: copyMenuMounted, visible: copyMenuVisible } = useAnimatedPresence(
    copyMenuOpen,
    160
  )

  usePopoverDismiss(copyMenuOpen, [copyMenuRef], () => setCopyMenuOpen(false))

  useEffect(() => {
    setLevelFilter('ALL')
    setOnlyNewFilter(false)
    setExpandedStacks({})
    setCopyMenuOpen(false)
  }, [data?.file])

  useEffect(() => {
    if (!open) setCopyMenuOpen(false)
  }, [open])

  useEffect(() => {
    setExpandedStacks({})
  }, [data?.sampleFrom])

  const activeOnlyNew = Boolean(baselineDiff) && onlyNewFilter

  const copyText = (id: string, text: string): void => {
    void copyFeedback(id, text)
  }

  const handleCopyClusterForAi = async (cluster: IssueCluster): Promise<void> => {
    if (buildingAiId === cluster.id) return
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
    data && (data.truncated || sampleMode !== 'tail' || data.sampleFrom !== 'tail')
  )
  const showCompareBtn = Boolean(
    data && yesterdayCandidate && !baselineDiff && data.clusters.length > 0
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
    if (activeOnlyNew) {
      list = list.filter((c) => newClusterIdSet.has(c.id))
    }
    return list
  }, [data, hasBothLevels, levelFilter, activeOnlyNew, newClusterIdSet])

  const levelBadges: LevelBadgeItem[] = data
    ? [
        {
          lvl: 'ERRO' as const,
          other: 'WARN' as const,
          count: data.errorCount,
          label: `ERRO ${data.errorCount}${data.truncated && data.warnCount === 0 ? '+' : ''}`,
          canToggle: hasBothLevels,
          title: hasBothLevels
            ? t('issues.filterByLevelTitle', { level: 'ERRO' })
            : data.truncated
              ? t('issues.truncatedBadgeTitle')
              : undefined,
          testId: hasBothLevels ? 'issue-filter-erro' : 'issue-badge-erro'
        },
        {
          lvl: 'WARN' as const,
          other: 'ERRO' as const,
          count: data.warnCount,
          label: `WARN ${data.warnCount}${data.truncated && data.errorCount === 0 ? '+' : ''}`,
          canToggle: hasBothLevels,
          title: hasBothLevels
            ? t('issues.filterByLevelTitle', { level: 'WARN' })
            : data.truncated
              ? t('issues.truncatedBadgeTitle')
              : undefined,
          testId: hasBothLevels ? 'issue-filter-warn' : 'issue-badge-warn'
        }
      ].filter((b) => b.count > 0)
    : []

  const allCopied = copiedId === '__ALL_MASKED__' || copiedId === '__ALL_RAW__'

  return (
    <SlideOverDrawer
      open={open}
      widthClass="w-[760px] max-w-[92vw]"
      headerAlign="start"
      bodyClassName="flex-1 overflow-y-auto bg-[var(--vl-bg)] py-1"
      onClose={onClose}
      headerLeft={
        <>
          <div className="flex items-baseline gap-2">
            <h3 className="shrink-0 text-vl-title font-semibold tracking-[-0.01em] text-[var(--vl-text)]">
              {t('issues.title')}
            </h3>
            {data && (
              <span className="truncate font-mono text-vl-meta text-[var(--vl-text-muted)]">
                {data.file}
              </span>
            )}
          </div>

          {data && (levelBadges.length > 0 || showCompareBtn || baselineDiff || showSampleSwitch) && (
            <div className="mt-2 flex flex-wrap items-center gap-2 text-vl-meta">
              <LevelCountBadges
                items={levelBadges}
                activeFilter={levelFilter}
                onToggle={(lvl) => setLevelFilter((prev) => (prev === lvl ? 'ALL' : lvl))}
              />

              {data.truncated && hasBothLevels && (
                <span
                  data-testid="issue-sampled-badge"
                  title={t('issues.truncatedBadgeTitle')}
                  className="font-mono text-vl-meta text-[var(--vl-text-muted)] tabular-nums"
                >
                  {t('issues.sampledBadge', { count: data.totalIssues })}
                </span>
              )}

              {(showCompareBtn || baselineDiff) && levelBadges.length > 0 && (
                <span className="text-[var(--vl-text-dim)]/50">·</span>
              )}

              {showCompareBtn && yesterdayCandidate && (
                <button
                  type="button"
                  data-testid="issue-compare-yesterday-btn"
                  disabled={loading || comparingYesterday}
                  onClick={onCompareYesterday}
                  title={t('issues.compareYesterdayTitle', {
                    date: yesterdayCandidate.date,
                    file: yesterdayCandidate.name
                  })}
                  className="inline-flex h-[22px] items-center gap-1 rounded px-1.5 text-vl-meta font-medium text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] disabled:opacity-50"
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
                    disabled={comparingYesterday}
                    onClick={() => setOnlyNewFilter((prev) => !prev)}
                    title={t('issues.newCountFilterTitle', {
                      date: baselineDiff.baselineDate,
                      file: baselineDiff.baselineFile
                    })}
                    className={`inline-flex h-[22px] items-center gap-1 rounded px-1.5 text-vl-meta font-medium transition disabled:opacity-60 ${
                      activeOnlyNew
                        ? ''
                        : 'text-[var(--vl-text-secondary)] hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]'
                    }`}
                    style={
                      activeOnlyNew
                        ? { backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }
                        : undefined
                    }
                  >
                    {comparingYesterday && <CircleNotch size={11} className="animate-spin" />}
                    <span>
                      {t('issues.newCountBadge', { count: baselineDiff.newClusterIds.length })}
                    </span>
                  </button>

                  {baselineDiff.resolvedCount > 0 && (
                    <span
                      data-testid="issue-resolved-badge"
                      title={t('issues.resolvedCountTitle', { date: baselineDiff.baselineDate })}
                      className="text-vl-meta text-[var(--vl-text-muted)] tabular-nums"
                    >
                      {t('issues.resolvedCountBadge', { count: baselineDiff.resolvedCount })}
                    </span>
                  )}
                </>
              )}

              {showSampleSwitch && (
                <>
                  {(levelBadges.length > 0 || showCompareBtn || baselineDiff) && (
                    <span className="text-[var(--vl-text-dim)]/50">·</span>
                  )}
                  <div
                    data-testid="issue-sample-switch"
                    className="inline-flex items-center gap-0.5 text-vl-meta text-[var(--vl-text-dim)]"
                  >
                    {(['head', 'tail'] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        data-testid={`issue-sample-${mode}`}
                        disabled={loading || comparingYesterday}
                        onClick={() => {
                          if (sampleMode !== mode) onChangeSampleMode(mode)
                        }}
                        title={t(
                          mode === 'head' ? 'issues.sampleHeadTitle' : 'issues.sampleTailTitle'
                        )}
                        className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-vl-meta leading-none transition disabled:opacity-50 ${
                          sampleMode === mode
                            ? 'bg-[var(--vl-surface-2)] font-medium text-[var(--vl-text)]'
                            : 'text-[var(--vl-text-muted)] hover:text-[var(--vl-text)]'
                        }`}
                      >
                        {loading && sampleMode === mode && (
                          <CircleNotch size={10} className="animate-spin" />
                        )}
                        <span>
                          {t(mode === 'head' ? 'issues.sampleHead' : 'issues.sampleTail')}
                        </span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </>
      }
      headerRight={
        data && data.clusters.length > 0 ? (
          <div ref={copyMenuRef} className="relative">
            <div className="inline-flex items-center rounded-md transition hover:bg-[var(--vl-hover)]">
              <CopyFeedbackButton
                copied={allCopied}
                icon={<Copy size={13} />}
                label={t('issues.copy')}
                copiedLabel={
                  copiedId === '__ALL_MASKED__' ? t('issues.copiedMasked') : t('issues.copied')
                }
                checkColor="var(--vl-ctx)"
                title={t('issues.copyAllRawTitle')}
                className="flex h-7 items-center gap-1.5 rounded-l-md pl-2 pr-1.5 text-vl-body font-medium text-[var(--vl-text-secondary)] transition hover:text-[var(--vl-text)]"
                onClick={() => {
                  copyText('__ALL_RAW__', getReportRawText(data))
                  setCopyMenuOpen(false)
                }}
              />
              <button
                type="button"
                onClick={() => setCopyMenuOpen((prev) => !prev)}
                title={t('issues.moreCopyOptions')}
                aria-label={t('issues.moreCopyOptions')}
                aria-expanded={copyMenuOpen}
                className="flex h-7 items-center justify-center rounded-r-md pl-0.5 pr-1.5 text-[var(--vl-text-dim)] transition hover:text-[var(--vl-text)]"
              >
                <CaretDown size={11} />
              </button>
            </div>

            {copyMenuMounted && (
              <AnchoredPopoverPanel
                visible={copyMenuVisible}
                widthClass="w-[164px]"
                className="p-1"
              >
                <button
                  type="button"
                  title={t('issues.copyAllRawTitle')}
                  onClick={() => {
                    copyText('__ALL_RAW__', getReportRawText(data))
                    setCopyMenuOpen(false)
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-vl-body text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                >
                  <span>{t('issues.copyAllRawOption')}</span>
                  <span className="text-vl-meta text-[var(--vl-text-dim)]">
                    {t('issues.defaultTag')}
                  </span>
                </button>
                <button
                  type="button"
                  title={t('issues.copyAllMaskedTitle')}
                  onClick={() => {
                    copyText('__ALL_MASKED__', getReportMaskedText(data))
                    setCopyMenuOpen(false)
                  }}
                  className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-vl-body text-[var(--vl-text-secondary)] transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)]"
                >
                  <span>{t('issues.copyAllMaskedOption')}</span>
                </button>
              </AnchoredPopoverPanel>
            )}
          </div>
        ) : null
      }
    >
      {loading && !data ? (
        <div className="divide-y divide-[var(--vl-row-divider)]">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="space-y-2 px-4 py-3.5">
              <div className="h-3.5 w-3/5 animate-pulse rounded bg-[var(--vl-surface-2)]" />
              <div className="ml-[46px] h-3 w-2/5 animate-pulse rounded bg-[var(--vl-surface)]" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="p-4 text-vl-body" style={{ color: 'var(--vl-erro)' }}>
          {error}
        </div>
      ) : !data || data.clusters.length === 0 || visibleClusters.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20 text-center text-vl-body text-[var(--vl-text-muted)]">
          <CheckCircle
            size={!data || data.clusters.length === 0 ? 32 : 28}
            className="mb-2.5"
            style={{ color: 'var(--vl-ctx)' }}
          />
          <p className="text-vl-title font-medium text-[var(--vl-text)]">
            {data && data.clusters.length > 0 && activeOnlyNew && baselineDiff
              ? t('issues.noNewIssues', { date: baselineDiff.baselineDate })
              : t('issues.noIssues')}
          </p>
          {data && data.clusters.length === 0 ? (
            <p
              data-testid="issue-zero-delight"
              className="mt-1.5 max-w-[320px] text-vl-meta leading-relaxed text-[var(--vl-text-muted)]"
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
              className="mt-2.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] px-2.5 py-1 text-vl-meta font-medium text-[var(--vl-text-secondary)] transition hover:border-[var(--vl-accent)] hover:text-[var(--vl-text)]"
            >
              {t('issues.showAllClusters')}
            </button>
          ) : null}
        </div>
      ) : (
        <div
          className={`divide-y divide-[var(--vl-row-divider)] transition-opacity ${
            loading ? 'pointer-events-none opacity-55' : ''
          }`}
        >
          {visibleClusters.map((cluster) => {
            const isErr = cluster.level === 'ERRO'
            const stackOpen = Boolean(expandedStacks[cluster.id])
            const stackLines = cluster.sampleEntry.stackLines ?? []
            const hasStack = stackLines.length > 0
            const rawHttpFull = cluster.sampleEntry.http
              ? `${cluster.sampleEntry.http.method} ${cluster.sampleEntry.http.path}`.trim()
              : cluster.httpEndpoint
            const isNewCluster = Boolean(baselineDiff && newClusterIdSet.has(cluster.id))
            const countDelta = baselineDiff?.countDeltaById[cluster.id]
            const fullTimeRange =
              cluster.firstSeen === cluster.lastSeen
                ? cluster.lastSeen
                : `${cluster.firstSeen} ~ ${cluster.lastSeen}`
            const shortFirst = formatShortTime(cluster.firstSeen)
            const shortLast = formatShortTime(cluster.lastSeen)
            const shortTimeRange =
              shortFirst && shortLast
                ? shortFirst === shortLast
                  ? shortLast
                  : `${shortFirst} ~ ${shortLast}`
                : shortLast || shortFirst
            const hasSubLeft = Boolean(
              cluster.httpEndpoint ||
                cluster.bizCode ||
                cluster.codeLocation ||
                cluster.affectedCtx.length > 0
            )
            const hasSubRow = hasSubLeft || hasStack
            const keepActionsVisible =
              buildingAiId === cluster.id ||
              copiedId === `mask:${cluster.id}` ||
              copiedId === `ai:${cluster.id}`

            const actionBar = (
              <div
                className={`absolute top-2.5 right-4 z-10 flex items-center gap-0.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-surface)] p-0.5 shadow-md transition-opacity ${
                  keepActionsVisible
                    ? 'pointer-events-auto opacity-100'
                    : 'pointer-events-none opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100'
                }`}
              >
                <button
                  type="button"
                  onClick={() => onJumpToIssue(cluster)}
                  className="inline-flex h-[22px] items-center gap-1 rounded px-2 font-sans text-vl-meta font-medium whitespace-nowrap text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
                >
                  <MagnifyingGlass size={11} />
                  <span>{t('issues.locateLogs')}</span>
                </button>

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
                  className="inline-flex h-[22px] items-center gap-1 rounded px-2 font-sans text-vl-meta font-medium whitespace-nowrap text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-warn)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  <BellRinging size={11} />
                  <span>{t('issues.watchRegression')}</span>
                </button>

                <CopyFeedbackButton
                  copied={copiedId === `mask:${cluster.id}`}
                  icon={<Eraser size={11} />}
                  label={t('issues.maskedShort')}
                  copiedLabel={t('issues.copiedMaskedShort')}
                  checkSize={11}
                  checkColor="var(--vl-ctx)"
                  title={t('issues.copyCardMaskedTitle')}
                  className="inline-flex h-[22px] items-center gap-1 rounded px-2 font-sans text-vl-meta font-medium whitespace-nowrap text-[var(--vl-text-muted)] transition hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]"
                  style={
                    copiedId === `mask:${cluster.id}`
                      ? { backgroundColor: 'var(--vl-ctx-bg)', color: 'var(--vl-ctx)' }
                      : undefined
                  }
                  onClick={() => copyText(`mask:${cluster.id}`, getClusterMaskedText(cluster))}
                />

                <CopyFeedbackButton
                  testId="issue-copy-ai-btn"
                  copied={copiedId === `ai:${cluster.id}`}
                  disabled={buildingAiId === cluster.id}
                  icon={
                    buildingAiId === cluster.id ? (
                      <CircleNotch size={11} className="animate-spin" />
                    ) : (
                      <FileCode size={11} />
                    )
                  }
                  label={t('issues.copyForAi')}
                  copiedLabel={t('issues.copiedForAi')}
                  checkSize={11}
                  checkColor="var(--vl-ctx)"
                  title={t('issues.copyForAiTitle')}
                  className="inline-flex h-[22px] items-center gap-1 rounded px-2 font-sans text-vl-meta font-medium whitespace-nowrap text-[var(--vl-accent-text)] transition hover:bg-[var(--vl-accent-soft)] disabled:opacity-55"
                  style={
                    copiedId === `ai:${cluster.id}`
                      ? { backgroundColor: 'var(--vl-ctx-bg)', color: 'var(--vl-ctx)' }
                      : undefined
                  }
                  onClick={() => void handleCopyClusterForAi(cluster)}
                />
              </div>
            )

            return (
              <div
                key={cluster.id}
                data-testid="issue-cluster-card"
                className="group relative flex flex-col gap-1.5 px-4 py-3 transition-colors hover:bg-[var(--vl-hover)]"
              >
                {/* Row 1: Level + Primary Title + Count / Diff / Time */}
                {actionBar}
                <div className="flex items-baseline justify-between gap-3">
                  <div className="flex min-w-0 flex-1 items-baseline gap-2">
                    <span
                      className="w-[38px] shrink-0 rounded text-center font-mono text-vl-meta leading-[18px] font-semibold tracking-[0.02em]"
                      style={{
                        backgroundColor: isErr ? 'var(--vl-erro-bg)' : 'var(--vl-warn-bg)',
                        color: isErr ? 'var(--vl-erro)' : 'var(--vl-warn)'
                      }}
                    >
                      {cluster.level}
                    </span>
                    <p className="min-w-0 break-words text-vl-body font-medium leading-[1.45] text-[var(--vl-text)]">
                      {cluster.title}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-2 font-mono text-vl-meta tabular-nums">
                    {isNewCluster && baselineDiff && (
                      <span
                        data-testid="issue-new-badge"
                        title={t('issues.newBadgeTitle', { date: baselineDiff.baselineDate })}
                        className="rounded px-1.5 font-sans text-vl-meta leading-[17px] font-semibold"
                        style={{ backgroundColor: 'var(--vl-erro-bg)', color: 'var(--vl-erro)' }}
                      >
                        {t('issues.newTag')}
                      </span>
                    )}
                    {!isNewCluster &&
                      baselineDiff &&
                      countDelta !== undefined &&
                      countDelta !== 0 && (
                        <span
                          data-testid="issue-delta-badge"
                          title={t('issues.deltaBadgeTitle', { date: baselineDiff.baselineDate })}
                          className="font-semibold"
                          style={{
                            color: countDelta > 0 ? 'var(--vl-warn)' : 'var(--vl-text-muted)'
                          }}
                        >
                          {countDelta > 0 ? `+${countDelta}` : String(countDelta)}
                        </span>
                      )}
                    <span className="font-semibold text-[var(--vl-text)]">
                      {t('issues.countTimes', { count: cluster.count })}
                    </span>
                    {shortTimeRange && (
                      <span title={fullTimeRange} className="text-[var(--vl-text-dim)]">
                        {shortTimeRange}
                      </span>
                    )}
                  </div>
                </div>

                {cluster.detail && (
                  <p
                    title={cluster.detail}
                    className="truncate pl-[46px] font-mono text-vl-meta text-[var(--vl-text-muted)]"
                  >
                    {cluster.detail}
                  </p>
                )}

                {/* Row 2: Compact Context + Quiet Stack (never overlapped by hover actions) */}
                {hasSubRow && (
                  <div className="flex min-h-[22px] items-center justify-between gap-2.5 pl-[46px]">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1 font-mono text-vl-meta">
                      {cluster.httpEndpoint && (
                        <span
                          title={rawHttpFull}
                          className="min-w-0 max-w-[300px] truncate font-medium"
                          style={{ color: 'var(--vl-path)' }}
                        >
                          {cluster.httpEndpoint}
                        </span>
                      )}

                      {cluster.bizCode && (
                        <span className="shrink-0 rounded bg-[var(--vl-surface-2)] px-1.5 leading-[17px] text-[var(--vl-text-secondary)]">
                          {cluster.bizCode}
                        </span>
                      )}

                      {(cluster.httpEndpoint || cluster.bizCode) && cluster.codeLocation && (
                        <span className="text-[var(--vl-text-dim)]/50">·</span>
                      )}

                      {cluster.codeLocation && (
                        <div className="inline-flex min-w-0 items-center gap-1 text-[var(--vl-text-muted)]">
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
                            className="inline-flex min-w-0 items-center gap-1 truncate transition hover:text-[var(--vl-accent-text)] group-hover:text-[var(--vl-text-secondary)]"
                          >
                            <span className="truncate group-hover:underline group-hover:decoration-dotted group-hover:underline-offset-2">
                              {cluster.codeLocation}
                            </span>
                            <ArrowSquareOut
                              size={11}
                              className={`shrink-0 transition-opacity ${
                                canOpenInIde
                                  ? 'opacity-0 group-hover:opacity-80'
                                  : 'opacity-0 group-hover:opacity-45'
                              }`}
                            />
                          </button>
                          <button
                            type="button"
                            onClick={() => copyText(`loc:${cluster.id}`, cluster.codeLocation!)}
                            title={t('issues.copyLocation')}
                            className={`flex h-4 w-4 shrink-0 items-center justify-center rounded transition hover:bg-[var(--vl-hover)] hover:text-[var(--vl-text)] ${
                              copiedId === `loc:${cluster.id}`
                                ? 'opacity-100'
                                : 'opacity-0 group-hover:opacity-75'
                            }`}
                          >
                            {copiedId === `loc:${cluster.id}` ? (
                              <Check size={11} style={{ color: 'var(--vl-ctx)' }} />
                            ) : (
                              <Copy size={11} />
                            )}
                          </button>
                        </div>
                      )}

                      {cluster.affectedCtx.slice(0, 3).map((ctx) => (
                        <span
                          key={ctx}
                          title={ctx}
                          className="inline-flex max-w-[220px] items-center truncate rounded bg-[var(--vl-surface-2)] px-1.5 leading-[17px] text-[var(--vl-text-muted)]"
                        >
                          {ctx}
                        </span>
                      ))}
                      {cluster.affectedCtx.length > 3 && (
                        <span
                          title={cluster.affectedCtx.join('\n')}
                          className="inline-flex items-center rounded bg-[var(--vl-surface-2)] px-1.5 leading-[17px] text-[var(--vl-text-dim)] tabular-nums"
                        >
                          +{cluster.affectedCtx.length - 3}
                        </span>
                      )}
                    </div>

                    {hasStack && (
                      <button
                        type="button"
                        onClick={() =>
                          setExpandedStacks((prev) => ({
                            ...prev,
                            [cluster.id]: !prev[cluster.id]
                          }))
                        }
                        title={t(
                          stackOpen ? 'row.collapseStackTitle' : 'row.expandStackTitle',
                          { count: stackLines.length }
                        )}
                        className={`inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-mono text-vl-meta font-medium transition ${
                          stackOpen
                            ? 'bg-[var(--vl-surface-2)] text-[var(--vl-text)]'
                            : 'text-[var(--vl-text-muted)] group-hover:text-[var(--vl-text-secondary)] hover:bg-[var(--vl-surface-2)] hover:text-[var(--vl-text)]'
                        }`}
                      >
                        {stackOpen ? <CaretDown size={11} /> : <CaretRight size={11} />}
                        <span>{t('issues.stack', { count: stackLines.length })}</span>
                      </button>
                    )}
                  </div>
                )}

                {hasStack && stackOpen && (
                  <pre className="mt-1 ml-[46px] max-h-[260px] overflow-auto rounded-md border border-[var(--vl-border-subtle)] bg-[var(--vl-code-bg)] px-2.5 py-2 font-mono text-vl-meta leading-[1.55] text-[var(--vl-text-secondary)]">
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
