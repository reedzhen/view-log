import crypto from 'crypto'
import http, { type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import path from 'path'
import { pickLocaleText } from '../../shared/locale'
import {
  computeIssueBaselineDiff,
  findYesterdayCounterpart,
  type IssueBaselineDiff
} from '../../shared/issueDiff'
import { desensitizeText, getEntryRawText } from '../../shared/logEntry'
import {
  DEFAULT_MCP_MAX_QUEUED_CALLS,
  DEFAULT_MCP_RATE_LIMIT_PER_MIN,
  type DateGroup,
  type LogEntry,
  type LogFileItem,
  type LogLevel,
  type McpAuditEntry,
  type McpConfigPatch,
  type McpRuntimeState
} from '../../shared/types'
import {
  buildMcpPromptText,
  clampInt,
  formatLocalYmd,
  MCP_TOOL_NAMES,
  type McpPromptName
} from '../../shared/utils'
import { readLocalCodeSnippet } from '../ai/debugBriefBuilder'
import { resolveLocalCodeFile } from '../ideOpener'
import type { SessionManager } from '../sessionManager'
import type { McpConfigStore } from './mcpConfigStore'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const MAX_REQUEST_BODY_BYTES = 64 * 1024
const MAX_AUDIT_ENTRIES = 20
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000
const RATE_LIMIT_AUDIT_COALESCE_MS = 3_000
const VALID_LOG_LEVELS = new Set<LogLevel>(['ERRO', 'WARN', 'INFO', 'DEBU', 'HTTP', 'RAW'])
const SESSION_TOOLS = new Set<string>([
  'viewlog_list_files',
  'viewlog_analyze_file',
  'viewlog_search',
  'viewlog_read_context',
  'viewlog_trace'
])

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: Record<string, unknown>
}

interface McpToolDefinition {
  name: (typeof MCP_TOOL_NAMES)[number]
  description: string
  inputSchema: Record<string, unknown>
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const

const strProp = (description: string, enumVals?: readonly string[]) =>
  enumVals ? { type: 'string', enum: enumVals, description } : { type: 'string', description }
const intProp = (minimum: number, maximum: number, description: string) => ({
  type: 'integer',
  minimum,
  maximum,
  description
})
const boolProp = (description: string) => ({ type: 'boolean', description })

function defineTool(
  name: (typeof MCP_TOOL_NAMES)[number],
  description: string,
  properties: Record<string, unknown> = {},
  required?: readonly string[]
): McpToolDefinition {
  return {
    name,
    description,
    inputSchema: {
      type: 'object',
      ...(required ? { required } : {}),
      properties,
      additionalProperties: false
    },
    annotations: { ...READ_ONLY_ANNOTATIONS }
  }
}

export const VIEWLOG_MCP_TOOLS: readonly McpToolDefinition[] = [
  defineTool(
    'viewlog_get_status',
    'Get current ViewLog connection status (SSH or local directory), whether the SSH session is idle-disconnected, and whether a local source directory is mapped for code resolution. Never returns passwords or private keys.'
  ),
  defineTool(
    'viewlog_list_files',
    'List log files in the active ViewLog session grouped/sorted by newest date first, with file category (error/access/service/other), size, and gzip flag.',
    {
      days: intProp(1, 90, 'Limit results to the most recent N days (default 7).'),
      category: strProp('Optional file category filter.', ['error', 'access', 'service', 'other']),
      limit: intProp(1, 100, 'Maximum number of files to return (default 50).')
    }
  ),
  defineTool(
    'viewlog_analyze_file',
    'Recommended first tool when investigating errors or running daily bug triage: clusters all ERRO/WARN entries by root cause with counts, endpoints, redacted samples, and mapped local source file paths. Omit `file` to auto-select the primary log file for the latest date (or `date`), and set `compareWithYesterday: true` to flag newly introduced clusters (`isNew`) and count deltas (`countDelta`).',
    {
      file: strProp(
        'Optional relative log file path from viewlog_list_files. Omit to auto-select the primary error/service log for the target date.'
      ),
      date: strProp(
        'Optional YYYY-MM-DD date group used when `file` is omitted (defaults to the most recent date).'
      ),
      compareWithYesterday: boolProp(
        'Compare against the closest earlier-date counterpart file to mark newly introduced clusters (`isNew`) and count deltas (`countDelta`). Default: false.'
      ),
      sampleFrom: strProp(
        'When more than 1,000 issues exist, sample earliest (head) or latest (tail). Default: head.',
        ['head', 'tail']
      ),
      maxClusters: intProp(1, 30, 'Maximum number of deduplicated issue clusters to return (default 15).')
    }
  ),
  defineTool(
    'viewlog_search',
    'Read-only search inside a single log file (uses remote ripgrep/grep with low-priority guards on SSH). Returns structured, redacted entries with multi-line stack traces preserved.',
    {
      file: strProp('Relative log file path.'),
      query: strProp('Keyword or regex pattern.'),
      levels: {
        type: 'array',
        items: { type: 'string', enum: ['ERRO', 'WARN', 'INFO', 'DEBU', 'HTTP', 'RAW'] },
        description: 'Optional level filters.'
      },
      isRegex: boolProp('Treat query as regex (default false).'),
      caseSensitive: boolProp('Case-sensitive search (default false).'),
      maxMatches: intProp(1, 100, 'Maximum matched entries to return (default 30).')
    },
    ['file']
  ),
  defineTool(
    'viewlog_read_context',
    'Read surrounding log lines around a specific 1-based line number in a log file.',
    {
      file: strProp('Relative log file path.'),
      line: { type: 'integer', minimum: 1, description: '1-based target line number.' },
      radius: intProp(5, 80, 'Number of lines before and after target line (default 20).')
    },
    ['file', 'line']
  ),
  defineTool(
    'viewlog_trace',
    'Trace a request traceId / request_id across all log files for a given date (or the latest date when omitted), merged in chronological order.',
    {
      traceId: strProp('TraceId or request ID to correlate across files.'),
      date: strProp('Optional YYYY-MM-DD date group (defaults to most recent date group).'),
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional explicit list of relative file paths to search.'
      }
    },
    ['traceId']
  ),
  defineTool(
    'viewlog_resolve_code_location',
    'Map a remote/container stack frame location (e.g. /workspace/app/order.go:58 or OrderService.java:42) to the user local source file inside localProjectDir and optionally return a redacted snippet.',
    {
      codeLocation: strProp('Stack frame location string (path:line, Python File "...", line N, etc.).'),
      includeSnippet: boolProp('Include ±radius surrounding code lines with >>> marker (default true).'),
      radius: intProp(3, 40, 'Lines before and after target line (default 15).')
    },
    ['codeLocation']
  )
]

