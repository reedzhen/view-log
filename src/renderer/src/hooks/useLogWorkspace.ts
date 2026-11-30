import { useCallback, useDeferredValue, useMemo, useRef, useState, type RefObject } from 'react'
import { getEntryRawText, isValidRegex } from '../../../shared/logEntry'
import {
  matchesExcludeTerms,
  parseSearchQuery,
  removeExcludeTermFromQuery
} from '../../../shared/searchQuery'
import { isEntryInTimeRange } from '../../../shared/timeline'
import {
  isCancelledIpcError,
  type LogEntry,
  type LogFileItem,
  type LogLevel,
  type SearchResponse
} from '../../../shared/types'
import type { ActiveTimeBucket } from '../components/TimelineSparkline'
import type { VirtualLogListHandle } from '../components/VirtualLogList'
import { cleanIpcError } from '../utils/format'

const CHUNK_SIZE = 256 * 1024
export const MAX_BROWSE_ENTRIES = 1500

export interface ChunkMeta {
  startOffset: number
  hasMoreBefore: boolean
  startLine: number
}

interface UseLogWorkspaceOptions {
  selectedFile: LogFileItem | null
  tailMode: boolean
  tailEntries: LogEntry[]
  defaultSortOrder: 'asc' | 'desc'
  logListRef: RefObject<VirtualLogListHandle | null>
  setViewError: (msg: string | null) => void
}

