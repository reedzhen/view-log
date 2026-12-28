import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { getEntryRawText, isValidRegex } from '../../../shared/logEntry'
import { MAX_PINNED_FIELDS } from '../../../shared/logFields'
import {
  appendExcludeTerm,
  appendPositiveTerm,
  buildRemoteSearchTerms,
  formatPositiveQuery,
  matchesAllTerms,
  matchesExcludeTerms,
  parseSearchQuery,
  setLevelsInQuery,
  toggleLevelInQuery,
  type FieldPickMode,
  type SearchCondition
} from '../../../shared/searchQuery'
import {
  extractEntryTimeProbe,
  findClosestEntryBySeconds,
  formatSecondsOfDay,
  isEntryInTimeRange,
  parseEntrySecondsOfDay,
  resolveTimeJumpScale
} from '../../../shared/timeline'
import {
  isCancelledIpcError,
  type ChunkResponse,
  type LogEntry,
  type LogFileItem,
  type LogLevel,
  type SearchResponse,
  type TimeJumpStatus
} from '../../../shared/types'
import type { ActiveTimeBucket } from '../components/TimelineSparkline'
import type { VirtualLogListHandle } from '../components/VirtualLogList'
import { cleanIpcError } from '../utils/format'

const CHUNK_SIZE = 256 * 1024
export const MAX_BROWSE_ENTRIES = 1500

interface ChunkMeta {
  startOffset: number
  endOffset: number
  hasMoreBefore: boolean
  hasMoreAfter: boolean
  startLine: number
  endLine: number
  approximateLineNumbers?: boolean
}

function buildChunkMeta(res: ChunkResponse): ChunkMeta {
  const meta: ChunkMeta = {
    startOffset: res.startOffset,
    endOffset: res.endOffset,
    hasMoreBefore: res.hasMoreBefore,
    hasMoreAfter: res.hasMoreAfter,
    startLine: res.startLine,
    endLine: res.approximateLineNumbers ? 0 : res.endLine
  }
  if (res.approximateLineNumbers) meta.approximateLineNumbers = true
  return meta
}

interface UseLogWorkspaceOptions {
  selectedFile: LogFileItem | null
  tailMode: boolean
  tailEntries: LogEntry[]
  defaultSortOrder: 'asc' | 'desc'
  logListRef: RefObject<VirtualLogListHandle | null>
  setViewError: (msg: string | null) => void
  onRecordRecentSearch: (cond: SearchCondition) => void
}

