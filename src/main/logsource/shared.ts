import { pickLocaleText } from '../../shared/locale'
import { getEntryRawText } from '../../shared/logEntry'
import { matchesAllTerms, matchesExcludeTerms, pickPrimarySearchTerm } from '../../shared/searchQuery'
import {
  findClosestEntryBySeconds,
  parseEntryTimestampMs,
  type ParsedTimestampMs
} from '../../shared/timeline'
import type {
  AnalyzeFileRequest,
  ChunkRequest,
  ChunkResponse,
  ContextRequest,
  ContextResponse,
  DateGroup,
  FileIssueReport,
  GlobalSearchDays,
  GlobalSearchFileSummary,
  GlobalSearchProgress,
  GlobalSearchRequest,
  GlobalSearchResponse,
  GlobalSearchTruncatedReason,
  LogEntry,
  LogFileItem,
  LogLevel,
  SearchRequest,
  SearchResponse,
  TimeJumpRequest,
  TimeJumpResponse,
  TimeJumpStatus,
  TraceSearchRequest,
  TraceSearchResponse
} from '../../shared/types'
import {
  CANCELLED_SUPERSEDED_MSG,
  filterDateGroupsByDays,
  matchesGlobalSearchDir
} from '../../shared/utils'
import { analyzeLogEntries } from '../parser/issueAnalyzer'
import { isLogHeaderStart, LEVEL_TOKEN_GROUPS, parseRawText } from '../parser/logParser'
import { LogFileAccessError } from '../ssh/shell'
import { RemoteExecTimeoutError } from '../ssh/sshManager'

export const DEFAULT_CHUNK_BYTES = 256 * 1024
export const DEFAULT_MAX_MATCHES = 200
/** Skip full prefix newline scan above 32 MB so time jumps & tail samples stay fast on multi-GB logs. */
export const EXACT_LINE_COUNT_MAX_OFFSET = 32 * 1024 * 1024
/** Skip full prefix newline scan on initial tail-open above 64 MB so multi-GB files open immediately. */
export const INITIAL_OPEN_EXACT_LINE_MAX_OFFSET = 64 * 1024 * 1024
export const TIME_JUMP_PROBE_BYTES = 16 * 1024
const MAX_EXTRA_AND_TERMS = 5

/**
 * Normalize `query` + `extraTerms` into a single selective primary scan pattern and remaining literal AND terms.
 * Single source of truth shared by LocalLogSource, SSHLogSource, and runGlobalSearch.
 */
export function resolveSearchTerms(
  req: Pick<SearchRequest, 'query' | 'extraTerms' | 'excludeTerms' | 'isRegex'>
): { query: string; extraTerms: string[]; excludeTerms: string[] } {
  const rawQuery = req.query.trim()
  const excludeTerms = (req.excludeTerms ?? []).map((t) => t.trim()).filter(Boolean)
  if (req.isRegex) {
    return { query: rawQuery, extraTerms: [], excludeTerms }
  }
  const rawExtra = (req.extraTerms ?? [])
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, MAX_EXTRA_AND_TERMS)
  if (rawExtra.length === 0) {
    return { query: rawQuery, extraTerms: [], excludeTerms }
  }
  const { primary, extra } = pickPrimarySearchTerm([rawQuery, ...rawExtra])
  return { query: primary, extraTerms: extra, excludeTerms }
}

/**
 * Append line numbers of `stackLines` matching any of `extraTerms` into `entry.matchedLines`
 * so multi-term AND hits inside a stack auto-expand and highlight just like primary-term hits.
 */
