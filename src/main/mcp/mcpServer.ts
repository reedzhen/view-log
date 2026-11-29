import crypto from 'crypto'
import http, { type IncomingMessage, type ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import { pickLocaleText } from '../../shared/locale'
import { desensitizeText, getEntryRawText } from '../../shared/logEntry'
import type {
  LogEntry,
  LogLevel,
  McpAuditEntry,
  McpConfigPatch,
  McpRuntimeState
} from '../../shared/types'
import { clampInt, formatLocalYmd, MCP_TOOL_NAMES } from '../../shared/utils'
import { readLocalCodeSnippet } from '../ai/debugBriefBuilder'
import { resolveLocalCodeFile } from '../ideOpener'
import type { SessionManager } from '../sessionManager'
import type { McpConfigStore } from './mcpConfigStore'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const MAX_REQUEST_BODY_BYTES = 64 * 1024
const MAX_AUDIT_ENTRIES = 20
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
    'Recommended first tool when investigating a log file: clusters all ERRO/WARN entries by root cause with counts, endpoints, redacted sample logs, and mapped local source file paths.',
    {
      file: strProp('Relative log file path from viewlog_list_files.'),
      sampleFrom: strProp(
        'When more than 1,000 issues exist, sample earliest (head) or latest (tail). Default: head.',
        ['head', 'tail']
      ),
      maxClusters: intProp(1, 30, 'Maximum number of deduplicated issue clusters to return (default 15).')
    },
    ['file']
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
  private server: http.Server | null = null
  private pendingServer: http.Server | null = null
  private disposed = false
  private listeningPort = 0
  private boundRequestedPort: number | null = null
  private lastError: string | undefined
  private totalCalls = 0
  private readonly recentCalls: McpAuditEntry[] = []
  private readonly listeners = new Set<(state: McpRuntimeState) => void>()
  private opChain: Promise<void> = Promise.resolve()
  private toolChain: Promise<void> = Promise.resolve()
  private pendingWake: Promise<void> | null = null

  constructor(
    store: McpConfigStore,
    sessionManager: SessionManager,
    options?: { bindPortOverride?: number }
  ) {
    this.store = store
    this.sessionManager = sessionManager
    this.bindPortOverride = options?.bindPortOverride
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
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'viewlog-mcp', version: '1.0.0' },
          instructions:
            'Read-only access to the active ViewLog SSH or local log session. Start with viewlog_get_status and viewlog_list_files, then prefer viewlog_analyze_file to get deduplicated ERRO/WARN clusters and mapped local source paths before searching raw lines.'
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
    if (rpc.method === 'tools/call') {
      const params = rpc.params ?? {}
      const toolName = typeof params.name === 'string' ? params.name : ''
      const args =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {}
      const result = SESSION_TOOLS.has(toolName)
        ? await this.runSerial('toolChain', () => this.executeTool(toolName, args))
        : await this.executeTool(toolName, args)
      this.sendJson(res, 200, { jsonrpc: '2.0', id, result })
      return
    }

    this.sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${String(rpc.method ?? '')}` }
    })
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
      if (!this.pendingWake) {
        this.pendingWake = this.sessionManager
          .reconnect()
          .then(() => undefined)
          .finally(() => {
            this.pendingWake = null
          })
      }
      try {
        await this.pendingWake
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
              logDir: st.logDir,
              hasLocalProjectDir: Boolean(st.localProjectDir?.trim()),
              localProjectDir: st.localProjectDir,
              maskSensitive: cfg.maskSensitive,
              allowWakeIdleSession: cfg.allowWakeIdleSession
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
          const file = strArg('file')
          if (!file) return errResult('Missing required parameter: file')

          const sampleFrom = args.sampleFrom === 'tail' ? 'tail' : 'head'
          const maxClusters = clampInt(args.maxClusters, 15, 1, 30)
          const report = await this.sessionManager.analyzeFile({ file, maxEntries: 1000, sampleFrom })
          const localProjectDir = this.sessionManager.getStatus().localProjectDir

          const json = formatBoundedListJson(
            {
              file: report.file,
              masked: mask,
              errorCount: report.errorCount,
              warnCount: report.warnCount,
              clusterCount: report.clusterCount,
              truncated: report.truncated,
              sampleFrom: report.sampleFrom
            },
            'clusters',
            report.clusters.slice(0, maxClusters),
            (c) => {
              const resolved =
                c.codeLocation && localProjectDir?.trim()
                  ? resolveLocalCodeFile(localProjectDir, c.codeLocation)
                  : null
              return {
                level: c.level,
                count: c.count,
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
          return okRaw(json, `${file} · ${report.clusterCount} cluster(s)`)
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

          const json = formatBoundedListJson(
            {
              file,
              masked: mask,
              totalHits: res.totalHits,
              truncated: res.truncated,
              durationMs: res.durationMs
            },
            'entries',
            res.entries,
            (e) => serializeEntryForMcp(e, mask),
            maxChars,
            'omittedEntries'
          )
          return okRaw(json, `${file} · ${res.totalHits} hit(s)`)
        }

        case 'viewlog_read_context': {
          const file = strArg('file')
          const line = Math.floor(Number(args.line))
          if (!file || !Number.isFinite(line) || line < 1) {
            return errResult('Required parameters: `file` (string) and `line` (integer >= 1).')
          }
          const radius = clampInt(args.radius, 20, 5, 80)
          const res = await this.sessionManager.readContext({ file, line, radius })

          const json = formatBoundedListJson(
            {
              file: res.file,
              masked: mask,
              focusLine: res.focusLine,
              startLine: res.startLine,
              endLine: res.endLine
            },
            'entries',
            res.entries,
            (e) => serializeEntryForMcp(e, mask),
            maxChars,
            'omittedEntries'
          )
          return okRaw(json, `${file}:${line} ±${radius}`)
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

          const res = await this.sessionManager.traceSearch({ traceId, date, files })
          const json = formatBoundedListJson(
            {
              traceId: res.traceId,
              date,
              masked: mask,
              searchedFiles: res.searchedFiles,
              durationMs: res.durationMs
            },
            'entries',
            res.entries,
            (e) => serializeEntryForMcp(e, mask),
            maxChars,
            'omittedEntries'
          )
          return okRaw(json, `${traceId.slice(0, 12)} · ${res.entries.length} hit(s)`)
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
      return errResult(err instanceof Error ? err.message : String(err))
    }
  }
}
