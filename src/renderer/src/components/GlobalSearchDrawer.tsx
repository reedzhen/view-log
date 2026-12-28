import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode
} from 'react'
import {
  CaretDown,
  FileMagnifyingGlass,
  MagnifyingGlass,
  Stop,
  WarningCircle
} from './icons'
import { compileHighlightRegex, isValidRegex } from '../../../shared/logEntry'
import {
  buildRemoteSearchTerms,
  parseSearchQuery,
  toggleLevelInQuery,
  type SearchCondition
} from '../../../shared/searchQuery'
import { formatElapsedMs } from '../../../shared/timeline'
import {
  isCancelledIpcError,
  type DateGroup,
  type GlobalSearchDays,
  type GlobalSearchProgress,
  type GlobalSearchResponse,
  type LogEntry,
  type LogLevel
} from '../../../shared/types'
import {
  filterDateGroupsByDays,
  GLOBAL_SEARCH_ROOT_DIR,
  matchesGlobalSearchDir
} from '../../../shared/utils'
import { useI18n, type MessageKey } from '../i18n'
import { LEVEL_CHIPS } from '../utils/constants'
import { cleanIpcError, formatBytes } from '../utils/format'
import { LogEntryRow } from './LogEntryRow'
import { LogSearchForm, SortAndStackControls } from './LogToolbar'
import { SlideOverDrawer } from './SlideOverDrawer'
import { VirtualLogList } from './VirtualLogList'

/** Submitted search conditions; `query` is the raw input including `level:` and `-exclude` terms. */
export interface GlobalSearchOpenFileOptions {
  query: string
  isRegex: boolean
  caseSensitive: boolean
}

export interface GlobalSearchSessionSnapshot {
  query: string
  submittedSearch: GlobalSearchOpenFileOptions | null
  isRegex: boolean
  caseSensitive: boolean
  days: GlobalSearchDays
  directory: string
  includeGzip: boolean
  sortOrder: 'asc' | 'desc'
  allStacksExpanded: boolean | null
  data: GlobalSearchResponse | null
  activeFileFilter: string | null
}

interface GlobalSearchDrawerProps {
  open: boolean
  focusTick: number
  sessionRef: MutableRefObject<GlobalSearchSessionSnapshot | null>
  dateGroups: DateGroup[]
  defaultSortOrder: 'asc' | 'desc'
  recentSearches: SearchCondition[]
  prefillQuery?: string | null
  onConsumePrefill?: () => void
  onRecentSearchesChange: (next: SearchCondition[]) => void
  onRecordRecentSearch: (cond: SearchCondition) => void
  onViewContext: (entry: LogEntry, highlightRegex: RegExp | null) => void
  onOpenSourceFile: (
    sourceFile: string,
    search: GlobalSearchOpenFileOptions,
    targetEntry?: LogEntry
  ) => void
  onClose: () => void
}

const DAY_OPTIONS: readonly GlobalSearchDays[] = [7, 3, 1]
const DAY_LABEL_KEYS: Record<GlobalSearchDays, MessageKey> = {
  1: 'globalSearch.range.1d',
  3: 'globalSearch.range.3d',
  7: 'globalSearch.range.7d'
}

function CompactSelect({
  value,
  ariaLabel,
  title,
  testId,
  wrapperClassName = 'h-8 shrink-0',
  selectClassName = 'border-[var(--vl-border)] text-[var(--vl-text-secondary)]',
  onChange,
  children
}: {
  value: string | number
  ariaLabel: string
  title?: string
  testId?: string
  wrapperClassName?: string
  selectClassName?: string
  onChange: (value: string) => void
  children: ReactNode
}): React.JSX.Element {
  return (
    <div className={`relative flex items-center ${wrapperClassName}`}>
      <select
        data-testid={testId}
        aria-label={ariaLabel}
        title={title}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className={`h-full cursor-pointer appearance-none rounded-md border bg-[var(--vl-bg)] pr-5 pl-2 text-[11px] transition hover:border-[var(--vl-accent)] focus:border-[var(--vl-accent)] focus:outline-none ${selectClassName}`}
      >
        {children}
      </select>
      <CaretDown
        size={10}
        className="pointer-events-none absolute right-1.5 text-[var(--vl-text-dim)]"
      />
    </div>
  )
}