function recordExtraMatchedLines(
  entry: LogEntry,
  extraTerms: readonly string[],
  caseSensitive: boolean
): void {
  const stack = entry.stackLines
  if (!stack || stack.length === 0 || extraTerms.length === 0 || entry.isJson || entry.endLine <= entry.startLine) return
  const needles = caseSensitive ? extraTerms : extraTerms.map((t) => t.toLowerCase())
  const baseLine = entry.endLine - stack.length + 1
  let set: Set<number> | null = null
  for (let i = 0; i < stack.length; i++) {
    const hay = caseSensitive ? stack[i] : stack[i].toLowerCase()
    if (needles.some((n) => hay.includes(n))) {
      if (!set) set = new Set(entry.matchedLines ?? [])
      set.add(baseLine + i)
    }
  }
  if (set) {
    entry.matchedLines = Array.from(set).sort((a, b) => a - b)
  }
}
/** Shared post-filter check for LocalLogSource and SSHLogSource (level, extra AND terms + stack highlights, excludes). */
export function matchesSearchEntryFilters(
  entry: LogEntry,
  opts: {
    allowedLevels: ReadonlySet<LogLevel> | null
    extraTerms: readonly string[]
    excludeTerms: readonly string[]
    caseSensitive: boolean
  }
): boolean {
  if (opts.allowedLevels && !opts.allowedLevels.has(entry.level)) return false
  if (opts.extraTerms.length === 0 && opts.excludeTerms.length === 0) return true
  const rawText = getEntryRawText(entry)
  if (opts.extraTerms.length > 0) {
    if (!matchesAllTerms(rawText, opts.extraTerms, opts.caseSensitive)) return false
    recordExtraMatchedLines(entry, opts.extraTerms, opts.caseSensitive)
  }
  if (
    opts.excludeTerms.length > 0 &&
    matchesExcludeTerms(rawText, opts.excludeTerms, opts.caseSensitive)
  ) {
    return false
  }
  return true
}

/** Shared tail-line flusher for LocalLogSource and SSHLogSource (splits complete lines, force-flushes >2MB lines). */
export function flushTailPendingLines(
  pending: string,
  file: string,
  startLine: number
): { nextPending: string; nextLineNo: number; entries: LogEntry[]; flushed: boolean } {
  const lastNl = pending.lastIndexOf('\n')
  if (lastNl !== -1) {
    const complete = pending.slice(0, lastNl + 1)
    return {
      nextPending: pending.slice(lastNl + 1),
      nextLineNo: startLine + countNewlinesInString(complete),
      entries: parseRawText(complete, file, startLine),
      flushed: true
    }
  }
  if (pending.length > MAX_TAIL_PENDING_BYTES) {
    return {
      nextPending: '',
      nextLineNo: startLine + 1,
      entries: parseRawText(pending, file, startLine),
      flushed: true
    }
  }
  return { nextPending: pending, nextLineNo: startLine, entries: [], flushed: false }
}

/** Shared chunk boundary trimmer and line-number resolver for LocalLogSource and SSHLogSource. */
export function finalizeChunkResponse(opts: {
  file: string
  payloadBuf: Buffer
  startOffset: number
  totalSize: number
  landedOnBoundary: boolean
  linesBefore: number
  knownEndLine?: number
  knownStartLine?: number
  approximateLineNumbers?: boolean
}): ChunkResponse {
  const {
    file,
    startOffset,
    totalSize,
    landedOnBoundary,
    linesBefore,
    knownEndLine,
    knownStartLine
  } = opts

  // Trim trailing partial line when not at EOF so forward pagination (`handleLoadLater`) resumes cleanly on a line boundary
  let effectiveBuf = opts.payloadBuf
  const rawEndOffset = Math.min(totalSize, startOffset + effectiveBuf.length)
  if (rawEndOffset < totalSize && effectiveBuf.length > 0 && effectiveBuf[effectiveBuf.length - 1] !== 0x0a) {
    const lastNl = effectiveBuf.lastIndexOf(0x0a)
    if (lastNl >= 0) {
      effectiveBuf = effectiveBuf.subarray(0, lastNl + 1)
    }
  }

  const trimmed =
    startOffset > 0
      ? trimLeadingPartialLineFromBuffer(effectiveBuf, startOffset, landedOnBoundary)
      : { text: effectiveBuf.toString('utf8'), startOffset: 0, droppedLeadingLine: false }

  const endsWithNewline = effectiveBuf.length > 0 && effectiveBuf[effectiveBuf.length - 1] === 0x0a
  const newlineCount = countNewlinesInString(trimmed.text)
  const consumedLines = newlineCount + (trimmed.text.length > 0 && !endsWithNewline ? 1 : 0)
  let startLine: number
  let approximate = Boolean(opts.approximateLineNumbers && startOffset > 0)

  if (startOffset === 0) {
    startLine = 1
    approximate = false
  } else if (knownStartLine && knownStartLine >= 1) {
    startLine = knownStartLine + (trimmed.droppedLeadingLine ? 1 : 0)
    approximate = false
  } else if (linesBefore < 0 && knownEndLine && knownEndLine > 1 && endsWithNewline) {
    startLine = Math.max(1, knownEndLine - newlineCount)
    approximate = false
  } else if (linesBefore < 0 || approximate) {
    startLine = 0
    approximate = true
  } else {
    startLine = linesBefore + 1
    if (trimmed.droppedLeadingLine) startLine += 1
  }

  const parsedEntries = parseRawText(trimmed.text, file, startLine > 0 ? startLine : 1)
  const entries = approximate
    ? parsedEntries.map((entry, idx) => ({
        ...entry,
        id: `${file}@${trimmed.startOffset}:${idx}`,
        startLine: 0,
        endLine: 0
      }))
    : parsedEntries

  const endLine = approximate
    ? 0
    : consumedLines > 0
      ? startLine + consumedLines - 1
      : Math.max(0, startLine - 1)
  const endOffset = Math.min(totalSize, startOffset + effectiveBuf.length)
  const response: ChunkResponse = {
    entries,
    startOffset: trimmed.startOffset,
    endOffset,
    hasMoreBefore: trimmed.startOffset > 0,
    hasMoreAfter: endOffset < totalSize,
    startLine,
    endLine
  }
  if (approximate) response.approximateLineNumbers = true
  return response
}

