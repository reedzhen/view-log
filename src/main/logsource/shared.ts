import type {
  AnalyzeFileRequest,
  ChunkRequest,
  ChunkResponse,
  ContextRequest,
  ContextResponse,
  DateGroup,
  FileIssueReport,
  LogEntry,
  LogLevel,
  SearchRequest,
  SearchResponse,
  TraceSearchRequest,
  TraceSearchResponse
} from '../../shared/types'
import { analyzeLogEntries } from '../parser/issueAnalyzer'
import { isLogHeaderStart } from '../parser/logParser'

export interface TailHandle {
  stop: () => void
}

export interface LogSource {
  testConnection(): Promise<{ fileCount: number; fingerprint?: string }>
  listFiles(): Promise<DateGroup[]>
  readChunk(req: ChunkRequest): Promise<ChunkResponse>
  readContext(req: ContextRequest): Promise<ContextResponse>
  search(req: SearchRequest): Promise<SearchResponse>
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

export function buildLevelPattern(levels: LogLevel[]): string {
  const parts: string[] = []
  for (const level of levels) {
    switch (level) {
      case 'ERRO':
        parts.push('(\\[|[[:space:]])(ERRO|ERROR|ERR|FATA|FATAL|FTL|CRIT|CRITICAL|PANIC|SEVERE)\\]')
        parts.push('([[:space:].]|^)(ERROR|FATAL|SEVERE|CRITICAL|PANIC)([[:space:]:-]|$)')
        parts.push('^(fail|crit):[[:space:]]')
        parts.push('/(错误|致命|严重|失败|ERROR|ERRO|ERR|FATAL|FTL|CRIT|CRITICAL)([[:space:]]|$)')
        parts.push('\\](error|erro|fatal|critical|crit|错误|致命|严重)')
        parts.push(
          '"(level|lvl|severity|@l)"[[:space:]]*:[[:space:]]*"(ERRO|ERROR|ERR|FATA|FATAL|FTL|CRIT|CRITICAL|PANIC|SEVERE)"'
        )
        parts.push(
          '(^|[[:space:]])(level|lvl|severity|log\\.level)="?(ERRO|ERROR|EROR|ERR|FATA|FATAL|FTL|CRIT|CRITICAL|PANIC|SEVERE)"?([[:space:]]|$)'
        )
        parts.push('"[[:space:]]+5[0-9]{2}[[:space:]]+([0-9]+|-)')
        break
      case 'WARN':
        parts.push('(\\[|[[:space:]])(WARN|WARNING|WRN|NOTI|NOTICE)\\]')
        parts.push('([[:space:].]|^)(WARN|WARNING)([[:space:]:-]|$)')
        parts.push('^warn:[[:space:]]')
        parts.push('/(警告|告警|注意|WARN|WARNING|WRN|NOTICE)([[:space:]]|$)')
        parts.push('\\](warning|warn|wrn|notice|警告|告警)')
        parts.push('"(level|lvl|severity|@l)"[[:space:]]*:[[:space:]]*"(WARN|WARNING|WRN|NOTI|NOTICE)"')
        parts.push(
          '(^|[[:space:]])(level|lvl|severity|log\\.level)="?(WARN|WARNING|WRN|NOTI|NOTICE)"?([[:space:]]|$)'
        )
        parts.push('"[[:space:]]+4[0-9]{2}[[:space:]]+([0-9]+|-)')
        break
      case 'INFO':
        parts.push('(\\[|[[:space:]])(INFO|INF)\\]')
        parts.push('([[:space:].]|^)INFO([[:space:]:-]|$)')
        parts.push('^info:[[:space:]]')
        parts.push('/(信息|提示|INFO|INF)([[:space:]]|$)')
        parts.push('\\](info|inf|信息|提示)')
        parts.push('"(level|lvl|severity|@l)"[[:space:]]*:[[:space:]]*"(INFO|INF|INFORMATION)"')
        parts.push(
          '(^|[[:space:]])(level|lvl|severity|log\\.level)="?(INFO|INF|INFORMATION)"?([[:space:]]|$)'
        )
        break
      case 'DEBU':
        parts.push('(\\[|[[:space:]])(DEBU|DEBUG|DBG|TRAC|TRACE|TRC)\\]')
        parts.push('([[:space:].]|^)(DEBUG|TRACE)([[:space:]:-]|$)')
        parts.push('^(dbug|trce):[[:space:]]')
        parts.push('/(调试|跟踪|追踪|详细|DEBUG|DEBU|DBG|TRACE|TRC)([[:space:]]|$)')
        parts.push('\\](debug|debu|dbg|trace|trc|调试|跟踪|追踪)')
        parts.push(
          '"(level|lvl|severity|@l)"[[:space:]]*:[[:space:]]*"(DEBU|DEBUG|DBG|TRAC|TRACE|TRC|VERBOSE)"'
        )
        parts.push(
          '(^|[[:space:]])(level|lvl|severity|log\\.level)="?(DEBU|DEBUG|DBG|TRAC|TRACE|TRC|VERBOSE)"?([[:space:]]|$)'
        )
        break
      case 'HTTP':
        parts.push('"(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS) ')
        break
      default:
        break
    }
  }
  return parts.join('|')
}

function mergeTraceEntries(entryLists: LogEntry[][]): LogEntry[] {
  const merged = entryLists.flat()
  merged.sort((a, b) => {
    if (a.timestamp && b.timestamp && a.timestamp !== b.timestamp) {
      return a.timestamp.localeCompare(b.timestamp)
    }
    if (a.sourceFile !== b.sourceFile) {
      return a.sourceFile.localeCompare(b.sourceFile)
    }
    return a.startLine - b.startLine
  })
  return merged
}

const TRACE_CONCURRENCY = 4

export function countNewlinesInString(text: string): number {
  let count = 0
  let idx = -1
  while ((idx = text.indexOf('\n', idx + 1)) !== -1) {
    count++
  }
  return count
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
 * If earlier lines were skipped and the snapshot contains at least one structured log header,
 * drops leading headless continuation/stack lines belonging to the truncated previous entry.
 * Pure plain-text (`RAW`) files contain no structured headers and are preserved intact.
 */
export function trimInitialTailSnapshot(
  text: string,
  startLine: number,
  skippedBefore: boolean
): { text: string; startLine: number } {
  if (!skippedBefore || !text) {
    return { text, startLine }
  }
  const rawLines = text.split('\n')
  const checkLen =
    rawLines.length > 0 && rawLines[rawLines.length - 1] === ''
      ? rawLines.length - 1
      : rawLines.length
  for (let i = 0; i < checkLen; i++) {
    const raw = rawLines[i]
    const clean = raw.length > 0 && raw.charCodeAt(raw.length - 1) === 13 ? raw.slice(0, -1) : raw
    if (isLogHeaderStart(clean)) {
      if (i === 0) return { text, startLine }
      return {
        text: rawLines.slice(i).join('\n'),
        startLine: startLine + i
      }
    }
  }
  return { text, startLine }
}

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
  const startedAt = Date.now()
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
    durationMs: Date.now() - startedAt,
    locale: req.locale
  })
}
