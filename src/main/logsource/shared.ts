import { pickLocaleText } from '../../shared/locale'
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

export const DEFAULT_CHUNK_BYTES = 256 * 1024
export const DEFAULT_MAX_MATCHES = 200
export const MAX_TAIL_PENDING_BYTES = 2 * 1024 * 1024

export interface TailHandle {
  stop: () => void
}

export interface LogSource {
  testConnection(): Promise<{ fileCount: number; fingerprint?: string; groups?: DateGroup[] }>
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

export function emptyChunk(offset: number, totalSize: number): ChunkResponse {
  return {
    entries: [],
    startOffset: offset,
    endOffset: offset,
    totalSize,
    hasMoreBefore: offset > 0,
    hasMoreAfter: offset < totalSize,
    startLine: 1
  }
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