const MAX_TAIL_PENDING_BYTES = 2 * 1024 * 1024

/** Tail window when sampling oversized files; bounds remote IO on multi-GB logs. */
export const TAIL_SAMPLE_WINDOW_BYTES = 8 * 1024 * 1024
export const GLOBAL_SEARCH_GZIP_DECOMPRESS_LIMIT_BYTES = 32 * 1024 * 1024
const GLOBAL_SEARCH_MAX_TOTAL = 200
const GLOBAL_SEARCH_MAX_PER_FILE = 50
const GLOBAL_SEARCH_MAX_GZIP_FILES = 10
const GLOBAL_SEARCH_MAX_GZIP_COMPRESSED_BYTES = 50 * 1024 * 1024
const PREFILTER_BATCH_FILES = 8
const PREFILTER_BATCH_BYTES = 64 * 1024 * 1024

export type BudgetedSearchResponse = SearchResponse & { budgetCapped?: boolean }

export interface GlobalSearchRuntimeOptions {
  onProgress?: (progress: GlobalSearchProgress) => void
  /** Superseded by a newer search or the session closed: abort with a cancellation error. */
  shouldAbort: () => boolean
  /** User pressed stop: return the partial results collected so far. */
  isUserCancelled: () => boolean
}

export interface TailHandle {
  stop: () => void
}

export interface LogSource {
  testConnection(): Promise<{ fileCount: number; fingerprint?: string; groups?: DateGroup[] }>
  listFiles(): Promise<DateGroup[]>
  readChunk(req: ChunkRequest): Promise<ChunkResponse>
  jumpToTime(req: TimeJumpRequest): Promise<TimeJumpResponse>
  readContext(req: ContextRequest): Promise<ContextResponse>
  search(req: SearchRequest): Promise<SearchResponse>
  globalSearch(
    req: GlobalSearchRequest,
    groups: DateGroup[],
    options: GlobalSearchRuntimeOptions
  ): Promise<GlobalSearchResponse>
  cancelGlobalSearch?(): void
  traceSearch(req: TraceSearchRequest): Promise<TraceSearchResponse>
  analyzeFile(req: AnalyzeFileRequest): Promise<FileIssueReport>
  startTail(
    file: string,
    initialLines: number,
    callbacks: {
      onEntries: (entries: LogEntry[]) => void
      onError: (err: Error) => void
      onClose: () => void
    }
  ): Promise<TailHandle>
  close(): void
}

