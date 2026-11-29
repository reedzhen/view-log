import fs from 'fs'
import path from 'path'
import readline from 'readline'
import { StringDecoder } from 'string_decoder'
import zlib from 'zlib'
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
import { pickLocaleText } from '../../shared/locale'
import { getEntryRawText, isErrorFileName } from '../../shared/logEntry'
import { matchesExcludeTerms } from '../../shared/searchQuery'
import { groupFilesByDate, isSupportedLogName, type RawFileEntry } from '../parser/files'
import {
  isLogHeaderStart,
  normalizeLevel,
  parseNumberedLines,
  parseRawText,
  type NumberedLine
} from '../parser/logParser'
import { resolveSafeLocalPath } from '../ssh/shell'
import {
  countNewlinesInString,
  runAnalyzeFile,
  runTraceSearch,
  trimLeadingHeadlessEntries,
  trimLeadingPartialLineFromBuffer,
  type LogSource,
  type TailHandle
} from './shared'

const DEFAULT_CHUNK_BYTES = 256 * 1024
const DEFAULT_MAX_MATCHES = 200
const SCAN_BUF_SIZE = 512 * 1024
const MAX_CONTEXT_BYTES = 2 * 1024 * 1024
const MAX_TAIL_POLL_BYTES = 512 * 1024
const MAX_TAIL_PENDING_BYTES = 2 * 1024 * 1024
const MAX_BLOCK_LINES = 250
const BINARY_PROBE_BYTES = 4096

const FAST_STRUCTURED_LEVEL_RE = /^\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s]*\s+\[([A-Za-z]+)\]\s/
const FAST_COMPACT_MOD_LEVEL_RE =
  /^\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?\[[^\]\r\n]{1,32}\](critical|warning|error|fatal|debug|trace|notice|info|warn|erro|crit|debu|err|wrn|inf|dbg|trc|错误|致命|严重|警告|告警|信息|提示|调试|跟踪|追踪)/i
const FAST_SEQ_SLASH_LEVEL_RE =
  /^#\d+\s+(?:\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}[^\s]*|(?:时间未校准\s*[·•-]\s*)?开机\s*\d{2}:\d{2}:\d{2}[^\s]*)\s+[^\s/]{1,24}\/(信息|提示|警告|告警|注意|错误|致命|严重|失败|调试|跟踪|追踪|详细|CRITICAL|WARNING|ERROR|FATAL|SEVERE|PANIC|NOTICE|INFO|WARN|ERRO|CRIT|DEBU|DEBUG|TRACE|ERR|WRN|INF|DBG|TRC|FTL)(?:\s|$)/i
const FAST_JSON_LEVEL_RE = /"(?:level|lvl|severity|@l)"\s*:\s*"([A-Za-z]+)"/
const FAST_LOGFMT_START_RE = /^[A-Za-z_@][A-Za-z0-9_.:-]{0,31}=/
const FAST_LOGFMT_LEVEL_RE = /(?:^|\s)(?:level|lvl|severity|log\.level)="?([A-Za-z]+)"?(?:\s|$)/i
const FAST_ACCESS_STATUS_RE = /\[\d{1,2}\/[A-Za-z]{3}\/\d{4}:\d{2}:\d{2}:\d{2}(?:\s+[+-]\d{4})?\]\s+"[^"]*"\s+(\d{3})\s+(?:\d+|-)(?:\s|$)/

/**
 * Stream-gunzip a .gz file keeping only the trailing `maxBytes` in memory (prevents OOM on huge archives).
 */
