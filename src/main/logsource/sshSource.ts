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
import { groupFilesByDate, type RawFileEntry } from '../parser/files'
import { parseGrepContextOutput, parseRawText } from '../parser/logParser'
import { normalizeRemoteBaseDir, resolveSafeRemotePath, shellQuote } from '../ssh/shell'
import type { SSHConnection } from '../ssh/sshManager'
import {
  buildLevelPattern,
  countNewlinesInString,
  runAnalyzeFile,
  runTraceSearch,
  trimInitialTailSnapshot,
  trimLeadingPartialLineFromBuffer,
  type LogSource,
  type TailHandle
} from './shared'

const DEFAULT_CHUNK_BYTES = 256 * 1024
const DEFAULT_MAX_MATCHES = 200
const MAX_TAIL_FLUSH_BYTES = 256 * 1024
const MAX_TAIL_PENDING_BYTES = 2 * 1024 * 1024
// Bounded remote windows to protect small (e.g. 4 GB RAM) production servers from CPU/IO spikes
const REMOTE_TAIL_SAMPLE_WINDOW_BYTES = 8 * 1024 * 1024
const REMOTE_GZIP_DECOMPRESS_LIMIT_BYTES = 64 * 1024 * 1024
const REMOTE_GZIP_TAIL_LIMIT_BYTES = 32 * 1024 * 1024
const META_PREFIX = '__VIEWLOG_META__\t'
const TAIL_META_PREFIX = '__VIEWLOG_TAIL_META__:'

interface RemoteCapabilities {
  hasRg: boolean
  lowPrioPrefix: string
}