export function emptyChunk(offset = 0, totalSize = offset): ChunkResponse {
  return {
    entries: [],
    startOffset: offset,
    endOffset: offset,
    hasMoreBefore: offset > 0,
    hasMoreAfter: offset < totalSize,
    startLine: 1,
    endLine: 0
  }
}

export function assertTimeJumpNotGzip(filePath: string): void {
  if (filePath.toLowerCase().endsWith('.gz')) {
    throw new Error(
      pickLocaleText(
        '压缩归档文件（.gz）不支持按时间跳转',
        'Time jump is not supported for compressed (.gz) archives'
      )
    )
  }
}

export function buildTimeJumpResponse(
  chunk: ChunkResponse,
  opts: {
    status: TimeJumpStatus
    targetSeconds: number
    fileTimeSpan?: { start: string; end: string }
  }
): TimeJumpResponse {
  const focusEntry =
    opts.status === 'no_timestamps'
      ? null
      : opts.status === 'before_start'
        ? chunk.entries[0] ?? null
        : opts.status === 'after_end'
          ? chunk.entries[chunk.entries.length - 1] ?? null
          : findClosestEntryBySeconds(chunk.entries, opts.targetSeconds)
  const res: TimeJumpResponse = {
    ...chunk,
    status: opts.status
  }
  if (focusEntry) res.focusEntryId = focusEntry.id
  if (opts.fileTimeSpan) res.fileTimeSpan = opts.fileTimeSpan
  return res
}

export function assertTailNotGzip(filePath: string): void {
  if (filePath.toLowerCase().endsWith('.gz')) {
    throw new Error(
      pickLocaleText(
        '压缩归档文件（.gz）不支持实时 Tail 追踪',
        'Live tail is not supported for compressed (.gz) archives'
      )
    )
  }
}

export function buildLevelPattern(levels: LogLevel[]): string {
  const parts: string[] = []
  for (const level of levels) {
    if (level === 'HTTP') {
      parts.push('"(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS) ')
      continue
    }
    const spec = LEVEL_TOKEN_GROUPS[level as keyof typeof LEVEL_TOKEN_GROUPS]
    if (!spec) continue
    const ascii = spec.ascii.join('|')
    const all = [...spec.cjk, ...spec.ascii].join('|')
    parts.push(
      `(\\[|[[:space:]])(${ascii})\\]`,
      `([[:space:].]|^)(${spec.bare.join('|')})([[:space:]:-]|$)`,
      `^(${spec.dotnet.join('|')}):[[:space:]]`,
      `/(${all})([[:space:]]|$)`,
      `\\](${all})`,
      `"(level|lvl|severity|@l)"[[:space:]]*:[[:space:]]*"(${ascii})"`,
      `(^|[[:space:]])(level|lvl|severity|log\\.level)="?(${ascii})"?([[:space:]]|$)`
    )
    if (level === 'ERRO') parts.push('"[[:space:]]+5[0-9]{2}[[:space:]]+([0-9]+|-)')
    else if (level === 'WARN') parts.push('"[[:space:]]+4[0-9]{2}[[:space:]]+([0-9]+|-)')
  }
  return parts.join('|')
}

const MS_PER_DAY = 86_400_000