interface McpPromptArgument {
  name: string
  description: string
  required?: boolean
}

export interface McpPromptDefinition {
  name: McpPromptName
  description: string
  arguments?: readonly McpPromptArgument[]
}

export const VIEWLOG_MCP_PROMPTS: readonly McpPromptDefinition[] = [
  {
    name: 'daily_bug_triage',
    description:
      'Scan today (or a specific date) logs, compare with yesterday to flag newly introduced errors, and produce a P0/P1/P2 bug triage list with mapped local code locations.',
    arguments: [
      {
        name: 'date',
        description: 'Optional YYYY-MM-DD date to inspect (defaults to latest available date).',
        required: false
      }
    ]
  },
  {
    name: 'investigate_top_errors',
    description:
      'Analyze the most frequent errors in the active log session, inspect context lines, and locate root causes and fixes in the local codebase.',
    arguments: [
      {
        name: 'file',
        description: 'Optional relative log file path (auto-selects the primary log file when omitted).',
        required: false
      }
    ]
  },
  {
    name: 'trace_request',
    description:
      'Trace a single request traceId across all log files for the day in chronological order and pinpoint the first failing or slow step.',
    arguments: [
      {
        name: 'traceId',
        description: 'Request traceId or request_id to trace across log files.',
        required: true
      },
      {
        name: 'date',
        description: 'Optional YYYY-MM-DD date group (defaults to latest date).',
        required: false
      }
    ]
  },
  {
    name: 'release_regression_check',
    description:
      'Compare today against yesterday to highlight newly introduced exception types, error spikes, and suspected regressions after a deployment.',
    arguments: [
      {
        name: 'date',
        description: 'Optional YYYY-MM-DD date group (defaults to latest date).',
        required: false
      }
    ]
  }
]

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function buildMcpPromptResult(
  name: string,
  rawArgs: Record<string, unknown>
):
  | {
      ok: true
      result: {
        description: string
        messages: Array<{ role: 'user'; content: { type: 'text'; text: string } }>
      }
    }
  | { ok: false; message: string } {
  const def = VIEWLOG_MCP_PROMPTS.find((p) => p.name === name)
  if (!def) {
    return { ok: false, message: `Unknown prompt: ${name}` }
  }
  const arg = (key: string): string =>
    typeof rawArgs[key] === 'string' ? (rawArgs[key] as string).trim() : ''

  const date = arg('date')
  if (def.name !== 'investigate_top_errors' && date && !ISO_DATE_RE.test(date)) {
    return { ok: false, message: 'Invalid prompt argument: date must be YYYY-MM-DD' }
  }
  const traceId = arg('traceId')
  if (def.name === 'trace_request' && !traceId) {
    return { ok: false, message: 'Missing required prompt argument: traceId' }
  }
  const text = buildMcpPromptText(def.name, { date, file: arg('file'), traceId })

  return {
    ok: true,
    result: {
      description: def.description,
      messages: [{ role: 'user', content: { type: 'text', text } }]
    }
  }
}

const FILE_CATEGORY_PRIORITY: Record<LogFileItem['category'], number> = {
  error: 0,
  service: 1,
  other: 2,
  access: 3
}

function sortFilesByPrimaryPriority(files: readonly LogFileItem[]): LogFileItem[] {
  return [...files].sort((a, b) => {
    const aEmpty = a.size === 0
    const bEmpty = b.size === 0
    if (aEmpty !== bEmpty) return aEmpty ? 1 : -1
    const catDiff = FILE_CATEGORY_PRIORITY[a.category] - FILE_CATEGORY_PRIORITY[b.category]
    if (catDiff !== 0) return catDiff
    if (a.isGzip !== b.isGzip) return a.isGzip ? 1 : -1
    if (a.size !== b.size) return b.size - a.size
    return a.relativePath.localeCompare(b.relativePath)
  })
}

function findLogFileItem(groups: readonly DateGroup[], relativePath: string): LogFileItem | null {
  const normalized = path.posix
    .normalize(relativePath.replace(/\\/g, '/'))
    .replace(/^\/+/, '')
  for (const g of groups) {
    const found = g.files.find(
      (f) => f.relativePath === relativePath || f.relativePath === normalized
    )
    if (found) return found
  }
  return null
}