function readGzipTail(fullPath: string, maxBytes: number): Promise<{ text: string; totalSize: number }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let bufferedBytes = 0
    let totalSize = 0
    const fileStream = fs.createReadStream(fullPath)
    const gunzip = zlib.createGunzip()

    const fail = (err: Error): void => {
      fileStream.destroy()
      gunzip.destroy()
      reject(err)
    }

    fileStream.on('error', fail)
    gunzip.on('error', fail)

    gunzip.on('data', (chunk: Buffer) => {
      totalSize += chunk.length
      if (chunk.length >= maxBytes) {
        chunks.length = 0
        chunks.push(chunk.subarray(chunk.length - maxBytes))
        bufferedBytes = maxBytes
        return
      }
      chunks.push(chunk)
      bufferedBytes += chunk.length
      while (bufferedBytes > maxBytes && chunks.length > 1) {
        const overflow = bufferedBytes - maxBytes
        if (chunks[0].length <= overflow) {
          bufferedBytes -= chunks[0].length
          chunks.shift()
        } else {
          chunks[0] = chunks[0].subarray(overflow)
          bufferedBytes = maxBytes
        }
      }
    })

    gunzip.on('end', () => {
      let text = Buffer.concat(chunks, bufferedBytes).toString('utf8')
      if (totalSize > bufferedBytes) {
        const firstNl = text.indexOf('\n')
        if (firstNl !== -1 && firstNl < text.length - 1) {
          text = text.slice(firstNl + 1)
        }
      }
      resolve({ text, totalSize })
    })

    fileStream.pipe(gunzip)
  })
}

async function countNewlinesAndBoundary(
  handle: fs.promises.FileHandle,
  byteEnd: number
): Promise<{ nlCount: number; endsWithNewline: boolean }> {
  const buf = Buffer.allocUnsafe(Math.min(SCAN_BUF_SIZE, Math.max(1, byteEnd)))
  let pos = 0
  let nlCount = 0
  let lastByte = 0x0a

  while (pos < byteEnd) {
    const toRead = Math.min(buf.length, byteEnd - pos)
    const { bytesRead } = await handle.read(buf, 0, toRead, pos)
    if (bytesRead <= 0) break
    let idx = -1
    while ((idx = buf.indexOf(0x0a, idx + 1)) !== -1 && idx < bytesRead) {
      nlCount++
    }
    lastByte = buf[bytesRead - 1]
    pos += bytesRead
  }

  return { nlCount, endsWithNewline: lastByte === 0x0a }
}

async function isPrevByteNewline(
  handle: fs.promises.FileHandle,
  startOffset: number
): Promise<boolean> {
  if (startOffset <= 0) return true
  const one = Buffer.allocUnsafe(1)
  const { bytesRead } = await handle.read(one, 0, 1, startOffset - 1)
  return bytesRead === 1 && one[0] === 0x0a
}

async function readLineWindowByByteScan(
  fullPath: string,
  startLine: number,
  endLine: number
): Promise<{ text: string; totalLinesSeen: number }> {
  const handle = await fs.promises.open(fullPath, 'r')
  try {
    const { size } = await handle.stat()
    if (size === 0) return { text: '', totalLinesSeen: 0 }

    const buf = Buffer.allocUnsafe(Math.min(SCAN_BUF_SIZE, size))
    let pos = 0
    let nlCount = 0
    let startByte = startLine <= 1 ? 0 : -1
    let endByte = -1

    while (pos < size && endByte === -1) {
      const toRead = Math.min(buf.length, size - pos)
      const { bytesRead } = await handle.read(buf, 0, toRead, pos)
      if (bytesRead <= 0) break

      let idx = -1
      while ((idx = buf.indexOf(0x0a, idx + 1)) !== -1 && idx < bytesRead) {
        nlCount++
        if (startByte === -1 && nlCount === startLine - 1) {
          startByte = pos + idx + 1
        }
        if (nlCount === endLine) {
          endByte = pos + idx + 1
          break
        }
      }
      pos += bytesRead
    }

    if (startByte === -1 || startByte >= size) return { text: '', totalLinesSeen: nlCount }
    if (endByte === -1) endByte = size

    const readLen = Math.min(Math.max(0, endByte - startByte), MAX_CONTEXT_BYTES)
    if (readLen === 0) return { text: '', totalLinesSeen: nlCount }

    const outBuf = Buffer.allocUnsafe(readLen)
    const { bytesRead } = await handle.read(outBuf, 0, readLen, startByte)
    return {
      text: outBuf.subarray(0, bytesRead).toString('utf8'),
      totalLinesSeen: Math.max(nlCount, endLine)
    }
  } finally {
    await handle.close()
  }
}

