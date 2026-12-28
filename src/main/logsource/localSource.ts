import fs from 'fs'
import path from 'path'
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
  GlobalSearchRequest,
  GlobalSearchResponse,
  LogEntry,
  LogLevel,
  SearchRequest,
  TimeJumpRequest,
  TimeJumpResponse,
  TraceSearchRequest,
  TraceSearchResponse
} from '../../shared/types'
import { MAX_CONTEXT_SIDE_LINES } from '../../shared/types'
import { pickLocaleText } from '../../shared/locale'
import {
  extractEntryTimeProbe,
  formatSecondsOfDay,
  resolveTimeJumpScale,
  type TimeProbe
} from '../../shared/timeline'
import { clampInt, hasCaseFoldableChars } from '../../shared/utils'
import { groupFilesByDate, isSupportedLogName, type RawFileEntry } from '../parser/files'
import {
  isLogHeaderStart,
  LEVEL_TOKEN_GROUPS,
  parseNumberedLines,
  parseRawText,
  type NumberedLine
} from '../parser/logParser'
import {
  buildMountedRoots,
  resolveMountedLocalPath,
  type MountedRoot
} from '../ssh/shell'
import {
  assertTailNotGzip,
  assertTimeJumpNotGzip,
  buildTimeJumpResponse,
  countRawTextLines,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_MAX_MATCHES,
  emptyChunk,
  EXACT_LINE_COUNT_MAX_OFFSET,
  finalizeChunkResponse,
  flushTailPendingLines,
  GLOBAL_SEARCH_GZIP_DECOMPRESS_LIMIT_BYTES,
  INITIAL_OPEN_EXACT_LINE_MAX_OFFSET,
  matchesSearchEntryFilters,
  resolveSearchTerms,
  runAnalyzeFile,
  runGlobalSearch,
  runTraceSearch,
  TAIL_SAMPLE_WINDOW_BYTES,
  TIME_JUMP_PROBE_BYTES,
  trimLeadingHeadlessEntries,
  trimLeadingPartialLineFromBuffer,
  type BudgetedSearchResponse,
  type GlobalSearchRuntimeOptions,
  type LogSource,
  type TailHandle
} from './shared'

const SCAN_BUF_SIZE = 512 * 1024
const MAX_CONTEXT_BYTES = 2 * 1024 * 1024
const MAX_TAIL_POLL_BYTES = 512 * 1024
const MAX_BLOCK_LINES = 250
const LOCAL_GLOBAL_MAX_FILES = 80
const LOCAL_GLOBAL_TIME_BUDGET_MS = 15_000
const BINARY_PROBE_BYTES = 4096
const INFO_DEBU_TOKENS = [...LEVEL_TOKEN_GROUPS.INFO.ascii, ...LEVEL_TOKEN_GROUPS.DEBU.ascii].join('|')
const INFO_DEBU_BARE = [...LEVEL_TOKEN_GROUPS.INFO.bare, ...LEVEL_TOKEN_GROUPS.DEBU.bare].join('|')
const INFO_DEBU_CJK = [...LEVEL_TOKEN_GROUPS.INFO.cjk, ...LEVEL_TOKEN_GROUPS.DEBU.cjk].join('|')
const LOCAL_TAIL_SKIP_LINE_COUNT_BYTES = 16 * 1024 * 1024
const EXPLICIT_INFO_DEBU_HEAD_RE = new RegExp(
  `^(?:.{0,45}?(?:\\[(?:${INFO_DEBU_TOKENS})\\]|\\b(?:level|lvl)="?(?:${INFO_DEBU_TOKENS})"?\\b|"(?:level|lvl|severity|@l)"\\s*:\\s*"(?:${INFO_DEBU_TOKENS})")|\\[?\\d{4}[-/]\\d{2}[-/]\\d{2}[T ]\\d{2}:\\d{2}:\\d{2}(?:[.,]\\d{1,9})?(?:\\s*(?:Z|[+-]\\d{2}:?\\d{2}))?\\]?\\s+(?:(?:${INFO_DEBU_BARE})(?:[\\s:-]|$)|\\S+/(?:${INFO_DEBU_CJK})(?:\\s|$)))`,
  'i'
)