function compareParsedTimestamps(a: ParsedTimestampMs | null, b: ParsedTimestampMs | null): number {
  if (!a || !b) return 0
  if (a.hasDate === b.hasDate) return a.ms - b.ms
  const aDayMs = ((a.ms % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY
  const bDayMs = ((b.ms % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY
  return aDayMs - bDayMs
}

function mergeTraceEntries(entryLists: LogEntry[][]): LogEntry[] {
  const keyed = entryLists.flat().map((entry) => ({
    entry,
    ts: parseEntryTimestampMs(entry)
  }))
  keyed.sort((a, b) => {
    const tsCmp = compareParsedTimestamps(a.ts, b.ts)
    if (tsCmp !== 0) return tsCmp
    if (a.entry.timestamp && b.entry.timestamp && a.entry.timestamp !== b.entry.timestamp) {
      return a.entry.timestamp.localeCompare(b.entry.timestamp)
    }
    if (a.entry.sourceFile !== b.entry.sourceFile) {
      return a.entry.sourceFile.localeCompare(b.entry.sourceFile)
    }
    return a.entry.startLine - b.entry.startLine
  })
  return keyed.map((k) => k.entry)
}

const TRACE_CONCURRENCY = 4

function countNewlinesInString(text: string): number {
  let count = 0
  let idx = -1
  while ((idx = text.indexOf('\n', idx + 1)) !== -1) {
    count++
  }
  return count
}

export function countRawTextLines(text: string): number {
  if (!text) return 0
  const newlines = countNewlinesInString(text)
  return text.charCodeAt(text.length - 1) === 10 ? newlines : newlines + 1
}

/**
 * Byte-accurate leading partial line trimmer on raw Buffer before UTF-8 decoding.
 * Avoids `\uFFFD` byte-length inflation when a chunk starts mid-multibyte UTF-8 character.
 */
export function trimLeadingPartialLineFromBuffer(
  rawBuf: Buffer,
  startOffset: number,
  landedOnBoundary: boolean
): { text: string; startOffset: number; droppedLeadingLine: boolean } {
  if (startOffset <= 0 || landedOnBoundary) {
    return { text: rawBuf.toString('utf8'), startOffset, droppedLeadingLine: false }
  }
  const firstNl = rawBuf.indexOf(0x0a)
  if (firstNl !== -1 && firstNl < rawBuf.length - 1) {
    const droppedBytes = firstNl + 1
    return {
      text: rawBuf.subarray(droppedBytes).toString('utf8'),
      startOffset: startOffset + droppedBytes,
      droppedLeadingLine: true
    }
  }
  return { text: rawBuf.toString('utf8'), startOffset, droppedLeadingLine: false }
}

/**
 * Language-agnostic trimmer for initial live-tail snapshots cut mid-file (e.g. `tail -n 100`).
 * Drops leading headless continuation/stack entries before the first structured log header,
 * while preserving pure plain-text (`RAW`) files intact.
 */
export function trimLeadingHeadlessEntries(entries: LogEntry[]): LogEntry[] {
  const firstHeaderIdx = entries.findIndex((e) => isLogHeaderStart(e.rawHeader ?? ''))
  return firstHeaderIdx > 0 ? entries.slice(firstHeaderIdx) : entries
}

export async function runTraceSearch(
  source: Pick<LogSource, 'search'>,
  req: TraceSearchRequest,
  options?: { concurrency?: number; shouldAbort?: () => boolean }
): Promise<TraceSearchResponse> {
  const startedAt = Date.now()
  const traceId = req.traceId.trim()
  if (!traceId || req.files.length === 0) {
    return {
      traceId,
      entries: [],
      searchedFiles: 0,
      durationMs: Date.now() - startedAt
    }
  }

  const limitedFiles = req.files.slice(0, 24)
  const results: LogEntry[][] = new Array(limitedFiles.length)
  let nextIdx = 0

  const worker = async (): Promise<void> => {
    while (true) {
      if (options?.shouldAbort?.()) break
      const idx = nextIdx++
      if (idx >= limitedFiles.length) break
      const file = limitedFiles[idx]
      try {
        const res = await source.search({
          file,
          query: traceId,
          isRegex: false,
          caseSensitive: true,
          maxMatches: 100
        })
        results[idx] = res.entries
      } catch {
        results[idx] = []
      }
    }
  }

  const maxConcurrency = Math.max(1, options?.concurrency ?? TRACE_CONCURRENCY)
  const workerCount = Math.min(maxConcurrency, limitedFiles.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))

  return {
    traceId,
    entries: mergeTraceEntries(results.filter(Boolean)),
    searchedFiles: limitedFiles.length,
    durationMs: Date.now() - startedAt
  }
}

export async function runAnalyzeFile(
  source: Pick<LogSource, 'search'>,
  req: AnalyzeFileRequest
): Promise<FileIssueReport> {
  const maxEntries = Math.min(Math.max(req.maxEntries ?? 1000, 100), 1000)
  const sampleFrom = req.sampleFrom ?? 'head'
  const searchRes = await source.search({
    file: req.file,
    query: '',
    levels: ['ERRO', 'WARN'],
    sortOrder: 'asc',
    maxMatches: maxEntries,
    sampleFrom
  })
  return analyzeLogEntries(req.file, searchRes.entries, {
    truncated: searchRes.truncated,
    sampleFrom,
    locale: req.locale
  })
}

export interface RunGlobalSearchOptions extends GlobalSearchRuntimeOptions {
  engine: 'rg' | 'grep' | 'local'
  maxFiles: number
  timeBudgetMs: number
  /** Files above this size are only sampled from the tail window (0 = never). */
  largeFileThresholdBytes?: number
  cumulativeScanBytesBudget?: number
  /** Stop the whole search on the first per-file timeout (remote has no `timeout` to reap stragglers). */
  stopOnFileTimeout?: boolean
  canPrefilterFile?: (file: LogFileItem) => boolean
  prefilterBatch?: (files: LogFileItem[]) => Promise<{
    matchedPaths: Set<string>
    skippedPaths: Set<string>
  }>
  searchFile: (params: {
    file: LogFileItem
    maxMatches: number
    sampledTail: boolean
    /** Cancel or time budget reached; sources that stream a file locally poll it mid-scan. */
    shouldStop: () => boolean
  }) => Promise<BudgetedSearchResponse>
}

const FULL_DATE_PREFIX_RE = /^(\d{4})[-/](\d{2})[-/](\d{2})(?:[T ](.*))?$/

function buildGlobalSortKey(entry: LogEntry, fileDate: string): string {
  const ts = entry.timestamp.trim()
  if (ts) {
    const match = FULL_DATE_PREFIX_RE.exec(ts)
    if (match) {
      const datePart = `${match[1]}-${match[2]}-${match[3]}`
      return match[4] ? `${datePart} ${match[4]}` : datePart
    }
  }
  const timePart = entry.displayTime || ts || ''
  return timePart ? `${fileDate} ${timePart}` : fileDate
}

const SKIPPABLE_ERR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
  'ELOOP',
  'Z_DATA_ERROR',
  'Z_BUF_ERROR',
  'Z_STREAM_ERROR'
])

function isSkippableFileError(err: unknown): boolean {
  if (err instanceof LogFileAccessError) return true
  const code = (err as NodeJS.ErrnoException | null)?.code
  return typeof code === 'string' && SKIPPABLE_ERR_CODES.has(code)
}

class StopSearch {
  constructor(readonly reason: GlobalSearchTruncatedReason) {}
}

/**
 * Serial cross-file search shared by local and SSH sources. Files are scanned newest-first one at a
 * time under file-count, time, scan-volume and hit caps; results are returned in ascending time order.
 */
export async function runGlobalSearch(
  req: GlobalSearchRequest,
  groups: readonly DateGroup[],
  options: RunGlobalSearchOptions
): Promise<GlobalSearchResponse> {
  const startedAt = Date.now()
  const days: GlobalSearchDays = req.days === 1 || req.days === 3 ? req.days : 7
  const { query, excludeTerms } = resolveSearchTerms(req)
  const levels = req.levels ?? []
  const hasExcludeTerms = excludeTerms.length > 0
  const windowGroups = filterDateGroupsByDays(groups, days)
  const base = {
    searchId: req.searchId,
    days,
    dateFrom: windowGroups[windowGroups.length - 1]?.date,
    dateTo: windowGroups[0]?.date,
    engine: options.engine
  }

  if (!query && levels.length === 0 && !hasExcludeTerms) {
    return {
      ...base,
      entries: [],
      fileSummaries: [],
      candidateFiles: 0,
      scannedFiles: 0,
      skippedFiles: 0,
      totalHits: 0,
      durationMs: Date.now() - startedAt
    }
  }

  if (query && req.isRegex) {
    try {
      // Validate regex syntax upfront before issuing any remote commands
      new RegExp(query, req.caseSensitive ? '' : 'i')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(pickLocaleText(`正则表达式语法有误：${msg}`, `Invalid regular expression: ${msg}`))
    }
  }

  const { largeFileThresholdBytes = 0, cumulativeScanBytesBudget = 0 } = options
  const isSampled = (file: LogFileItem): boolean =>
    !file.isGzip && largeFileThresholdBytes > 0 && file.size > largeFileThresholdBytes

  type PlanItem = { kind: 'scan'; file: LogFileItem } | { kind: 'skip_archive' }
  const planQueue: PlanItem[] = []
  const dirFilter = req.directory?.trim() || ''
  let candidateFiles = 0
  let totalFilesToScan = 0
  let selectedGzipCount = 0

  for (const g of windowGroups) {
    for (const file of g.files) {
      if (!matchesGlobalSearchDir(file.directory, dirFilter)) continue
      if (file.size <= 0) continue
      if (file.isGzip) {
        if (!req.includeGzip) continue
        if (
          file.size > GLOBAL_SEARCH_MAX_GZIP_COMPRESSED_BYTES ||
          selectedGzipCount >= GLOBAL_SEARCH_MAX_GZIP_FILES
        ) {
          if (totalFilesToScan < options.maxFiles) planQueue.push({ kind: 'skip_archive' })
          continue
        }
        selectedGzipCount++
      }
      candidateFiles++
      if (totalFilesToScan < options.maxFiles) {
        planQueue.push({ kind: 'scan', file })
        totalFilesToScan++
      }
    }
  }

  let scannedFiles = 0
  let failedFiles = 0
  let skippedArchives = 0
  let anyBudgetCapped = false
  let anyPerFileCapped = false
  let totalHits = 0
  let cumulativeScanBytes = 0
  let truncatedReason: GlobalSearchTruncatedReason | undefined
  const collected: { entry: LogEntry; key: string }[] = []
  const fileSummaries: GlobalSearchFileSummary[] = []

  const emitProgress = (currentFile: string): void => {
    options.onProgress?.({
      searchId: req.searchId,
      scannedFiles: scannedFiles + failedFiles,
      totalFiles: totalFilesToScan,
      currentFile,
      totalHits
    })
  }

  const checkCancel = (): void => {
    if (options.shouldAbort()) throw new Error(CANCELLED_SUPERSEDED_MSG)
    if (options.isUserCancelled()) throw new StopSearch('cancelled')
  }

  const isOverTimeBudget = (): boolean => Date.now() - startedAt >= options.timeBudgetMs
  const shouldStopFile = (): boolean =>
    options.shouldAbort() || options.isUserCancelled() || isOverTimeBudget()

  const checkStop = (): void => {
    checkCancel()
    if (totalHits >= GLOBAL_SEARCH_MAX_TOTAL) throw new StopSearch('max_matches')
    if (
      scannedFiles + failedFiles > 0 &&
      (isOverTimeBudget() ||
        (cumulativeScanBytesBudget > 0 && cumulativeScanBytes >= cumulativeScanBytesBudget))
    ) {
      throw new StopSearch('budget')
    }
  }

  // Per-file failures (missing, unreadable, timed out) are skipped; anything else aborts the search
  const onFileError = (err: unknown, fileCount: number): void => {
    checkCancel()
    const isTimeout = err instanceof RemoteExecTimeoutError
    if (!isTimeout && !isSkippableFileError(err)) throw err
    failedFiles += fileCount
    if (isTimeout && options.stopOnFileTimeout) throw new StopSearch('budget')
  }

  const scanFile = async (file: LogFileItem, sampledTail: boolean): Promise<void> => {
    checkStop()
    const perFileCap = Math.min(GLOBAL_SEARCH_MAX_PER_FILE, GLOBAL_SEARCH_MAX_TOTAL - totalHits)
    emitProgress(file.relativePath)
    let res: BudgetedSearchResponse
    try {
      res = await options.searchFile({
        file,
        maxMatches: perFileCap,
        sampledTail,
        shouldStop: shouldStopFile
      })
    } catch (err) {
      onFileError(err, 1)
      emitProgress(file.relativePath)
      return
    }
    scannedFiles++
    if (sampledTail || res.budgetCapped) {
      anyBudgetCapped = true
    } else if (res.truncated) {
      anyPerFileCapped = true
    }
    cumulativeScanBytes += sampledTail
      ? TAIL_SAMPLE_WINDOW_BYTES
      : file.isGzip
        ? Math.min(file.size * 4, GLOBAL_SEARCH_GZIP_DECOMPRESS_LIMIT_BYTES)
        : res.entries.length >= perFileCap
          ? Math.min(file.size, 32 * 1024 * 1024)
          : file.size
    if (res.entries.length > 0) {
      for (const entry of res.entries) {
        collected.push({ entry, key: buildGlobalSortKey(entry, file.date) })
      }
      totalHits += res.entries.length
      const summary: GlobalSearchFileSummary = {
        file: file.relativePath,
        hits: res.entries.length,
        truncated: res.truncated
      }
      if (sampledTail) summary.sampledTail = true
      fileSummaries.push(summary)
    }
    emitProgress(file.relativePath)
    checkCancel()
  }

  const canPrefilter = (file: LogFileItem): boolean =>
    Boolean(options.prefilterBatch) &&
    !file.isGzip &&
    !isSampled(file) &&
    !/[\r\n]/.test(file.relativePath) &&
    (options.canPrefilterFile?.(file) ?? true)

  try {
    for (let i = 0; i < planQueue.length; ) {
      checkStop()
      const current = planQueue[i]
      if (current.kind === 'skip_archive') {
        skippedArchives++
        i++
        continue
      }

      // Batch consecutive plain files into one `grep -l` round trip, then fully search only hit files
      const batch: LogFileItem[] = []
      let batchBytes = 0
      while (batch.length < PREFILTER_BATCH_FILES) {
        const next = planQueue[i + batch.length]
        if (next?.kind !== 'scan' || !canPrefilter(next.file)) break
        if (batch.length > 0 && batchBytes + next.file.size > PREFILTER_BATCH_BYTES) break
        batch.push(next.file)
        batchBytes += next.file.size
      }
      if (batch.length < 2) {
        await scanFile(current.file, isSampled(current.file))
        i++
        continue
      }

      i += batch.length
      const lastPath = batch[batch.length - 1].relativePath
      emitProgress(batch[0].relativePath)
      let prefiltered: Awaited<ReturnType<NonNullable<RunGlobalSearchOptions['prefilterBatch']>>>
      try {
        prefiltered = await options.prefilterBatch!(batch)
      } catch (err) {
        onFileError(err, batch.length)
        emitProgress(lastPath)
        continue
      }
      checkCancel()
      const hitFiles: LogFileItem[] = []
      for (const f of batch) {
        if (prefiltered.skippedPaths.has(f.relativePath)) {
          failedFiles++
        } else if (prefiltered.matchedPaths.has(f.relativePath)) {
          hitFiles.push(f)
        } else {
          scannedFiles++
          cumulativeScanBytes += f.size
        }
      }
      emitProgress(lastPath)
      for (const f of hitFiles) {
        await scanFile(f, false)
      }
    }
  } catch (err) {
    if (!(err instanceof StopSearch)) throw err
    truncatedReason = err.reason
  }

  const skippedFiles = skippedArchives + failedFiles
  if (!truncatedReason) {
    if (
      totalHits >= GLOBAL_SEARCH_MAX_TOTAL &&
      (scannedFiles + failedFiles < totalFilesToScan || anyPerFileCapped || anyBudgetCapped)
    ) {
      truncatedReason = 'max_matches'
    } else if (candidateFiles > totalFilesToScan) {
      truncatedReason = 'max_files'
    } else if (anyBudgetCapped) {
      truncatedReason = 'budget'
    } else if (anyPerFileCapped) {
      truncatedReason = 'per_file'
    }
  }

  collected.sort(
    (a, b) =>
      a.key.localeCompare(b.key) ||
      a.entry.sourceFile.localeCompare(b.entry.sourceFile) ||
      a.entry.startLine - b.entry.startLine
  )

  return {
    ...base,
    entries: collected.map((c) => c.entry),
    fileSummaries,
    candidateFiles,
    scannedFiles,
    skippedFiles,
    totalHits,
    ...(truncatedReason ? { truncatedReason } : {}),
    durationMs: Date.now() - startedAt
  }
}