function createLineStream(fullPath: string): { rl: readline.Interface; destroy: () => void } {
  const fileStream = fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 })
  const gunzip = fullPath.toLowerCase().endsWith('.gz') ? zlib.createGunzip() : null
  const input = gunzip ? fileStream.pipe(gunzip) : fileStream
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  let destroyed = false
  const destroy = (): void => {
    if (destroyed) return
    destroyed = true
    rl.close()
    gunzip?.destroy()
    fileStream.destroy()
  }
  return { rl, destroy }
}

function canBlockPossiblyMatchLevels(
  firstLine: string,
  allowedLevels: Set<LogLevel>,
  isErrFile: boolean
): boolean {
  if (isErrFile && allowedLevels.has('ERRO')) return true
  if (firstLine.length === 0) return false

  const c0 = firstLine.charCodeAt(0)
  if (c0 >= 48 && c0 <= 57) {
    const m = FAST_STRUCTURED_LEVEL_RE.exec(firstLine)
    if (m) return allowedLevels.has(normalizeLevel(m[1]))
    const cm = FAST_COMPACT_MOD_LEVEL_RE.exec(firstLine)
    if (cm) return allowedLevels.has(normalizeLevel(cm[1]))
  }
  if (c0 === 35) {
    const sm = FAST_SEQ_SLASH_LEVEL_RE.exec(firstLine)
    if (sm) return allowedLevels.has(normalizeLevel(sm[1]))
  }
  if (c0 === 123 || firstLine.trimStart().startsWith('{')) {
    const m = FAST_JSON_LEVEL_RE.exec(firstLine)
    return m ? allowedLevels.has(normalizeLevel(m[1])) : true
  }
  if (firstLine.includes('] "')) {
    const m = FAST_ACCESS_STATUS_RE.exec(firstLine)
    if (m) {
      const code = Number(m[1]) || 0
      return allowedLevels.has(code >= 500 ? 'ERRO' : code >= 400 ? 'WARN' : 'HTTP')
    }
  }
  if (FAST_LOGFMT_START_RE.test(firstLine)) {
    const m = FAST_LOGFMT_LEVEL_RE.exec(firstLine)
    if (m) return allowedLevels.has(normalizeLevel(m[1]))
  }
  return true
}

async function assertReadableTextOrGzipFile(fullPath: string): Promise<void> {
  const lower = fullPath.toLowerCase()
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    throw new Error(
      pickLocaleText(
        '暂不支持直接打开 tar 归档包（.tar.gz / .tgz），请解压后拖入日志文件',
        'Tar archives (.tar.gz / .tgz) are not supported directly. Extract the log file first.'
      )
    )
  }

  const handle = await fs.promises.open(fullPath, 'r')
  try {
    const buf = Buffer.allocUnsafe(BINARY_PROBE_BYTES)
    const { bytesRead } = await handle.read(buf, 0, BINARY_PROBE_BYTES, 0)
    if (bytesRead <= 0) return

    if (lower.endsWith('.gz')) {
      if (bytesRead >= 2 && (buf[0] !== 0x1f || buf[1] !== 0x8b)) {
        throw new Error(
          pickLocaleText(
            '该 .gz 文件不是有效的 gzip 压缩格式，无法读取',
            'This .gz file is not a valid gzip archive.'
          )
        )
      }
      return
    }

    if (buf.subarray(0, bytesRead).includes(0x00)) {
      throw new Error(
        pickLocaleText(
          '不支持预览二进制文件，请拖入纯文本或 .gz 日志文件',
          'Binary files are not supported. Drop a plain-text or .gz log file.'
        )
      )
    }
  } finally {
    await handle.close()
  }
}