export function useLogWorkspace({
  selectedFile,
  tailMode,
  tailEntries,
  defaultSortOrder,
  logListRef,
  setViewError
}: UseLogWorkspaceOptions) {
  const [chunkMeta, setChunkMeta] = useState<ChunkMeta | null>(null)
  const [browseState, setBrowseState] = useState<{ entries: LogEntry[]; trimmedNewer: boolean }>({
    entries: [],
    trimmedNewer: false
  })
  const [logsLoading, setLogsLoading] = useState(false)
  const [loadingEarlier, setLoadingEarlier] = useState(false)

  const [query, setQuery] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [isRegex, setIsRegex] = useState(false)
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [selectedLevels, setSelectedLevels] = useState<LogLevel[]>([])
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>(defaultSortOrder)
  // `null` = auto (only stacks with hits open); the toolbar button sets an explicit expand / collapse
  const [allStacksExpanded, setAllStacksExpanded] = useState<boolean | null>(null)
  const [searchResult, setSearchResult] = useState<SearchResponse | null>(null)
  const [searching, setSearching] = useState(false)
  const [activeTimeBucket, setActiveTimeBucket] = useState<ActiveTimeBucket | null>(null)

  const chunkReqSeqRef = useRef(0)
  const searchReqSeqRef = useRef(0)

  const snap = {
    selectedFile,
    tailMode,
    query,
    selectedLevels,
    isRegex,
    caseSensitive,
    sortOrder,
    chunkMeta,
    browseCount: browseState.entries.length,
    loadingEarlier,
    searchResult
  }
  const latestRef = useRef(snap)
  latestRef.current = snap

  const clearSearch = useCallback(
    (clearInputs = false) => {
      searchReqSeqRef.current++
      setSearching(false)
      setSearchResult(null)
      setSubmittedQuery('')
      setActiveTimeBucket(null)
      if (clearInputs) {
        setQuery('')
        setSelectedLevels([])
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
    setBrowseState({ entries, trimmedNewer: false })
  }, [])

  const resetAllWorkspaceLogs = useCallback(() => {
    chunkReqSeqRef.current++
    setLogsLoading(false)
    setLoadingEarlier(false)
    setChunkMeta(null)
    setBrowseState({ entries: [], trimmedNewer: false })
    clearSearch(true)
  }, [clearSearch])

  const loadFileTailChunk = useCallback(
    async (file: LogFileItem) => {
      const reqSeq = ++chunkReqSeqRef.current
      clearSearch(false)
      setLogsLoading(true)
      setLoadingEarlier(false)
      setViewError(null)
      try {
        const res = await window.viewLog.readChunk({
          file: file.relativePath,
          fromEnd: true,
          limitBytes: CHUNK_SIZE
        })
        if (reqSeq !== chunkReqSeqRef.current) return
        setChunkMeta({
          startOffset: res.startOffset,
          hasMoreBefore: res.hasMoreBefore,
          startLine: res.startLine
        })
        setBrowseState({ entries: res.entries, trimmedNewer: false })
        logListRef.current?.scrollToTop()
      } catch (err) {
        if (reqSeq !== chunkReqSeqRef.current || isCancelledIpcError(err)) return
        setViewError(cleanIpcError(err))
        setChunkMeta(null)
        setBrowseState({ entries: [], trimmedNewer: false })
      } finally {
        if (reqSeq === chunkReqSeqRef.current) setLogsLoading(false)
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
      levels?: LogLevel[]
      isRegex?: boolean
      caseSensitive?: boolean
      sortOrder?: 'asc' | 'desc'
      targetEntry?: { id: string; startLine: number }
    }): Promise<string | null> => {
      const cur = latestRef.current
      const targetFile = override?.file ?? cur.selectedFile
      if (!targetFile) return null
      const rawQ = (override?.query ?? cur.query).trim()
      const lvls = override?.levels ?? cur.selectedLevels
      const rx = override?.isRegex ?? cur.isRegex
      const cs = override?.caseSensitive ?? cur.caseSensitive
      const order = override?.sortOrder ?? cur.sortOrder
      const { query: q, excludeTerms: excludes } = parseSearchQuery(rawQ, rx)

      const reqSeq = ++searchReqSeqRef.current
      setActiveTimeBucket(null)
      if (!q && lvls.length === 0 && excludes.length === 0) {
        setSearchResult(null)
        setSubmittedQuery('')
        setSearching(false)
        reloadTailChunkIfEmpty(targetFile)
        return null
      }
      if (q && rx && !isValidRegex(q)) {
        setSearching(false)
        return null
      }

      setSearching(true)
      setViewError(null)
      setSubmittedQuery(q)
      try {
        const res = await window.viewLog.searchLogs({
          file: targetFile.relativePath,
          query: q,
          excludeTerms: excludes.length > 0 ? excludes : undefined,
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
    [logListRef, reloadTailChunkIfEmpty, setViewError]
  )

  const handleLoadEarlier = useCallback(async (): Promise<void> => {
    const cur = latestRef.current
    if (!cur.selectedFile || !cur.chunkMeta?.hasMoreBefore || cur.loadingEarlier) return
    const reqSeq = ++chunkReqSeqRef.current
    setLoadingEarlier(true)
    setViewError(null)
    try {
      const nextOffset = Math.max(0, cur.chunkMeta.startOffset - CHUNK_SIZE)
      const res = await window.viewLog.readChunk({
        file: cur.selectedFile.relativePath,
        offset: nextOffset,
        limitBytes: cur.chunkMeta.startOffset - nextOffset,
        fromEnd: false,
        knownEndLine: cur.chunkMeta.startLine
      })
      if (reqSeq !== chunkReqSeqRef.current) return
      setChunkMeta({
        startOffset: res.startOffset,
        hasMoreBefore: res.hasMoreBefore,
        startLine: res.startLine
      })
      setBrowseState((prev) => {
        const seen = new Set(prev.entries.map((e) => e.id))
        const combined = [...res.entries.filter((e) => !seen.has(e.id)), ...prev.entries]
        return combined.length > MAX_BROWSE_ENTRIES
          ? { entries: combined.slice(0, MAX_BROWSE_ENTRIES), trimmedNewer: true }
          : { entries: combined, trimmedNewer: prev.trimmedNewer }
      })
    } catch (err) {
      if (reqSeq !== chunkReqSeqRef.current || isCancelledIpcError(err)) return
      setViewError(cleanIpcError(err))
    } finally {
      if (reqSeq === chunkReqSeqRef.current) setLoadingEarlier(false)
    }
  }, [setViewError])

  const syncRemoteAfterFilterEdit = useCallback(
    (
      override: {
        query?: string
        levels?: LogLevel[]
        isRegex?: boolean
        caseSensitive?: boolean
      },
      clearWhenEmpty = false
    ) => {
      const cur = latestRef.current
      if (cur.tailMode) return
      const nextQ = override.query ?? cur.query
      const nextRx = override.isRegex ?? cur.isRegex
      const nextLvls = override.levels ?? cur.selectedLevels
      const parsed = parseSearchQuery(nextQ, nextRx)
      if (parsed.query || nextLvls.length > 0 || parsed.excludeTerms.length > 0) {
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
      const next = cur.selectedLevels.includes(level)
        ? cur.selectedLevels.filter((l) => l !== level)
        : [...cur.selectedLevels, level]
      setSelectedLevels(next)
      setActiveTimeBucket(null)
      syncRemoteAfterFilterEdit({ levels: next }, true)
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

  const handleRemoveExcludeTerm = useCallback(
    (term: string): void => {
      const nextQuery = removeExcludeTermFromQuery(latestRef.current.query, term)
      setQuery(nextQuery)
      setActiveTimeBucket(null)
      syncRemoteAfterFilterEdit({ query: nextQuery }, true)
    },
    [syncRemoteAfterFilterEdit]
  )

  const handleToggleSortOrder = useCallback((): void => {
    const cur = latestRef.current
    const next = cur.sortOrder === 'desc' ? 'asc' : 'desc'
    setSortOrder(next)
    if (cur.searchResult) {
      setSearchResult({ ...cur.searchResult, entries: [...cur.searchResult.entries].reverse() })
    }
  }, [])

  const applyPresetSearch = useCallback(
    (keyword: string, opts: { caseSensitive: boolean; levels?: LogLevel[] }): void => {
      setQuery(keyword)
      setIsRegex(false)
      setCaseSensitive(opts.caseSensitive)
      if (opts.levels) setSelectedLevels(opts.levels)
      setActiveTimeBucket(null)
      if (!latestRef.current.tailMode) {
        void executeRemoteSearch({
          query: keyword,
          isRegex: false,
          caseSensitive: opts.caseSensitive,
          levels: opts.levels
        })
      }
    },
    [executeRemoteSearch]
  )

  const handleFilterKeywordInFile = useCallback(
    (keyword: string) => applyPresetSearch(keyword, { caseSensitive: true }),
    [applyPresetSearch]
  )

  const handleApplyIssueFilter = useCallback(
    (keyword: string, level: LogLevel) =>
      applyPresetSearch(keyword, { caseSensitive: false, levels: [level] }),
    [applyPresetSearch]
  )

  const applySearchForFile = useCallback(
    async (
      file: LogFileItem,
      opts: { query: string; isRegex: boolean; caseSensitive: boolean; levels: LogLevel[] },
      targetEntry?: { id: string; startLine: number }
    ): Promise<string | null> => {
      resetAllWorkspaceLogs()
      setQuery(opts.query)
      setIsRegex(opts.isRegex)
      setCaseSensitive(opts.caseSensitive)
      setSelectedLevels(opts.levels)
      return executeRemoteSearch({
        file,
        query: opts.query,
        isRegex: opts.isRegex,
        caseSensitive: opts.caseSensitive,
        levels: opts.levels,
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
      const excludes = parsedDeferredQuery.excludeTerms
      const levelSet = selectedLevels.length > 0 ? new Set(selectedLevels) : null
      let compiledRx: RegExp | null = null
      if (q && isRegex) {
        if (tailInvalidRegex) return []
        try {
          compiledRx = new RegExp(q, caseSensitive ? '' : 'i')
        } catch {
          return []
        }
      }
      const lowerQ = !isRegex && !caseSensitive && q ? q.toLowerCase() : ''

      base = tailEntries.filter((entry) => {
        if (levelSet && !levelSet.has(entry.level)) return false
        if (!q && excludes.length === 0) return true
        const fullText = getEntryRawText(entry)
        if (excludes.length > 0 && matchesExcludeTerms(fullText, excludes, caseSensitive)) {
          return false
        }
        if (!q) return true
        if (compiledRx) return compiledRx.test(fullText)
        return caseSensitive ? fullText.includes(q) : fullText.toLowerCase().includes(lowerQ)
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
    selectedLevels,
    isRegex,
    caseSensitive,
    activeTimeBucket
  ])

  return {
    chunkMeta,
    trimmedNewerEntries: browseState.trimmedNewer,
    logsLoading,
    loadingEarlier,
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
    activeHighlightQuery: tailMode ? parsedDeferredQuery.query : submittedQuery,
    clearSearch,
    cancelPendingRequests,
    setBrowseEntries,
    resetAllWorkspaceLogs,
    loadFileTailChunk,
    executeRemoteSearch,
    handleLoadEarlier,
    handleClearSearch,
    handleToggleLevel,
    handleToggleRegex,
    handleToggleCaseSensitive,
    handleRemoveExcludeTerm,
    handleToggleSortOrder,
    handleFilterKeywordInFile,
    handleApplyIssueFilter,
    applySearchForFile,
    handleSelectTimeBucket
  }
}