export function GlobalSearchDrawer({
  open,
  focusTick,
  sessionRef,
  dateGroups,
  defaultSortOrder,
  recentSearches,
  prefillQuery = null,
  onConsumePrefill,
  onRecentSearchesChange,
  onRecordRecentSearch,
  onViewContext,
  onOpenSourceFile,
  onClose
}: GlobalSearchDrawerProps): React.JSX.Element | null {
  const { t } = useI18n()

  // Persisted across unmounts (drawer closes while trace/context drawers are open)
  const [session, setSession] = useState<GlobalSearchSessionSnapshot>(
    () =>
      sessionRef.current ?? {
        query: '',
        submittedSearch: null,
        isRegex: false,
        caseSensitive: false,
        days: 3,
        directory: '',
        includeGzip: false,
        sortOrder: defaultSortOrder,
        allStacksExpanded: null,
        data: null,
        activeFileFilter: null
      }
  )
  sessionRef.current = session
  const {
    query,
    submittedSearch,
    isRegex,
    caseSensitive,
    days,
    directory,
    includeGzip,
    sortOrder,
    allStacksExpanded,
    data,
    activeFileFilter
  } = session
  const patch = useCallback(
    (
      p:
        | Partial<GlobalSearchSessionSnapshot>
        | ((s: GlobalSearchSessionSnapshot) => Partial<GlobalSearchSessionSnapshot>)
    ) => setSession((s) => ({ ...s, ...(typeof p === 'function' ? p(s) : p) })),
    []
  )

  const [searching, setSearching] = useState(false)
  const [progress, setProgress] = useState<GlobalSearchProgress | null>(null)
  const [error, setError] = useState<string | null>(null)

  const inputRef = useRef<HTMLInputElement | null>(null)
  // Non-empty while a search is in flight; filters progress events and stale responses
  const activeSearchIdRef = useRef('')

  useEffect(() => {
    if (!open || !prefillQuery) return
    patch({ query: prefillQuery, isRegex: false, caseSensitive: false })
    onConsumePrefill?.()
  }, [open, prefillQuery, patch, onConsumePrefill])

  useEffect(() => {
    if (!open) return
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(raf)
  }, [open, focusTick])

  useEffect(() => {
    const unsub = window.viewLog.onGlobalSearchProgress((p) => {
      if (p.searchId === activeSearchIdRef.current) setProgress(p)
    })
    return () => {
      unsub()
      // LazyMount unmounts shortly after close: stop the remote scan with it
      if (activeSearchIdRef.current) {
        activeSearchIdRef.current = ''
        void window.viewLog.cancelGlobalSearch()
      }
    }
  }, [])

  const scopeMeta = useMemo(() => {
    const scopeGroups = filterDateGroupsByDays(dateGroups, days)
    const dirs = new Set<string>()
    let hasRootFiles = false
    let hasGzip = false
    for (const g of scopeGroups) {
      for (const f of g.files) {
        if (f.size <= 0) continue
        if (f.directory) dirs.add(f.directory)
        else hasRootFiles = true
        if (f.isGzip) hasGzip = true
      }
    }
    const dirList = Array.from(dirs).sort((a, b) => a.localeCompare(b))
    const hasMultipleDirs = dirList.length > 0 && (dirList.length > 1 || hasRootFiles)
    // A directory chosen under a wider day range may not exist in the current range
    const effectiveDirectory =
      directory === GLOBAL_SEARCH_ROOT_DIR
        ? hasMultipleDirs && hasRootFiles
          ? directory
          : ''
        : dirList.includes(directory)
          ? directory
          : ''

    let totalFiles = 0
    let totalBytes = 0
    for (const g of scopeGroups) {
      for (const f of g.files) {
        if (f.size <= 0 || (f.isGzip && !includeGzip)) continue
        if (!matchesGlobalSearchDir(f.directory, effectiveDirectory)) continue
        totalFiles++
        totalBytes += f.size
      }
    }
    return {
      dirList,
      hasRootFiles,
      hasMultipleDirs,
      hasGzip,
      directory: effectiveDirectory,
      totalFiles,
      totalBytes,
      dateTo: scopeGroups[0]?.date ?? '',
      dateFrom: scopeGroups[scopeGroups.length - 1]?.date ?? ''
    }
  }, [dateGroups, days, directory, includeGzip])

  const parsedQuery = useMemo(() => parseSearchQuery(query, isRegex), [query, isRegex])
  const selectedLevels = parsedQuery.levels
  const invalidRegex = isRegex && !isValidRegex(query.trim())
  const canSubmit =
    !invalidRegex &&
    scopeMeta.totalFiles > 0 &&
    (parsedQuery.query.length > 0 ||
      selectedLevels.length > 0 ||
      parsedQuery.excludeTerms.length > 0)

  const runSearch = async (): Promise<void> => {
    if (!canSubmit || activeSearchIdRef.current) return
    if (parsedQuery.query || parsedQuery.excludeTerms.length > 0) {
      onRecordRecentSearch({ query, isRegex, caseSensitive })
    }
    const searchId = crypto.randomUUID()
    activeSearchIdRef.current = searchId
    const submitted: GlobalSearchOpenFileOptions = {
      query,
      isRegex,
      caseSensitive
    }
    setSearching(true)
    setError(null)
    setProgress(null)
    patch({ activeFileFilter: null })

    try {
      const { query: primary, extraTerms, excludeTerms, levels } = buildRemoteSearchTerms(
        query,
        isRegex
      )
      const res = await window.viewLog.globalSearch({
        searchId,
        query: primary,
        extraTerms,
        excludeTerms,
        isRegex,
        caseSensitive,
        levels: levels.length > 0 ? levels : undefined,
        days,
        directory: scopeMeta.directory || undefined,
        includeGzip
      })
      if (activeSearchIdRef.current !== searchId) return
      patch((s) => ({
        submittedSearch: submitted,
        data: res,
        // A new search shows its hits again even after "collapse all" on the previous results
        allStacksExpanded: s.allStacksExpanded === false ? null : s.allStacksExpanded
      }))
    } catch (err) {
      if (activeSearchIdRef.current !== searchId || isCancelledIpcError(err)) return
      patch({ submittedSearch: null, data: null })
      setError(cleanIpcError(err))
    } finally {
      if (activeSearchIdRef.current === searchId) {
        activeSearchIdRef.current = ''
        setSearching(false)
        setProgress(null)
      }
    }
  }

  const handleToggleLevel = useCallback(
    (level: LogLevel) => {
      patch((s) => {
        if (s.isRegex && s.query.trim()) return {}
        return {
          query: toggleLevelInQuery(s.query, s.isRegex, level),
          isRegex: false
        }
      })
    },
    [patch]
  )

  const sampledTailSet = useMemo(
    () => new Set(data?.fileSummaries.filter((f) => f.sampledTail).map((f) => f.file) ?? []),
    [data?.fileSummaries]
  )

  // Main process returns ascending order; reverse locally so toggling sort needs no new search
  const visibleEntries = useMemo(() => {
    if (!data) return []
    const filtered = activeFileFilter
      ? data.entries.filter((e) => e.sourceFile === activeFileFilter)
      : data.entries
    return sortOrder === 'desc' ? [...filtered].reverse() : filtered
  }, [data, activeFileFilter, sortOrder])

  const highlightRegex = useMemo(() => {
    if (!submittedSearch) return null
    const parsed = parseSearchQuery(submittedSearch.query, submittedSearch.isRegex)
    return compileHighlightRegex(submittedSearch.isRegex ? parsed.query : parsed.positiveTerms, {
      isRegex: submittedSearch.isRegex,
      caseSensitive: submittedSearch.caseSensitive
    })
  }, [submittedSearch])

  const guardNotices = useMemo(() => {
    if (!data) return []
    const notes: string[] = []
    const reason = data.truncatedReason
    if (reason === 'cancelled') {
      notes.push(t('globalSearch.notice.stopped'))
    } else if (reason === 'max_matches') {
      notes.push(t('globalSearch.notice.maxMatches', { count: data.totalHits }))
    } else if (
      reason === 'max_files' ||
      (reason === 'budget' && data.scannedFiles < data.candidateFiles)
    ) {
      notes.push(
        t('globalSearch.notice.capped', { scanned: data.scannedFiles, total: data.candidateFiles })
      )
    } else if (reason === 'budget' && sampledTailSet.size === 0) {
      notes.push(t('globalSearch.notice.partialBudget'))
    } else if (reason === 'per_file') {
      notes.push(t('globalSearch.notice.perFileCap'))
    }
    if (sampledTailSet.size > 0) {
      notes.push(t('globalSearch.notice.sampledTail', { count: sampledTailSet.size }))
    }
    if (data.skippedFiles > 0) {
      notes.push(t('globalSearch.notice.skipped', { count: data.skippedFiles }))
    }
    return notes
  }, [data, sampledTailSet, t])

  const handleOpenSourceFileRow = useCallback(
    (entry: LogEntry) => {
      if (!submittedSearch) return
      // Tail-sampled line numbers are relative to the sampled window, so do not jump to them
      onOpenSourceFile(
        entry.sourceFile,
        submittedSearch,
        sampledTailSet.has(entry.sourceFile) ? undefined : entry
      )
    },
    [onOpenSourceFile, submittedSearch, sampledTailSet]
  )

  const handleViewContextRow = useCallback(
    (entry: LogEntry) => onViewContext(entry, highlightRegex),
    [onViewContext, highlightRegex]
  )

  const renderRow = useCallback(
    (entry: LogEntry) => {
      const canContext =
        !entry.sourceFile.toLowerCase().endsWith('.gz') && !sampledTailSet.has(entry.sourceFile)
      return (
        <LogEntryRow
          entry={entry}
          highlightRegex={highlightRegex}
          globalExpandStacks={allStacksExpanded}
          showSourceBadge={true}
          onOpenSourceFile={handleOpenSourceFileRow}
          onViewContext={canContext ? handleViewContextRow : undefined}
        />
      )
    },
    [
      sampledTailSet,
      highlightRegex,
      allStacksExpanded,
      handleOpenSourceFileRow,
      handleViewContextRow
    ]
  )

  const scopeTitle =
    scopeMeta.dateFrom && scopeMeta.dateTo
      ? `${scopeMeta.dateFrom} ~ ${scopeMeta.dateTo} · ${formatBytes(scopeMeta.totalBytes)}`
      : undefined

  const summaryDetailTitle = useMemo(() => {
    if (!data) return undefined
    const parts: string[] = []
    if (data.dateFrom && data.dateTo) {
      parts.push(
        data.dateFrom === data.dateTo ? data.dateTo : `${data.dateFrom} ~ ${data.dateTo}`
      )
    }
    parts.push(
      t('globalSearch.summaryDetail', {
        scanned: data.scannedFiles,
        total: data.candidateFiles,
        engine: data.engine
      })
    )
    return parts.join(' · ')
  }, [data, t])

  const progressPercent =
    progress && progress.totalFiles > 0
      ? Math.min(100, Math.round((progress.scannedFiles / progress.totalFiles) * 100))
      : 0

  return (
    <SlideOverDrawer
      open={open}
      widthClass="w-[840px] max-w-[94vw]"
      headerAlign="center"
      bodyClassName="@container flex flex-1 flex-col overflow-hidden bg-[var(--vl-bg)]"
      onClose={onClose}
      headerLeft={
        <div className="flex min-w-0 items-center gap-2">
          <MagnifyingGlass
            size={16}
            className="shrink-0"
            style={{ color: 'var(--vl-accent-text)' }}
          />
          <h3 className="text-sm font-semibold text-[var(--vl-text)]">{t('globalSearch.title')}</h3>
        </div>
      }
      headerRight={
        <SortAndStackControls
          sortOrder={sortOrder}
          allStacksExpanded={allStacksExpanded}
          onToggleSortOrder={() =>
            patch((s) => ({ sortOrder: s.sortOrder === 'desc' ? 'asc' : 'desc' }))
          }
          onToggleExpandAllStacks={() => patch((s) => ({ allStacksExpanded: !s.allStacksExpanded }))}
        />
      }
    >
      <div className="shrink-0 space-y-2 border-b border-[var(--vl-border)] bg-[var(--vl-surface)] px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <LogSearchForm
            inputRef={inputRef}
            inputTestId="global-search-input"
            formClassName="relative flex min-w-[240px] flex-1 items-center"
            fieldHeightClass="h-8"
            controlHeightClass="h-6"
            query={query}
            placeholder={t('globalSearch.placeholder')}
            isRegex={isRegex}
            invalidRegex={invalidRegex}
            caseSensitive={caseSensitive}
            clearOnEscape={true}
            onQueryChange={(value) => patch({ query: value })}
            onClear={() => {
              patch({ query: '' })
              inputRef.current?.focus()
            }}
            onToggleCaseSensitive={() => patch((s) => ({ caseSensitive: !s.caseSensitive }))}
            onToggleRegex={() => patch((s) => ({ isRegex: !s.isRegex }))}
            onSubmit={() => void runSearch()}
            recentSearches={recentSearches}
            onRecentSearchesChange={onRecentSearchesChange}
            // Global search scans many files, so a picked search is only filled in; Enter runs it
            onApplyRecentSearch={(item) =>
              patch({ query: item.query, isRegex: item.isRegex, caseSensitive: item.caseSensitive })
            }
            action={
              searching ? (
                <button
                  type="button"
                  data-testid="global-search-stop-btn"
                  onClick={() => void window.viewLog.cancelGlobalSearch()}
                  className="ml-0.5 flex h-6 items-center gap-1 rounded px-2 text-[11px] font-medium transition hover:opacity-90"
                  style={{ backgroundColor: 'var(--vl-erro)', color: '#fff' }}
                >
                  <Stop size={11} weight="fill" />
                  <span>{t('globalSearch.stop')}</span>
                </button>
              ) : (
                <button
                  type="submit"
                  data-testid="global-search-submit-btn"
                  disabled={!canSubmit}
                  className="ml-0.5 flex h-6 items-center rounded px-2.5 text-[11px] font-medium transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
                  style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
                >
                  {t('toolbar.search')}
                </button>
              )
            }
          />

          <CompactSelect
            testId="global-search-days-select"
            ariaLabel={t('globalSearch.rangeLabel')}
            value={days}
            onChange={(val) => patch({ days: Number(val) as GlobalSearchDays })}
          >
            {DAY_OPTIONS.map((d) => (
              <option key={d} value={d}>
                {t(DAY_LABEL_KEYS[d])}
              </option>
            ))}
          </CompactSelect>

          {scopeMeta.hasMultipleDirs && (
            <CompactSelect
              ariaLabel={t('globalSearch.dirLabel')}
              value={scopeMeta.directory}
              selectClassName="max-w-[150px] border-[var(--vl-border)] font-mono text-[var(--vl-text-secondary)]"
              onChange={(val) => patch({ directory: val })}
            >
              <option value="">{t('globalSearch.allDirs')}</option>
              {scopeMeta.hasRootFiles && <option value={GLOBAL_SEARCH_ROOT_DIR}>{t('sidebar.rootDir')}</option>}
              {scopeMeta.dirList.map((dir) => (
                <option key={dir} value={dir}>
                  {dir}
                </option>
              ))}
            </CompactSelect>
          )}

          {scopeMeta.hasGzip && (
            <label
              title={t('globalSearch.includeGzipTitle')}
              className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--vl-border)] bg-[var(--vl-bg)] px-2 text-[11px] text-[var(--vl-text-secondary)] select-none hover:border-[var(--vl-accent)]"
            >
              <input
                type="checkbox"
                checked={includeGzip}
                onChange={(e) => patch({ includeGzip: e.target.checked })}
                className="h-3 w-3 accent-[var(--vl-accent)]"
              />
              <span>{t('globalSearch.includeGzip')}</span>
            </label>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex h-7 items-center gap-0.5 rounded-md bg-[var(--vl-surface-2)] p-0.5">
            {LEVEL_CHIPS.map(({ level, label, colorVar }) => {
              const active = selectedLevels.includes(level)
              return (
                <button
                  key={level}
                  type="button"
                  disabled={isRegex}
                  onClick={() => handleToggleLevel(level)}
                  className={`flex h-full items-center rounded px-2 font-mono text-[11px] font-semibold transition disabled:cursor-not-allowed disabled:opacity-40 ${
                    active ? 'shadow-2xs' : 'enabled:hover:text-[var(--vl-text)]'
                  }`}
                  style={
                    active
                      ? { backgroundColor: `color-mix(in srgb, ${colorVar} 14%, var(--vl-bg))`, color: colorVar }
                      : { color: 'var(--vl-text-muted)' }
                  }
                >
                  {label}
                </button>
              )
            })}
          </div>

          {!searching && !error && data ? (
            <div className="flex min-w-0 items-center gap-2">
              {data.fileSummaries.length > 1 ? (
                <>
                  <CompactSelect
                    testId="global-search-file-select"
                    ariaLabel={t('globalSearch.fileFilterLabel')}
                    title={activeFileFilter ?? summaryDetailTitle}
                    value={activeFileFilter ?? ''}
                    wrapperClassName="h-7"
                    selectClassName={`max-w-[260px] font-mono ${
                      activeFileFilter
                        ? 'border-[var(--vl-accent)] text-[var(--vl-text)]'
                        : 'border-[var(--vl-border)] text-[var(--vl-text-secondary)]'
                    }`}
                    onChange={(val) => patch({ activeFileFilter: val || null })}
                  >
                    <option value="">
                      {t('globalSearch.allMatchedFiles', {
                        hits: data.totalHits,
                        files: data.fileSummaries.length
                      })}
                    </option>
                    {data.fileSummaries.map((fs) => (
                      <option key={fs.file} value={fs.file}>
                        {fs.file} ({fs.hits}
                        {fs.truncated ? '+' : ''})
                      </option>
                    ))}
                  </CompactSelect>
                  <span
                    title={summaryDetailTitle}
                    className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--vl-text-muted)]"
                  >
                    {formatElapsedMs(data.durationMs, false)}
                  </span>
                </>
              ) : (
                <span
                  title={summaryDetailTitle}
                  className="font-mono text-[11px] tabular-nums text-[var(--vl-text-muted)]"
                >
                  {t('globalSearch.summary', {
                    hits: data.totalHits,
                    duration: formatElapsedMs(data.durationMs, false)
                  })}
                </span>
              )}
            </div>
          ) : !searching ? (
            <span
              title={scopeTitle}
              className="font-mono text-[11px] tabular-nums text-[var(--vl-text-muted)]"
            >
              {t('globalSearch.scopeFiles', { count: scopeMeta.totalFiles })}
            </span>
          ) : null}
        </div>

        {searching && (
          <div className="space-y-1 pt-0.5">
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--vl-text-muted)]">
              <span className="truncate font-mono">
                {progress
                  ? t('globalSearch.scanningFile', {
                      scanned: progress.scannedFiles,
                      total: progress.totalFiles,
                      file: progress.currentFile
                    })
                  : t('globalSearch.preparing')}
              </span>
              {progress && (
                <span className="shrink-0 font-mono tabular-nums">
                  {t('globalSearch.progressHits', { count: progress.totalHits })}
                </span>
              )}
            </div>
            <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--vl-surface-2)]">
              <div
                className="h-full rounded-full transition-[width] duration-150"
                style={{
                  width: `${Math.max(progressPercent, 6)}%`,
                  backgroundColor: 'var(--vl-accent)'
                }}
              />
            </div>
          </div>
        )}

        {!searching && !error && guardNotices.length > 0 && (
          <div
            className="flex items-start gap-1.5 rounded-md px-2.5 py-1.5 text-[11px]"
            style={{
              backgroundColor: 'var(--vl-warn-bg)',
              color: 'var(--vl-warn)'
            }}
          >
            <WarningCircle size={13} className="mt-[1px] shrink-0" />
            <span>{guardNotices.join(' · ')}</span>
          </div>
        )}
      </div>

      {error ? (
        <div className="p-4 text-xs" style={{ color: 'var(--vl-erro)' }}>
          {error}
        </div>
      ) : !data && !searching ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center text-xs text-[var(--vl-text-muted)]">
          <FileMagnifyingGlass size={30} className="mb-2 opacity-40" />
          <p>{t('globalSearch.idleHint')}</p>
        </div>
      ) : searching && (!data || visibleEntries.length === 0) ? (
        <div className="space-y-2 p-4">
          {[1, 2, 3, 4].map((n) => (
            <div key={n} className="h-12 animate-pulse rounded-md bg-[var(--vl-surface-2)]" />
          ))}
        </div>
      ) : visibleEntries.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center text-xs text-[var(--vl-text-muted)]">
          <FileMagnifyingGlass size={28} className="mb-2 opacity-40" />
          <p>
            {t('globalSearch.empty', {
              range: t(DAY_LABEL_KEYS[data?.days ?? days])
            })}
          </p>
        </div>
      ) : (
        <VirtualLogList
          entries={visibleEntries}
          resetKey={`${data?.searchId ?? ''}:${activeFileFilter ?? 'all'}:${sortOrder}`}
          renderRow={renderRow}
        />
      )}
    </SlideOverDrawer>
  )
}