function emptyChunk(offset: number, totalSize: number): ChunkResponse {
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

export class LocalLogSource implements LogSource {
  private readonly rawPath: string
  private baseDir: string
  private singleFileName: string | null = null
  private readonly activeTails = new Set<TailHandle>()

  constructor(logDir: string) {
    this.rawPath = path.resolve(logDir)
    this.baseDir = this.rawPath
    try {
      const stat = fs.statSync(this.rawPath)
      if (stat.isFile()) {
        this.baseDir = path.dirname(this.rawPath)
        this.singleFileName = path.basename(this.rawPath)
      }
    } catch {
      // Deferred validation in testConnection / listFiles
    }
  }

  private async inspectTarget(): Promise<fs.Stats> {
    const stat = await fs.promises.stat(this.rawPath).catch(() => null)
    if (!stat) {
      throw new Error(
        pickLocaleText(
          `本地日志目录不存在：${this.rawPath}`,
          `Local log directory does not exist: ${this.rawPath}`
        )
      )
    }
    if (stat.isFile()) {
      await assertReadableTextOrGzipFile(this.rawPath)
      this.baseDir = path.dirname(this.rawPath)
      this.singleFileName = path.basename(this.rawPath)
      return stat
    }
    if (stat.isDirectory()) {
      this.baseDir = this.rawPath
      this.singleFileName = null
      return stat
    }
    throw new Error(
      pickLocaleText(
        `不支持的本地路径类型：${this.rawPath}`,
        `Unsupported local path type: ${this.rawPath}`
      )
    )
  }

  private resolveSafeFilePath(file: string): string {
    if (this.singleFileName !== null && file !== this.singleFileName) {
      throw new Error(
        pickLocaleText(
          '单文件临时模式下仅允许访问当前打开的文件',
          'Only the opened file can be accessed in temporary single-file mode'
        )
      )
    }
    return resolveSafeLocalPath(this.baseDir, file)
  }

  async testConnection(): Promise<{ fileCount: number; fingerprint?: string }> {
    await this.inspectTarget()
    const groups = await this.listFiles()
    return { fileCount: groups.reduce((acc, g) => acc + g.files.length, 0) }
  }

  async listFiles(): Promise<DateGroup[]> {
    const stat = await this.inspectTarget()
    if (this.singleFileName !== null) {
      return groupFilesByDate([
        { relativePath: this.singleFileName, size: stat.size, mtimeMs: stat.mtimeMs }
      ])
    }

    const candidatePaths: string[] = []
    const walk = async (dir: string, depth: number): Promise<void> => {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true })
      const subDirs: string[] = []
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (depth < 2) subDirs.push(fullPath)
        } else if (entry.isFile() && isSupportedLogName(entry.name)) {
          candidatePaths.push(fullPath)
        }
      }
      if (subDirs.length > 0) {
        await Promise.all(subDirs.map((sub) => walk(sub, depth + 1)))
      }
    }

    await walk(this.baseDir, 0)

    const rawFiles: RawFileEntry[] = []
    await Promise.all(
      candidatePaths.map(async (fullPath) => {
        try {
          const st = await fs.promises.stat(fullPath)
          rawFiles.push({
            relativePath: path.relative(this.baseDir, fullPath).split(path.sep).join('/'),
            size: st.size,
            mtimeMs: st.mtimeMs
          })
        } catch {
          // ignore unreadable file
        }
      })
    )
    return groupFilesByDate(rawFiles)
  }

  async readChunk(req: ChunkRequest): Promise<ChunkResponse> {
    const fullPath = this.resolveSafeFilePath(req.file)
    const limitBytes = Math.min(
      Math.max(Math.floor(req.limitBytes ?? DEFAULT_CHUNK_BYTES), 1),
      2 * 1024 * 1024
    )

    if (fullPath.toLowerCase().endsWith('.gz')) {
      const { text, totalSize } = await readGzipTail(fullPath, limitBytes)
      const entries = parseRawText(text, req.file, 1)
      const byteLen = Buffer.byteLength(text, 'utf8')
      return {
        entries,
        startOffset: Math.max(0, totalSize - byteLen),
        endOffset: totalSize,
        totalSize,
        hasMoreBefore: false,
        hasMoreAfter: false,
        startLine: 1
      }
    }

    const { size: totalSize } = await fs.promises.stat(fullPath)
    if (totalSize === 0) return emptyChunk(0, 0)

    const startOffset =
      req.fromEnd || req.offset === undefined
        ? Math.max(0, totalSize - limitBytes)
        : Math.max(0, Math.min(req.offset, totalSize))
    const readLen =
      req.fromEnd || req.offset === undefined
        ? totalSize - startOffset
        : Math.min(limitBytes, totalSize - startOffset)

    if (readLen <= 0) return emptyChunk(startOffset, totalSize)

    const handle = await fs.promises.open(fullPath, 'r')
    try {
      const buf = Buffer.allocUnsafe(readLen)
      const { bytesRead } = await handle.read(buf, 0, readLen, startOffset)
      if (bytesRead <= 0) return emptyChunk(startOffset, totalSize)

      const rawBuf = buf.subarray(0, bytesRead)
      let rawText: string
      let actualStartOffset = startOffset
      let startLine = 1

      if (startOffset > 0) {
        if (req.knownEndLine && req.knownEndLine > 1 && rawBuf[rawBuf.length - 1] === 0x0a) {
          const endsWithNewline = await isPrevByteNewline(handle, startOffset)
          const trimmed = trimLeadingPartialLineFromBuffer(rawBuf, startOffset, endsWithNewline)
          rawText = trimmed.text
          actualStartOffset = trimmed.startOffset
          startLine = Math.max(1, req.knownEndLine - countNewlinesInString(rawText))
        } else {
          const { nlCount, endsWithNewline } = await countNewlinesAndBoundary(handle, startOffset)
          startLine = nlCount + 1
          const trimmed = trimLeadingPartialLineFromBuffer(rawBuf, startOffset, endsWithNewline)
          rawText = trimmed.text
          actualStartOffset = trimmed.startOffset
          if (trimmed.droppedLeadingLine) startLine += 1
        }
      } else {
        rawText = rawBuf.toString('utf8')
      }

      const endOffset = Math.min(totalSize, startOffset + bytesRead)
      return {
        entries: parseRawText(rawText, req.file, startLine),
        startOffset: actualStartOffset,
        endOffset,
        totalSize,
        hasMoreBefore: actualStartOffset > 0,
        hasMoreAfter: endOffset < totalSize,
        startLine
      }
    } finally {
      await handle.close()
    }
  }

  async readContext(req: ContextRequest): Promise<ContextResponse> {
    const fullPath = this.resolveSafeFilePath(req.file)
    const radius = Math.min(Math.max(req.radius ?? 30, 5), 200)
    const focusLine = Math.max(1, Math.floor(req.line))
    const startLine = Math.max(1, focusLine - radius)
    const endLine = focusLine + radius

    let entries: LogEntry[]
    let totalSeen = endLine

    if (!fullPath.toLowerCase().endsWith('.gz')) {
      const { text, totalLinesSeen } = await readLineWindowByByteScan(fullPath, startLine, endLine)
      entries = parseRawText(text, req.file, startLine)
      totalSeen = totalLinesSeen
    } else {
      const slice: NumberedLine[] = []
      const { rl, destroy } = createLineStream(fullPath)
      let lineNo = 0
      try {
        for await (const line of rl) {
          lineNo++
          if (lineNo >= startLine && lineNo <= endLine) slice.push({ lineNo, text: line })
          if (lineNo > endLine) break
        }
      } finally {
        destroy()
      }
      entries = parseNumberedLines(slice, req.file)
      totalSeen = lineNo
    }

    const lastEntry = entries[entries.length - 1]
    return {
      file: req.file,
      entries,
      focusLine,
      startLine,
      endLine: lastEntry ? lastEntry.endLine : Math.min(totalSeen, endLine)
    }
  }

  async search(req: SearchRequest): Promise<SearchResponse> {
    const startedAt = Date.now()
    const fullPath = this.resolveSafeFilePath(req.file)
    const maxMatches = Math.min(Math.max(req.maxMatches ?? DEFAULT_MAX_MATCHES, 1), 1000)
    const query = req.query.trim()
    const levels = req.levels ?? []
    const excludeTerms = (req.excludeTerms ?? []).map((t) => t.trim()).filter(Boolean)

    if (!query && levels.length === 0 && excludeTerms.length === 0) {
      return {
        entries: [],
        totalHits: 0,
        truncated: false,
        durationMs: Date.now() - startedAt,
        engine: 'local'
      }
    }

    let matcher: ((line: string) => boolean) | null = null
    if (query) {
      if (req.isRegex) {
        const regex = new RegExp(query, req.caseSensitive ? '' : 'i')
        matcher = (line) => regex.test(line)
      } else if (req.caseSensitive) {
        matcher = (line) => line.includes(query)
      } else {
        const lowerQ = query.toLowerCase()
        matcher = (line) => line.toLowerCase().includes(lowerQ)
      }
    }

    const allowedLevels = levels.length > 0 ? new Set<LogLevel>(levels) : null
    const isErrFile = isErrorFileName(req.file)
    const isTailSample = req.sampleFrom === 'tail'
    const matchedEntries: LogEntry[] = []
    let tailRingPos = 0
    let truncated = false
    let lineNo = 0
    const blockBuffer: NumberedLine[] = []
    let blockHasMatch = false

    const flushBlock = (): boolean => {
      if (blockBuffer.length === 0) return false
      const hasHit = blockHasMatch
      blockHasMatch = false

      if (matcher && !hasHit) {
        blockBuffer.length = 0
        return false
      }
      if (
        allowedLevels &&
        !canBlockPossiblyMatchLevels(blockBuffer[0].text, allowedLevels, isErrFile)
      ) {
        blockBuffer.length = 0
        return false
      }

      const parsed = parseNumberedLines(blockBuffer, req.file)
      blockBuffer.length = 0
      for (const entry of parsed) {
        if (matcher && (!entry.matchedLines || entry.matchedLines.length === 0)) continue
        if (allowedLevels && !allowedLevels.has(entry.level)) continue
        if (
          excludeTerms.length > 0 &&
          matchesExcludeTerms(getEntryRawText(entry), excludeTerms, Boolean(req.caseSensitive))
        ) {
          continue
        }
        if (isTailSample) {
          if (matchedEntries.length < maxMatches) {
            matchedEntries.push(entry)
          } else {
            truncated = true
            matchedEntries[tailRingPos] = entry
            tailRingPos = (tailRingPos + 1) % maxMatches
          }
        } else {
          if (matchedEntries.length >= maxMatches) {
            truncated = true
            return true
          }
          matchedEntries.push(entry)
        }
      }
      return false
    }

    const { rl, destroy } = createLineStream(fullPath)
    try {
      for await (const line of rl) {
        lineNo++
        if (blockBuffer.length > 0 && isLogHeaderStart(line) && flushBlock()) break
        const isMatch = matcher ? matcher(line) : false
        if (isMatch) blockHasMatch = true
        blockBuffer.push({ lineNo, text: line, isMatch })
        if (blockBuffer.length > MAX_BLOCK_LINES && flushBlock()) break
      }
      if (!truncated || isTailSample) {
        flushBlock()
      }
    } finally {
      destroy()
    }

    const orderedEntries =
      isTailSample && truncated && tailRingPos > 0
        ? [...matchedEntries.slice(tailRingPos), ...matchedEntries.slice(0, tailRingPos)]
        : matchedEntries

    if (req.sortOrder === 'desc') {
      orderedEntries.reverse()
    }

    return {
      entries: orderedEntries,
      totalHits: orderedEntries.length,
      truncated,
      durationMs: Date.now() - startedAt,
      engine: 'local'
    }
  }

  async traceSearch(req: TraceSearchRequest): Promise<TraceSearchResponse> {
    return runTraceSearch(this, req)
  }

  async analyzeFile(req: AnalyzeFileRequest): Promise<FileIssueReport> {
    return runAnalyzeFile(this, req)
  }

  async startTail(
    file: string,
    initialLines: number,
    callbacks: {
      onEntries: (entries: LogEntry[]) => void
      onError: (err: Error) => void
      onClose: () => void
    }
  ): Promise<TailHandle> {
    const fullPath = this.resolveSafeFilePath(file)
    if (fullPath.toLowerCase().endsWith('.gz')) {
      throw new Error(
        pickLocaleText(
          '压缩归档文件（.gz）不支持实时 Tail 追踪',
          'Live tail is not supported for compressed (.gz) archives'
        )
      )
    }

    const initialChunk = await this.readChunk({ file, fromEnd: true, limitBytes: 128 * 1024 })
    let lastPos = initialChunk.endOffset
    const cleanInitial = initialChunk.hasMoreBefore
      ? trimLeadingHeadlessEntries(initialChunk.entries)
      : initialChunk.entries
    const initialSlice = cleanInitial.slice(-initialLines)
    let nextLineNo =
      initialChunk.entries.length > 0
        ? initialChunk.entries[initialChunk.entries.length - 1].endLine + 1
        : initialChunk.startLine

    if (initialSlice.length > 0) {
      callbacks.onEntries(initialSlice)
    }

    let stopped = false
    let pending = ''
    let polling = false
    let decoder = new StringDecoder('utf8')

    const poll = async (): Promise<void> => {
      if (stopped || polling) return
      polling = true
      try {
        const st = await fs.promises.stat(fullPath)
        if (st.size < lastPos) {
          lastPos = 0
          nextLineNo = 1
          pending = ''
          decoder = new StringDecoder('utf8')
        }
        if (st.size > lastPos) {
          const readSize = Math.min(st.size - lastPos, MAX_TAIL_POLL_BYTES)
          const handle = await fs.promises.open(fullPath, 'r')
          try {
            const buf = Buffer.allocUnsafe(readSize)
            const { bytesRead } = await handle.read(buf, 0, readSize, lastPos)
            if (bytesRead <= 0) return
            lastPos += bytesRead
            pending += decoder.write(buf.subarray(0, bytesRead))
            const lastNl = pending.lastIndexOf('\n')
            if (lastNl !== -1) {
              const complete = pending.slice(0, lastNl + 1)
              pending = pending.slice(lastNl + 1)
              const entries = parseRawText(complete, file, nextLineNo)
              nextLineNo += countNewlinesInString(complete)
              if (entries.length > 0) callbacks.onEntries(entries)
            } else if (pending.length > MAX_TAIL_PENDING_BYTES) {
              const entries = parseRawText(pending, file, nextLineNo)
              pending = ''
              nextLineNo += 1
              if (entries.length > 0) callbacks.onEntries(entries)
            }
          } finally {
            await handle.close()
          }
        }
      } catch (err) {
        if (!stopped) {
          callbacks.onError(err instanceof Error ? err : new Error(String(err)))
        }
      } finally {
        polling = false
      }
    }

    const timer = setInterval(() => {
      void poll()
    }, 300)

    const tailHandle: TailHandle = {
      stop: () => {
        if (stopped) return
        stopped = true
        clearInterval(timer)
        this.activeTails.delete(tailHandle)
        callbacks.onClose()
      }
    }

    this.activeTails.add(tailHandle)
    return tailHandle
  }

  close(): void {
    for (const tail of this.activeTails) {
      tail.stop()
    }
    this.activeTails.clear()
  }
}