function isAsciiPattern(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

export class SSHLogSource implements LogSource {
  private readonly conn: SSHConnection
  private readonly baseDir: string
  private capsCache: RemoteCapabilities | null = null
  private traceSeq = 0
  private readonly activeTails = new Set<TailHandle>()

  constructor(conn: SSHConnection, logDir: string) {
    this.conn = conn
    this.baseDir = normalizeRemoteBaseDir(logDir)
  }

  /**
   * Probe remote `rg`, `nice`, and `ionice` availability once per connection.
   * `ionice` is tested with `true` because restricted containers may have the binary
   * installed while blocking `ioprio_set`.
   */
  private async getRemoteCapabilities(): Promise<RemoteCapabilities> {
    if (this.capsCache) return this.capsCache
    try {
      const cmd = [
        'RG=$(command -v rg >/dev/null 2>&1 && echo 1 || echo 0)',
        'NICE=$(nice -n 19 true >/dev/null 2>&1 && echo 1 || echo 0)',
        'IONICE=$(ionice -c 2 -n 7 true >/dev/null 2>&1 && echo 1 || echo 0)',
        `printf '%s %s %s\\n' "$RG" "$NICE" "$IONICE"`
      ].join('\n')
      const res = await this.conn.exec(cmd, 5000)
      const [rgFlag, niceFlag, ioniceFlag] = res.stdout.trim().split(/\s+/)
      const lowPrioPrefix =
        ioniceFlag === '1' && niceFlag === '1'
          ? 'ionice -c 2 -n 7 nice -n 19 '
          : niceFlag === '1'
            ? 'nice -n 19 '
            : ''
      this.capsCache = {
        hasRg: rgFlag === '1',
        lowPrioPrefix
      }
    } catch {
      this.capsCache = { hasRg: false, lowPrioPrefix: '' }
    }
    return this.capsCache
  }

  async testConnection(): Promise<{ fileCount: number; fingerprint?: string }> {
    await this.conn.connect()
    const groups = await this.listFiles()
    const fileCount = groups.reduce((acc, g) => acc + g.files.length, 0)
    return {
      fileCount,
      fingerprint: this.conn.getFingerprint()
    }
  }

  async listFiles(): Promise<DateGroup[]> {
    const caps = await this.getRemoteCapabilities()
    const quotedDir = shellQuote(this.baseDir)
    const cmd = [
      `DIR=${quotedDir}`,
      `if [ ! -d "$DIR" ]; then echo "__VIEWLOG_NO_DIR__" >&2; exit 2; fi`,
      `if [ ! -r "$DIR" ]; then echo "__VIEWLOG_NO_PERM__" >&2; exit 3; fi`,
      `if find "$DIR" -maxdepth 0 -printf '' 2>/dev/null; then`,
      `  ${caps.lowPrioPrefix}find "$DIR" -maxdepth 3 -type f \\( -iname '*.log' -o -iname '*.log.*' -o -iname '*.txt' -o -iname '*.gz' \\) ! -iname '*.tar.gz' -printf '%P\\t%s\\t%T@\\n' 2>/dev/null`,
      `else`,
      `  ${caps.lowPrioPrefix}python3 -c 'import os,sys; base=sys.argv[1]\nfor r,ds,fs in os.walk(base):\n rel_r=os.path.relpath(r,base)\n d=0 if rel_r=="." else rel_r.count(os.sep)+1\n if d>=3: ds[:]=[]\n for f in fs:\n  l=f.lower()\n  if not l.endswith(".tar.gz") and (l.endswith(".log") or ".log." in l or l.endswith(".txt") or l.endswith(".gz")):\n   p=os.path.join(r,f)\n   try:\n    st=os.stat(p)\n    rel=f if rel_r=="." else os.path.join(rel_r,f)\n    print(f"{rel}\\t{st.st_size}\\t{st.st_mtime}")\n   except OSError: pass' "$DIR"`,
      `fi`
    ].join('\n')

    const res = await this.conn.exec(cmd, 15000, undefined, { slot: 'listFiles' })
    if (res.exitCode === 2 || res.stderr.includes('__VIEWLOG_NO_DIR__')) {
      throw new Error(
        pickLocaleText(
          `远端日志目录不存在：${this.baseDir}`,
          `Remote log directory does not exist: ${this.baseDir}`
        )
      )
    }
    if (res.exitCode === 3 || res.stderr.includes('__VIEWLOG_NO_PERM__')) {
      throw new Error(
        pickLocaleText(
          `无权限读取远端日志目录：${this.baseDir}`,
          `Permission denied reading remote log directory: ${this.baseDir}`
        )
      )
    }
    if (res.exitCode !== 0 && !res.stdout.trim()) {
      throw new Error(
        pickLocaleText(
          `读取目录失败：${res.stderr.trim() || `exit ${res.exitCode}`}`,
          `Failed to list directory: ${res.stderr.trim() || `exit ${res.exitCode}`}`
        )
      )
    }

    const rawFiles: RawFileEntry[] = []
    for (const line of res.stdout.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const parts = trimmed.split('\t')
      if (parts.length < 3) continue
      rawFiles.push({
        relativePath: parts[0],
        size: Number(parts[1]) || 0,
        mtimeMs: Math.round((Number(parts[2]) || 0) * 1000)
      })
    }

    return groupFilesByDate(rawFiles)
  }

  /**
   * Single-roundtrip byte-offset chunk reader (combines size, line-count before offset,
   * boundary check, and byte slice into ONE SSH exec call).
   */
  async readChunk(req: ChunkRequest): Promise<ChunkResponse> {
    const caps = await this.getRemoteCapabilities()
    const remotePath = resolveSafeRemotePath(this.baseDir, req.file)
    const quoted = shellQuote(remotePath)
    const limitBytes = Math.min(
      Math.max(Math.floor(req.limitBytes ?? DEFAULT_CHUNK_BYTES), 1),
      2 * 1024 * 1024
    )

    if (remotePath.toLowerCase().endsWith('.gz')) {
      const cmd = `${caps.lowPrioPrefix}gzip -dc ${quoted} | head -c ${REMOTE_GZIP_DECOMPRESS_LIMIT_BYTES} | tail -c ${limitBytes}`
      const res = await this.conn.exec(cmd, 20000, undefined, {
        slot: 'chunk',
        keepStdoutBuffer: true
      })
      const rawBuf = res.stdoutBuffer ?? Buffer.alloc(0)
      // When tail -c hits the byte cap it likely cut mid-line / mid-UTF-8 char; trim the leading fragment
      const trimmed =
        rawBuf.length >= limitBytes
          ? trimLeadingPartialLineFromBuffer(rawBuf, 1, false)
          : { text: rawBuf.toString('utf8'), startOffset: 0, droppedLeadingLine: false }
      const entries = parseRawText(trimmed.text, req.file, 1)
      const len = rawBuf.length
      return {
        entries,
        startOffset: 0,
        endOffset: len,
        totalSize: len,
        hasMoreBefore: false,
        hasMoreAfter: false,
        startLine: 1
      }
    }

    const fromEndFlag = req.fromEnd || req.offset === undefined ? 1 : 0
    const reqOffset = Math.max(0, Math.floor(req.offset ?? 0))
    const skipLineCount = !fromEndFlag && reqOffset > 0 && Boolean(req.knownEndLine && req.knownEndLine > 1)

    const cmd = [
      `F=${quoted}`,
      `[ -f "$F" ] || { echo "__VIEWLOG_NO_FILE__" >&2; exit 2; }`,
      `SIZE=$(wc -c < "$F" | tr -d ' \\t\\n')`,
      `if [ "$SIZE" -eq 0 ]; then printf '${META_PREFIX}0\\t0\\t0\\t1\\n'; exit 0; fi`,
      `if [ "${fromEndFlag}" -eq 1 ]; then`,
      `  START=$((SIZE - ${limitBytes}))`,
      `  [ "$START" -lt 0 ] && START=0`,
      `  LEN=$((SIZE - START))`,
      `else`,
      `  START=${reqOffset}`,
      `  [ "$START" -gt "$SIZE" ] && START=$SIZE`,
      `  REM=$((SIZE - START))`,
      `  LEN=${limitBytes}`,
      `  [ "$LEN" -gt "$REM" ] && LEN=$REM`,
      `fi`,
      `if [ "$START" -eq 0 ]; then`,
      `  printf '${META_PREFIX}%s\\t0\\t0\\t1\\n' "$SIZE"`,
      `  [ "$LEN" -gt 0 ] && head -c "$LEN" "$F"`,
      `else`,
      skipLineCount
        ? `  LINES_BEFORE=-1`
        : `  LINES_BEFORE=$(LC_ALL=C ${caps.lowPrioPrefix}head -c "$START" "$F" | LC_ALL=C wc -l | tr -d ' \\t\\n')`,
      `  PREV_NL=$(tail -c +"$START" "$F" | head -c 1 | wc -l | tr -d ' \\t\\n')`,
      `  printf '${META_PREFIX}%s\\t%s\\t%s\\t%s\\n' "$SIZE" "$START" "$LINES_BEFORE" "$PREV_NL"`,
      `  [ "$LEN" -gt 0 ] && tail -c +$((START + 1)) "$F" | head -c "$LEN"`,
      `fi`
    ].join('\n')

    const res = await this.conn.exec(cmd, 20000, undefined, {
      slot: 'chunk',
      keepStdoutBuffer: true
    })
    const outBuf = res.stdoutBuffer ?? Buffer.alloc(0)
    const metaPrefixBuf = Buffer.from(META_PREFIX, 'utf8')
    const hasMetaPrefix =
      outBuf.length >= metaPrefixBuf.length &&
      outBuf.subarray(0, metaPrefixBuf.length).equals(metaPrefixBuf)

    if (res.exitCode === 2 || res.stderr.includes('__VIEWLOG_NO_FILE__')) {
      throw new Error(
        pickLocaleText(`日志文件不存在：${remotePath}`, `Log file not found: ${remotePath}`)
      )
    }
    if (res.exitCode !== 0 && !hasMetaPrefix) {
      throw new Error(
        pickLocaleText(
          `读取日志失败：${res.stderr.trim() || `exit ${res.exitCode}`}`,
          `Failed to read log: ${res.stderr.trim() || `exit ${res.exitCode}`}`
        )
      )
    }

    const headerEnd = outBuf.indexOf(0x0a)
    if (headerEnd === -1 || !hasMetaPrefix) {
      throw new Error(pickLocaleText('读取日志元信息失败', 'Failed to read log metadata'))
    }

    const metaParts = outBuf.subarray(metaPrefixBuf.length, headerEnd).toString('utf8').split('\t')
    const totalSize = Number(metaParts[0]) || 0
    const startOffset = Number(metaParts[1]) || 0
    const linesBefore = Number(metaParts[2])
    const landedOnBoundary = Number(metaParts[3]) === 1
    const payloadBuf = outBuf.subarray(headerEnd + 1)

    if (totalSize === 0) {
      return {
        entries: [],
        startOffset: 0,
        endOffset: 0,
        totalSize: 0,
        hasMoreBefore: false,
        hasMoreAfter: false,
        startLine: 1
      }
    }

    const trimmed = trimLeadingPartialLineFromBuffer(payloadBuf, startOffset, landedOnBoundary)
    const rawText = trimmed.text
    const actualStartOffset = trimmed.startOffset
    const payloadEndsWithNewline =
      payloadBuf.length > 0 && payloadBuf[payloadBuf.length - 1] === 0x0a

    let startLine: number
    if (startOffset === 0) {
      startLine = 1
    } else if (
      linesBefore < 0 &&
      req.knownEndLine &&
      req.knownEndLine > 1 &&
      payloadEndsWithNewline
    ) {
      startLine = Math.max(1, req.knownEndLine - countNewlinesInString(rawText))
    } else {
      startLine = (Number.isFinite(linesBefore) && linesBefore >= 0 ? linesBefore : 0) + 1
      if (trimmed.droppedLeadingLine) {
        startLine += 1
      }
    }

    const endOffset = Math.min(totalSize, startOffset + payloadBuf.length)
    const entries = parseRawText(rawText, req.file, startLine)

    return {
      entries,
      startOffset: actualStartOffset,
      endOffset,
      totalSize,
      hasMoreBefore: actualStartOffset > 0,
      hasMoreAfter: endOffset < totalSize,
      startLine
    }
  }

  async readContext(req: ContextRequest): Promise<ContextResponse> {
    const caps = await this.getRemoteCapabilities()
    const remotePath = resolveSafeRemotePath(this.baseDir, req.file)
    const quoted = shellQuote(remotePath)
    const radius = Math.min(Math.max(req.radius ?? 30, 5), 200)
    const focusLine = Math.max(1, Math.floor(req.line))
    const startLine = Math.max(1, focusLine - radius)
    const endLine = focusLine + radius

    // Append `${endLine}q` so `sed` exits immediately after the target slice instead of scanning to EOF
    const sedExpr = `'${startLine},${endLine}p;${endLine}q'`
    const cmd = remotePath.toLowerCase().endsWith('.gz')
      ? `${caps.lowPrioPrefix}gzip -dc ${quoted} | sed -n ${sedExpr}`
      : `${caps.lowPrioPrefix}sed -n ${sedExpr} ${quoted}`

    const res = await this.conn.exec(cmd, 15000, undefined, { slot: 'context' })
    const entries = parseRawText(res.stdout, req.file, startLine)
    const lastEntry = entries[entries.length - 1]
    return {
      file: req.file,
      entries,
      focusLine,
      startLine,
      endLine: lastEntry ? lastEntry.endLine : endLine
    }
  }

  /**
   * Remote fast keyword search with strict server-protection guards:
   * - Single-threaded, non-mmap ripgrep (`-j 1 --no-mmap`) or `LC_ALL=C` grep under low CPU/IO priority
   * - Bounded 8 MB tail window when `sampleFrom === 'tail'` so multi-GB logs never thrash disk/RAM
   * - Mutually-exclusive slot cancellation so rapid clicks never stack concurrent remote scans
   */
  async search(req: SearchRequest): Promise<SearchResponse> {
    return this.searchWithSlot(req, 'search')
  }

  private async searchWithSlot(req: SearchRequest, slot: string): Promise<SearchResponse> {
    const startedAt = Date.now()
    const remotePath = resolveSafeRemotePath(this.baseDir, req.file)
    const quotedFile = shellQuote(remotePath)
    const maxMatches = Math.min(Math.max(req.maxMatches ?? DEFAULT_MAX_MATCHES, 1), 1000)
    const query = req.query.trim()
    const levels = req.levels ?? []
    const excludeTerms = (req.excludeTerms ?? []).map((t) => t.trim()).filter(Boolean)
    const hasExcludeTerms = excludeTerms.length > 0
    const isTailSample = req.sampleFrom === 'tail'

    if (!query && levels.length === 0 && !hasExcludeTerms) {
      return {
        entries: [],
        totalHits: 0,
        truncated: false,
        durationMs: Date.now() - startedAt,
        engine: 'grep'
      }
    }

    const caps = await this.getRemoteCapabilities()
    const isGzip = remotePath.toLowerCase().endsWith('.gz')
    const useRg = !isGzip && caps.hasRg

    let pattern = query
    let isRegex = Boolean(req.isRegex)
    let caseSensitive = Boolean(req.caseSensitive)

    const isLevelOnly = !query && levels.length > 0
    const isExcludeOnly = !query && levels.length === 0 && hasExcludeTerms
    const isCombinedLevelSearch = Boolean(query && levels.length > 0)
    const needsPostFilter = isCombinedLevelSearch || hasExcludeTerms
    const isErrorFile = isErrorFileName(req.file)
    if (isExcludeOnly) {
      pattern = '.'
      isRegex = true
      caseSensitive = true
    } else if (isLevelOnly) {
      if (isErrorFile && levels.includes('ERRO')) {
        pattern = [
          '^\\[?[0-9]{4}[-/][0-9]{2}[-/][0-9]{2}[T ]',
          '^\\[?([0-9]{1,2}-[A-Za-z]{3}-[0-9]{4}|[A-Za-z]{3}[[:space:]]+[0-9]{1,2})[[:space:]]+[0-9]{2}:[0-9]{2}:[0-9]{2}',
          '^\\[[^\\]]+\\][[:space:]]*[0-9]{2}:[0-9]{2}:[0-9]{2}',
          '^\\[?[0-9]{2}:[0-9]{2}:[0-9]{2}',
          '^(crit|fail|warn):[[:space:]]',
          '^Traceback[[:space:]]+\\(',
          '^(PHP[[:space:]]+)?(Fatal error|Uncaught|Parse error):',
          '^[A-Za-z_][A-Za-z0-9_.]*(Exception|Error|Throwable)([[:space:]:]|$)',
          '^[A-Za-z_@][A-Za-z0-9_.:-]*=',
          '"[[:space:]]+[45][0-9]{2}[[:space:]]+([0-9]+|-)',
          '"(level|lvl|severity|@l)"[[:space:]]*:[[:space:]]*"(ERRO|ERROR|ERR|FATA|FATAL|FTL|CRIT|PANIC|WARN|WARNING)"'
        ].join('|')
        isRegex = true
        caseSensitive = true
      } else {
        pattern = buildLevelPattern(levels)
        isRegex = true
        caseSensitive = false
      }
    }

    if (!pattern) {
      return {
        entries: [],
        totalHits: 0,
        truncated: false,
        durationMs: Date.now() - startedAt,
        engine: useRg ? 'rg' : 'grep'
      }
    }

    const quotedPattern = shellQuote(pattern)
    const engine: 'rg' | 'grep' = useRg ? 'rg' : 'grep'
    const baseFlags: string[] = useRg
      ? ['--no-heading', '--color=never', '-j', '1', '--no-mmap', '-n', '-a']
      : ['-n', '-a']

    // Combined keyword + level or exclude search on non-JSONL uses a raised bounded match cap so early
    // non-matching hits do not starve later hits, while JSONL filters remotely via pipe before `-m`.
    const remoteMatchCap = needsPostFilter
      ? Math.min(Math.max(maxMatches * 20, 4000), 10000)
      : maxMatches + 1

    if (useRg) {
      if (!isRegex) baseFlags.push('-F')
    } else {
      baseFlags.push(isRegex ? '-E' : '-F')
    }
    if (!caseSensitive) baseFlags.push('-i')

    const cappedFlags = !isTailSample ? [...baseFlags, '-m', String(remoteMatchCap)] : baseFlags
    const envPrefix = !useRg && isAsciiPattern(pattern) ? 'LC_ALL=C ' : ''
    const runPrefix = `${envPrefix}${caps.lowPrioPrefix}`
    // Level-only hits always land on entry headers, so skip unnecessary `-B 20` leading context
    const contextFlags = isExcludeOnly ? '' : isLevelOnly ? '-A 40' : '-B 20 -A 40'
    const contextPart = contextFlags ? ` ${contextFlags}` : ''
    const flagsStr = cappedFlags.join(' ')
    const uncappedFlagsStr = baseFlags.join(' ')
    const levelPipePattern =
      isCombinedLevelSearch && !(isErrorFile && levels.includes('ERRO'))
        ? buildLevelPattern(levels)
        : ''
    const excludeCaseFlag = req.caseSensitive ? '' : ' -i'
    const excludeExprArgs = excludeTerms.map((term) => `-e ${shellQuote(term)}`).join(' ')
    let jsonlPipe = ''
    if (!isTailSample && (hasExcludeTerms || levelPipePattern)) {
      if (hasExcludeTerms) {
        const capArg = levelPipePattern ? '' : ` -m ${maxMatches + 1}`
        jsonlPipe += useRg
          ? ` | ${caps.lowPrioPrefix}rg --color=never -j 1 -a -F -v${excludeCaseFlag}${capArg} ${excludeExprArgs}`
          : ` | ${caps.lowPrioPrefix}grep -a -F -v${excludeCaseFlag}${capArg} ${excludeExprArgs}`
      }
      if (levelPipePattern) {
        jsonlPipe += useRg
          ? ` | ${caps.lowPrioPrefix}rg --color=never -j 1 -a -i -m ${maxMatches + 1} -e ${shellQuote(levelPipePattern)}`
          : ` | LC_ALL=C ${caps.lowPrioPrefix}grep -a -E -i -m ${maxMatches + 1} -e ${shellQuote(levelPipePattern)}`
      }
    }

    let cmd: string
    if (isGzip) {
      if (isTailSample) {
        cmd = [
          `F=${quotedFile}`,
          `[ -f "$F" ] || { echo "__VIEWLOG_NO_FILE__" >&2; exit 2; }`,
          `${caps.lowPrioPrefix}gzip -dc "$F" | head -c ${REMOTE_GZIP_TAIL_LIMIT_BYTES} | ${runPrefix}grep ${flagsStr}${contextPart} -e ${quotedPattern} | tail -n 25000`
        ].join('\n')
      } else {
        cmd = `${caps.lowPrioPrefix}gzip -dc ${quotedFile} | head -c ${REMOTE_GZIP_DECOMPRESS_LIMIT_BYTES} | ${runPrefix}grep ${flagsStr}${contextPart} -e ${quotedPattern}`
      }
    } else {
      const bin = useRg ? 'rg' : 'grep'
      if (isTailSample) {
        // Bounded 8 MB tail window protects low-RAM servers on multi-GB logs,
        // while LINES_BEFORE keeps parsed line numbers exact relative to file start.
        cmd = [
          `F=${quotedFile}`,
          `[ -f "$F" ] || { echo "__VIEWLOG_NO_FILE__" >&2; exit 2; }`,
          `SIZE=$(wc -c < "$F" | tr -d ' \\t\\n')`,
          `if [ "$SIZE" -gt ${REMOTE_TAIL_SAMPLE_WINDOW_BYTES} ]; then`,
          `  SKIP=$((SIZE - ${REMOTE_TAIL_SAMPLE_WINDOW_BYTES}))`,
          `  LINES_BEFORE=$(LC_ALL=C ${caps.lowPrioPrefix}head -c "$SKIP" "$F" | LC_ALL=C wc -l | tr -d ' \\t\\n')`,
          `else`,
          `  LINES_BEFORE=0`,
          `fi`,
          `printf '${TAIL_META_PREFIX}%s\\t%s\\n' "$SIZE" "$LINES_BEFORE"`,
          `H=$(head -n 1 "$F" 2>/dev/null | cut -c1)`,
          `T=$(tail -n 1 "$F" 2>/dev/null | cut -c1)`,
          `if [ "$H" = "{" ] && [ "$T" = "{" ]; then`,
          `  ${caps.lowPrioPrefix}tail -c ${REMOTE_TAIL_SAMPLE_WINDOW_BYTES} "$F" | ${runPrefix}${bin} ${flagsStr} -e ${quotedPattern} | tail -n 12000`,
          `else`,
          `  ${caps.lowPrioPrefix}tail -c ${REMOTE_TAIL_SAMPLE_WINDOW_BYTES} "$F" | ${runPrefix}${bin} ${flagsStr}${contextPart} -e ${quotedPattern} | tail -n 25000`,
          `fi`
        ].join('\n')
      } else {
        // Single-RTT check: if first and last lines both start with '{', treat as JSONL (0 context needed)
        const jsonlSearchCmd = jsonlPipe
          ? `  ${runPrefix}${bin} ${uncappedFlagsStr} -e ${quotedPattern} -- "$F"${jsonlPipe}`
          : `  ${runPrefix}${bin} ${flagsStr} -e ${quotedPattern} -- "$F"`
        cmd = [
          `F=${quotedFile}`,
          `H=$(head -n 1 "$F" 2>/dev/null | cut -c1)`,
          `T=$(tail -n 1 "$F" 2>/dev/null | cut -c1)`,
          `if [ "$H" = "{" ] && [ "$T" = "{" ]; then`,
          jsonlSearchCmd,
          `else`,
          `  ${runPrefix}${bin} ${flagsStr}${contextPart} -e ${quotedPattern} -- "$F"`,
          `fi`
        ].join('\n')
      }
    }

    const res = await this.conn.exec(cmd, 30000, undefined, { slot })
    if (res.exitCode >= 2) {
      throw new Error(
        pickLocaleText(
          `远端搜索失败：${res.stderr.trim() || `exit ${res.exitCode}`}`,
          `Remote search failed: ${res.stderr.trim() || `exit ${res.exitCode}`}`
        )
      )
    }

    let rawOutput = res.stdout
    let tailWindowClipped = false
    let tailLineOffset = 0
    if (isTailSample && !isGzip && rawOutput.startsWith(TAIL_META_PREFIX)) {
      const nlIdx = rawOutput.indexOf('\n')
      if (nlIdx !== -1) {
        const metaParts = rawOutput.slice(TAIL_META_PREFIX.length, nlIdx).trim().split('\t')
        const sizeVal = Number(metaParts[0]) || 0
        tailLineOffset = Number(metaParts[1]) || 0
        tailWindowClipped = sizeVal > REMOTE_TAIL_SAMPLE_WINDOW_BYTES
        rawOutput = rawOutput.slice(nlIdx + 1)
      }
    }

    const rawEntries = parseGrepContextOutput(rawOutput, req.file, tailLineOffset)
    let rawMatchedLineCount = 0
    if (needsPostFilter && !isTailSample) {
      for (const e of rawEntries) {
        rawMatchedLineCount += e.matchedLines?.length ?? 0
      }
    }

    let entries = rawEntries
    if (levels.length > 0) {
      const allowed = new Set<LogLevel>(levels)
      entries = entries.filter((e) => allowed.has(e.level))
    }
    if (hasExcludeTerms) {
      entries = entries.filter(
        (e) => !matchesExcludeTerms(getEntryRawText(e), excludeTerms, Boolean(req.caseSensitive))
      )
    }

    const truncated =
      entries.length > maxMatches ||
      Boolean(res.truncated) ||
      (needsPostFilter && !isTailSample && rawMatchedLineCount >= remoteMatchCap) ||
      (isTailSample && tailWindowClipped)
    if (entries.length > maxMatches) {
      entries = isTailSample ? entries.slice(entries.length - maxMatches) : entries.slice(0, maxMatches)
    }

    if (req.sortOrder === 'desc') {
      entries.reverse()
    }

    return {
      entries,
      totalHits: entries.length,
      truncated,
      durationMs: Date.now() - startedAt,
      engine
    }
  }

  async traceSearch(req: TraceSearchRequest): Promise<TraceSearchResponse> {
    const seq = ++this.traceSeq
    this.conn.cancelSlot('trace')
    return runTraceSearch(
      {
        search: (searchReq) => this.searchWithSlot(searchReq, 'trace')
      },
      req,
      {
        // Strictly serial on remote servers so cross-file trace never spawns parallel heavy greps
        concurrency: 1,
        shouldAbort: () => seq !== this.traceSeq
      }
    )
  }

  async analyzeFile(req: AnalyzeFileRequest): Promise<FileIssueReport> {
    return runAnalyzeFile(
      {
        search: (searchReq) => this.searchWithSlot(searchReq, 'analyze')
      },
      req
    )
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
    const remotePath = resolveSafeRemotePath(this.baseDir, file)
    if (remotePath.toLowerCase().endsWith('.gz')) {
      throw new Error(
        pickLocaleText(
          '压缩归档文件（.gz）不支持实时 Tail 追踪',
          'Live tail is not supported for compressed (.gz) archives'
        )
      )
    }
    const caps = await this.getRemoteCapabilities()
    const lines = Math.min(Math.max(initialLines, 10), 500)
    const quotedFile = shellQuote(remotePath)
    const maxLineScanBytes = 16 * 1024 * 1024
    const cmd = [
      "sh -c '",
      'if [ -f "$1" ]; then ',
      '  SZ=$(wc -c < "$1" | tr -d " \\t\\n"); ',
      `  if [ "\${SZ:-0}" -gt 0 ] && [ "\${SZ:-0}" -le ${maxLineScanBytes} ]; then `,
      '    TL=$(LC_ALL=C wc -l < "$1" | tr -d " \\t\\n"); ',
      `    SL=$(LC_ALL=C tail -n ${lines} "$1" | LC_ALL=C wc -l | tr -d " \\t\\n"); `,
      '    ST=$((TL - SL + 1)); [ "$ST" -lt 1 ] && ST=1; ',
      '    SK=$((ST > 1 ? 1 : 0)); ',
      `  elif [ "\${SZ:-0}" -gt ${maxLineScanBytes} ]; then `,
      '    ST=1; SK=1; ',
      '  else ST=1; SK=0; fi; ',
      'else ST=1; SK=0; fi; ',
      `printf "${TAIL_META_PREFIX}%s\\t%s\\n" "$ST" "$SK"; `,
      `${caps.lowPrioPrefix}tail -n ${lines} -F "$1" & PID=$!; `,
      'trap "kill $PID 2>/dev/null; exit 0" TERM INT HUP; ',
      'cat >/dev/null; kill $PID 2>/dev/null; wait $PID 2>/dev/null',
      `' _ ${quotedFile}`
    ].join('')

    let pendingBuffer = ''
    let flushTimer: NodeJS.Timeout | null = null
    let seqLine = 1
    let metaParsed = false
    let skippedBefore = false
    let initialSnapshotTrimmed = false

    const flush = (): void => {
      if (flushTimer) {
        clearTimeout(flushTimer)
        flushTimer = null
      }
      if (!pendingBuffer) return

      if (!metaParsed) {
        const metaNl = pendingBuffer.indexOf('\n')
        if (metaNl === -1) {
          if (pendingBuffer.length <= 256) return
          metaParsed = true
        } else {
          const firstLine = pendingBuffer.slice(0, metaNl)
          if (firstLine.startsWith(TAIL_META_PREFIX)) {
            const parts = firstLine.slice(TAIL_META_PREFIX.length).trim().split('\t')
            seqLine = Math.max(1, Number(parts[0]) || 1)
            skippedBefore = parts[1] === '1'
            pendingBuffer = pendingBuffer.slice(metaNl + 1)
          }
          metaParsed = true
        }
        if (!pendingBuffer) return
      }

      const lastNl = pendingBuffer.lastIndexOf('\n')
      if (lastNl === -1) {
        if (pendingBuffer.length > MAX_TAIL_PENDING_BYTES) {
          initialSnapshotTrimmed = true
          const entries = parseRawText(pendingBuffer, file, seqLine)
          pendingBuffer = ''
          seqLine += 1
          if (entries.length > 0) {
            callbacks.onEntries(entries)
          }
        }
        return
      }
      let completeText = pendingBuffer.slice(0, lastNl + 1)
      pendingBuffer = pendingBuffer.slice(lastNl + 1)
      const lineCount = countNewlinesInString(completeText)
      let parseStartLine = seqLine
      if (!initialSnapshotTrimmed) {
        initialSnapshotTrimmed = true
        const trimmed = trimInitialTailSnapshot(completeText, seqLine, skippedBefore)
        completeText = trimmed.text
        parseStartLine = trimmed.startLine
      }
      seqLine += Math.max(0, lineCount)
      const entries = parseRawText(completeText, file, parseStartLine)
      if (entries.length > 0) {
        callbacks.onEntries(entries)
      }
    }

    const streamHandle = await this.conn.execStream(cmd, {
      onData: (chunk) => {
        pendingBuffer += chunk
        // Throttle instead of debounce so sustained high-throughput streams never starve flush()
        if (pendingBuffer.length >= MAX_TAIL_FLUSH_BYTES) {
          flush()
        } else if (!flushTimer) {
          flushTimer = setTimeout(flush, 80)
        }
      },
      onError: (err) => {
        callbacks.onError(err)
      },
      onClose: () => {
        flush()
        this.activeTails.delete(tailHandle)
        callbacks.onClose()
      }
    })

    const tailHandle: TailHandle = {
      stop: () => {
        if (flushTimer) {
          clearTimeout(flushTimer)
          flushTimer = null
        }
        this.activeTails.delete(tailHandle)
        streamHandle.stop()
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
    this.conn.close()
  }
}