export function useLogWorkspace({
  selectedFile,
  tailMode,
  tailEntries,
  defaultSortOrder,
  logListRef,
  setViewError,
  onRecordRecentSearch
}: UseLogWorkspaceOptions) {
  const [chunkMeta, setChunkMeta] = useState<ChunkMeta | null>(null)
  const [browseState, setBrowseState] = useState<{
    entries: LogEntry[]
    trimmedNewer: boolean
    trimmedOlder: boolean
  }>({
    entries: [],
    trimmedNewer: false,
    trimmedOlder: false
  })
  const [busyKind, setBusyKind] = useState<'idle' | 'initial' | 'earlier' | 'later' | 'jump'>('idle')
  const logsLoading = busyKind === 'initial'
  const loadingEarlier = busyKind === 'earlier'
  const loadingLater = busyKind === 'later'
  const jumpingTime = busyKind === 'jump'
  const [fileTimeSpan, setFileTimeSpan] = useState<{ start: string; end: string } | null>(null)
  const [pinnedFields, setPinnedFields] = useState<string[]>([])

  const selectedFilePath = selectedFile?.relativePath ?? ''
  useEffect(() => {
    setPinnedFields([])
    setFileTimeSpan(null)
  }, [selectedFilePath])

  const [query, setQuery] = useState('')
  const [submittedHighlight, setSubmittedHighlight] = useState<string | string[]>('')
  const deferredQuery = useDeferredValue(query)
  const [isRegex, setIsRegex] = useState(false)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>(defaultSortOrder)
  // `null` = auto (only stacks with hits open); the toolbar button sets an explicit expand / collapse
  const [allStacksExpanded, setAllStacksExpanded] = useState<boolean | null>(null)
  const [searchResult, setSearchResult] = useState<SearchResponse | null>(null)
  const [searching, setSearching] = useState(false)
  const [activeTimeBucket, setActiveTimeBucket] = useState<ActiveTimeBucket | null>(null)

  const chunkReqSeqRef = useRef(0)
  const searchReqSeqRef = useRef(0)
  const filteredBrowseRef = useRef<LogEntry[]>([])

  const snap = {
    selectedFile,
    tailMode,
    query,
    isRegex,
    caseSensitive,
    sortOrder,
    chunkMeta,
    browseEntries: browseState.entries,
    trimmedNewer: browseState.trimmedNewer,
    trimmedOlder: browseState.trimmedOlder,
    browseCount: browseState.entries.length,
    loadingEarlier,
    loadingLater,
    jumpingTime,
    searchResult
  }
  const latestRef = useRef(snap)
  latestRef.current = snap

  const clearSearch = useCallback(
    (clearInputs = false) => {
      searchReqSeqRef.current++
      setSearching(false)
      setSearchResult(null)
      setSubmittedHighlight('')
      setActiveTimeBucket(null)
      if (clearInputs) {
        setQuery('')
        setViewError(null)
      }
    },
    [setViewError]
  )

  const cancelPendingRequests = useCallback(() => {
    chunkReqSeqRef.current++
    searchReqSeqRef.current++
  }, [])

  const setBrowseEntries = useCallback((entries: LogEntry[]) => {
    setChunkMeta(null)
    setBrowseState({ entries, trimmedNewer: false, trimmedOlder: false })
  }, [])

  const resetAllWorkspaceLogs = useCallback(() => {
    chunkReqSeqRef.current++
    setBusyKind('idle')
    setFileTimeSpan(null)
    setPinnedFields([])
    setChunkMeta(null)
    setBrowseState({ entries: [], trimmedNewer: false, trimmedOlder: false })
    clearSearch(true)
  }, [clearSearch])

  const togglePinField = useCallback((field: string) => {
    setPinnedFields((prev) => {
      if (prev.includes(field)) return prev.filter((f) => f !== field)
      if (prev.length >= MAX_PINNED_FIELDS) return prev
      return [...prev, field]
    })
  }, [])

  const loadFileTailChunk = useCallback(
    async (file: LogFileItem) => {
      const reqSeq = ++chunkReqSeqRef.current
      clearSearch(false)
      setBusyKind('initial')
      setViewError(null)
      try {
        const res = await window.viewLog.readChunk({
          file: file.relativePath,
          fromEnd: true,
          limitBytes: CHUNK_SIZE
        })
        if (reqSeq !== chunkReqSeqRef.current) return
        setChunkMeta(buildChunkMeta(res))
        setBrowseState({ entries: res.entries, trimmedNewer: false, trimmedOlder: false })
        logListRef.current?.scrollToTop()
      } catch (err) {
        if (reqSeq !== chunkReqSeqRef.current || isCancelledIpcError(err)) return
        setViewError(cleanIpcError(err))
        setChunkMeta(null)
        setBrowseState({ entries: [], trimmedNewer: false, trimmedOlder: false })
      } finally {
        if (reqSeq === chunkReqSeqRef.current) setBusyKind('idle')
      }
    },
    [clearSearch, logListRef, setViewError]
  )

  const reloadTailChunkIfEmpty = useCallback(
    (file: LogFileItem | null) => {
      const cur = latestRef.current
      if (!cur.tailMode && file && cur.chunkMeta === null && cur.browseCount === 0) {
        void loadFileTailChunk(file)
      }
    },
    [loadFileTailChunk]
  )

  const executeRemoteSearch = useCallback(
    async (override?: {
      file?: LogFileItem
      query?: string
      isRegex?: boolean
      caseSensitive?: boolean
      sortOrder?: 'asc' | 'desc'
      targetEntry?: { id: string; startLine: number }
    }): Promise<string | null> => {
      const cur = latestRef.current
      const targetFile = override?.file ?? cur.selectedFile
      if (!targetFile) return null
      const rawQ = (override?.query ?? cur.query).trim()
      const rx = override?.isRegex ?? cur.isRegex
      const cs = override?.caseSensitive ?? cur.caseSensitive
      const order = override?.sortOrder ?? cur.sortOrder
      const { parsed, query: primary, extraTerms, excludeTerms, levels: lvls } =
        buildRemoteSearchTerms(rawQ, rx)

      const reqSeq = ++searchReqSeqRef.current
      setActiveTimeBucket(null)
      if (!primary && lvls.length === 0 && !excludeTerms) {
        setSearchResult(null)
        setSubmittedHighlight('')
        setSearching(false)
        reloadTailChunkIfEmpty(targetFile)
        return null
      }
      if (primary && rx && !isValidRegex(primary)) {
        setSearching(false)
        return null
      }

      if (primary || excludeTerms) {
        onRecordRecentSearch({ query: rawQ, isRegex: rx, caseSensitive: cs })
      }

      setSearching(true)
      setViewError(null)
      setSubmittedHighlight(rx ? primary : parsed.positiveTerms)
      try {
        const res = await window.viewLog.searchLogs({
          file: targetFile.relativePath,
          query: primary,
          extraTerms,
          excludeTerms,
          isRegex: rx,
          caseSensitive: cs,
          levels: lvls,
          sortOrder: order,
          maxMatches: 300
        })
        if (reqSeq !== searchReqSeqRef.current) return null
        setSearchResult(res)
        // A new search shows its hits again even after "collapse all" on the previous results
        setAllStacksExpanded((v) => (v === false ? null : v))
        const target = override?.targetEntry
        const matched = target
          ? res.entries.find((e) => e.id === target.id || e.startLine === target.startLine)
          : undefined
        if (!matched) {
          logListRef.current?.scrollToTop()
        }
        return matched?.id ?? null
      } catch (err) {
        if (reqSeq !== searchReqSeqRef.current || isCancelledIpcError(err)) return null
        setViewError(cleanIpcError(err))
        return null
      } finally {
        if (reqSeq === searchReqSeqRef.current) setSearching(false)
      }
    },
    [logListRef, onRecordRecentSearch, reloadTailChunkIfEmpty, setViewError]
  )

  const loadAdjacentChunk = useCallback(
    async (direction: 'earlier' | 'later'): Promise<void> => {
      const cur = latestRef.current
      const prevMeta = cur.chunkMeta
      const isEarlier = direction === 'earlier'
      if (
        !cur.selectedFile ||
        !prevMeta ||
        (isEarlier ? !prevMeta.hasMoreBefore : !prevMeta.hasMoreAfter) ||
        cur.loadingEarlier ||
        cur.loadingLater
      ) {
        return
      }
      const reqSeq = ++chunkReqSeqRef.current
      setBusyKind(direction)
      setViewError(null)
      try {
        const nextOffset = isEarlier ? Math.max(0, prevMeta.startOffset - CHUNK_SIZE) : prevMeta.endOffset
        const res = await window.viewLog.readChunk({
          file: cur.selectedFile.relativePath,
          offset: nextOffset,
          limitBytes: isEarlier ? prevMeta.startOffset - nextOffset : CHUNK_SIZE,
          fromEnd: false,
          knownEndLine:
            isEarlier && !prevMeta.approximateLineNumbers ? prevMeta.startLine : undefined,
          knownStartLine:
            !isEarlier && !prevMeta.approximateLineNumbers && prevMeta.endLine > 0
              ? prevMeta.endLine + 1
              : undefined,
          skipLineCount: prevMeta.approximateLineNumbers || undefined
        })
        if (reqSeq !== chunkReqSeqRef.current) return
        const freshCur = latestRef.current
        const latestMeta = freshCur.chunkMeta ?? prevMeta
        const seen = new Set(freshCur.browseEntries.map((e) => e.id))
        const added = res.entries.filter((e) => !seen.has(e.id))
        const combined = isEarlier
          ? [...added, ...freshCur.browseEntries]
          : [...freshCur.browseEntries, ...added]
        const didTrim = combined.length > MAX_BROWSE_ENTRIES
        const nextEntries = didTrim
          ? isEarlier
            ? combined.slice(0, MAX_BROWSE_ENTRIES)
            : combined.slice(combined.length - MAX_BROWSE_ENTRIES)
          : combined
        const approx = Boolean(latestMeta.approximateLineNumbers || res.approximateLineNumbers)

        setBrowseState({
          entries: nextEntries,
          trimmedNewer: isEarlier ? didTrim || freshCur.trimmedNewer : false,
          trimmedOlder: isEarlier ? false : didTrim || freshCur.trimmedOlder
        })
        setChunkMeta({
          ...latestMeta,
          ...(isEarlier
            ? {
                startOffset: res.startOffset,
                hasMoreBefore: res.hasMoreBefore,
                hasMoreAfter: didTrim ? false : latestMeta.hasMoreAfter,
                startLine: res.startLine,
                endLine: approx ? 0 : latestMeta.endLine
              }
            : {
                endOffset: res.endOffset,
                hasMoreBefore: didTrim ? false : latestMeta.hasMoreBefore,
                hasMoreAfter: res.hasMoreAfter,
                endLine: approx ? 0 : res.endLine
              }),
          approximateLineNumbers: approx || undefined
        })
      } catch (err) {
        if (reqSeq !== chunkReqSeqRef.current || isCancelledIpcError(err)) return
        setViewError(cleanIpcError(err))
      } finally {
        if (reqSeq === chunkReqSeqRef.current) setBusyKind('idle')
      }
    },
    [setViewError]
  )

  const handleLoadEarlier = useCallback(() => loadAdjacentChunk('earlier'), [loadAdjacentChunk])
  const handleLoadLater = useCallback(() => loadAdjacentChunk('later'), [loadAdjacentChunk])

  const handleJumpToStart = useCallback(async (): Promise<void> => {
    const cur = latestRef.current
    if (!cur.selectedFile) return
    const reqSeq = ++chunkReqSeqRef.current
    clearSearch(false)
    setBusyKind('jump')
    setViewError(null)
    try {
      const res = await window.viewLog.readChunk({
        file: cur.selectedFile.relativePath,
        offset: 0,
        limitBytes: CHUNK_SIZE,
        fromEnd: false
      })
      if (reqSeq !== chunkReqSeqRef.current) return
      setChunkMeta(buildChunkMeta(res))
      setBrowseState({ entries: res.entries, trimmedNewer: false, trimmedOlder: false })
      // In `desc` sort order (newest on top), line 1 is at the bottom of the first chunk
      if (latestRef.current.sortOrder === 'desc') {
        logListRef.current?.scrollToBottom()
      } else {
        logListRef.current?.scrollToTop()
      }
    } catch (err) {
      if (reqSeq !== chunkReqSeqRef.current || isCancelledIpcError(err)) return
      setViewError(cleanIpcError(err))
    } finally {
      if (reqSeq === chunkReqSeqRef.current) setBusyKind('idle')
    }
  }, [clearSearch, logListRef, setViewError])

  const handleJumpToTime = useCallback(
    async (
      targetSeconds: number
    ): Promise<{ ok: boolean; status?: TimeJumpStatus; focusEntryId?: string }> => {
      const cur = latestRef.current
      if (!cur.selectedFile || cur.tailMode || cur.selectedFile.isGzip) {
        return { ok: false }
      }

      // Fast 0-RTT path only when the entire un-trimmed file is already loaded in browse memory
      const visibleBrowse = filteredBrowseRef.current
      if (
        !cur.searchResult &&
        cur.chunkMeta &&
        !cur.chunkMeta.hasMoreBefore &&
        !cur.chunkMeta.hasMoreAfter &&
        !cur.trimmedNewer &&
        !cur.trimmedOlder &&
        visibleBrowse.length > 0
      ) {
        setActiveTimeBucket(null)
        let firstProbe = null
        let lastProbe = null
        for (const e of visibleBrowse) {
          const probe = extractEntryTimeProbe(e)
          if (!probe) continue
          if (!firstProbe) firstProbe = probe
          lastProbe = probe
        }
        if (!firstProbe || !lastProbe) return { ok: false, status: 'no_timestamps' }
        setFileTimeSpan({
          start: formatSecondsOfDay(firstProbe.sec, true),
          end: formatSecondsOfDay(lastProbe.sec, true)
        })
        const { boundaryStatus } = resolveTimeJumpScale(firstProbe, lastProbe, targetSeconds)
        const focusEntry =
          boundaryStatus === 'before_start'
            ? visibleBrowse[0]
            : boundaryStatus === 'after_end'
              ? visibleBrowse[visibleBrowse.length - 1]
              : findClosestEntryBySeconds(visibleBrowse, targetSeconds)
        if (!focusEntry) return { ok: false, status: 'no_timestamps' }
        return { ok: true, status: boundaryStatus, focusEntryId: focusEntry.id }
      }

      const reqSeq = ++chunkReqSeqRef.current
      setBusyKind('jump')
      setViewError(null)
      try {
        const res = await window.viewLog.jumpToTime({
          file: cur.selectedFile.relativePath,
          targetSeconds,
          limitBytes: CHUNK_SIZE
        })
        if (reqSeq !== chunkReqSeqRef.current) return { ok: false }
        if (res.fileTimeSpan) setFileTimeSpan(res.fileTimeSpan)
        if (res.status === 'no_timestamps') {
          return { ok: false, status: 'no_timestamps' }
        }
        clearSearch(false)
        setChunkMeta(buildChunkMeta(res))
        setBrowseState({ entries: res.entries, trimmedNewer: false, trimmedOlder: false })
        return {
          ok: true,
          status: res.status,
          focusEntryId: res.focusEntryId
        }
      } catch (err) {
        if (reqSeq !== chunkReqSeqRef.current || isCancelledIpcError(err)) return { ok: false }
        setViewError(cleanIpcError(err))
        return { ok: false }
      } finally {
        if (reqSeq === chunkReqSeqRef.current) setBusyKind('idle')
      }
    },
    [clearSearch, setViewError]
  )

  const syncRemoteAfterFilterEdit = useCallback(
    (
      override: {
        query?: string
        isRegex?: boolean
        caseSensitive?: boolean
      },
      clearWhenEmpty = false
    ) => {
      const cur = latestRef.current
      if (cur.tailMode) return
      const nextQ = override.query ?? cur.query
      const nextRx = override.isRegex ?? cur.isRegex
      const parsed = parseSearchQuery(nextQ, nextRx)
      if (parsed.query || parsed.levels.length > 0 || parsed.excludeTerms.length > 0) {
        void executeRemoteSearch(override)
      } else if (clearWhenEmpty) {
        clearSearch(false)
        reloadTailChunkIfEmpty(cur.selectedFile)
      }
    },
    [clearSearch, executeRemoteSearch, reloadTailChunkIfEmpty]
  )

  const handleClearSearch = useCallback(() => {
    const cur = latestRef.current
    clearSearch(true)
    reloadTailChunkIfEmpty(cur.selectedFile)
  }, [clearSearch, reloadTailChunkIfEmpty])

  const handleToggleLevel = useCallback(
    (level: LogLevel): void => {
      const cur = latestRef.current
      if (cur.isRegex && cur.query.trim()) return
      const nextQuery = toggleLevelInQuery(cur.query, cur.isRegex, level)
      if (cur.isRegex) setIsRegex(false)
      setQuery(nextQuery)
      setActiveTimeBucket(null)
      syncRemoteAfterFilterEdit({ query: nextQuery, isRegex: false }, true)
    },
    [syncRemoteAfterFilterEdit]
  )

  const handleToggleRegex = useCallback((): void => {
    const next = !latestRef.current.isRegex
    setIsRegex(next)
    syncRemoteAfterFilterEdit({ isRegex: next }, true)
  }, [syncRemoteAfterFilterEdit])

  const handleToggleCaseSensitive = useCallback((): void => {
    const next = !latestRef.current.caseSensitive
    setCaseSensitive(next)
    syncRemoteAfterFilterEdit({ caseSensitive: next })
  }, [syncRemoteAfterFilterEdit])

  const handleToggleSortOrder = useCallback((): void => {
    const cur = latestRef.current
    const next = cur.sortOrder === 'desc' ? 'asc' : 'desc'
    setSortOrder(next)
    if (cur.searchResult) {
      setSearchResult({ ...cur.searchResult, entries: [...cur.searchResult.entries].reverse() })
    }
  }, [])

  const recordRecentIfValid = useCallback(
    (rawQuery: string, rx: boolean, cs: boolean): void => {
      const q = rawQuery.trim()
      if (!q) return
      const parsed = parseSearchQuery(q, rx)
      if (!parsed.query && parsed.excludeTerms.length === 0) return
      if (rx && !isValidRegex(q)) return
      onRecordRecentSearch({ query: q, isRegex: rx, caseSensitive: cs })
    },
    [onRecordRecentSearch]
  )

  const applyPresetSearch = useCallback(
    (keyword: string, opts: { caseSensitive: boolean; isRegex?: boolean }): void => {
      const rx = opts.isRegex ?? false
      setQuery(keyword)
      setIsRegex(rx)
      setCaseSensitive(opts.caseSensitive)
      setActiveTimeBucket(null)
      if (!latestRef.current.tailMode) {
        void executeRemoteSearch({
          query: keyword,
          isRegex: rx,
          caseSensitive: opts.caseSensitive
        })
      } else {
        recordRecentIfValid(keyword, rx, opts.caseSensitive)
      }
    },
    [executeRemoteSearch, recordRecentIfValid]
  )

  const handlePickFieldValue = useCallback(
    (term: string, mode: FieldPickMode = 'replace') => {
      const cur = latestRef.current
      if (mode === 'exclude') {
        applyPresetSearch(appendExcludeTerm(cur.query, cur.isRegex, term), {
          caseSensitive: cur.caseSensitive
        })
      } else if (mode === 'append') {
        applyPresetSearch(appendPositiveTerm(cur.query, cur.isRegex, term), {
          caseSensitive: cur.caseSensitive
        })
      } else {
        applyPresetSearch(formatPositiveQuery(term), { caseSensitive: true })
      }
    },
    [applyPresetSearch]
  )

  const handleApplyRecentSearch = useCallback(
    (item: SearchCondition) =>
      applyPresetSearch(item.query, { caseSensitive: item.caseSensitive, isRegex: item.isRegex }),
    [applyPresetSearch]
  )

  const handleSubmitSearch = useCallback(() => {
    const cur = latestRef.current
    if (cur.tailMode) {
      recordRecentIfValid(cur.query, cur.isRegex, cur.caseSensitive)
      return
    }
    void executeRemoteSearch()
  }, [executeRemoteSearch, recordRecentIfValid])

  const handleApplyIssueFilter = useCallback(
    (keyword: string, level: LogLevel) =>
      applyPresetSearch(setLevelsInQuery(formatPositiveQuery(keyword), false, [level]), {
        caseSensitive: false
      }),
    [applyPresetSearch]
  )

  const applySearchForFile = useCallback(
    async (
      file: LogFileItem,
      opts: { query: string; isRegex: boolean; caseSensitive: boolean },
      targetEntry?: { id: string; startLine: number }
    ): Promise<string | null> => {
      resetAllWorkspaceLogs()
      setQuery(opts.query)
      setIsRegex(opts.isRegex)
      setCaseSensitive(opts.caseSensitive)
      return executeRemoteSearch({
        file,
        query: opts.query,
        isRegex: opts.isRegex,
        caseSensitive: opts.caseSensitive,
        targetEntry
      })
    },
    [executeRemoteSearch, resetAllWorkspaceLogs]
  )

  const handleSelectTimeBucket = useCallback(
    (bucket: ActiveTimeBucket | null) => {
      setActiveTimeBucket(bucket)
      logListRef.current?.scrollToTop()
    },
    [logListRef]
  )

  const parsedQuery = useMemo(() => parseSearchQuery(query, isRegex), [query, isRegex])
  const parsedDeferredQuery = useMemo(
    () => parseSearchQuery(deferredQuery, isRegex),
    [deferredQuery, isRegex]
  )
  const excludeTermsKey = parsedDeferredQuery.excludeTerms.join('\0')
  const stableDeferredExcludeTerms = useMemo(
    () => parsedDeferredQuery.excludeTerms,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [excludeTermsKey]
  )

  const filteredBrowseEntries = useMemo(() => {
    if (stableDeferredExcludeTerms.length === 0) return browseState.entries
    return browseState.entries.filter(
      (entry) => !matchesExcludeTerms(getEntryRawText(entry), stableDeferredExcludeTerms, caseSensitive)
    )
  }, [browseState.entries, stableDeferredExcludeTerms, caseSensitive])
  filteredBrowseRef.current = filteredBrowseEntries

  const sortedBrowseEntries = useMemo(
    () => (sortOrder === 'desc' ? [...filteredBrowseEntries].reverse() : filteredBrowseEntries),
    [filteredBrowseEntries, sortOrder]
  )

  const sparklineSourceEntries = useMemo(() => {
    if (tailMode) return tailEntries
    return searchResult ? searchResult.entries : filteredBrowseEntries
  }, [tailMode, tailEntries, searchResult, filteredBrowseEntries])

  const invalidRegex = isRegex && !isValidRegex(deferredQuery)
  const tailInvalidRegex = tailMode && invalidRegex

  const displayedEntries = useMemo(() => {
    let base: LogEntry[]
    if (tailMode) {
      const q = parsedDeferredQuery.query
      const positiveTerms = parsedDeferredQuery.positiveTerms
      const excludes = parsedDeferredQuery.excludeTerms
      const levelSet =
        parsedDeferredQuery.levels.length > 0 ? new Set(parsedDeferredQuery.levels) : null
      let compiledRx: RegExp | null = null
      if (q && isRegex) {
        if (tailInvalidRegex) return []
        try {
          compiledRx = new RegExp(q, caseSensitive ? '' : 'i')
        } catch {
          return []
        }
      }

      base = tailEntries.filter((entry) => {
        if (levelSet && !levelSet.has(entry.level)) return false
        if (!q && excludes.length === 0) return true
        const fullText = getEntryRawText(entry)
        if (excludes.length > 0 && matchesExcludeTerms(fullText, excludes, caseSensitive)) {
          return false
        }
        if (!q) return true
        if (compiledRx) return compiledRx.test(fullText)
        return matchesAllTerms(fullText, positiveTerms, caseSensitive)
      })
    } else if (searchResult) {
      base = searchResult.entries
    } else {
      base = sortedBrowseEntries
    }

    return activeTimeBucket ? base.filter((entry) => isEntryInTimeRange(entry, activeTimeBucket)) : base
  }, [
    tailMode,
    tailEntries,
    tailInvalidRegex,
    searchResult,
    sortedBrowseEntries,
    parsedDeferredQuery,
    isRegex,
    caseSensitive,
    activeTimeBucket
  ])

  const { latestKnownSeconds, loadedCrossesMidnight } = useMemo(() => {
    let earliest: number | null = null
    let latest: number | null = null
    for (let i = 0; i < browseState.entries.length; i++) {
      const sec = parseEntrySecondsOfDay(browseState.entries[i])
      if (sec !== null) {
        earliest = sec
        break
      }
    }
    for (let i = browseState.entries.length - 1; i >= 0; i--) {
      const sec = parseEntrySecondsOfDay(browseState.entries[i])
      if (sec !== null) {
        latest = sec
        break
      }
    }
    return {
      latestKnownSeconds: latest,
      loadedCrossesMidnight: earliest !== null && latest !== null && earliest > latest
    }
  }, [browseState.entries])

  const crossesMidnight = fileTimeSpan
    ? fileTimeSpan.start > fileTimeSpan.end
    : loadedCrossesMidnight

  const selectedLevelsKey = parsedQuery.levels.join(',')
  const selectedLevels = useMemo(() => parsedQuery.levels, [selectedLevelsKey])

  return {
    chunkMeta,
    trimmedNewerEntries: browseState.trimmedNewer,
    trimmedOlderEntries: browseState.trimmedOlder,
    logsLoading,
    loadingEarlier,
    loadingLater,
    jumpingTime,
    fileTimeSpan,
    latestKnownSeconds,
    crossesMidnight,
    pinnedFields,
    togglePinField,
    query,
    setQuery,
    parsedQuery,
    isRegex,
    invalidRegex,
    caseSensitive,
    selectedLevels,
    sortOrder,
    setSortOrder,
    allStacksExpanded,
    setAllStacksExpanded,
    searchResult,
    searching,
    activeTimeBucket,
    sparklineSourceEntries,
    displayedEntries,
    tailInvalidRegex,
    activeHighlightQuery: tailMode
      ? isRegex
        ? parsedDeferredQuery.query
        : parsedDeferredQuery.positiveTerms
      : submittedHighlight,
    clearSearch,
    cancelPendingRequests,
    setBrowseEntries,
    resetAllWorkspaceLogs,
    loadFileTailChunk,
    executeRemoteSearch,
    handleSubmitSearch,
    handleLoadEarlier,
    handleLoadLater,
    handleJumpToTime,
    handleJumpToStart,
    handleClearSearch,
    handleToggleLevel,
    handleToggleRegex,
    handleToggleCaseSensitive,
    handleToggleSortOrder,
    handleApplyIssueFilter,
    handlePickFieldValue,
    handleApplyRecentSearch,
    applySearchForFile,
    handleSelectTimeBucket
  }
}
