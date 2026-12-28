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
import { MAX_CONTEXT_SIDE_LINES } from '../../shared/types'
import { pickLocaleText } from '../../shared/locale'
import { isErrorFileName } from '../../shared/logEntry'
import { formatSecondsOfDay } from '../../shared/timeline'
import { clampInt, hasCaseFoldableChars } from '../../shared/utils'
import { groupFilesByDate, isSupportedLogName, type RawFileEntry } from '../parser/files'
import { parseGrepContextOutput, parseRawText } from '../parser/logParser'
import {
  buildMountedRoots,
  LogFileAccessError,
  resolveMountedRemotePath,
  shellQuote,
  type MountedRoot
} from '../ssh/shell'
import { RemoteExecTimeoutError, type SSHConnection } from '../ssh/sshManager'
import {
  assertTailNotGzip,
  assertTimeJumpNotGzip,
  buildLevelPattern,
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

const MAX_TAIL_FLUSH_BYTES = 256 * 1024
// Bounded remote windows to protect small (e.g. 4 GB RAM) production servers from CPU/IO spikes
const REMOTE_GZIP_DECOMPRESS_LIMIT_BYTES = 64 * 1024 * 1024
const REMOTE_GZIP_TAIL_LIMIT_BYTES = 32 * 1024 * 1024
const META_PREFIX = '__VIEWLOG_META__\t'
const JUMP_META_PREFIX = '__VIEWLOG_JUMP__\t'
const TAIL_META_PREFIX = '__VIEWLOG_TAIL_META__:'
// Global search runs serially in its own exec slot under per-file and total caps
const GLOBAL_SLOT = 'globalSearch'
const GLOBAL_MAX_FILES = 40
const GLOBAL_TIME_BUDGET_MS = 25_000
const GLOBAL_PER_FILE_TIMEOUT_SEC = 8
const GLOBAL_LARGE_FILE_BYTES = 256 * 1024 * 1024
// Without remote `timeout`, a grep may outlive its closed channel, so sample big files sooner
const GLOBAL_LARGE_FILE_BYTES_NO_TIMEOUT = 32 * 1024 * 1024
const GLOBAL_CUMULATIVE_SCAN_BYTES = 512 * 1024 * 1024
const GLOBAL_MAX_OUTPUT_BYTES = 4 * 1024 * 1024

interface RemoteCapabilities {
  hasRg: boolean
  hasAwk: boolean
  hasTimeout: boolean
  lowPrioPrefix: string
}

// POSIX/mawk-safe new-entry header detector used to stop trailing stack capture before unrelated entries
const AWK_NEW_ENTRY_HEADER_RE =
  '^(\\[?[0-9][0-9][0-9][0-9][-\\/][0-9][0-9][-\\/][0-9][0-9][T ]|\\[[0-9][0-9]:[0-9][0-9]:[0-9][0-9][ \\t]|(time|ts|level|lvl)=|#[0-9]+[ \\t]+[0-9][0-9][0-9][0-9][-\\/]|[0-9]+\\.[0-9]+\\.[0-9]+\\.[0-9]+[ \\t])'

// POSIX/mawk-safe fast-skip for explicit INFO/DEBU/TRACE headers when searching only ERRO/WARN
const AWK_EXPLICIT_INFO_DEBU_RE =
  '^(\\[?[0-9][0-9][0-9][0-9][-\\/][0-9][0-9][-\\/][0-9][0-9][T ][0-9][0-9]:[0-9][0-9]:[0-9][0-9][^ \\t\\r]*[ \\t]+\\[?(info|inf|debug|debu|dbg|trace)\\]?([ \\t\\r:-]|$)|[ \\t]*\\{[^{]*"(level|lvl|severity|@l)"[ \\t]*:[ \\t]*"(info|inf|debug|debu|dbg|trace)")'

// Exported for unit tests asserting strict POSIX/mawk regex compatibility
export function buildAwkLevelRegex(levels: LogLevel[]): string {
  return buildLevelPattern(levels)
    .toLowerCase()
    .replace(/\[:space:\]/g, ' \\t\\r')
    .replace(/\[0-9\]\{2\}/g, '[0-9][0-9]')
    .replace(/\//g, '\\/')
}

function buildAwkLevelScanStage(
  caps: RemoteCapabilities,
  levels: LogLevel[],
  opts: { maxHits?: number; includeStack: boolean; inputFileRef?: string }
): string {
  const awkRe = buildAwkLevelRegex(levels)
  const skipInfoDebu = !levels.includes('INFO') && !levels.includes('DEBU')
  const hasCap = Boolean(opts.maxHits && opts.maxHits > 0)
  const capArg = hasCap ? `-v cap=${opts.maxHits} ` : ''
  const capGuard = hasCap
    ? `if (hits >= cap) { if (!k || $0 ~ /${AWK_NEW_ENTRY_HEADER_RE}/ || sc >= 40) exit; print NR "-" $0; sc++; next } `
    : ''
  const hitIncr = hasCap ? ' hits++;' : ''
  const jsonlExit = hasCap ? ' hits++; if (hits >= cap) exit;' : ''
  const skipClause = skipInfoDebu
    ? `if (tolower(h) ~ /${AWK_EXPLICIT_INFO_DEBU_RE}/) { k = 0; next } `
    : ''
  const jsonlSkipClause = skipInfoDebu
    ? `if (tolower(substr($0, 1, 256)) ~ /${AWK_EXPLICIT_INFO_DEBU_RE}/) next; `
    : ''
  // Scan only the 256-byte header prefix for standard timestamped logs (20x faster on huge JSON payloads),
  // while falling back to full-line scan for indented/compact JSON, logfmt, and CLF/Nginx access logs > 256B.
  const prog = opts.includeStack
    ? `{ ${capGuard}h = substr($0, 1, 256); ${skipClause}p = (length($0) > 256 && (h ~ /^[ \\t]*(\\{|[A-Za-z_@][A-Za-z0-9_.:@-]*=)/ || h ~ /\\/[0-9][0-9][0-9][0-9]:[0-9][0-9]:[0-9][0-9]/)) ? tolower($0) : tolower(h); if (p ~ /${awkRe}/) { print NR ":" $0;${hitIncr} k = 1; sc = 0; next } if (k) { if ($0 ~ /${AWK_NEW_ENTRY_HEADER_RE}/ || sc >= 40) { k = 0 } else { print NR "-" $0; sc++ } } }`
    : `{ ${jsonlSkipClause}if (tolower($0) ~ /${awkRe}/) { print NR ":" $0;${jsonlExit} } }`
  const filePart = opts.inputFileRef ? ` ${opts.inputFileRef}` : ''
  return `LC_ALL=C ${caps.lowPrioPrefix}awk ${capArg}${shellQuote(prog)}${filePart}`
}

function buildAwkStackTrimPipe(caps: RemoteCapabilities): string {
  const prog = `/^[0-9]+:/ { print; k = 1; next } /^--$/ { k = 0; next } k { if ($0 ~ /^[0-9]+-${AWK_NEW_ENTRY_HEADER_RE.slice(1)}/) { k = 0; next } print }`
  return ` | LC_ALL=C ${caps.lowPrioPrefix}awk ${shellQuote(prog)}`
}

function isAsciiPattern(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false
  }
  return true
}

/**
 * Compute grep/rg mode flags and whether LC_ALL=C byte-level fast matching is sound.
 * UTF-8 is self-synchronizing, so fixed-string matching without case-foldable characters (e.g. CJK/digits)
 * or with explicit case-sensitivity is byte-for-byte identical under LC_ALL=C and avoids
 * GNU grep's 5-20x slower multibyte mbrtowc/towlower fallback.
 */
function buildRemotePatternFlags(
  pattern: string,
  opts: { isRegex: boolean; caseSensitive: boolean; useRg: boolean }
): { flags: string[]; useCLocale: boolean } {
  const effectiveCaseSensitive =
    opts.caseSensitive || (!opts.isRegex && !hasCaseFoldableChars(pattern))
  const flags: string[] = []
  if (opts.useRg) {
    if (!opts.isRegex) flags.push('-F')
  } else {
    flags.push(opts.isRegex ? '-E' : '-F')
  }
  if (!effectiveCaseSensitive) flags.push('-i')
  const useCLocale = !opts.useRg && (isAsciiPattern(pattern) || (!opts.isRegex && effectiveCaseSensitive))
  return { flags, useCLocale }
}

/** Single source of truth for remote shell directory-containment check (prevents symlink escape). */
function buildRemoteContainmentClause(baseVar: string, dirVar: string, onEscape: string): string {
  return `[ "$${baseVar}" = "/" ] || case "$${dirVar}/" in "$${baseVar}/"*) ;; *) ${onEscape} ;; esac`
}

function buildRemoteFileGuard(quotedBase: string, quotedFile: string): string {
  return [
    `BASE=${quotedBase}; F=${quotedFile}`,
    `[ -L "$F" ] && { echo "__VIEWLOG_SYMLINK__" >&2; exit 4; }`,
    `[ -f "$F" ] || { echo "__VIEWLOG_NO_FILE__" >&2; exit 2; }`,
    `[ -r "$F" ] || { echo "__VIEWLOG_NO_PERM__" >&2; exit 3; }`,
    `BASE_P=$(cd -P -- "$BASE" 2>/dev/null && pwd -P)`,
    `DIR_P=$(cd -P -- "$(dirname -- "$F")" 2>/dev/null && pwd -P)`,
    `[ -n "$BASE_P" ] && [ -n "$DIR_P" ] || { echo "__VIEWLOG_NO_PERM__" >&2; exit 3; }`,
    buildRemoteContainmentClause('BASE_P', 'DIR_P', 'echo "__VIEWLOG_SYMLINK__" >&2; exit 4')
  ].join('\n')
}

function buildRemoteGrepStage(
  caps: RemoteCapabilities,
  useRg: boolean,
  opts: {
    extraFlags: readonly string[]
    exprArgs: string
    useCLocale?: boolean
    timeoutSec?: number
  }
): string {
  const locale = opts.useCLocale ? 'LC_ALL=C ' : ''
  const timeout = opts.timeoutSec ? `timeout ${opts.timeoutSec} ` : ''
  const bin = useRg ? 'rg --color=never -j 1 -a' : 'grep -a'
  const flagPart = opts.extraFlags.length > 0 ? ` ${opts.extraFlags.join(' ')}` : ''
  return `${locale}${timeout}${caps.lowPrioPrefix}${bin}${flagPart} ${opts.exprArgs}`
}

function buildRemoteChunkEmitLines(opts: {
  metaPrefix: string
  lowPrioPrefix: string
  lineCountMode: 'always' | 'skip' | 'bounded'
  maxLineCountOffset?: number
  extraFormat?: string
  extraArgs?: string
}): string[] {
  const fmtSuffix = opts.extraFormat ?? ''
  const argSuffix = opts.extraArgs ? ` ${opts.extraArgs}` : ''
  const maxOffset = opts.maxLineCountOffset ?? EXACT_LINE_COUNT_MAX_OFFSET
  const linesBeforeStmt =
    opts.lineCountMode === 'skip'
      ? [`  LINES_BEFORE=-1`]
      : opts.lineCountMode === 'bounded'
        ? [
            `  if [ "$START" -le ${maxOffset} ]; then`,
            `    LINES_BEFORE=$(LC_ALL=C ${opts.lowPrioPrefix}head -c "$START" "$F" | LC_ALL=C wc -l | tr -d ' \\t\\n')`,
            `  else`,
            `    LINES_BEFORE=-1`,
            `  fi`
          ]
        : [
            `  LINES_BEFORE=$(LC_ALL=C ${opts.lowPrioPrefix}head -c "$START" "$F" | LC_ALL=C wc -l | tr -d ' \\t\\n')`
          ]
  return [
    `if [ "$START" -eq 0 ]; then`,
    `  printf '${opts.metaPrefix}%s\\t0\\t0\\t1${fmtSuffix}\\n' "$SIZE"${argSuffix}`,
    `  [ "$LEN" -gt 0 ] && head -c "$LEN" "$F"`,
    `else`,
    ...linesBeforeStmt,
    `  PREV_NL=$(tail -c +"$START" "$F" | head -c 1 | wc -l | tr -d ' \\t\\n')`,
    `  printf '${opts.metaPrefix}%s\\t%s\\t%s\\t%s${fmtSuffix}\\n' "$SIZE" "$START" "$LINES_BEFORE" "$PREV_NL"${argSuffix}`,
    `  [ "$LEN" -gt 0 ] && tail -c +$((START + 1)) "$F" | head -c "$LEN"`,
    `fi`
  ]
}

function parseRemoteChunkMetaOutput(
  res: { stdoutBuffer?: Buffer; exitCode: number; stderr: string },
  remotePath: string,
  metaPrefix: string,
  errorText: string
): {
  totalSize: number
  startOffset: number
  linesBefore: number
  landedOnBoundary: boolean
  extraParts: string[]
  payloadBuf: Buffer
} {
  const outBuf = res.stdoutBuffer ?? Buffer.alloc(0)
  const metaPrefixBuf = Buffer.from(metaPrefix, 'utf8')
  const hasMetaPrefix =
    outBuf.length >= metaPrefixBuf.length &&
    outBuf.subarray(0, metaPrefixBuf.length).equals(metaPrefixBuf)

  assertRemoteFileExecOk(res, remotePath, { hasValidHeader: hasMetaPrefix })

  const headerEnd = outBuf.indexOf(0x0a)
  if (headerEnd === -1 || !hasMetaPrefix) {
    throw new Error(errorText)
  }

  const metaParts = outBuf.subarray(metaPrefixBuf.length, headerEnd).toString('utf8').split('\t')
  return {
    totalSize: Number(metaParts[0]) || 0,
    startOffset: Number(metaParts[1]) || 0,
    linesBefore: Number(metaParts[2]),
    landedOnBoundary: Number(metaParts[3]) === 1,
    extraParts: metaParts.slice(4),
    payloadBuf: outBuf.subarray(headerEnd + 1)
  }
}

function wrapJsonlShellBranch(jsonlCmd: string, normalCmd: string): string {
  return [
    `if [ "$(head -c 1 "$F" 2>/dev/null)" = "{" ] && [ "$(tail -n 1 "$F" 2>/dev/null | head -c 1)" = "{" ]; then`,
    `  ${jsonlCmd}`,
    `else`,
    `  ${normalCmd}`,
    `fi`
  ].join('\n')
}

function throwIfRemoteTimeout(enabled: boolean, exitCode: number): void {
  if (enabled && (exitCode === 124 || exitCode === 143)) {
    throw new RemoteExecTimeoutError(GLOBAL_PER_FILE_TIMEOUT_SEC)
  }
}

function assertRemoteFileExecOk(
  res: { exitCode: number; stderr: string },
  remotePath: string,
  options?: { allowExit1?: boolean; hasValidHeader?: boolean }
): void {
  if (res.stderr.includes('__VIEWLOG_NO_FILE__')) {
    throw new LogFileAccessError(
      pickLocaleText(`日志文件不存在：${remotePath}`, `Log file not found: ${remotePath}`)
    )
  }
  if (res.stderr.includes('__VIEWLOG_NO_PERM__')) {
    throw new LogFileAccessError(
      pickLocaleText(
        `无权限读取远端日志文件：${remotePath}`,
        `Permission denied reading remote log file: ${remotePath}`
      )
    )
  }
  if (res.stderr.includes('__VIEWLOG_SYMLINK__')) {
    throw new LogFileAccessError(
      pickLocaleText(
        '检测到远端软链越界访问，已拦截',
        'Remote symlink escape outside configured log directory blocked'
      )
    )
  }
  const minErrCode = options?.allowExit1 ? 2 : 1
  if (res.exitCode >= minErrCode && !options?.hasValidHeader) {
    const detail = res.stderr.trim() || `exit ${res.exitCode}`
    const message = pickLocaleText(
      `读取远端日志失败：${detail}`,
      `Remote log operation failed: ${detail}`
    )
    // grep/rg prefix read errors with the file path (e.g. rotated away mid-scan), unlike pattern errors
    throw res.stderr.includes(remotePath) ? new LogFileAccessError(message) : new Error(message)
  }
}

export class SSHLogSource implements LogSource {
  private readonly conn: SSHConnection
  private readonly roots: MountedRoot[]
  private capsCache: RemoteCapabilities | null = null
  private traceSeq = 0
  private readonly activeTails = new Set<TailHandle>()

  constructor(conn: SSHConnection, logDirs: string | readonly string[]) {
    this.conn = conn
    this.roots = buildMountedRoots(logDirs, 'remote')
  }

  private resolveRemoteTarget(file: string): { baseDir: string; remotePath: string } {
    return resolveMountedRemotePath(this.roots, file)
  }

  /**
   * Probe remote `rg`, `nice`, `ionice`, and `timeout` availability once per connection.
   * `ionice` and `timeout` are tested with `true` because restricted containers or legacy
   * BusyBox builds may expose binaries with incompatible flags or blocked syscalls.
   */
  private async getRemoteCapabilities(): Promise<RemoteCapabilities> {
    if (this.capsCache) return this.capsCache
    try {
      const cmd = [
        'RG=$(command -v rg >/dev/null 2>&1 && echo 1 || echo 0)',
        'NICE=$(nice -n 19 true >/dev/null 2>&1 && echo 1 || echo 0)',
        'IONICE=$(ionice -c 2 -n 7 true >/dev/null 2>&1 && echo 1 || echo 0)',
        'TIMEOUT=$(timeout 1 true >/dev/null 2>&1 && echo 1 || echo 0)',
        'AWK=$(command -v awk >/dev/null 2>&1 && echo 1 || echo 0)',
        `printf '%s %s %s %s %s\\n' "$RG" "$NICE" "$IONICE" "$TIMEOUT" "$AWK"`
      ].join('\n')
      const res = await this.conn.exec(cmd, 5000)
      const [rgFlag, niceFlag, ioniceFlag, timeoutFlag, awkFlag] = res.stdout.trim().split(/\s+/)
      const lowPrioPrefix =
        ioniceFlag === '1' && niceFlag === '1'
          ? 'ionice -c 2 -n 7 nice -n 19 '
          : niceFlag === '1'
            ? 'nice -n 19 '
            : ''
      this.capsCache = {
        hasRg: rgFlag === '1',
        hasAwk: awkFlag === '1',
        hasTimeout: timeoutFlag === '1',
        lowPrioPrefix
      }
    } catch {
      this.capsCache = { hasRg: false, hasAwk: false, hasTimeout: false, lowPrioPrefix: '' }
    }
    return this.capsCache
  }

  async testConnection(): Promise<{ fileCount: number; fingerprint?: string; groups?: DateGroup[] }> {
    await this.conn.connect()
    const groups = await this.listFiles()
    const fileCount = groups.reduce((acc, g) => acc + g.files.length, 0)
    return {
      fileCount,
      fingerprint: this.conn.getFingerprint(),
      groups
    }
  }

  async listFiles(): Promise<DateGroup[]> {
    const caps = await this.getRemoteCapabilities()
    const quotedDirs = this.roots.map((r) => shellQuote(r.baseDir))
    const checkLines = quotedDirs.flatMap((qDir) => [
      `DIR=${qDir}`,
      `if [ ! -d "$DIR" ]; then printf '__VIEWLOG_NO_DIR__\\t%s\\n' "$DIR" >&2; exit 2; fi`,
      `if [ ! -r "$DIR" ]; then printf '__VIEWLOG_NO_PERM__\\t%s\\n' "$DIR" >&2; exit 3; fi`
    ])
    const findLines = quotedDirs.map(
      (qDir, idx) =>
        `  ${caps.lowPrioPrefix}find ${qDir} -maxdepth 3 -type f \\( -iname '*.log' -o -iname '*.log.*' -o -iname '*.txt' -o -iname '*.gz' \\) ! -iname '*.tar.gz' ! -iname '*.tgz' -printf '${idx}\\t%P\\t%s\\t%T@\\n' 2>/dev/null`
    )
    const cmd = [
      ...checkLines,
      `if find ${quotedDirs[0]} -maxdepth 0 -printf '' 2>/dev/null; then`,
      ...findLines,
      `else`,
      `  ${caps.lowPrioPrefix}python3 -c 'import os,sys\nfor idx,base in enumerate(sys.argv[1:]):\n for r,ds,fs in os.walk(base):\n  rel_r=os.path.relpath(r,base)\n  d=0 if rel_r=="." else rel_r.count(os.sep)+1\n  if d>=3: ds[:]=[]\n  for f in fs:\n   l=f.lower()\n   if not l.endswith(".tar.gz") and not l.endswith(".tgz") and (l.endswith(".log") or ".log." in l or l.endswith(".txt") or l.endswith(".gz")):\n    p=os.path.join(r,f)\n    if os.path.islink(p): continue\n    try:\n     st=os.stat(p)\n     rel=f if rel_r=="." else os.path.join(rel_r,f)\n     print(f"{idx}\\t{rel}\\t{st.st_size}\\t{st.st_mtime}")\n    except OSError: pass' ${quotedDirs.join(' ')}`,
      `fi`
    ].join('\n')

    const timeoutMs = Math.min(30000, 15000 + (this.roots.length - 1) * 2000)
    const res = await this.conn.exec(cmd, timeoutMs, undefined, { slot: 'listFiles' })
    const extractTaggedDir = (tag: string): string => {
      for (const line of res.stderr.split('\n')) {
        if (line.startsWith(`${tag}\t`)) {
          return line.slice(tag.length + 1).trim()
        }
      }
      return this.roots[0].baseDir
    }
    if (res.exitCode === 2 || res.stderr.includes('__VIEWLOG_NO_DIR__')) {
      const missingDir = extractTaggedDir('__VIEWLOG_NO_DIR__')
      throw new Error(
        pickLocaleText(
          `远端日志目录不存在：${missingDir}`,
          `Remote log directory does not exist: ${missingDir}`
        )
      )
    }
    if (res.exitCode === 3 || res.stderr.includes('__VIEWLOG_NO_PERM__')) {
      const deniedDir = extractTaggedDir('__VIEWLOG_NO_PERM__')
      throw new Error(
        pickLocaleText(
          `无权限读取远端日志目录：${deniedDir}`,
          `Permission denied reading remote log directory: ${deniedDir}`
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
      if (parts.length < 4) continue
      const root = this.roots[Number(parts[0])]
      const rel = parts[1]
      if (!root || !isSupportedLogName(rel)) continue
      rawFiles.push({
        relativePath: root.label ? `${root.label}/${rel}` : rel,
        ...(root.label ? { innerRelativePath: rel } : {}),
        size: Number(parts[2]) || 0,
        mtimeMs: Math.round((Number(parts[3]) || 0) * 1000)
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
    const { baseDir, remotePath } = this.resolveRemoteTarget(req.file)
    const fileGuard = buildRemoteFileGuard(shellQuote(baseDir), shellQuote(remotePath))
    const limitBytes = clampInt(req.limitBytes, DEFAULT_CHUNK_BYTES, 1, 2 * 1024 * 1024)

    if (remotePath.toLowerCase().endsWith('.gz')) {
      const cmd = [
        fileGuard,
        `${caps.lowPrioPrefix}gzip -dc "$F" | head -c ${REMOTE_GZIP_DECOMPRESS_LIMIT_BYTES} | tail -c ${limitBytes}`
      ].join('\n')
      const res = await this.conn.exec(cmd, 20000, undefined, {
        slot: 'chunk',
        keepStdoutBuffer: true
      })
      assertRemoteFileExecOk(res, remotePath)
      const rawBuf = res.stdoutBuffer ?? Buffer.alloc(0)
      if (rawBuf.length === 0 && res.stderr.trim() && !/broken pipe|write error/i.test(res.stderr)) {
        throw new Error(
          pickLocaleText(
            `读取压缩日志失败：${res.stderr.trim()}`,
            `Failed to read gzip log: ${res.stderr.trim()}`
          )
        )
      }
      const trimmed =
        rawBuf.length >= limitBytes
          ? trimLeadingPartialLineFromBuffer(rawBuf, 1, false)
          : { text: rawBuf.toString('utf8'), startOffset: 0, droppedLeadingLine: false }
      const len = rawBuf.length
      return {
        entries: parseRawText(trimmed.text, req.file, 1),
        startOffset: 0,
        endOffset: len,
        hasMoreBefore: false,
        hasMoreAfter: false,
        startLine: 1,
        endLine: countRawTextLines(trimmed.text)
      }
    }

    const fromEndFlag = req.fromEnd || req.offset === undefined ? 1 : 0
    const reqOffset = Math.max(0, Math.floor(req.offset ?? 0))
    const hasKnownStart = Boolean(req.knownStartLine && req.knownStartLine >= 1)
    const hasKnownEnd = !fromEndFlag && reqOffset > 0 && Boolean(req.knownEndLine && req.knownEndLine > 1)
    const skipLineCount = Boolean(req.skipLineCount) || hasKnownStart || hasKnownEnd

    const cmd = [
      fileGuard,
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
      ...buildRemoteChunkEmitLines({
        metaPrefix: META_PREFIX,
        lowPrioPrefix: caps.lowPrioPrefix,
        lineCountMode: skipLineCount ? 'skip' : fromEndFlag === 1 ? 'bounded' : 'always',
        maxLineCountOffset: INITIAL_OPEN_EXACT_LINE_MAX_OFFSET
      })
    ].join('\n')

    const res = await this.conn.exec(cmd, 20000, undefined, {
      slot: 'chunk',
      keepStdoutBuffer: true
    })
    const { totalSize, startOffset, linesBefore, landedOnBoundary, payloadBuf } =
      parseRemoteChunkMetaOutput(
        res,
        remotePath,
        META_PREFIX,
        pickLocaleText('读取日志元信息失败', 'Failed to read log metadata')
      )

    if (totalSize === 0) return emptyChunk(0, 0)

    return finalizeChunkResponse({
      file: req.file,
      payloadBuf,
      startOffset,
      totalSize,
      landedOnBoundary,
      linesBefore,
      knownEndLine: req.knownEndLine,
      knownStartLine: req.knownStartLine,
      approximateLineNumbers:
        linesBefore < 0 && !hasKnownStart && !hasKnownEnd && startOffset > 0
    })
  }

  /**
   * Single-roundtrip remote binary search by timestamp (POSIX sh + awk + lseek-backed `tail -c`),
   * reading at most ~540 KB total even on multi-GB logs and skipping prefix `wc -l` past 32 MB.
   */
  async jumpToTime(req: TimeJumpRequest): Promise<TimeJumpResponse> {
    const caps = await this.getRemoteCapabilities()
    const { baseDir, remotePath } = this.resolveRemoteTarget(req.file)
    assertTimeJumpNotGzip(remotePath)
    const fileGuard = buildRemoteFileGuard(shellQuote(baseDir), shellQuote(remotePath))
    const targetSec = clampInt(req.targetSeconds, 0, 0, 86399)
    const limitBytes = clampInt(req.limitBytes, DEFAULT_CHUNK_BYTES, 1, 2 * 1024 * 1024)
    const stopSpan = Math.min(64 * 1024, Math.floor(limitBytes / 4))
    const probeBytes = TIME_JUMP_PROBE_BYTES
    const wideProbeBytes = TIME_JUMP_PROBE_BYTES * 4

    const awkExtractor = [
      `{`,
      `  if (skip == 1 && NR == 1) next`,
      `  h = substr($0, 1, 256)`,
      `  d = "0"; sec = -1`,
      `  if (match(h, /[0-9][0-9][0-9][0-9][-\\/][0-9][0-9][-\\/][0-9][0-9][T ][0-9][0-9]:[0-9][0-9]:[0-9][0-9]/)) {`,
      `    s = substr(h, RSTART, RLENGTH)`,
      `    mo = substr(s, 6, 2) + 0; dy = substr(s, 9, 2) + 0`,
      `    hh = substr(s, 12, 2) + 0; mi = substr(s, 15, 2) + 0; ss = substr(s, 18, 2) + 0`,
      `    if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31 && hh <= 23 && mi <= 59 && ss <= 59) {`,
      `      d = substr(s, 1, 4) substr(s, 6, 2) substr(s, 9, 2)`,
      `      sec = hh * 3600 + mi * 60 + ss`,
      `    }`,
      `  } else if (match(h, /[0-9][0-9]:[0-9][0-9]:[0-9][0-9]/)) {`,
      `    s = substr(h, RSTART, RLENGTH)`,
      `    hh = substr(s, 1, 2) + 0; mi = substr(s, 4, 2) + 0; ss = substr(s, 7, 2) + 0`,
      `    if (hh <= 23 && mi <= 59 && ss <= 59) sec = hh * 3600 + mi * 60 + ss`,
      `  }`,
      `  if (sec >= 0) {`,
      `    res = d " " sec`,
      `    if (mode == "first") { print res; exit }`,
      `  }`,
      `}`,
      `END { if (mode == "last" && res != "") print res }`
    ].join('\n')

    const cmd = [
      fileGuard,
      `SIZE=$(wc -c < "$F" | tr -d ' \\t\\n')`,
      `if [ "$SIZE" -eq 0 ]; then printf '${JUMP_META_PREFIX}0\\t0\\t0\\t1\\tno_timestamps\\t-1\\t-1\\n'; exit 0; fi`,
      `probe_ts() {`,
      `  P_OFF="$1"; P_LEN="$2"; P_MODE="$3"`,
      `  P_SKIP=0; [ "$P_OFF" -gt 0 ] && P_SKIP=1`,
      `  LC_ALL=C ${caps.lowPrioPrefix}tail -c +$((P_OFF + 1)) "$F" | head -c "$P_LEN" | LC_ALL=C awk -v skip="$P_SKIP" -v mode="$P_MODE" '${awkExtractor}'`,
      `}`,
      `FIRST_OUT=$(probe_ts 0 ${probeBytes} first)`,
      `[ -z "$FIRST_OUT" ] && FIRST_OUT=$(probe_ts 0 ${wideProbeBytes} first)`,
      `TAIL_OFF=$((SIZE - ${probeBytes * 2})); [ "$TAIL_OFF" -lt 0 ] && TAIL_OFF=0`,
      `LAST_OUT=$(probe_ts "$TAIL_OFF" ${probeBytes * 2} last)`,
      `if [ -z "$LAST_OUT" ]; then`,
      `  TAIL_OFF=$((SIZE - ${wideProbeBytes})); [ "$TAIL_OFF" -lt 0 ] && TAIL_OFF=0`,
      `  LAST_OUT=$(probe_ts "$TAIL_OFF" ${wideProbeBytes} last)`,
      `fi`,
      `STATUS="matched"; START=0; FIRST_SEC=-1; LAST_SEC=-1`,
      `if [ -z "$FIRST_OUT" ] || [ -z "$LAST_OUT" ]; then`,
      `  STATUS="no_timestamps"`,
      `  START=$((SIZE - ${limitBytes})); [ "$START" -lt 0 ] && START=0`,
      `else`,
      `  FIRST_DAY=\${FIRST_OUT%% *}; FIRST_SEC=\${FIRST_OUT##* }`,
      `  LAST_DAY=\${LAST_OUT%% *}; LAST_SEC=\${LAST_OUT##* }`,
      `  USE_DATE=0`,
      `  if [ "$FIRST_DAY" != "0" ] && [ "$LAST_DAY" != "0" ] && [ "$FIRST_DAY" -lt "$LAST_DAY" ]; then USE_DATE=1; fi`,
      `  WRAP=0`,
      `  if [ "$USE_DATE" -eq 0 ] && [ "$FIRST_SEC" -gt "$LAST_SEC" ]; then WRAP=1; fi`,
      `  TARGET=${targetSec}`,
      `  ts_lt() { [ "$1" -lt "$3" ] || { [ "$1" -eq "$3" ] && [ "$2" -lt "$4" ]; }; }`,
      `  ts_gt() { [ "$1" -gt "$3" ] || { [ "$1" -eq "$3" ] && [ "$2" -gt "$4" ]; }; }`,
      `  prev_day() { LC_ALL=C awk -v d="$1" 'BEGIN{y=int(d/10000);m=int(d/100)%100;dy=d%100;if(dy>1){dy--}else{if(m>1){m--}else{m=12;y--}if(m==2)dy=((y%4==0&&y%100!=0)||y%400==0)?29:28;else if(m==4||m==6||m==9||m==11)dy=30;else dy=31}printf "%04d%02d%02d",y,m,dy}'; }`,
      `  if [ "$USE_DATE" -eq 1 ]; then`,
      `    F_D="$FIRST_DAY"; F_S="$FIRST_SEC"; L_D="$LAST_DAY"; L_S="$LAST_SEC"; T_D="$LAST_DAY"; T_S="$TARGET"`,
      `    if [ "$TARGET" -gt "$LAST_SEC" ]; then`,
      `      P_D=$(prev_day "$LAST_DAY")`,
      `      if ! ts_lt "$P_D" "$TARGET" "$FIRST_DAY" "$FIRST_SEC"; then T_D="$P_D"; fi`,
      `    fi`,
      `  elif [ "$WRAP" -eq 1 ]; then`,
      `    F_D=0; F_S="$FIRST_SEC"; L_D=1; L_S="$LAST_SEC"; T_D=0; T_S="$TARGET"`,
      `    [ "$TARGET" -lt "$FIRST_SEC" ] && T_D=1`,
      `  else`,
      `    F_D=0; F_S="$FIRST_SEC"; L_D=0; L_S="$LAST_SEC"; T_D=0; T_S="$TARGET"`,
      `  fi`,
      `  if ts_lt "$T_D" "$T_S" "$F_D" "$F_S"; then`,
      `    STATUS="before_start"; START=0`,
      `  elif ts_gt "$T_D" "$T_S" "$L_D" "$L_S"; then`,
      `    STATUS="after_end"`,
      `    if [ "$SIZE" -le ${limitBytes} ]; then START=0; else START=$((SIZE - ${limitBytes})); fi`,
      `  elif [ "$SIZE" -le ${limitBytes} ] || { [ "$T_D" -eq "$F_D" ] && [ "$T_S" -eq "$F_S" ]; }; then`,
      `    START=0`,
      `  elif [ "$T_D" -eq "$L_D" ] && [ "$T_S" -eq "$L_S" ]; then`,
      `    START=$((SIZE - ${limitBytes}))`,
      `  else`,
      `    LO=0; HI="$SIZE"; STEP=0`,
      `    while [ "$STEP" -lt 18 ] && [ $((HI - LO)) -gt ${stopSpan} ]; do`,
      `      MID=$(((LO + HI) / 2))`,
      `      M_OUT=$(probe_ts "$MID" ${probeBytes} first)`,
      `      [ -z "$M_OUT" ] && M_OUT=$(probe_ts "$MID" ${wideProbeBytes} first)`,
      `      [ -z "$M_OUT" ] && break`,
      `      M_D=\${M_OUT%% *}; M_S=\${M_OUT##* }`,
      `      if [ "$USE_DATE" -eq 1 ]; then`,
      `        [ "$M_D" = "0" ] && break`,
      `      elif [ "$WRAP" -eq 1 ]; then`,
      `        M_D=0; [ "$M_S" -lt "$FIRST_SEC" ] && M_D=1`,
      `      else`,
      `        M_D=0`,
      `      fi`,
      `      if ts_lt "$M_D" "$M_S" "$T_D" "$T_S"; then LO="$MID"; else HI="$MID"; fi`,
      `      STEP=$((STEP + 1))`,
      `    done`,
      `    START=$((LO - ${probeBytes})); [ "$START" -lt 0 ] && START=0`,
      `  fi`,
      `fi`,
      `REM=$((SIZE - START)); LEN=${limitBytes}; [ "$LEN" -gt "$REM" ] && LEN=$REM`,
      ...buildRemoteChunkEmitLines({
        metaPrefix: JUMP_META_PREFIX,
        lowPrioPrefix: caps.lowPrioPrefix,
        lineCountMode: 'bounded',
        extraFormat: '\\t%s\\t%s\\t%s',
        extraArgs: '"$STATUS" "$FIRST_SEC" "$LAST_SEC"'
      })
    ].join('\n')

    const res = await this.conn.exec(cmd, 20000, undefined, {
      slot: 'chunk',
      keepStdoutBuffer: true
    })
    const { totalSize, startOffset, linesBefore, landedOnBoundary, extraParts, payloadBuf } =
      parseRemoteChunkMetaOutput(
        res,
        remotePath,
        JUMP_META_PREFIX,
        pickLocaleText('按时间跳转读取日志失败', 'Failed to jump to timestamp in remote log')
      )
    const rawStatus = extraParts[0] as TimeJumpStatus
    const status: TimeJumpStatus =
      rawStatus === 'before_start' ||
      rawStatus === 'after_end' ||
      rawStatus === 'no_timestamps'
        ? rawStatus
        : 'matched'
    const firstSec = Number(extraParts[1])
    const lastSec = Number(extraParts[2])

    if (totalSize === 0) {
      return buildTimeJumpResponse(emptyChunk(0, 0), {
        status: 'no_timestamps',
        targetSeconds: targetSec
      })
    }

    const chunk = finalizeChunkResponse({
      file: req.file,
      payloadBuf,
      startOffset,
      totalSize,
      landedOnBoundary,
      linesBefore,
      approximateLineNumbers: linesBefore < 0 && startOffset > 0
    })

    const fileTimeSpan =
      Number.isFinite(firstSec) &&
      firstSec >= 0 &&
      Number.isFinite(lastSec) &&
      lastSec >= 0
        ? {
            start: formatSecondsOfDay(firstSec, true),
            end: formatSecondsOfDay(lastSec, true)
          }
        : undefined

    return buildTimeJumpResponse(chunk, {
      status,
      targetSeconds: targetSec,
      fileTimeSpan
    })
  }

  async readContext(req: ContextRequest): Promise<ContextResponse> {
    const caps = await this.getRemoteCapabilities()
    const { baseDir, remotePath } = this.resolveRemoteTarget(req.file)
    const fileGuard = buildRemoteFileGuard(shellQuote(baseDir), shellQuote(remotePath))
    const focusLine = Math.max(1, Math.floor(req.line))
    const startLine = Math.max(1, focusLine - clampInt(req.before, 30, 5, MAX_CONTEXT_SIDE_LINES))
    const endLine = focusLine + clampInt(req.after, 30, 5, MAX_CONTEXT_SIDE_LINES)

    // Append `${endLine}q` so `sed` exits immediately after the target slice instead of scanning to EOF
    const sedExpr = `'${startLine},${endLine}p;${endLine}q'`
    const bodyCmd = remotePath.toLowerCase().endsWith('.gz')
      ? `LC_ALL=C ${caps.lowPrioPrefix}gzip -dc "$F" | LC_ALL=C sed -n ${sedExpr}`
      : `LC_ALL=C ${caps.lowPrioPrefix}sed -n ${sedExpr} "$F"`

    const res = await this.conn.exec(`${fileGuard}\n${bodyCmd}`, 15000, undefined, { slot: 'context' })
    assertRemoteFileExecOk(res, remotePath)
    const entries = parseRawText(res.stdout, req.file, startLine)
    const rawLineCount = countRawTextLines(res.stdout)
    const actualEndLine = rawLineCount > 0 ? startLine + rawLineCount - 1 : Math.max(0, startLine - 1)
    const lastEntry = entries[entries.length - 1]
    return {
      file: req.file,
      entries,
      focusLine,
      startLine,
      endLine: lastEntry ? Math.max(lastEntry.endLine, actualEndLine) : actualEndLine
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

  private async searchWithSlot(req: SearchRequest, slot: string): Promise<BudgetedSearchResponse> {
    const startedAt = Date.now()
    const { baseDir, remotePath } = this.resolveRemoteTarget(req.file)
    const fileGuard = buildRemoteFileGuard(shellQuote(baseDir), shellQuote(remotePath))
    const maxMatches = clampInt(req.maxMatches, DEFAULT_MAX_MATCHES, 1, 1000)
    const { query, extraTerms, excludeTerms } = resolveSearchTerms(req)
    const hasExtraTerms = extraTerms.length > 0
    const levels = req.levels ?? []
    const hasExcludeTerms = excludeTerms.length > 0
    const isTailSample = req.sampleFrom === 'tail'
    const isGlobal = slot === GLOBAL_SLOT
    const gzipLimitBytes = isGlobal
      ? GLOBAL_SEARCH_GZIP_DECOMPRESS_LIMIT_BYTES
      : REMOTE_GZIP_DECOMPRESS_LIMIT_BYTES
    // Global tail samples skip the full-file line count so multi-GB files are never read end to end;
    // their line numbers are relative to the tail window
    const skipTailLineCount = isGlobal && isTailSample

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
    const needsPostFilter = isCombinedLevelSearch || hasExcludeTerms || hasExtraTerms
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

    const { flags: patternFlags, useCLocale } = buildRemotePatternFlags(pattern, {
      isRegex,
      caseSensitive,
      useRg
    })
    baseFlags.push(...patternFlags)

    const cappedFlags = !isTailSample ? [...baseFlags, '-m', String(remoteMatchCap)] : baseFlags
    const envPrefix = useCLocale ? 'LC_ALL=C ' : ''
    const runPrefix = `${envPrefix}${caps.lowPrioPrefix}`
    const useOuterTimeout = isGlobal && caps.hasTimeout
    const fileRef = useOuterTimeout ? '"$1"' : '"$F"'
    const wrapTimeout = (pipeline: string): string =>
      useOuterTimeout
        ? `timeout ${GLOBAL_PER_FILE_TIMEOUT_SEC} sh -c ${shellQuote(pipeline)} _ "$F"`
        : pipeline
    // Level-only hits always land on entry headers, so skip unnecessary `-B 20` leading context
    const contextFlags = isExcludeOnly ? '' : isLevelOnly ? '-A 40' : '-B 20 -A 40'
    const contextPart = contextFlags ? ` ${contextFlags}` : ''
    const flagsStr = cappedFlags.join(' ')
    const uncappedFlagsStr = baseFlags.join(' ')
    const levelPipePattern =
      isCombinedLevelSearch && !(isErrorFile && levels.includes('ERRO'))
        ? buildLevelPattern(levels)
        : ''
    let jsonlPipe = ''
    if (!isTailSample && (hasExtraTerms || hasExcludeTerms || levelPipePattern)) {
      const hasAfterExtra = hasExcludeTerms || Boolean(levelPipePattern)
      for (let i = 0; i < extraTerms.length; i++) {
        const term = extraTerms[i]
        const isLast = !hasAfterExtra && i === extraTerms.length - 1
        // Stage 1 emits `<lineNo>:<json>` via `-n`; numeric or colon-prefixed terms would otherwise
        // match the line-number prefix and prematurely trip `-m` before scanning real hits.
        const needsLineAnchor = /^\d+$|^\d*:/.test(term)
        const pipePattern = needsLineAnchor
          ? `^[0-9]+:.*${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
          : term
        const { flags: termFlags, useCLocale: termCLocale } = buildRemotePatternFlags(pipePattern, {
          isRegex: needsLineAnchor,
          caseSensitive: Boolean(req.caseSensitive) || !hasCaseFoldableChars(term),
          useRg
        })
        const stageFlags = isLast ? [...termFlags, '-m', String(maxMatches + 1)] : termFlags
        jsonlPipe += ` | ${buildRemoteGrepStage(caps, useRg, { extraFlags: stageFlags, exprArgs: `-e ${shellQuote(pipePattern)}`, useCLocale: termCLocale })}`
      }
      if (hasExcludeTerms) {
        const anchoredExcludes: string[] = []
        const literalExcludes: string[] = []
        for (const term of excludeTerms) {
          if (/^\d+$|^\d*:/.test(term)) anchoredExcludes.push(term)
          else literalExcludes.push(term)
        }
        if (literalExcludes.length > 0) {
          const isLastExclude = anchoredExcludes.length === 0 && !levelPipePattern
          const literalCaseSensitive =
            Boolean(req.caseSensitive) || literalExcludes.every((t) => !hasCaseFoldableChars(t))
          const exFlags = ['-F', '-v']
          if (!literalCaseSensitive) exFlags.push('-i')
          if (isLastExclude) exFlags.push('-m', String(maxMatches + 1))
          const exCLocale =
            !useRg &&
            (literalCaseSensitive || literalExcludes.every((t) => isAsciiPattern(t)))
          const exprArgs = literalExcludes.map((t) => `-e ${shellQuote(t)}`).join(' ')
          jsonlPipe += ` | ${buildRemoteGrepStage(caps, useRg, { extraFlags: exFlags, exprArgs, useCLocale: exCLocale })}`
        }
        if (anchoredExcludes.length > 0) {
          const isLastExclude = !levelPipePattern
          const anchoredPatterns = anchoredExcludes.map(
            (term) => `^[0-9]+:.*${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`
          )
          const anchoredCaseSensitive =
            Boolean(req.caseSensitive) || anchoredExcludes.every((t) => !hasCaseFoldableChars(t))
          const exFlags = useRg ? ['-v'] : ['-E', '-v']
          if (!anchoredCaseSensitive) exFlags.push('-i')
          if (isLastExclude) exFlags.push('-m', String(maxMatches + 1))
          const exCLocale = !useRg && anchoredExcludes.every((t) => isAsciiPattern(t))
          const exprArgs = anchoredPatterns.map((p) => `-e ${shellQuote(p)}`).join(' ')
          jsonlPipe += ` | ${buildRemoteGrepStage(caps, useRg, { extraFlags: exFlags, exprArgs, useCLocale: exCLocale })}`
        }
      }
      if (levelPipePattern) {
        const lvlFlags = useRg ? ['-i', '-m', String(maxMatches + 1)] : ['-E', '-i', '-m', String(maxMatches + 1)]
        jsonlPipe += ` | ${buildRemoteGrepStage(caps, useRg, { extraFlags: lvlFlags, exprArgs: `-e ${shellQuote(levelPipePattern)}`, useCLocale: !useRg })}`
      }
    }

    // Fast remote level-only scan:
    // - Without rg, LC_ALL=C awk scans only the 256-byte header prefix and stops stack capture
    //   at the next timestamped entry (20x faster CPU + avoids transferring trailing INFO payloads).
    // - With rg, keep SIMD rg speed and pipe through awk stack trimmer to drop trailing INFO lines.
    const useAwkFastLevelScan = isLevelOnly && !isErrorFile && caps.hasAwk && !useRg
    const levelTrimPipe =
      isLevelOnly && !isErrorFile && caps.hasAwk && useRg ? buildAwkStackTrimPipe(caps) : ''

    let cmd: string
    if (isGzip) {
      const gzipBody = useAwkFastLevelScan
        ? isTailSample
          ? `LC_ALL=C ${caps.lowPrioPrefix}gzip -dc ${fileRef} | head -c ${Math.min(gzipLimitBytes, REMOTE_GZIP_TAIL_LIMIT_BYTES)} | ${buildAwkLevelScanStage(caps, levels, { includeStack: true })} | tail -n 25000`
          : `LC_ALL=C ${caps.lowPrioPrefix}gzip -dc ${fileRef} | head -c ${gzipLimitBytes} | ${buildAwkLevelScanStage(caps, levels, { maxHits: remoteMatchCap, includeStack: true })}`
        : isTailSample
          ? `LC_ALL=C ${caps.lowPrioPrefix}gzip -dc ${fileRef} | head -c ${Math.min(gzipLimitBytes, REMOTE_GZIP_TAIL_LIMIT_BYTES)} | ${runPrefix}grep ${flagsStr}${contextPart} -e ${quotedPattern} | tail -n 25000`
          : `LC_ALL=C ${caps.lowPrioPrefix}gzip -dc ${fileRef} | head -c ${gzipLimitBytes} | ${runPrefix}grep ${flagsStr}${contextPart} -e ${quotedPattern}`
      cmd = `${fileGuard}\n${wrapTimeout(gzipBody)}`
    } else {
      const bin = useRg ? 'rg' : 'grep'
      if (isTailSample) {
        const jsonlTailCmd = wrapTimeout(
          useAwkFastLevelScan
            ? `${caps.lowPrioPrefix}tail -c ${TAIL_SAMPLE_WINDOW_BYTES} ${fileRef} | ${buildAwkLevelScanStage(caps, levels, { includeStack: false })} | tail -n 12000`
            : `${caps.lowPrioPrefix}tail -c ${TAIL_SAMPLE_WINDOW_BYTES} ${fileRef} | ${runPrefix}${bin} ${flagsStr} -e ${quotedPattern} | tail -n 12000`
        )
        const normalTailCmd = wrapTimeout(
          useAwkFastLevelScan
            ? `${caps.lowPrioPrefix}tail -c ${TAIL_SAMPLE_WINDOW_BYTES} ${fileRef} | ${buildAwkLevelScanStage(caps, levels, { includeStack: true })} | tail -n 25000`
            : `${caps.lowPrioPrefix}tail -c ${TAIL_SAMPLE_WINDOW_BYTES} ${fileRef} | ${runPrefix}${bin} ${flagsStr}${contextPart} -e ${quotedPattern}${levelTrimPipe} | tail -n 25000`
        )
        const metaLines = skipTailLineCount
          ? []
          : [
              // Bounded 8 MB tail window protects low-RAM servers on multi-GB logs;
              // skip prefix wc -l beyond 32 MB so multi-GB issue analysis never scans the whole file.
              `SIZE=$(wc -c < "$F" | tr -d ' \\t\\n')`,
              `if [ "$SIZE" -gt ${TAIL_SAMPLE_WINDOW_BYTES} ]; then`,
              `  SKIP=$((SIZE - ${TAIL_SAMPLE_WINDOW_BYTES}))`,
              `  if [ "$SKIP" -le ${EXACT_LINE_COUNT_MAX_OFFSET} ]; then`,
              `    LINES_BEFORE=$(LC_ALL=C ${caps.lowPrioPrefix}head -c "$SKIP" "$F" | LC_ALL=C wc -l | tr -d ' \\t\\n')`,
              `  else`,
              `    LINES_BEFORE=0`,
              `  fi`,
              `else`,
              `  LINES_BEFORE=0`,
              `fi`,
              `printf '${TAIL_META_PREFIX}%s\\t%s\\n' "$SIZE" "$LINES_BEFORE"`
            ]
        cmd = [fileGuard, ...metaLines, wrapJsonlShellBranch(jsonlTailCmd, normalTailCmd)].join('\n')
      } else {
        // Single-RTT check: short-circuit on first byte to avoid tail/cut forks on non-JSONL files
        const jsonlSearchCmd = wrapTimeout(
          jsonlPipe
            ? `${runPrefix}${bin} ${uncappedFlagsStr} -e ${quotedPattern} -- ${fileRef}${jsonlPipe}`
            : useAwkFastLevelScan
              ? buildAwkLevelScanStage(caps, levels, {
                  maxHits: remoteMatchCap,
                  includeStack: false,
                  inputFileRef: fileRef
                })
              : `${runPrefix}${bin} ${flagsStr} -e ${quotedPattern} -- ${fileRef}`
        )
        const normalSearchCmd = wrapTimeout(
          useAwkFastLevelScan
            ? buildAwkLevelScanStage(caps, levels, {
                maxHits: remoteMatchCap,
                includeStack: true,
                inputFileRef: fileRef
              })
            : `${runPrefix}${bin} ${flagsStr}${contextPart} -e ${quotedPattern} -- ${fileRef}${levelTrimPipe}`
        )
        cmd = `${fileGuard}\n${wrapJsonlShellBranch(jsonlSearchCmd, normalSearchCmd)}`
      }
    }

    const res = await this.conn.exec(
      cmd,
      isGlobal ? GLOBAL_PER_FILE_TIMEOUT_SEC * 1000 + 1000 : 30000,
      isGlobal ? GLOBAL_MAX_OUTPUT_BYTES : undefined,
      { slot }
    )
    throwIfRemoteTimeout(useOuterTimeout, res.exitCode)
    assertRemoteFileExecOk(res, remotePath, { allowExit1: true })

    let rawOutput = res.stdout
    let tailWindowClipped = skipTailLineCount
    let tailLineOffset = 0
    if (isTailSample && !isGzip && rawOutput.startsWith(TAIL_META_PREFIX)) {
      const nlIdx = rawOutput.indexOf('\n')
      if (nlIdx !== -1) {
        const metaParts = rawOutput.slice(TAIL_META_PREFIX.length, nlIdx).trim().split('\t')
        const sizeVal = Number(metaParts[0]) || 0
        tailLineOffset = Number(metaParts[1]) || 0
        tailWindowClipped = sizeVal > TAIL_SAMPLE_WINDOW_BYTES
        rawOutput = rawOutput.slice(nlIdx + 1)
      }
    }
    if (!rawOutput.trim() && res.stderr.trim() && !/broken pipe|write error/i.test(res.stderr)) {
      const errMsg = pickLocaleText(
        `远端搜索失败：${res.stderr.trim()}`,
        `Remote search failed: ${res.stderr.trim()}`
      )
      // Piped commands (e.g. rg | awk) exit 0 from the tail process even when the file vanished mid-scan
      throw res.stderr.includes(remotePath) ? new LogFileAccessError(errMsg) : new Error(errMsg)
    }

    const rawEntries = parseGrepContextOutput(rawOutput, req.file, tailLineOffset)
    const trackRemoteCapTruncation = (needsPostFilter || isLevelOnly) && !isTailSample
    let rawMatchedLineCount = 0
    if (trackRemoteCapTruncation) {
      for (const e of rawEntries) {
        rawMatchedLineCount += e.matchedLines?.length ?? 0
      }
    }

    const allowedLevels = levels.length > 0 ? new Set<LogLevel>(levels) : null
    const filterOpts = {
      allowedLevels,
      extraTerms,
      excludeTerms,
      caseSensitive: Boolean(req.caseSensitive)
    }
    let entries =
      allowedLevels || hasExtraTerms || hasExcludeTerms
        ? rawEntries.filter((e) => matchesSearchEntryFilters(e, filterOpts))
        : rawEntries

    const budgetCapped = Boolean(res.truncated) || (isTailSample && tailWindowClipped)
    const truncated =
      entries.length > maxMatches ||
      budgetCapped ||
      (trackRemoteCapTruncation && rawMatchedLineCount >= remoteMatchCap)
    if (entries.length > maxMatches) {
      entries = isTailSample ? entries.slice(entries.length - maxMatches) : entries.slice(0, maxMatches)
    }

    if (req.sortOrder === 'desc') {
      entries.reverse()
    }

    const response: BudgetedSearchResponse = {
      entries,
      totalHits: entries.length,
      truncated,
      durationMs: Date.now() - startedAt,
      engine
    }
    if (isGlobal && budgetCapped) {
      response.budgetCapped = true
    }
    return response
  }

  private async prefilterRemoteBatchForRoot(
    baseDir: string,
    items: Array<{ relativePath: string; remotePath: string }>,
    spec: { pattern: string; isRegex: boolean; caseSensitive: boolean },
    caps: RemoteCapabilities
  ): Promise<{ matchedPaths: Set<string>; skippedPaths: Set<string> }> {
    const pathMap = new Map<string, string>()
    const quotedFiles: string[] = []
    for (const item of items) {
      pathMap.set(item.remotePath, item.relativePath)
      quotedFiles.push(shellQuote(item.remotePath))
    }

    const useRg = caps.hasRg
    const { flags, useCLocale } = buildRemotePatternFlags(spec.pattern, {
      isRegex: spec.isRegex,
      caseSensitive: spec.caseSensitive,
      useRg
    })
    const searchCmd = buildRemoteGrepStage(caps, useRg, {
      extraFlags: [...(useRg ? ['--no-mmap'] : []), '-l', ...flags],
      exprArgs: `-e ${shellQuote(spec.pattern)} -- "$@"`,
      useCLocale,
      timeoutSec: caps.hasTimeout ? GLOBAL_PER_FILE_TIMEOUT_SEC : undefined
    })

    const cmd = [
      `BASE=${shellQuote(baseDir)}`,
      `BASE_P=$(cd -P -- "$BASE" 2>/dev/null && pwd -P)`,
      `[ -n "$BASE_P" ] || { echo "__VIEWLOG_NO_PERM__" >&2; exit 3; }`,
      `LAST_DIR=""`,
      `set --`,
      `for F in ${quotedFiles.join(' ')}; do`,
      `  if [ -L "$F" ] || [ ! -f "$F" ] || [ ! -r "$F" ]; then`,
      `    printf '__VIEWLOG_SKIP__:%s\\n' "$F" >&2`,
      `    continue`,
      `  fi`,
      `  D=\${F%/*}; [ -n "$D" ] || D=/`,
      `  if [ "$D" != "$LAST_DIR" ]; then`,
      `    DIR_P=$(cd -P -- "$D" 2>/dev/null && pwd -P)`,
      `    if [ -z "$DIR_P" ]; then`,
      `      printf '__VIEWLOG_SKIP__:%s\\n' "$F" >&2`,
      `      continue`,
      `    fi`,
      `    ${buildRemoteContainmentClause('BASE_P', 'DIR_P', `printf '__VIEWLOG_SKIP__:%s\\n' "$F" >&2; continue`)}`,
      `    LAST_DIR="$D"`,
      `  fi`,
      `  set -- "$@" "$F"`,
      `done`,
      `[ "$#" -gt 0 ] || exit 0`,
      searchCmd
    ].join('\n')

    const res = await this.conn.exec(cmd, GLOBAL_PER_FILE_TIMEOUT_SEC * 1000 + 1000, 512 * 1024, {
      slot: GLOBAL_SLOT
    })
    throwIfRemoteTimeout(caps.hasTimeout, res.exitCode)

    const skippedPaths = new Set<string>()
    const errLines: string[] = []
    for (const rawLine of res.stderr.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      if (line.startsWith('__VIEWLOG_SKIP__:')) {
        const rel = pathMap.get(line.slice('__VIEWLOG_SKIP__:'.length))
        if (rel) skippedPaths.add(rel)
      } else if (line) {
        errLines.push(line)
      }
    }

    assertRemoteFileExecOk(
      { exitCode: res.exitCode, stderr: errLines.join('\n') },
      baseDir,
      { allowExit1: true }
    )

    const matchedPaths = new Set<string>()
    for (const rawLine of res.stdout.split('\n')) {
      const line = rawLine.replace(/\r$/, '')
      if (!line) continue
      const rel = pathMap.get(line)
      if (rel) matchedPaths.add(rel)
    }
    return { matchedPaths, skippedPaths }
  }

  private async prefilterRemoteBatch(
    files: LogFileItem[],
    spec: { pattern: string; isRegex: boolean; caseSensitive: boolean },
    caps: RemoteCapabilities,
    options: Pick<GlobalSearchRuntimeOptions, 'shouldAbort' | 'isUserCancelled'>
  ): Promise<{ matchedPaths: Set<string>; skippedPaths: Set<string> }> {
    const byRoot = new Map<string, Array<{ relativePath: string; remotePath: string }>>()
    const matchedPaths = new Set<string>()
    const skippedPaths = new Set<string>()
    for (const file of files) {
      try {
        const { baseDir, remotePath } = this.resolveRemoteTarget(file.relativePath)
        const list = byRoot.get(baseDir) ?? []
        list.push({ relativePath: file.relativePath, remotePath })
        byRoot.set(baseDir, list)
      } catch (err) {
        if (err instanceof LogFileAccessError) {
          skippedPaths.add(file.relativePath)
          continue
        }
        throw err
      }
    }
    for (const [baseDir, items] of byRoot.entries()) {
      if (options.shouldAbort() || options.isUserCancelled()) break
      try {
        const res = await this.prefilterRemoteBatchForRoot(baseDir, items, spec, caps)
        for (const p of res.matchedPaths) matchedPaths.add(p)
        for (const p of res.skippedPaths) skippedPaths.add(p)
      } catch (err) {
        if (options.shouldAbort() || options.isUserCancelled()) throw err
        if (
          err instanceof LogFileAccessError ||
          (caps.hasTimeout && err instanceof RemoteExecTimeoutError)
        ) {
          for (const item of items) skippedPaths.add(item.relativePath)
          continue
        }
        throw err
      }
    }
    return { matchedPaths, skippedPaths }
  }

  async globalSearch(
    req: GlobalSearchRequest,
    groups: DateGroup[],
    options: GlobalSearchRuntimeOptions
  ): Promise<GlobalSearchResponse> {
    const caps = await this.getRemoteCapabilities()
    const { query, extraTerms } = resolveSearchTerms(req)
    const levels = req.levels ?? []
    const prefilter = query
      ? { pattern: query, isRegex: Boolean(req.isRegex), caseSensitive: Boolean(req.caseSensitive) }
      : levels.length > 0
        ? { pattern: buildLevelPattern(levels), isRegex: true, caseSensitive: false }
        : null

    return runGlobalSearch(req, groups, {
      ...options,
      engine: caps.hasRg ? 'rg' : 'grep',
      maxFiles: GLOBAL_MAX_FILES,
      timeBudgetMs: GLOBAL_TIME_BUDGET_MS,
      largeFileThresholdBytes: caps.hasTimeout
        ? GLOBAL_LARGE_FILE_BYTES
        : GLOBAL_LARGE_FILE_BYTES_NO_TIMEOUT,
      cumulativeScanBytesBudget: GLOBAL_CUMULATIVE_SCAN_BYTES,
      stopOnFileTimeout: !caps.hasTimeout,
      // Level-only ERRO search on error files matches headers instead of level tokens (see searchWithSlot),
      // so the level-pattern prefilter would wrongly drop them
      canPrefilterFile:
        !query && levels.includes('ERRO') ? (file) => !isErrorFileName(file.relativePath) : undefined,
      prefilterBatch: prefilter
        ? (batch) => this.prefilterRemoteBatch(batch, prefilter, caps, options)
        : undefined,
      searchFile: ({ file, maxMatches, sampledTail }) =>
        this.searchWithSlot(
          {
            file: file.relativePath,
            query,
            extraTerms: extraTerms.length > 0 ? extraTerms : undefined,
            excludeTerms: req.excludeTerms,
            isRegex: req.isRegex,
            caseSensitive: req.caseSensitive,
            levels: req.levels,
            sortOrder: 'asc',
            maxMatches,
            sampleFrom: sampledTail ? 'tail' : 'head'
          },
          GLOBAL_SLOT
        )
    })
  }

  cancelGlobalSearch(): void {
    this.conn.cancelSlot(GLOBAL_SLOT)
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
    const { baseDir, remotePath } = this.resolveRemoteTarget(file)
    assertTailNotGzip(remotePath)
    const caps = await this.getRemoteCapabilities()
    const lines = clampInt(initialLines, 100, 10, 500)
    const quotedBase = shellQuote(baseDir)
    const quotedFile = shellQuote(remotePath)
    const maxLineScanBytes = 16 * 1024 * 1024
    const cmd = [
      "sh -c '",
      '[ -L "$2" ] && { echo "Remote symlink blocked" >&2; exit 4; }; ',
      'if [ -d "$(dirname -- "$2")" ]; then ',
      '  BP=$(cd -P -- "$1" 2>/dev/null && pwd -P); DP=$(cd -P -- "$(dirname -- "$2")" 2>/dev/null && pwd -P); ',
      '  [ -n "$BP" ] && [ -n "$DP" ] || { echo "Permission denied" >&2; exit 3; }; ',
      `  ${buildRemoteContainmentClause('BP', 'DP', 'echo "Remote symlink blocked" >&2; exit 4')}; `,
      'fi; ',
      'if [ -f "$2" ]; then ',
      '  [ -r "$2" ] || { echo "Permission denied: $2" >&2; exit 3; }; ',
      '  SZ=$(wc -c < "$2" | tr -d " \\t\\n"); ',
      `  if [ "\${SZ:-0}" -gt 0 ] && [ "\${SZ:-0}" -le ${maxLineScanBytes} ]; then `,
      '    TL=$(LC_ALL=C wc -l < "$2" | tr -d " \\t\\n"); ',
      `    SL=$(LC_ALL=C tail -n ${lines} "$2" | LC_ALL=C wc -l | tr -d " \\t\\n"); `,
      '    ST=$((TL - SL + 1)); [ "$ST" -lt 1 ] && ST=1; ',
      '    SK=$((ST > 1 ? 1 : 0)); ',
      `  elif [ "\${SZ:-0}" -gt ${maxLineScanBytes} ]; then `,
      '    ST=1; SK=1; ',
      '  else ST=1; SK=0; fi; ',
      'else ST=1; SK=0; fi; ',
      `printf "${TAIL_META_PREFIX}%s\\t%s\\n" "$ST" "$SK"; `,
      `${caps.lowPrioPrefix}tail -n ${lines} -F "$2" & PID=$!; `,
      'trap "kill $PID 2>/dev/null; exit 0" TERM INT HUP; ',
      'cat >/dev/null; kill $PID 2>/dev/null; wait $PID 2>/dev/null',
      `' _ ${quotedBase} ${quotedFile}`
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

      const flushed = flushTailPendingLines(pendingBuffer, file, seqLine)
      if (!flushed.flushed) return
      pendingBuffer = flushed.nextPending
      seqLine = flushed.nextLineNo
      let entries = flushed.entries
      if (!initialSnapshotTrimmed) {
        initialSnapshotTrimmed = true
        if (skippedBefore) {
          entries = trimLeadingHeadlessEntries(entries)
        }
      }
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
          flushTimer.unref?.()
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
    this.traceSeq++
    for (const tail of this.activeTails) {
      tail.stop()
    }
    this.activeTails.clear()
    this.conn.close()
  }
}