/**
 * Stream-gunzip a .gz file keeping only the trailing `maxBytes` in memory (prevents OOM on huge archives).
 */
function readGzipTail(
  fullPath: string,
  maxBytes: number
): Promise<{ text: string; startOffset: number; totalSize: number }> {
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
      const rawBuf = Buffer.concat(chunks, bufferedBytes)
      const rawStart = Math.max(0, totalSize - bufferedBytes)
      const trimmed = trimLeadingPartialLineFromBuffer(rawBuf, rawStart, rawStart === 0)
      resolve({ text: trimmed.text, startOffset: trimmed.startOffset, totalSize })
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
    const text = outBuf.subarray(0, bytesRead).toString('utf8')
    const lineCount = countRawTextLines(text)
    return {
      text,
      totalLinesSeen: lineCount > 0 ? startLine + lineCount - 1 : nlCount
    }
  } finally {
    await handle.close()
  }
}

/**
 * Fast streaming UTF-8 line reader for plain & `.gz` files without `readline` async-iterator overhead.
 * Returning `true` from `onLine` stops reading and closes underlying streams immediately.
 * `stopped` reports an early stop from `shouldStop` or the `.gz` decompression cap.
 */
function forEachFileLine(
  fullPath: string,
  onLine: (line: string, lineNo: number) => boolean | void,
  options?: {
    shouldStop?: () => boolean
    maxDecompressedBytes?: number
    startOffset?: number
    initialLineNo?: number
    dropLeadingPartialLine?: boolean
  }
): Promise<{ lineNo: number; stopped: boolean }> {
  return new Promise((resolve, reject) => {
    const isGzip = fullPath.toLowerCase().endsWith('.gz')
    const startOffset = !isGzip && options?.startOffset && options.startOffset > 0 ? options.startOffset : 0
    const fileStream = fs.createReadStream(fullPath, {
      highWaterMark: 256 * 1024,
      start: startOffset
    })
    const gunzip = isGzip ? zlib.createGunzip() : null
    const source = gunzip ? fileStream.pipe(gunzip) : fileStream
    const decoder = new StringDecoder('utf8')
    const maxBytes = (isGzip && options?.maxDecompressedBytes) || Infinity
    let carry = ''
    let lineNo = options?.initialLineNo ?? 0
    let dropFirstLine = Boolean(startOffset > 0 && options?.dropLeadingPartialLine)
    let totalBytes = 0
    let stopped = false
    let settled = false

    const closeAll = (): void => {
      gunzip?.destroy()
      fileStream.destroy()
    }
    const finishOk = (): void => {
      if (settled) return
      settled = true
      closeAll()
      resolve({ lineNo, stopped })
    }
    const finishErr = (err: Error): void => {
      if (settled) return
      settled = true
      closeAll()
      reject(err)
    }

    fileStream.on('error', finishErr)
    gunzip?.on('error', finishErr)
    source.on('data', (chunk: Buffer) => {
      if (settled) return
      if (options?.shouldStop?.()) {
        stopped = true
        finishOk()
        return
      }
      let buf = chunk
      if (totalBytes + buf.length > maxBytes) {
        buf = buf.subarray(0, maxBytes - totalBytes)
        stopped = true
      }
      totalBytes += buf.length
      const prevCarryLen = carry.length
      const data = carry + decoder.write(buf)
      let start = 0
      let searchFrom = prevCarryLen
      let nl: number
      while ((nl = data.indexOf('\n', searchFrom)) !== -1) {
        lineNo++
        const end = nl > start && data.charCodeAt(nl - 1) === 13 ? nl - 1 : nl
        const line = data.slice(start, end)
        start = nl + 1
        searchFrom = start
        if (dropFirstLine) {
          dropFirstLine = false
          continue
        }
        if (onLine(line, lineNo)) {
          finishOk()
          return
        }
      }
      carry = start === 0 ? data : data.slice(start)
      if (stopped) finishOk()
    })
    source.on('end', () => {
      if (settled) return
      const rest = carry + decoder.end()
      if (rest.length > 0 && !dropFirstLine) {
        lineNo++
        const line = rest.charCodeAt(rest.length - 1) === 13 ? rest.slice(0, -1) : rest
        onLine(line, lineNo)
      }
      finishOk()
    })
  })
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

export class LocalLogSource implements LogSource {
  private readonly rawPaths: string[]
  private roots: MountedRoot[]
  private singleFileName: string | null = null
  private readonly activeTails = new Set<TailHandle>()

  constructor(logDirs: string | readonly string[]) {
    this.roots = buildMountedRoots(logDirs, 'local')
    this.rawPaths = this.roots.map((r) => r.baseDir)
    if (this.roots.length === 1) {
      try {
        const stat = fs.statSync(this.rawPaths[0])
        if (stat.isFile()) {
          this.roots = [{ label: '', baseDir: path.dirname(this.rawPaths[0]) }]
          this.singleFileName = path.basename(this.rawPaths[0])
        }
      } catch {
        // Deferred validation in testConnection / listFiles
      }
    }
  }

  private async inspectTargets(): Promise<fs.Stats | null> {
    if (this.rawPaths.length === 1) {
      const rawPath = this.rawPaths[0]
      const stat = await fs.promises.stat(rawPath).catch(() => null)
      if (!stat) {
        throw new Error(
          pickLocaleText(
            `本地日志目录不存在：${rawPath}`,
            `Local log directory does not exist: ${rawPath}`
          )
        )
      }
      if (stat.isFile()) {
        await assertReadableTextOrGzipFile(rawPath)
        this.roots = [{ label: '', baseDir: path.dirname(rawPath) }]
        this.singleFileName = path.basename(rawPath)
        return stat
      }
      if (stat.isDirectory()) {
        await fs.promises.access(rawPath, fs.constants.R_OK).catch(() => {
          throw new Error(
            pickLocaleText(
              `无权限读取本地日志目录：${rawPath}`,
              `Permission denied reading local log directory: ${rawPath}`
            )
          )
        })
        this.roots = [{ label: '', baseDir: rawPath }]
        this.singleFileName = null
        return stat
      }
      throw new Error(
        pickLocaleText(
          `不支持的本地路径类型：${rawPath}`,
          `Unsupported local path type: ${rawPath}`
        )
      )
    }

    this.singleFileName = null
    for (const root of this.roots) {
      const stat = await fs.promises.stat(root.baseDir).catch(() => null)
      if (!stat) {
        throw new Error(
          pickLocaleText(
            `本地日志目录不存在：${root.baseDir}`,
            `Local log directory does not exist: ${root.baseDir}`
          )
        )
      }
      if (!stat.isDirectory()) {
        throw new Error(
          pickLocaleText(
            `多目录模式下仅支持文件夹路径：${root.baseDir}`,
            `Only directory paths are supported in multi-directory mode: ${root.baseDir}`
          )
        )
      }
      await fs.promises.access(root.baseDir, fs.constants.R_OK).catch(() => {
        throw new Error(
          pickLocaleText(
            `无权限读取本地日志目录：${root.baseDir}`,
            `Permission denied reading local log directory: ${root.baseDir}`
          )
        )
      })
    }
    return null
  }

  private resolveSafeFilePath(file: string): string {
    if (this.singleFileName !== null) {
      if (file !== this.singleFileName) {
        throw new Error(
          pickLocaleText(
            '单文件临时模式下仅允许访问当前打开的文件',
            'Only the opened file can be accessed in temporary single-file mode'
          )
        )
      }
      return this.rawPaths[0]
    }
    return resolveMountedLocalPath(this.roots, file).localPath
  }

  async testConnection(): Promise<{ fileCount: number; fingerprint?: string; groups?: DateGroup[] }> {
    const groups = await this.listFiles()
    return { fileCount: groups.reduce((acc, g) => acc + g.files.length, 0), groups }
  }

  async listFiles(): Promise<DateGroup[]> {
    const singleStat = await this.inspectTargets()
    if (this.singleFileName !== null && singleStat) {
      return groupFilesByDate([
        { relativePath: this.singleFileName, size: singleStat.size, mtimeMs: singleStat.mtimeMs }
      ])
    }

    const candidates: Array<{ root: MountedRoot; fullPath: string }> = []
    const walk = async (root: MountedRoot, dir: string, depth: number): Promise<void> => {
      let entries: fs.Dirent[]
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true })
      } catch (err) {
        if (depth > 0) return
        throw err
      }
      const subDirs: string[] = []
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (depth < 2) subDirs.push(fullPath)
        } else if (entry.isFile() && isSupportedLogName(entry.name)) {
          candidates.push({ root, fullPath })
        }
      }
      if (subDirs.length > 0) {
        await Promise.all(subDirs.map((sub) => walk(root, sub, depth + 1)))
      }
    }

    await Promise.all(this.roots.map((root) => walk(root, root.baseDir, 0)))

    const rawFiles: RawFileEntry[] = []
    await Promise.all(
      candidates.map(async ({ root, fullPath }) => {
        try {
          const st = await fs.promises.stat(fullPath)
          const rel = path.relative(root.baseDir, fullPath).split(path.sep).join('/')
          rawFiles.push({
            relativePath: root.label ? `${root.label}/${rel}` : rel,
            ...(root.label ? { innerRelativePath: rel } : {}),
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
    const limitBytes = clampInt(req.limitBytes, DEFAULT_CHUNK_BYTES, 1, 2 * 1024 * 1024)

    if (fullPath.toLowerCase().endsWith('.gz')) {
      const { text, startOffset, totalSize } = await readGzipTail(fullPath, limitBytes)
      return {
        entries: parseRawText(text, req.file, 1),
        startOffset,
        endOffset: totalSize,
        hasMoreBefore: false,
        hasMoreAfter: false,
        startLine: 1,
        endLine: countRawTextLines(text)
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
      let landedOnBoundary = true
      let linesBefore = -1
      const hasKnownStart = Boolean(req.knownStartLine && req.knownStartLine >= 1)
      const hasKnownEnd = Boolean(
        req.knownEndLine && req.knownEndLine > 1 && rawBuf[rawBuf.length - 1] === 0x0a
      )
      // Skip prefix newline counting when explicitly requested (deep time jump / large tail) or initial >64 MB open
      const isInitialTailOpen = req.fromEnd || req.offset === undefined
      const skipCount =
        (Boolean(req.skipLineCount) ||
          (isInitialTailOpen && startOffset > INITIAL_OPEN_EXACT_LINE_MAX_OFFSET)) &&
        !hasKnownStart &&
        !hasKnownEnd

      if (startOffset > 0) {
        if (hasKnownStart || hasKnownEnd || skipCount) {
          landedOnBoundary = await isPrevByteNewline(handle, startOffset)
        } else {
          const counted = await countNewlinesAndBoundary(handle, startOffset)
          linesBefore = counted.nlCount
          landedOnBoundary = counted.endsWithNewline
        }
      }

      return finalizeChunkResponse({
        file: req.file,
        payloadBuf: rawBuf,
        startOffset,
        totalSize,
        landedOnBoundary,
        linesBefore,
        knownEndLine: req.knownEndLine,
        knownStartLine: req.knownStartLine,
        approximateLineNumbers: skipCount
      })
    } finally {
      await handle.close()
    }
  }

  async jumpToTime(req: TimeJumpRequest): Promise<TimeJumpResponse> {
    const fullPath = this.resolveSafeFilePath(req.file)
    assertTimeJumpNotGzip(fullPath)
    const targetSec = clampInt(req.targetSeconds, 0, 0, 86399)
    const limitBytes = clampInt(req.limitBytes, DEFAULT_CHUNK_BYTES, 1, 2 * 1024 * 1024)

    const { size: totalSize } = await fs.promises.stat(fullPath)
    if (totalSize === 0) {
      return buildTimeJumpResponse(emptyChunk(0, 0), {
        status: 'no_timestamps',
        targetSeconds: targetSec
      })
    }

    // Small file fits in one chunk: read directly without binary search
    if (totalSize <= limitBytes) {
      const chunk = await this.readChunk({ file: req.file, offset: 0, limitBytes, fromEnd: false })
      let firstProbe: TimeProbe | null = null
      let lastProbe: TimeProbe | null = null
      for (const e of chunk.entries) {
        const probe = extractEntryTimeProbe(e)
        if (!probe) continue
        if (!firstProbe) firstProbe = probe
        lastProbe = probe
      }
      if (!firstProbe || !lastProbe) {
        return buildTimeJumpResponse(chunk, { status: 'no_timestamps', targetSeconds: targetSec })
      }
      const { boundaryStatus } = resolveTimeJumpScale(firstProbe, lastProbe, targetSec)
      return buildTimeJumpResponse(chunk, {
        status: boundaryStatus,
        targetSeconds: targetSec,
        fileTimeSpan: {
          start: formatSecondsOfDay(firstProbe.sec, true),
          end: formatSecondsOfDay(lastProbe.sec, true)
        }
      })
    }

    const probeAt = async (
      handle: fs.promises.FileHandle,
      offset: number,
      mode: 'first' | 'last',
      probeBytes: number
    ): Promise<TimeProbe | null> => {
      const safeOffset = Math.max(0, Math.min(offset, totalSize))
      const len = Math.min(probeBytes, totalSize - safeOffset)
      if (len <= 0) return null
      const buf = Buffer.allocUnsafe(len)
      const { bytesRead } = await handle.read(buf, 0, len, safeOffset)
      if (bytesRead <= 0) return null
      const slice = buf.subarray(0, bytesRead)
      const landed = safeOffset === 0 ? true : await isPrevByteNewline(handle, safeOffset)
      const trimmed =
        safeOffset > 0
          ? trimLeadingPartialLineFromBuffer(slice, safeOffset, landed)
          : { text: slice.toString('utf8'), startOffset: 0, droppedLeadingLine: false }
      const entries = parseRawText(trimmed.text, req.file, 1)
      if (mode === 'first') {
        for (const e of entries) {
          const probe = extractEntryTimeProbe(e)
          if (probe) return probe
        }
      } else {
        for (let i = entries.length - 1; i >= 0; i--) {
          const probe = extractEntryTimeProbe(entries[i])
          if (probe) return probe
        }
      }
      return null
    }

    let firstProbe: TimeProbe | null = null
    let lastProbe: TimeProbe | null = null
    let targetReadOffset = 0
    let status: 'matched' | 'before_start' | 'after_end' | 'no_timestamps' = 'matched'

    const handle = await fs.promises.open(fullPath, 'r')
    try {
      firstProbe =
        (await probeAt(handle, 0, 'first', TIME_JUMP_PROBE_BYTES)) ??
        (await probeAt(handle, 0, 'first', TIME_JUMP_PROBE_BYTES * 4))
      const tailProbeStart = Math.max(0, totalSize - TIME_JUMP_PROBE_BYTES * 2)
      lastProbe =
        (await probeAt(handle, tailProbeStart, 'last', TIME_JUMP_PROBE_BYTES * 2)) ??
        (await probeAt(
          handle,
          Math.max(0, totalSize - TIME_JUMP_PROBE_BYTES * 4),
          'last',
          TIME_JUMP_PROBE_BYTES * 4
        ))

      if (!firstProbe || !lastProbe) {
        status = 'no_timestamps'
        targetReadOffset = Math.max(0, totalSize - limitBytes)
      } else {
        const { useEpochMs, firstVal, lastVal, targetVal, probeVal, boundaryStatus } =
          resolveTimeJumpScale(firstProbe, lastProbe, targetSec)

        if (targetVal <= firstVal) {
          status = boundaryStatus
          targetReadOffset = 0
        } else if (targetVal >= lastVal) {
          status = boundaryStatus
          targetReadOffset = Math.max(0, totalSize - limitBytes)
        } else {
          let lo = 0
          let hi = totalSize
          const stopSpan = Math.min(64 * 1024, Math.floor(limitBytes / 4))
          for (let step = 0; step < 20 && hi - lo > stopSpan; step++) {
            const mid = Math.floor((lo + hi) / 2)
            const probe =
              (await probeAt(handle, mid, 'first', TIME_JUMP_PROBE_BYTES)) ??
              (await probeAt(handle, mid, 'first', TIME_JUMP_PROBE_BYTES * 4))
            if (!probe || (useEpochMs && !probe.hasDate)) break
            if (probeVal(probe) < targetVal) {
              lo = mid
            } else {
              hi = mid
            }
          }
          targetReadOffset = Math.max(0, lo - TIME_JUMP_PROBE_BYTES)
        }
      }
    } finally {
      await handle.close()
    }

    const fileTimeSpan =
      firstProbe && lastProbe
        ? {
            start: formatSecondsOfDay(firstProbe.sec, true),
            end: formatSecondsOfDay(lastProbe.sec, true)
          }
        : undefined

    const chunk = await this.readChunk({
      file: req.file,
      offset: targetReadOffset,
      limitBytes,
      fromEnd: false,
      skipLineCount: targetReadOffset > EXACT_LINE_COUNT_MAX_OFFSET
    })

    return buildTimeJumpResponse(chunk, {
      status,
      targetSeconds: targetSec,
      fileTimeSpan
    })
  }

  async readContext(req: ContextRequest): Promise<ContextResponse> {
    const fullPath = this.resolveSafeFilePath(req.file)
    const focusLine = Math.max(1, Math.floor(req.line))
    const startLine = Math.max(1, focusLine - clampInt(req.before, 30, 5, MAX_CONTEXT_SIDE_LINES))
    const endLine = focusLine + clampInt(req.after, 30, 5, MAX_CONTEXT_SIDE_LINES)

    let entries: LogEntry[]
    let actualEndLine: number

    if (!fullPath.toLowerCase().endsWith('.gz')) {
      const { text, totalLinesSeen } = await readLineWindowByByteScan(fullPath, startLine, endLine)
      entries = parseRawText(text, req.file, startLine)
      actualEndLine = Math.min(totalLinesSeen, endLine)
    } else {
      const slice: NumberedLine[] = []
      const res = await forEachFileLine(fullPath, (line, lineNo) => {
        if (lineNo >= startLine && lineNo <= endLine) slice.push({ lineNo, text: line })
        return lineNo > endLine
      })
      entries = parseNumberedLines(slice, req.file)
      actualEndLine =
        slice.length > 0 ? slice[slice.length - 1].lineNo : Math.min(res.lineNo, endLine)
    }

    const lastEntry = entries[entries.length - 1]
    return {
      file: req.file,
      entries,
      focusLine,
      startLine,
      endLine: lastEntry ? Math.max(lastEntry.endLine, actualEndLine) : actualEndLine
    }
  }

  /** `scanOpts` is only passed by global search to bound each file scan. */
  async search(
    req: SearchRequest,
    scanOpts?: { shouldStop: () => boolean; maxDecompressedBytes: number }
  ): Promise<BudgetedSearchResponse> {
    const startedAt = Date.now()
    const fullPath = this.resolveSafeFilePath(req.file)
    const maxMatches = clampInt(req.maxMatches, DEFAULT_MAX_MATCHES, 1, 1000)
    const { query, extraTerms, excludeTerms } = resolveSearchTerms(req)
    const levels = req.levels ?? []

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
      } else if (req.caseSensitive || !hasCaseFoldableChars(query)) {
        matcher = (line) => line.includes(query)
      } else {
        const lowerQ = query.toLowerCase()
        matcher = (line) => line.toLowerCase().includes(lowerQ)
      }
    }

    const allowedLevels = levels.length > 0 ? new Set<LogLevel>(levels) : null
    const skipInfoDebu =
      allowedLevels !== null && !allowedLevels.has('INFO') && !allowedLevels.has('DEBU')
    const isTailSample = req.sampleFrom === 'tail'
    const matchedEntries: LogEntry[] = []
    let tailRingPos = 0
    let truncated = false
    const blockBuffer: NumberedLine[] = []
    let blockHasMatch = false

    const flushBlock = (): boolean => {
      if (blockBuffer.length === 0) return false
      const hasHit = blockHasMatch
      blockHasMatch = false

      if (
        (matcher && !hasHit) ||
        (skipInfoDebu && EXPLICIT_INFO_DEBU_HEAD_RE.test(blockBuffer[0].text))
      ) {
        blockBuffer.length = 0
        return false
      }

      const parsed = parseNumberedLines(blockBuffer, req.file)
      blockBuffer.length = 0
      const cs = Boolean(req.caseSensitive)
      for (const entry of parsed) {
        if (matcher && (!entry.matchedLines || entry.matchedLines.length === 0)) continue
        if (
          !matchesSearchEntryFilters(entry, {
            allowedLevels,
            extraTerms,
            excludeTerms,
            caseSensitive: cs
          })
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

    const isGzip = fullPath.toLowerCase().endsWith('.gz')
    let tailStartOffset = 0
    let tailInitialLineNo = 0
    let tailDropPartial = false
    let tailWindowClipped = false
    if (isTailSample && !isGzip) {
      const { size } = await fs.promises.stat(fullPath)
      if (size > TAIL_SAMPLE_WINDOW_BYTES) {
        tailStartOffset = size - TAIL_SAMPLE_WINDOW_BYTES
        tailWindowClipped = true
        const handle = await fs.promises.open(fullPath, 'r')
        try {
          if (tailStartOffset <= EXACT_LINE_COUNT_MAX_OFFSET) {
            const counted = await countNewlinesAndBoundary(handle, tailStartOffset)
            tailInitialLineNo = counted.nlCount
            tailDropPartial = !counted.endsWithNewline
          } else {
            tailDropPartial = !(await isPrevByteNewline(handle, tailStartOffset))
          }
        } finally {
          await handle.close()
        }
      }
    }

    const scanRes = await forEachFileLine(
      fullPath,
      (line, lineNo) => {
        if (blockBuffer.length > 0 && isLogHeaderStart(line) && flushBlock()) return true
        const isMatch = matcher ? matcher(line) : false
        if (isMatch) blockHasMatch = true
        blockBuffer.push({ lineNo, text: line, isMatch })
        return blockBuffer.length > MAX_BLOCK_LINES && flushBlock()
      },
      {
        ...scanOpts,
        startOffset: tailStartOffset,
        initialLineNo: tailInitialLineNo,
        dropLeadingPartialLine: tailDropPartial
      }
    )
    if (!truncated || isTailSample) {
      flushBlock()
    }
    if (scanRes.stopped || tailWindowClipped) {
      truncated = true
    }

    const orderedEntries =
      isTailSample && truncated && tailRingPos > 0
        ? [...matchedEntries.slice(tailRingPos), ...matchedEntries.slice(0, tailRingPos)]
        : matchedEntries

    if (req.sortOrder === 'desc') {
      orderedEntries.reverse()
    }

    const result: BudgetedSearchResponse = {
      entries: orderedEntries,
      totalHits: orderedEntries.length,
      truncated,
      durationMs: Date.now() - startedAt,
      engine: 'local'
    }
    if (scanRes.stopped) {
      result.budgetCapped = true
    }
    return result
  }

  async globalSearch(
    req: GlobalSearchRequest,
    groups: DateGroup[],
    options: GlobalSearchRuntimeOptions
  ): Promise<GlobalSearchResponse> {
    return runGlobalSearch(req, groups, {
      ...options,
      engine: 'local',
      maxFiles: LOCAL_GLOBAL_MAX_FILES,
      timeBudgetMs: LOCAL_GLOBAL_TIME_BUDGET_MS,
      // `shouldStop` is polled per read chunk so a single huge file honors cancel and the time budget
      searchFile: ({ file, maxMatches, shouldStop }) =>
        this.search(
          {
            file: file.relativePath,
            query: req.query,
            extraTerms: req.extraTerms,
            excludeTerms: req.excludeTerms,
            isRegex: req.isRegex,
            caseSensitive: req.caseSensitive,
            levels: req.levels,
            sortOrder: 'asc',
            maxMatches
          },
          { shouldStop, maxDecompressedBytes: GLOBAL_SEARCH_GZIP_DECOMPRESS_LIMIT_BYTES }
        )
    })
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
    assertTailNotGzip(fullPath)

    const { size: initialSize } = await fs.promises.stat(fullPath)
    const initialChunk = await this.readChunk({
      file,
      fromEnd: true,
      limitBytes: 128 * 1024,
      skipLineCount: initialSize > LOCAL_TAIL_SKIP_LINE_COUNT_BYTES
    })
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
            const flushed = flushTailPendingLines(pending, file, nextLineNo)
            pending = flushed.nextPending
            nextLineNo = flushed.nextLineNo
            if (flushed.entries.length > 0) callbacks.onEntries(flushed.entries)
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
    timer.unref?.()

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