function constantTimeTokenEquals(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(provided, 'utf8')
  if (a.length !== b.length) {
    crypto.timingSafeEqual(a, a)
    return false
  }
  return crypto.timingSafeEqual(a, b)
}

function isAllowedLoopbackHost(hostHeader: string | undefined, listeningPort: number): boolean {
  if (!hostHeader) return false
  const host = hostHeader.trim().toLowerCase()
  return (
    host === '127.0.0.1' ||
    host === `127.0.0.1:${listeningPort}` ||
    host === 'localhost' ||
    host === `localhost:${listeningPort}` ||
    host === '[::1]' ||
    host === `[::1]:${listeningPort}`
  )
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return true
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(originHeader.trim())
}

function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const suffix = '\n... [truncated by ViewLog MCP maxOutputChars limit]'
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`
}

function serializeEntryForMcp(entry: LogEntry, mask: boolean): Record<string, unknown> {
  const redact = (s: string): string => (mask ? desensitizeText(s) : s)
  return {
    sourceFile: entry.sourceFile,
    startLine: entry.startLine,
    endLine: entry.endLine,
    timestamp: entry.timestamp,
    level: entry.level,
    traceId: entry.traceId,
    ctx: entry.ctx ? redact(entry.ctx) : undefined,
    message: redact(entry.message),
    http: entry.http
      ? {
          statusCode: entry.http.statusCode,
          method: entry.http.method,
          path: redact(entry.http.path),
          bizCode: entry.http.bizCode,
          bizMessage: entry.http.bizMessage ? redact(entry.http.bizMessage) : undefined
        }
      : undefined,
    rawText: redact(getEntryRawText(entry))
  }
}

/**
 * Single-pass bounded JSON serializer: stringifies each item at most once and emits valid compact JSON.
 */
function formatBoundedListJson<T>(
  basePayload: Record<string, unknown>,
  listKey: string,
  items: readonly T[],
  serializeItem: (item: T) => unknown,
  maxChars: number,
  omittedKey: string
): string {
  const keptJsons: string[] = []
  const worstHead = JSON.stringify({
    ...basePayload,
    truncated: true,
    [omittedKey]: items.length
  })
  const listPrefix = `${worstHead.length > 2 ? ',' : ''}${JSON.stringify(listKey)}:[`
  let usedChars = worstHead.length + listPrefix.length + 1
  let omitted = 0

  for (let i = 0; i < items.length; i++) {
    const itemJson = JSON.stringify(serializeItem(items[i]))
    const nextUsed = usedChars + itemJson.length + (keptJsons.length > 0 ? 1 : 0)
    if (keptJsons.length > 0 && nextUsed > maxChars) {
      omitted = items.length - i
      break
    }
    keptJsons.push(itemJson)
    usedChars = nextUsed
  }

  const finalHead = JSON.stringify({
    ...basePayload,
    ...(omitted > 0 ? { truncated: true, [omittedKey]: omitted } : {})
  })
  const sep = finalHead.length > 2 ? ',' : ''
  return clampText(
    `${finalHead.slice(0, -1)}${sep}${JSON.stringify(listKey)}:[${keptJsons.join(',')}]}`
    ,
    maxChars
  )
}

function teardownServer(srv: http.Server | null): void {
  if (!srv) return
  try {
    srv.close()
    srv.closeAllConnections?.()
    srv.unref()
  } catch {
    // ignore
  }
}

export class LocalMcpServer {
  private readonly store: McpConfigStore
  private readonly sessionManager: SessionManager
  private readonly bindPortOverride?: number
  private readonly rateLimitWindowMs: number
  private readonly rateLimitBudget: number
  private readonly maxQueuedCalls: number
  private server: http.Server | null = null
  private pendingServer: http.Server | null = null
  private disposed = false
  private listeningPort = 0
  private boundRequestedPort: number | null = null
  private lastError: string | undefined
  private totalCalls = 0
  private pendingSessionCalls = 0
  private lastRateLimitAuditAt = 0
  private readonly sessionCallTimestamps: number[] = []
  private readonly recentCalls: McpAuditEntry[] = []
  private readonly listeners = new Set<(state: McpRuntimeState) => void>()
  private opChain: Promise<void> = Promise.resolve()
  private toolChain: Promise<void> = Promise.resolve()

  constructor(
    store: McpConfigStore,
    sessionManager: SessionManager,
    options?: {
      bindPortOverride?: number
      rateLimitWindowMs?: number
      rateLimitBudget?: number
      maxQueuedCalls?: number
    }
  ) {
    this.store = store
    this.sessionManager = sessionManager
    this.bindPortOverride = options?.bindPortOverride
    this.rateLimitWindowMs = Math.max(1000, options?.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS)
    this.rateLimitBudget = Math.max(2, options?.rateLimitBudget ?? DEFAULT_MCP_RATE_LIMIT_PER_MIN)
    this.maxQueuedCalls = Math.max(0, options?.maxQueuedCalls ?? DEFAULT_MCP_MAX_QUEUED_CALLS)
  }

  onStateChange(listener: (state: McpRuntimeState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitStateChange(): void {
    const snapshot = this.getState()
    for (const listener of this.listeners) {
      try {
        listener(snapshot)
      } catch {
        // ignore
      }
    }
  }

  getState(): McpRuntimeState {
    const config = this.store.get()
    const effectivePort = this.listeningPort || config.port
    return {
      config,
      running: Boolean(this.server?.listening),
      endpoint: `http://127.0.0.1:${effectivePort}/mcp`,
      error: this.lastError,
      totalCalls: this.totalCalls,
      recentCalls: this.recentCalls.map((item) => ({ ...item }))
    }
  }

  private recordAudit(tool: string, ok: boolean, durationMs: number, summary: string): void {
    this.totalCalls++
    this.recentCalls.unshift({
      id: crypto.randomUUID(),
      timestamp: Date.now(),
      tool,
      ok,
      durationMs,
      summary
    })
    if (this.recentCalls.length > MAX_AUDIT_ENTRIES) {
      this.recentCalls.length = MAX_AUDIT_ENTRIES
    }
    this.emitStateChange()
  }

  private recordRateLimitAudit(tool: string, summary: string): void {
    const now = Date.now()
    if (now - this.lastRateLimitAuditAt < RATE_LIMIT_AUDIT_COALESCE_MS) return
    this.lastRateLimitAuditAt = now
    this.recordAudit(tool, false, 0, summary)
  }

  private runSerial<T>(key: 'opChain' | 'toolChain', task: () => Promise<T>): Promise<T> {
    const run = this[key].then(task, task)
    this[key] = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  private async syncWithConfigInternal(): Promise<McpRuntimeState> {
    const cfg = this.store.get()
    if (!cfg.enabled) {
      await this.stopInternal()
      this.lastError = undefined
      this.emitStateChange()
      return this.getState()
    }
    const targetPort = this.bindPortOverride ?? cfg.port
    if (this.server?.listening && this.boundRequestedPort === targetPort) {
      this.lastError = undefined
      this.emitStateChange()
      return this.getState()
    }
    await this.stopInternal()
    await this.startInternal(targetPort)
    this.emitStateChange()
    return this.getState()
  }

  syncWithConfig(): Promise<McpRuntimeState> {
    return this.runSerial('opChain', () => this.syncWithConfigInternal())
  }

  updateConfig(patch: McpConfigPatch): Promise<McpRuntimeState> {
    return this.runSerial('opChain', () => {
      this.store.update(patch)
      return this.syncWithConfigInternal()
    })
  }

  regenerateToken(): Promise<McpRuntimeState> {
    return this.runSerial('opChain', async () => {
      this.store.regenerateToken()
      this.emitStateChange()
      return this.getState()
    })
  }

  disposeSync(): void {
    this.disposed = true
    teardownServer(this.server)
    teardownServer(this.pendingServer)
    this.server = null
    this.pendingServer = null
    this.listeningPort = 0
    this.boundRequestedPort = null
    this.lastRateLimitAuditAt = 0
    this.sessionCallTimestamps.length = 0
  }

  async dispose(): Promise<void> {
    this.disposed = true
    await this.runSerial('opChain', () => this.stopInternal())
  }

  private async stopInternal(): Promise<void> {
    const srv = this.server ?? this.pendingServer
    this.server = null
    this.pendingServer = null
    this.listeningPort = 0
    this.boundRequestedPort = null
    this.lastRateLimitAuditAt = 0
    this.sessionCallTimestamps.length = 0
    if (!srv) return
    await new Promise<void>((resolve) => {
      try {
        srv.close(() => resolve())
        srv.closeAllConnections?.()
        srv.unref()
      } catch {
        resolve()
      }
    })
  }

  private async startInternal(port: number): Promise<void> {
    if (this.disposed) return
    const srv = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          this.sendJson(res, 500, {
            error: err instanceof Error ? err.message : 'Internal MCP server error'
          })
        }
      })
    })
    this.pendingServer = srv

    await new Promise<void>((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        srv.removeListener('error', onError)
        srv.removeListener('close', onClose)
        srv.removeListener('listening', onListening)
        if (this.pendingServer === srv) this.pendingServer = null
        resolve()
      }

      const onError = (err: NodeJS.ErrnoException): void => {
        this.lastError =
          err.code === 'EADDRINUSE'
            ? pickLocaleText(
                `端口 ${port} 已被占用，请在设置中更换其他本地端口`,
                `Port ${port} is already in use. Please choose another local port.`
              )
            : err.message
        teardownServer(srv)
        finish()
      }

      const onClose = (): void => finish()

      const onListening = (): void => {
        if (this.disposed) {
          teardownServer(srv)
          finish()
          return
        }
        srv.on('error', (runtimeErr: NodeJS.ErrnoException) => {
          if (this.server !== srv || this.disposed) return
          this.lastError = runtimeErr.message
          this.emitStateChange()
        })
        const addr = srv.address() as AddressInfo | null
        this.server = srv
        this.listeningPort = addr?.port ?? port
        this.boundRequestedPort = port
        this.lastError = undefined
        finish()
      }

      srv.once('error', onError)
      srv.once('close', onClose)
      srv.once('listening', onListening)
      srv.listen(port, '127.0.0.1')
    })
  }

  private sendJson(
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
    onFinish?: () => void
  ): void {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {})
    })
    res.end(JSON.stringify(body), onFinish)
  }

  private readBody(
    req: IncomingMessage
  ): Promise<
    | { ok: true; text: string }
    | { ok: false; status: number; message: string; closeAfterSend?: boolean }
  > {
    const declared = Number(req.headers['content-length'])
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
      req.resume()
      return Promise.resolve({
        ok: false,
        status: 413,
        message: 'Request body exceeds 64 KB limit',
        closeAfterSend: true
      })
    }

    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let total = 0
      let done = false

      const finish = (
        result:
          | { ok: true; text: string }
          | { ok: false; status: number; message: string; closeAfterSend?: boolean }
      ): void => {
        if (done) return
        done = true
        req.removeAllListeners('data')
        req.removeAllListeners('end')
        req.removeAllListeners('error')
        req.removeAllListeners('aborted')
        req.removeAllListeners('close')
        resolve(result)
      }

      const failEarly = (): void => {
        chunks.length = 0
        finish({ ok: false, status: 400, message: 'Failed to read request body' })
      }

      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > MAX_REQUEST_BODY_BYTES) {
          chunks.length = 0
          req.resume()
          finish({
            ok: false,
            status: 413,
            message: 'Request body exceeds 64 KB limit',
            closeAfterSend: true
          })
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => finish({ ok: true, text: Buffer.concat(chunks, total).toString('utf8') }))
      req.on('error', failEarly)
      req.on('aborted', failEarly)
      req.on('close', () => {
        if (!req.complete) failEarly()
      })
    })
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? '/').split('?')[0]
    if (urlPath !== '/mcp' && urlPath !== '/mcp/') {
      this.sendJson(res, 404, { error: 'Not Found' })
      return
    }
    if (!isAllowedLoopbackHost(req.headers.host, this.listeningPort)) {
      this.sendJson(res, 403, { error: 'Forbidden Host header' })
      return
    }
    if (!isAllowedOrigin(req.headers.origin)) {
      this.sendJson(res, 403, { error: 'Forbidden Origin header' })
      return
    }

    const match = /^Bearer\s+(.+)$/i.exec((req.headers.authorization ?? '').trim())
    if (!match || !constantTimeTokenEquals(this.store.get().token, match[1].trim())) {
      this.sendJson(
        res,
        401,
        { error: 'Unauthorized: invalid or missing Bearer token' },
        { 'WWW-Authenticate': 'Bearer realm="viewlog-mcp"' }
      )
      return
    }

    if (req.method === 'DELETE') {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(200, { 'Cache-Control': 'no-store' })
        res.end()
      }
      return
    }
    if (req.method !== 'POST') {
      this.sendJson(res, 405, { error: 'Method Not Allowed. Use POST /mcp.' }, { Allow: 'POST, DELETE' })
      return
    }

    const bodyRes = await this.readBody(req)
    if (!bodyRes.ok) {
      this.sendJson(
        res,
        bodyRes.status,
        { error: bodyRes.message },
        bodyRes.closeAfterSend ? { Connection: 'close' } : undefined,
        bodyRes.closeAfterSend ? () => req.socket?.destroy() : undefined
      )
      return
    }

    let rpc: JsonRpcRequest
    try {
      const parsed = JSON.parse(bodyRes.text) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC request object' }
        })
        return
      }
      rpc = parsed as JsonRpcRequest
    } catch {
      this.sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON' }
      })
      return
    }

    if (
      rpc.method === 'notifications/initialized' ||
      (rpc.id === undefined && rpc.method?.startsWith('notifications/'))
    ) {
      if (!res.writableEnded && !res.destroyed) {
        res.writeHead(202, { 'Cache-Control': 'no-store' })
        res.end()
      }
      return
    }

    const id = rpc.id ?? null
    if (rpc.method === 'initialize') {
      this.sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
            prompts: { listChanged: false }
          },
          serverInfo: { name: 'viewlog-mcp', version: '1.0.0' },
          instructions:
            'Read-only access to the active ViewLog SSH or local log session. Start with viewlog_analyze_file (omit `file` to auto-select the latest primary log, set `compareWithYesterday: true` for daily bug triage) or viewlog_list_files before searching raw lines.'
        }
      })
      return
    }
    if (rpc.method === 'ping') {
      this.sendJson(res, 200, { jsonrpc: '2.0', id, result: {} })
      return
    }
    if (rpc.method === 'tools/list') {
      this.sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools: VIEWLOG_MCP_TOOLS } })
      return
    }
    if (rpc.method === 'prompts/list') {
      this.sendJson(res, 200, { jsonrpc: '2.0', id, result: { prompts: VIEWLOG_MCP_PROMPTS } })
      return
    }
    if (rpc.method === 'prompts/get') {
      const params = rpc.params ?? {}
      const promptName = typeof params.name === 'string' ? params.name : ''
      const promptArgs =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {}
      const built = buildMcpPromptResult(promptName, promptArgs)
      if (!built.ok) {
        this.sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: built.message }
        })
        return
      }
      this.sendJson(res, 200, { jsonrpc: '2.0', id, result: built.result })
      return
    }
    if (rpc.method === 'tools/call') {
      const params = rpc.params ?? {}
      const toolName = typeof params.name === 'string' ? params.name : ''
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {}
      let result: { content: Array<{ type: 'text'; text: string }>; isError?: boolean }
      if (SESSION_TOOLS.has(toolName)) {
        const slot = this.tryAcquireSessionSlot(toolName)
        if (!slot.ok) {
          result = slot.result
        } else {
          try {
            result = await this.runSerial('toolChain', () => this.executeTool(toolName, args))
          } finally {
            this.pendingSessionCalls = Math.max(0, this.pendingSessionCalls - 1)
          }
        }
      } else {
        result = await this.executeTool(toolName, args)
      }
      this.sendJson(res, 200, { jsonrpc: '2.0', id, result })
      return
    }

    this.sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(rpc.method ?? '')}` }
    })
  }

  private tryAcquireSessionSlot(
    toolName: string
  ):
    | { ok: true }
    | { ok: false; result: { content: Array<{ type: 'text'; text: string }>; isError: true } } {
    if (!this.store.get().rateLimitEnabled) {
      this.pendingSessionCalls++
      return { ok: true }
    }

    const maxInFlight = 1 + this.maxQueuedCalls
    if (this.pendingSessionCalls >= maxInFlight) {
      this.recordRateLimitAudit(
        toolName,
        pickLocaleText('频率保护拦截（并发排队已满）', 'rate limited (queue full)')
      )
      return {
        ok: false,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Rate limit exceeded: too many concurrent ViewLog log queries queued (max ${maxInFlight}). Wait for running queries to finish before retrying.`
            }
          ]
        }
      }
    }

    const now = Date.now()
    while (
      this.sessionCallTimestamps.length > 0 &&
      now - this.sessionCallTimestamps[0] >= this.rateLimitWindowMs
    ) {
      this.sessionCallTimestamps.shift()
    }

    if (this.sessionCallTimestamps.length >= this.rateLimitBudget) {
      const oldestTs = this.sessionCallTimestamps[0] ?? now
      const retryAfterSec = Math.max(1, Math.ceil((oldestTs + this.rateLimitWindowMs - now) / 1000))
      this.recordRateLimitAudit(
        toolName,
        pickLocaleText(
          `频率保护拦截（${retryAfterSec}s 后可重试）`,
          `rate limited (retry in ${retryAfterSec}s)`
        )
      )
      return {
        ok: false,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Rate limit exceeded: max ${this.rateLimitBudget} ViewLog log queries per ${Math.round(this.rateLimitWindowMs / 1000)}s. Wait ${retryAfterSec}s before retrying.`
            }
          ]
        }
      }
    }

    this.sessionCallTimestamps.push(now)
    this.pendingSessionCalls++
    return { ok: true }
  }

  private async ensureActiveSession(): Promise<{ ok: true } | { ok: false; message: string }> {
    const status = this.sessionManager.getStatus()
    if (!status.connected) {
      return {
        ok: false,
        message: 'ViewLog is not connected to any SSH server or local directory. Please connect in ViewLog first.'
      }
    }
    if (status.idleDisconnected) {
      if (!this.store.get().allowWakeIdleSession) {
        return {
          ok: false,
          message:
            'SSH session is idle-disconnected. Auto-wake is disabled for safety; click "Reconnect" in ViewLog or enable "Allow MCP to wake idle SSH" in Settings -> AI & MCP.'
        }
      }
      try {
        await this.sessionManager.reconnect()
      } catch (err) {
        return {
          ok: false,
          message: `Failed to wake idle SSH session: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    }
    return { ok: true }
  }

  private async executeTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
    const startedAt = Date.now()
    const cfg = this.store.get()
    const mask = cfg.maskSensitive
    const maxChars = cfg.maxOutputChars
    const redact = (s: string): string => (mask ? desensitizeText(s) : s)

    const okRaw = (json: string, auditSummary: string) => {
      this.recordAudit(toolName, true, Date.now() - startedAt, auditSummary)
      return { content: [{ type: 'text' as const, text: json }] }
    }
    const okResult = (payload: unknown, auditSummary: string) =>
      okRaw(clampText(JSON.stringify(payload), maxChars), auditSummary)
    const okEntriesResult = (
      header: Record<string, unknown>,
      entries: readonly LogEntry[],
      auditSummary: string
    ) =>
      okRaw(
        formatBoundedListJson(
          { ...header, masked: mask },
          'entries',
          entries,
          (e) => serializeEntryForMcp(e, mask),
          maxChars,
          'omittedEntries'
        ),
        auditSummary
      )
    const errResult = (message: string, auditSummary?: string) => {
      this.recordAudit(toolName, false, Date.now() - startedAt, auditSummary ?? message.slice(0, 80))
      return { isError: true, content: [{ type: 'text' as const, text: message }] }
    }
    const strArg = (key: string): string => (typeof args[key] === 'string' ? (args[key] as string).trim() : '')

    try {
      if (SESSION_TOOLS.has(toolName)) {
        const guard = await this.ensureActiveSession()
        if (!guard.ok) return errResult(guard.message, 'session unavailable')
      }

      switch (toolName) {
        case 'viewlog_get_status': {
          const st = this.sessionManager.getStatus()
          return okResult(
            {
              connected: st.connected,
              idleDisconnected: Boolean(st.idleDisconnected),
              mode: st.mode,
              label: st.label,
              logDir: st.logDirs?.[0],
              logDirs: st.logDirs,
              hasLocalProjectDir: Boolean(st.localProjectDir?.trim()),
              localProjectDir: st.localProjectDir,
              maskSensitive: cfg.maskSensitive,
              allowWakeIdleSession: cfg.allowWakeIdleSession,
              rateLimitEnabled: cfg.rateLimitEnabled
            },
            st.connected
              ? `${st.label ?? st.mode}${st.idleDisconnected ? ' (idle)' : ''}`
              : 'not connected'
          )
        }

        case 'viewlog_list_files': {
          const days = clampInt(args.days, 7, 1, 90)
          const limit = clampInt(args.limit, 50, 1, 100)
          const category =
            typeof args.category === 'string' &&
            ['error', 'access', 'service', 'other'].includes(args.category)
              ? args.category
              : undefined

          const groups = await this.sessionManager.listFiles()
          const cutoff = new Date()
          cutoff.setDate(cutoff.getDate() - (days - 1))
          const cutoffStr = formatLocalYmd(cutoff)

          const collect = (applyCutoff: boolean): Array<Record<string, unknown>> => {
            const out: Array<Record<string, unknown>> = []
            for (const g of groups) {
              if (applyCutoff && g.date < cutoffStr) continue
              for (const f of g.files) {
                if (category && f.category !== category) continue
                out.push({
                  relativePath: f.relativePath,
                  date: f.date,
                  category: f.category,
                  sizeBytes: f.size,
                  isGzip: f.isGzip
                })
                if (out.length >= limit) return out
              }
            }
            return out
          }

          let files = collect(true)
          let fallbackToAllDates = false
          if (files.length === 0 && args.days === undefined && groups.length > 0) {
            files = collect(false)
            fallbackToAllDates = files.length > 0
          }

          return okResult(
            {
              totalDateGroups: groups.length,
              returnedFiles: files.length,
              fallbackToAllDates: fallbackToAllDates || undefined,
              files
            },
            `${files.length} file(s) (${fallbackToAllDates ? 'all' : `${days}d`})`
          )
        }

        case 'viewlog_analyze_file': {
          let file = strArg('file')
          const requestedDate = strArg('date')
          const compareWithYesterday = args.compareWithYesterday === true
          let groups: DateGroup[] | null = null
          let currentFileItem: LogFileItem | null = null
          let autoSelectedFile = false
          let targetDate: string | undefined
          let otherFilesInDate: string[] | undefined

          if (!file) {
            groups = await this.sessionManager.listFiles()
            const group = requestedDate ? groups.find((g) => g.date === requestedDate) : groups[0]
            if (!group || group.files.length === 0) {
              return errResult(
                requestedDate
                  ? `No log files found for date ${requestedDate}.`
                  : 'No log files found in the active ViewLog session.',
                'no files found'
              )
            }
            const [primary, ...rest] = sortFilesByPrimaryPriority(group.files)
            currentFileItem = primary
            file = primary.relativePath
            autoSelectedFile = true
            targetDate = group.date
            if (rest.length > 0) {
              otherFilesInDate = rest.slice(0, 10).map((f) => f.relativePath)
            }
          } else if (compareWithYesterday) {
            groups = await this.sessionManager.listFiles({ reuseCache: true })
            currentFileItem = findLogFileItem(groups, file)
            if (!currentFileItem) {
              groups = await this.sessionManager.listFiles()
              currentFileItem = findLogFileItem(groups, file)
            }
            targetDate = currentFileItem?.date
          }

          const sampleFrom = args.sampleFrom === 'tail' ? 'tail' : 'head'
          const maxClusters = clampInt(args.maxClusters, 15, 1, 30)
          const report = await this.sessionManager.analyzeFile({ file, maxEntries: 1000, sampleFrom })
          const localProjectDir = this.sessionManager.getStatus().localProjectDir

          let baselineDiff: IssueBaselineDiff | null = null
          let baselineTruncated = false
          let baselineError: string | undefined
          if (compareWithYesterday && groups && currentFileItem) {
            const counterpart = findYesterdayCounterpart(currentFileItem, groups)
            if (counterpart) {
              try {
                const baselineReport = await this.sessionManager.analyzeFile({
                  file: counterpart.relativePath,
                  maxEntries: 1000,
                  sampleFrom
                })
                baselineTruncated = baselineReport.truncated
                baselineDiff = computeIssueBaselineDiff(report, baselineReport, counterpart.date)
              } catch (err) {
                baselineError = redact(err instanceof Error ? err.message : String(err))
              }
            }
          }
          const newClusterIdSet = baselineDiff ? new Set(baselineDiff.newClusterIds) : null
          // When comparing against yesterday, surface newly introduced clusters first within each
          // severity level so low-frequency regressions are not truncated behind high-count baseline noise.
          const orderedClusters =
            newClusterIdSet && newClusterIdSet.size > 0
              ? [...report.clusters].sort((a, b) => {
                  if (a.level !== b.level) return a.level === 'ERRO' ? -1 : 1
                  const aNew = newClusterIdSet.has(a.id) ? 1 : 0
                  const bNew = newClusterIdSet.has(b.id) ? 1 : 0
                  if (aNew !== bNew) return bNew - aNew
                  return b.count - a.count
                })
              : report.clusters

          const json = formatBoundedListJson(
            {
              file: report.file,
              date: targetDate,
              autoSelectedFile: autoSelectedFile || undefined,
              otherFilesInDate,
              masked: mask,
              errorCount: report.errorCount,
              warnCount: report.warnCount,
              clusterCount: report.clusterCount,
              truncated: report.truncated,
              sampleFrom: report.sampleFrom,
              ...(compareWithYesterday
                ? {
                    baseline: baselineDiff
                      ? {
                          file: baselineDiff.baselineFile,
                          date: baselineDiff.baselineDate,
                          newClusterCount: baselineDiff.newClusterIds.length,
                          resolvedCount: baselineDiff.resolvedCount,
                          truncated: baselineTruncated
                        }
                      : null,
                    ...(baselineError ? { baselineError } : {})
                  }
                : {})
            },
            'clusters',
            orderedClusters.slice(0, maxClusters),
            (c) => {
              const resolved =
                c.codeLocation && localProjectDir?.trim()
                  ? resolveLocalCodeFile(localProjectDir, c.codeLocation)
                  : null
              const isNew = newClusterIdSet?.has(c.id) ? true : undefined
              const countDelta =
                baselineDiff && !isNew && c.id in baselineDiff.countDeltaById
                  ? baselineDiff.countDeltaById[c.id]
                  : undefined
              return {
                level: c.level,
                count: c.count,
                isNew,
                countDelta,
                title: redact(c.title),
                detail: c.detail ? redact(c.detail) : undefined,
                httpEndpoint: c.httpEndpoint ? redact(c.httpEndpoint) : undefined,
                bizCode: c.bizCode,
                codeLocation: c.codeLocation,
                localCodeFile:
                  resolved?.exists ? { filePath: resolved.filePath, line: resolved.line } : undefined,
                firstSeen: c.firstSeen,
                lastSeen: c.lastSeen,
                affectedCtx: c.affectedCtx.map(redact),
                sampleLine: c.sampleEntry.startLine,
                traceId: c.sampleEntry.traceId,
                sampleRawText: redact(getEntryRawText(c.sampleEntry))
              }
            },
            maxChars,
            'omittedClusters'
          )
          return okRaw(
            json,
            `${file} · ${report.clusterCount} cluster(s)${baselineDiff ? ` · +${baselineDiff.newClusterIds.length} new` : ''}`
          )
        }

        case 'viewlog_search': {
          const file = strArg('file')
          if (!file) return errResult('Missing required parameter: file')

          const query = typeof args.query === 'string' ? args.query : ''
          const levels = Array.isArray(args.levels)
            ? args.levels.filter(
                (l): l is LogLevel => typeof l === 'string' && VALID_LOG_LEVELS.has(l as LogLevel)
              )
            : []
          if (!query.trim() && levels.length === 0) {
            return errResult('At least one of `query` or `levels` must be provided.')
          }
          const maxMatches = clampInt(args.maxMatches, 30, 1, 100)
          const res = await this.sessionManager.search({
            file,
            query,
            levels,
            isRegex: Boolean(args.isRegex),
            caseSensitive: Boolean(args.caseSensitive),
            maxMatches
          })

          return okEntriesResult(
            {
              file,
              totalHits: res.totalHits,
              truncated: res.truncated,
              durationMs: res.durationMs
            },
            res.entries,
            `${file} · ${res.totalHits} hit(s)`
          )
        }

        case 'viewlog_read_context': {
          const file = strArg('file')
          const line = Math.floor(Number(args.line))
          if (!file || !Number.isFinite(line) || line < 1) {
            return errResult('Required parameters: `file` (string) and `line` (integer >= 1).')
          }
          const radius = clampInt(args.radius, 20, 5, 80)
          const res = await this.sessionManager.readContext({ file, line, before: radius, after: radius })

          return okEntriesResult(
            {
              file: res.file,
              focusLine: res.focusLine,
              startLine: res.startLine,
              endLine: res.endLine
            },
            res.entries,
            `${file}:${line} ±${radius}`
          )
        }

        case 'viewlog_trace': {
          const traceId = strArg('traceId')
          if (!traceId) return errResult('Missing required parameter: traceId')

          let date = strArg('date')
          let files = Array.isArray(args.files)
            ? args.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
            : []

          if (files.length === 0) {
            const groups = await this.sessionManager.listFiles()
            const targetGroup = date ? groups.find((g) => g.date === date) : groups[0]
            if (!targetGroup) {
              return okResult(
                { traceId, date, searchedFiles: 0, entries: [] },
                `${traceId.slice(0, 12)} · 0 files`
              )
            }
            date = targetGroup.date
            files = targetGroup.files.map((f) => f.relativePath)
          }

          const res = await this.sessionManager.traceSearch({ traceId, files })
          return okEntriesResult(
            {
              traceId: res.traceId,
              date,
              searchedFiles: res.searchedFiles,
              durationMs: res.durationMs
            },
            res.entries,
            `${traceId.slice(0, 12)} · ${res.entries.length} hit(s)`
          )
        }

        case 'viewlog_resolve_code_location': {
          const codeLocation = strArg('codeLocation')
          if (!codeLocation) return errResult('Missing required parameter: codeLocation')

          const localProjectDir = this.sessionManager.getStatus().localProjectDir
          if (!localProjectDir?.trim()) {
            return errResult(
              'No localProjectDir is configured on the active ViewLog connection profile.',
              'localProjectDir not set'
            )
          }

          if (args.includeSnippet !== false) {
            const radius = clampInt(args.radius, 15, 3, 40)
            const snippet = readLocalCodeSnippet(localProjectDir, codeLocation, {
              radius,
              maskSensitive: mask
            })
            if (!snippet) {
              return errResult(
                `Unable to locate readable source file inside localProjectDir for: ${codeLocation}`,
                'code not found'
              )
            }
            return okResult(
              { found: true, masked: mask, ...snippet },
              `${snippet.relativePath}:${snippet.targetLine}`
            )
          }

          const resolved = resolveLocalCodeFile(localProjectDir, codeLocation)
          if (!resolved?.exists) {
            return errResult(
              `File not found inside localProjectDir for: ${codeLocation}`,
              'code not found'
            )
          }
          return okResult(
            {
              found: true,
              filePath: resolved.filePath,
              line: resolved.line,
              column: resolved.column
            },
            `${codeLocation} resolved`
          )
        }

        default:
          return errResult(`Unknown tool: ${toolName}`, 'unknown tool')
      }
    } catch (err) {
      return errResult(redact(err instanceof Error ? err.message : String(err)))
    }
  }
}
