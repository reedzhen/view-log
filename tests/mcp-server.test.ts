import { spawn } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import net from 'net'
import os from 'os'
import path from 'path'
import { Server as SSHServer } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { McpConfigStore } from '../src/main/mcp/mcpConfigStore'
import { LocalMcpServer, VIEWLOG_MCP_PROMPTS, VIEWLOG_MCP_TOOLS } from '../src/main/mcp/mcpServer'
import { ProfileStore } from '../src/main/profileStore'
import { SessionManager } from '../src/main/sessionManager'
import { KnownHostsStore } from '../src/main/ssh/knownHosts'
import { buildMcpPromptText } from '../src/shared/utils'
import { getActiveLocale, setActiveLocale } from '../src/shared/locale'

const cleanups: Array<() => Promise<void> | void> = []

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createMcpHarness(opts?: {
  idleUnitMs?: number
  bindPortOverride?: number
  rateLimitWindowMs?: number
  rateLimitBudget?: number
  maxQueuedCalls?: number
}) {
  const storeDir = makeTmpDir('viewlog-mcp-store-')
  const knownHosts = new KnownHostsStore(path.join(storeDir, 'known_hosts.json'))
  const profiles = new ProfileStore(path.join(storeDir, 'profiles.json'), {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(s, 'utf8'),
    decryptString: (b) => b.toString('utf8')
  })
  const sessionManager = new SessionManager(
    knownHosts,
    profiles,
    opts?.idleUnitMs ? { idleUnitMs: opts.idleUnitMs } : undefined
  )
  const mcpStore = new McpConfigStore(path.join(storeDir, 'mcp-settings.json'))
  const mcp = new LocalMcpServer(mcpStore, sessionManager, {
    ...(opts?.bindPortOverride !== undefined ? { bindPortOverride: opts.bindPortOverride } : {}),
    ...(opts?.rateLimitWindowMs !== undefined ? { rateLimitWindowMs: opts.rateLimitWindowMs } : {}),
    ...(opts?.rateLimitBudget !== undefined ? { rateLimitBudget: opts.rateLimitBudget } : {}),
    ...(opts?.maxQueuedCalls !== undefined ? { maxQueuedCalls: opts.maxQueuedCalls } : {})
  })
  cleanups.push(() => sessionManager.dispose())
  cleanups.push(() => mcp.dispose())
  return { sessionManager, mcpStore, mcp }
}

function sendRawHttp(options: {
  port: number
  method?: string
  path?: string
  headers?: Record<string, string>
  body?: string
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method ?? 'POST',
        path: options.path ?? '/mcp',
        headers: options.headers ?? {}
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          })
        )
      }
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function callMcpRpc(
  port: number,
  token: string,
  payload: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await sendRawHttp({
    port,
    headers: {
      Host: `127.0.0.1:${port}`,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...payload })
  })
  return {
    status: res.status,
    json: res.body ? (JSON.parse(res.body) as Record<string, unknown>) : {}
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe('Local Read-Only MCP Server (Stage 2)', () => {
  it('persists config with 0600 permissions, validates port bounds, and rotates/repairs token', () => {
    const dir = makeTmpDir('viewlog-mcp-cfg-')
    const cfgPath = path.join(dir, 'mcp-settings.json')
    const store = new McpConfigStore(cfgPath)

    const initial = store.get()
    expect(initial).toMatchObject({
      enabled: false,
      port: 17820,
      maskSensitive: true,
      allowWakeIdleSession: false,
      rateLimitEnabled: true
    })
    expect(initial.token.startsWith('vl_mcp_')).toBe(true)

    if (process.platform !== 'win32') {
      expect(fs.statSync(cfgPath).mode & 0o777).toBe(0o600)
    }

    const updated = store.update({ enabled: true, port: 80, maskSensitive: false })
    expect(updated).toMatchObject({ port: 17820, enabled: true, maskSensitive: false })

    const rotated = store.regenerateToken()
    expect(rotated.token).not.toBe(initial.token)
    expect(rotated.token.startsWith('vl_mcp_')).toBe(true)

    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ enabled: true, port: 18123, token: 12345, maskSensitive: false }),
      'utf8'
    )
    const repairedStore = new McpConfigStore(cfgPath)
    const repaired = repairedStore.get()
    expect(repaired).toMatchObject({
      enabled: true,
      port: 18123,
      maskSensitive: false,
      rateLimitEnabled: true
    })
    expect(repaired.token.startsWith('vl_mcp_')).toBe(true)

    repairedStore.update({ rateLimitEnabled: false })
    expect(new McpConfigStore(cfgPath).get().rateLimitEnabled).toBe(false)
  })

  it('enforces security boundaries (auth, Host DNS rebinding, Origin, body limit, traversal) and serves all 7 read-only tools', async () => {
    const logDir = makeTmpDir('viewlog-mcp-e2e-logs-')
    const repoDir = makeTmpDir('viewlog-mcp-e2e-repo-')

    const srcFile = path.join(repoDir, 'internal', 'logic', 'order.go')
    fs.mkdirSync(path.dirname(srcFile), { recursive: true })
    fs.writeFileSync(
      srcFile,
      [
        'package logic',
        'func PayOrder() error {',
        '  // secret token=leaked_in_code_999',
        '  return ErrInsufficientBalance',
        '}'
      ].join('\n') + '\n',
      'utf8'
    )

    const today = new Date()
    const dateStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`

    fs.writeFileSync(
      path.join(logDir, `error-${dateStr}.log`),
      [
        `${dateStr}T10:00:00.000+08:00 [INFO] {aaaa1111bbbb2222} boot ok`,
        `${dateStr}T10:01:00.000+08:00 [ERRO] {1111222233334444} pay order failed password=real_pw_777 phone=13900001111 ip=198.51.100.99`,
        'Stack:',
        '1. myapp/internal/logic.PayOrder',
        '   /workspace/myapp/internal/logic/order.go:4',
        `${dateStr}T10:02:00.000+08:00 [WARN] {1111222233334444} retry scheduled`
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(logDir, `access-${dateStr}.log`),
      `198.51.100.99 - - [27/Nov/2026:10:01:00 +0800] "POST /api/orders/1/pay HTTP/1.1" 502 120 "-" "curl/8.4" request_id=1111222233334444\n`,
      'utf8'
    )

    const { sessionManager, mcp } = createMcpHarness({ bindPortOverride: 0 })
    await sessionManager.connect({
      mode: 'local',
      profileName: 'local-e2e',
      host: '',
      port: 22,
      username: '',
      logDirs: [logDir],
      localProjectDir: repoDir
    })

    const startedState = await mcp.updateConfig({ enabled: true })
    expect(startedState.running).toBe(true)
    const port = Number(new URL(startedState.endpoint).port)
    const token = startedState.config.token

    const validAuth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
    const defaultHost = `127.0.0.1:${port}`
    const pingBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })

    const securityCases: Array<{
      method?: string
      path?: string
      headers?: Record<string, string>
      body?: string
      expected: number
    }> = [
      { headers: { Host: defaultHost, 'Content-Type': 'application/json' }, body: '{}', expected: 401 },
      { headers: { Host: defaultHost, Authorization: 'Bearer wrong' }, body: '{}', expected: 401 },
      { headers: { ...validAuth, Host: 'evil.attacker.com' }, body: '{}', expected: 403 },
      { headers: { ...validAuth, Host: defaultHost, Origin: 'https://evil.attacker.com' }, body: '{}', expected: 403 },
      { path: '/other', headers: { ...validAuth, Host: defaultHost }, expected: 404 },
      { method: 'GET', headers: { ...validAuth, Host: defaultHost }, expected: 405 },
      {
        headers: { ...validAuth, Host: defaultHost },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(70 * 1024) }),
        expected: 413
      },
      { headers: { ...validAuth, Host: defaultHost, Origin: 'http://[::1]:5173' }, body: pingBody, expected: 200 },
      {
        headers: { ...validAuth, Host: defaultHost },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        expected: 202
      }
    ]
    for (const c of securityCases) {
      const res = await sendRawHttp({ port, method: c.method, path: c.path, headers: c.headers, body: c.body })
      expect(res.status).toBe(c.expected)
    }

    const initRes = await callMcpRpc(port, token, {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    })
    expect((initRes.json.result as Record<string, unknown>).protocolVersion).toBe('2025-03-26')

    const listToolsRes = await callMcpRpc(port, token, { id: 2, method: 'tools/list' })
    const tools = (listToolsRes.json.result as { tools: typeof VIEWLOG_MCP_TOOLS }).tools
    expect(tools).toHaveLength(7)
    expect(tools.every((t) => t.annotations.readOnlyHint && !t.annotations.destructiveHint)).toBe(true)

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await callMcpRpc(port, token, {
        id: 10,
        method: 'tools/call',
        params: { name, arguments: args }
      })
      expect(res.status).toBe(200)
      return res.json.result as { content: Array<{ type: string; text: string }>; isError?: boolean }
    }

    const stJson = JSON.parse((await callTool('viewlog_get_status')).content[0].text)
    expect(stJson).toMatchObject({
      connected: true,
      label: 'local-e2e',
      logDir: logDir,
      logDirs: [logDir],
      hasLocalProjectDir: true
    })
    expect('password' in stJson).toBe(false)

    const filesJson = JSON.parse((await callTool('viewlog_list_files', { days: 7 })).content[0].text)
    expect(filesJson.returnedFiles).toBe(2)

    const analyzeJson = JSON.parse(
      (await callTool('viewlog_analyze_file', { file: `error-${dateStr}.log` })).content[0].text
    )
    expect(analyzeJson).toMatchObject({ errorCount: 1, warnCount: 1 })
    expect(analyzeJson.clusters[0].localCodeFile.filePath).toBe(srcFile)
    expect(analyzeJson.clusters[0].sampleRawText).toContain('password=<REDACTED>')
    expect(analyzeJson.clusters[0].sampleRawText).not.toContain('real_pw_777')

    const searchJson = JSON.parse(
      (await callTool('viewlog_search', { file: `error-${dateStr}.log`, levels: ['ERRO'] })).content[0].text
    )
    expect(searchJson.totalHits).toBe(1)
    expect(searchJson.entries[0].rawText).toContain('139****1111')

    expect((await callTool('viewlog_search', { file: '../etc/passwd', query: 'root' })).isError).toBe(true)

    const ctxJson = JSON.parse(
      (await callTool('viewlog_read_context', { file: `error-${dateStr}.log`, line: 2, radius: 5 })).content[0].text
    )
    expect(ctxJson.entries.length).toBeGreaterThanOrEqual(2)

    const traceJson = JSON.parse(
      (await callTool('viewlog_trace', { traceId: '1111222233334444' })).content[0].text
    )
    expect(traceJson.entries).toHaveLength(3)

    const codeJson = JSON.parse(
      (
        await callTool('viewlog_resolve_code_location', {
          codeLocation: '/workspace/myapp/internal/logic/order.go:4',
          includeSnippet: true
        })
      ).content[0].text
    )
    expect(codeJson.found).toBe(true)
    expect(codeJson.code).toContain('>>>   4 |   return ErrInsufficientBalance')
    expect(codeJson.code).toContain('token=<REDACTED>')
    expect(codeJson.code).not.toContain('leaked_in_code_999')

    expect(mcp.getState().totalCalls).toBeGreaterThanOrEqual(8)

    const rotatedState = await mcp.regenerateToken()
    const oldTokenCheck = await sendRawHttp({
      port,
      headers: { ...validAuth, Host: defaultHost },
      body: pingBody
    })
    expect(oldTokenCheck.status).toBe(401)
    expect((await callMcpRpc(port, rotatedState.config.token, { id: 100, method: 'ping' })).status).toBe(200)
  })

  it.skipIf(process.platform === 'win32')(
    'blocks MCP queries when SSH is idle-disconnected by default and wakes only when allowWakeIdleSession=true',
    async () => {
      const logDir = makeTmpDir('viewlog-mcp-idle-logs-')
      fs.writeFileSync(
        path.join(logDir, '2026-11-27.log'),
        '2026-11-27T10:00:00.000+08:00 [INFO] idle-wake-check\n',
        'utf8'
      )

      const { privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
        publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
      })
      const srv = new SSHServer({ hostKeys: [privateKey] }, (client) => {
        client.on('error', () => {})
        client.on('authentication', (ctx) => {
          if (ctx.method === 'password' && ctx.username === 'ops' && ctx.password === 'pw') ctx.accept()
          else ctx.reject(['password'])
        })
        client.on('ready', () => {
          client.on('session', (accept) => {
            accept().on('exec', (acceptExec, _rej, info) => {
              const stream = acceptExec()
              const child = spawn('/bin/sh', ['-c', info.command], { stdio: ['pipe', 'pipe', 'pipe'] })
              child.stdout.on('data', (c: Buffer) => stream.write(c))
              child.stderr.on('data', (c: Buffer) => stream.stderr.write(c))
              child.on('close', (code) => {
                stream.exit(code ?? 0)
                stream.end()
              })
            })
          })
        })
      })
      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()))
      cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())))
      const sshPort = (srv.address() as net.AddressInfo).port

      const { sessionManager, mcp } = createMcpHarness({ idleUnitMs: 60, bindPortOverride: 0 })
      sessionManager.setIdlePolicy({ timeoutMinutes: 5, disconnectDuringTail: true })

      await sessionManager.connect({
        mode: 'ssh',
        host: '127.0.0.1',
        port: sshPort,
        username: 'ops',
        password: 'pw',
        logDirs: [logDir]
      })

      const state = await mcp.updateConfig({ enabled: true, allowWakeIdleSession: false })
      const port = Number(new URL(state.endpoint).port)
      const token = state.config.token

      await new Promise((r) => setTimeout(r, 450))
      expect(sessionManager.getStatus().idleDisconnected).toBe(true)

      const blocked = await callMcpRpc(port, token, {
        id: 1,
        method: 'tools/call',
        params: { name: 'viewlog_list_files', arguments: {} }
      })
      const blockedResult = blocked.json.result as { isError?: boolean; content: Array<{ text: string }> }
      expect(blockedResult.isError).toBe(true)
      expect(blockedResult.content[0].text).toContain('idle-disconnected')
      expect(sessionManager.getStatus().idleDisconnected).toBe(true)

      await mcp.updateConfig({ allowWakeIdleSession: true })
      const [wokenA, wokenB] = await Promise.all([
        callMcpRpc(port, token, { id: 2, method: 'tools/call', params: { name: 'viewlog_list_files', arguments: {} } }),
        callMcpRpc(port, token, { id: 3, method: 'tools/call', params: { name: 'viewlog_list_files', arguments: {} } })
      ])
      for (const w of [wokenA, wokenB]) {
        const r = w.json.result as { isError?: boolean; content: Array<{ text: string }> }
        expect(r.isError).toBeUndefined()
        expect(JSON.parse(r.content[0].text).returnedFiles).toBe(1)
      }
      expect(sessionManager.getStatus().idleDisconnected).toBe(false)
    }
  )

  it('produces valid incrementally truncated compact JSON, clamps 0 bounds, and redacts ctx/affectedCtx', async () => {
    const logDir = makeTmpDir('viewlog-mcp-budget-logs-')
    const bigLines = Array.from({ length: 120 }, (_, idx) => {
      const i = idx + 1
      return JSON.stringify({
        time: `2026-11-27 10:00:${String(i % 60).padStart(2, '0')}.000`,
        level: 'ERRO',
        ctx: 'node-198.51.100.88',
        content: `item-${i} payload=${'Z'.repeat(350)} phone=13800138000`
      })
    })
    fs.writeFileSync(path.join(logDir, '2026-11-27-big.log'), `${bigLines.join('\n')}\n`, 'utf8')

    const { sessionManager, mcp } = createMcpHarness({ bindPortOverride: 0 })
    await sessionManager.connect({ mode: 'local', host: '', port: 22, username: '', logDirs: [logDir] })

    const st = await mcp.updateConfig({ enabled: true, maxOutputChars: 8000 })
    const port = Number(new URL(st.endpoint).port)
    const token = st.config.token

    const searchRpc = await callMcpRpc(port, token, {
      id: 1,
      method: 'tools/call',
      params: { name: 'viewlog_search', arguments: { file: '2026-11-27-big.log', query: 'item-', maxMatches: 120 } }
    })
    const searchText = (searchRpc.json.result as { content: Array<{ text: string }> }).content[0].text
    expect(searchText.length).toBeLessThanOrEqual(8000)
    const searchJson = JSON.parse(searchText) as {
      truncated: boolean
      omittedEntries: number
      entries: Array<{ ctx?: string; rawText: string }>
    }
    expect(searchJson.truncated).toBe(true)
    expect(searchJson.omittedEntries).toBeGreaterThan(0)
    expect(searchJson.entries.length).toBeGreaterThan(0)
    expect(searchJson.entries[0].ctx).not.toContain('198.51.100.88')
    expect(searchJson.entries[0].rawText).toContain('138****8000')

    const clampedRpc = await callMcpRpc(port, token, {
      id: 2,
      method: 'tools/call',
      params: { name: 'viewlog_search', arguments: { file: '2026-11-27-big.log', query: 'item-', maxMatches: 0 } }
    })
    const clampedJson = JSON.parse(
      (clampedRpc.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as { entries: unknown[] }
    expect(clampedJson.entries).toHaveLength(1)

    const analyzeRpc = await callMcpRpc(port, token, {
      id: 3,
      method: 'tools/call',
      params: { name: 'viewlog_analyze_file', arguments: { file: '2026-11-27-big.log' } }
    })
    const analyzeJson = JSON.parse(
      (analyzeRpc.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as { clusters: Array<{ affectedCtx: string[] }> }
    expect(analyzeJson.clusters[0].affectedCtx.join(',')).toContain('198.51.*.*')
  })

  it('supports MCP prompts/list, prompts/get, and viewlog_analyze_file auto-selection + yesterday baseline diff', async () => {
    const logDir = makeTmpDir('viewlog-mcp-daily-triage-')
    const today = new Date()
    const yesterday = new Date(today.getTime() - 86_400_000)
    const fmt = (d: Date) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const todayStr = fmt(today)
    const yesterdayStr = fmt(yesterday)

    fs.writeFileSync(
      path.join(logDir, `error-${yesterdayStr}.log`),
      [
        `${yesterdayStr}T09:00:00.000+08:00 [ERRO] db connection timeout`,
        `${yesterdayStr}T09:05:00.000+08:00 [WARN] legacy cache miss`
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(logDir, `error-${todayStr}.log`),
      [
        `${todayStr}T09:00:00.000+08:00 [ERRO] db connection timeout`,
        `${todayStr}T09:01:00.000+08:00 [ERRO] db connection timeout`,
        `${todayStr}T09:02:00.000+08:00 [ERRO] db connection timeout`,
        `${todayStr}T09:10:00.000+08:00 [ERRO] payment gateway 502`
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(logDir, `access-${todayStr}.log`),
      `198.51.100.10 - - [02/Dec/2026:09:00:00 +0800] "GET /health HTTP/1.1" 200 2 "-" "curl/8.4"\n`,
      'utf8'
    )

    const { sessionManager, mcp } = createMcpHarness({ bindPortOverride: 0 })
    await sessionManager.connect({ mode: 'local', host: '', port: 22, username: '', logDirs: [logDir] })
    const st = await mcp.updateConfig({ enabled: true })
    const port = Number(new URL(st.endpoint).port)
    const token = st.config.token

    const initRes = await callMcpRpc(port, token, {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
    })
    expect(
      (initRes.json.result as { capabilities: { prompts?: { listChanged: boolean } } }).capabilities
        .prompts
    ).toEqual({ listChanged: false })

    const listPromptsRes = await callMcpRpc(port, token, { id: 2, method: 'prompts/list' })
    const prompts = (listPromptsRes.json.result as { prompts: typeof VIEWLOG_MCP_PROMPTS }).prompts
    expect(prompts.map((p) => p.name)).toEqual([
      'daily_bug_triage',
      'investigate_top_errors',
      'trace_request',
      'release_regression_check'
    ])

    const triagePrompt = await callMcpRpc(port, token, {
      id: 3,
      method: 'prompts/get',
      params: { name: 'daily_bug_triage', arguments: { date: todayStr } }
    })
    const triageMessages = (
      triagePrompt.json.result as { messages: Array<{ role: string; content: { text: string } }> }
    ).messages
    expect(triageMessages).toHaveLength(1)
    expect(triageMessages[0].role).toBe('user')
    expect(triageMessages[0].content.text).toContain(`viewlog_analyze_file(date: "${todayStr}", compareWithYesterday: true)`)

    const invalidDatePrompt = await callMcpRpc(port, token, {
      id: 31,
      method: 'prompts/get',
      params: { name: 'daily_bug_triage', arguments: { date: 'yesterday' } }
    })
    expect((invalidDatePrompt.json.error as { code: number }).code).toBe(-32602)

    const quotedTracePrompt = await callMcpRpc(port, token, {
      id: 32,
      method: 'prompts/get',
      params: { name: 'trace_request', arguments: { traceId: 'abc"def' } }
    })
    expect(
      (quotedTracePrompt.json.result as { messages: Array<{ content: { text: string } }> })
        .messages[0].content.text
    ).toContain('traceId: "abc\\"def"')

    const prevLocale = getActiveLocale()
    try {
      setActiveLocale('en-US')
      const enTriagePrompt = await callMcpRpc(port, token, {
        id: 33,
        method: 'prompts/get',
        params: { name: 'daily_bug_triage', arguments: {} }
      })
      expect(
        (enTriagePrompt.json.result as { messages: Array<{ content: { text: string } }> })
          .messages[0].content.text
      ).toContain('Use ViewLog MCP to run a daily bug triage')
    } finally {
      setActiveLocale(prevLocale)
    }

    const missingTraceArg = await callMcpRpc(port, token, {
      id: 4,
      method: 'prompts/get',
      params: { name: 'trace_request', arguments: {} }
    })
    expect((missingTraceArg.json.error as { code: number }).code).toBe(-32602)

    const validTracePrompt = await callMcpRpc(port, token, {
      id: 41,
      method: 'prompts/get',
      params: { name: 'trace_request', arguments: { traceId: 'abc-999', date: todayStr } }
    })
    expect(
      (validTracePrompt.json.result as { messages: Array<{ content: { text: string } }> })
        .messages[0].content.text
    ).toContain('abc-999')

    const topErrorsPrompt = await callMcpRpc(port, token, {
      id: 42,
      method: 'prompts/get',
      params: { name: 'investigate_top_errors', arguments: { file: `error-${todayStr}.log` } }
    })
    expect(
      (topErrorsPrompt.json.result as { messages: Array<{ content: { text: string } }> })
        .messages[0].content.text
    ).toContain(`error-${todayStr}.log`)

    const regressionPrompt = await callMcpRpc(port, token, {
      id: 43,
      method: 'prompts/get',
      params: { name: 'release_regression_check', arguments: {} }
    })
    expect(
      (regressionPrompt.json.result as { messages: Array<{ content: { text: string } }> })
        .messages[0].content.text
    ).toContain('compareWithYesterday: true')

    const unknownPrompt = await callMcpRpc(port, token, {
      id: 5,
      method: 'prompts/get',
      params: { name: 'no_such_prompt' }
    })
    expect((unknownPrompt.json.error as { code: number }).code).toBe(-32602)

    // Auto-select primary error file for latest date + compareWithYesterday
    const autoRes = await callMcpRpc(port, token, {
      id: 6,
      method: 'tools/call',
      params: {
        name: 'viewlog_analyze_file',
        arguments: { compareWithYesterday: true }
      }
    })
    const autoJson = JSON.parse(
      (autoRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as {
      file: string
      date: string
      autoSelectedFile: boolean
      otherFilesInDate: string[]
      baseline: {
        file: string
        date: string
        newClusterCount: number
        resolvedCount: number
        truncated: boolean
      } | null
      clusters: Array<{ title: string; count: number; isNew?: boolean; countDelta?: number }>
    }
    expect(autoJson.file).toBe(`error-${todayStr}.log`)
    expect(autoJson.date).toBe(todayStr)
    expect(autoJson.autoSelectedFile).toBe(true)
    expect(autoJson.otherFilesInDate).toEqual([`access-${todayStr}.log`])
    expect(autoJson.baseline).toEqual({
      file: `error-${yesterdayStr}.log`,
      date: yesterdayStr,
      newClusterCount: 1,
      resolvedCount: 1,
      truncated: false
    })
    const existingCluster = autoJson.clusters.find((c) => c.title.includes('db connection timeout'))
    const newCluster = autoJson.clusters.find((c) => c.title.includes('payment gateway 502'))
    expect(existingCluster?.count).toBe(3)
    expect(existingCluster?.isNew).toBeUndefined()
    expect(existingCluster?.countDelta).toBe(2)
    expect(newCluster?.isNew).toBe(true)
    expect(newCluster?.countDelta).toBeUndefined()

    // Explicit file with leading "./" still matches yesterday baseline via path normalization
    const dotPrefixRes = await callMcpRpc(port, token, {
      id: 61,
      method: 'tools/call',
      params: {
        name: 'viewlog_analyze_file',
        arguments: { file: `./error-${todayStr}.log`, compareWithYesterday: true }
      }
    })
    const dotPrefixJson = JSON.parse(
      (dotPrefixRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as { baseline: { file: string } | null }
    expect(dotPrefixJson.baseline?.file).toBe(`error-${yesterdayStr}.log`)

    // Omitting file with explicit historical date selects that date's primary log
    const histDateRes = await callMcpRpc(port, token, {
      id: 62,
      method: 'tools/call',
      params: { name: 'viewlog_analyze_file', arguments: { date: yesterdayStr } }
    })
    const histDateJson = JSON.parse(
      (histDateRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as { file: string; date: string; autoSelectedFile: boolean }
    expect(histDateJson).toMatchObject({
      file: `error-${yesterdayStr}.log`,
      date: yesterdayStr,
      autoSelectedFile: true
    })

    // String "false" for compareWithYesterday must not be coerced to true
    const stringFalseRes = await callMcpRpc(port, token, {
      id: 63,
      method: 'tools/call',
      params: {
        name: 'viewlog_analyze_file',
        arguments: { file: `error-${todayStr}.log`, compareWithYesterday: 'false' }
      }
    })
    const stringFalseJson = JSON.parse(
      (stringFalseRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as { baseline?: unknown }
    expect(stringFalseJson.baseline).toBeUndefined()

    // No earlier baseline returns baseline: null cleanly
    const earliestRes = await callMcpRpc(port, token, {
      id: 7,
      method: 'tools/call',
      params: {
        name: 'viewlog_analyze_file',
        arguments: { file: `error-${yesterdayStr}.log`, compareWithYesterday: true }
      }
    })
    const earliestJson = JSON.parse(
      (earliestRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as { baseline: unknown }
    expect(earliestJson.baseline).toBeNull()

    // Non-existent requested date returns error
    const missingDateRes = await callMcpRpc(port, token, {
      id: 8,
      method: 'tools/call',
      params: {
        name: 'viewlog_analyze_file',
        arguments: { date: '2020-01-01' }
      }
    })
    expect((missingDateRes.json.result as { isError?: boolean }).isError).toBe(true)

    // Multi-file priority: otherFilesInDate keeps error/service files ahead of >10 access files,
    // and corrupt baseline .gz degrades gracefully with baseline: null + baselineError
    const multiDir = makeTmpDir('viewlog-mcp-multi-prio-')
    const apiDir = path.join(multiDir, 'api')
    const workerDir = path.join(multiDir, 'worker')
    fs.mkdirSync(apiDir, { recursive: true })
    fs.mkdirSync(workerDir, { recursive: true })
    for (let i = 1; i <= 11; i++) {
      fs.writeFileSync(
        path.join(apiDir, `access-${String(i).padStart(2, '0')}-${todayStr}.log`),
        `198.51.100.1 - - [02/Dec/2026:09:00:00 +0800] "GET /ok HTTP/1.1" 200 2 "-" "curl"\n`,
        'utf8'
      )
    }
    fs.writeFileSync(
      path.join(apiDir, `error-${todayStr}.log`),
      `${todayStr}T09:00:00.000+08:00 [ERRO] api gateway upstream failure detail\n`,
      'utf8'
    )
    fs.writeFileSync(
      path.join(workerDir, `error-${todayStr}.log`),
      `${todayStr}T09:00:00.000+08:00 [ERRO] worker boom\n`,
      'utf8'
    )
    // Corrupt gzip baseline for api/error to exercise baselineError fallback
    fs.writeFileSync(
      path.join(apiDir, `error-${yesterdayStr}.log.gz`),
      Buffer.from('not-a-valid-gzip-stream')
    )

    await sessionManager.connect({ mode: 'local', host: '', port: 22, username: '', logDirs: [multiDir] })
    const multiRes = await callMcpRpc(port, token, {
      id: 9,
      method: 'tools/call',
      params: { name: 'viewlog_analyze_file', arguments: { compareWithYesterday: true } }
    })
    const multiJson = JSON.parse(
      (multiRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as {
      file: string
      errorCount: number
      otherFilesInDate: string[]
      baseline: unknown
      baselineError?: string
    }
    expect(multiJson.file).toBe(`api/error-${todayStr}.log`)
    expect(multiJson.errorCount).toBe(1)
    expect(multiJson.otherFilesInDate).toHaveLength(10)
    expect(multiJson.otherFilesInDate[0]).toBe(`worker/error-${todayStr}.log`)
    expect(multiJson.baseline).toBeNull()
    expect(multiJson.baselineError).toBeTruthy()

    // Sensitive tokens/IPs inside baselineError are redacted when maskSensitive=true
    const origAnalyze = sessionManager.analyzeFile.bind(sessionManager)
    const spyAnalyze = vi.spyOn(sessionManager, 'analyzeFile').mockImplementation(async (req) => {
      if (req.file.includes(yesterdayStr)) {
        throw new Error('upstream 10.20.30.40 rejected Authorization: Bearer sk-secret-token-123456')
      }
      return origAnalyze(req)
    })
    try {
      const redactedErrRes = await callMcpRpc(port, token, {
        id: 91,
        method: 'tools/call',
        params: { name: 'viewlog_analyze_file', arguments: { compareWithYesterday: true } }
      })
      const redactedErrJson = JSON.parse(
        (redactedErrRes.json.result as { content: Array<{ text: string }> }).content[0].text
      ) as { baseline: unknown; baselineError?: string }
      expect(redactedErrJson.baseline).toBeNull()
      expect(redactedErrJson.baselineError).toBeTruthy()
      expect(redactedErrJson.baselineError).not.toContain('10.20.30.40')
      expect(redactedErrJson.baselineError).not.toContain('sk-secret-token-123456')
    } finally {
      spyAnalyze.mockRestore()
    }

    // 0-byte error log must not shadow a non-empty service log on auto-selection
    const zeroErrDir = makeTmpDir('viewlog-mcp-zero-err-')
    fs.writeFileSync(path.join(zeroErrDir, `error-${todayStr}.log`), '', 'utf8')
    fs.writeFileSync(
      path.join(zeroErrDir, `service-${todayStr}.log`),
      `${todayStr}T10:00:00.000+08:00 [ERRO] order service timeout\n`,
      'utf8'
    )
    await sessionManager.connect({ mode: 'local', host: '', port: 22, username: '', logDirs: [zeroErrDir] })
    const zeroErrRes = await callMcpRpc(port, token, {
      id: 92,
      method: 'tools/call',
      params: { name: 'viewlog_analyze_file', arguments: {} }
    })
    const zeroErrJson = JSON.parse(
      (zeroErrRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as { file: string; errorCount: number; otherFilesInDate: string[] }
    expect(zeroErrJson.file).toBe(`service-${todayStr}.log`)
    expect(zeroErrJson.errorCount).toBe(1)
    expect(zeroErrJson.otherFilesInDate).toEqual([`error-${todayStr}.log`])

    // Empty log directory returns error cleanly when file is omitted
    const emptyDir = makeTmpDir('viewlog-mcp-empty-')
    await sessionManager.connect({ mode: 'local', host: '', port: 22, username: '', logDirs: [emptyDir] })
    const emptyRes = await callMcpRpc(port, token, {
      id: 10,
      method: 'tools/call',
      params: { name: 'viewlog_analyze_file', arguments: {} }
    })
    expect((emptyRes.json.result as { isError?: boolean }).isError).toBe(true)

    // P1 regression: low-frequency newly introduced ERRO must not be truncated behind >15 baseline ERRO clusters
    const regressionDir = makeTmpDir('viewlog-mcp-new-priority-')
    const baselineLines: string[] = []
    const todayLines: string[] = []
    for (let i = 1; i <= 16; i++) {
      for (let rep = 0; rep < 5; rep++) {
        baselineLines.push(`${yesterdayStr}T09:0${rep}:00.000+08:00 [ERRO] legacy subsystem_${i} failed`)
        todayLines.push(`${todayStr}T09:0${rep}:00.000+08:00 [ERRO] legacy subsystem_${i} failed`)
      }
    }
    todayLines.push(`${todayStr}T10:15:00.000+08:00 [ERRO] brand_new_checkout_regression`)
    todayLines.push(`${todayStr}T10:16:00.000+08:00 [WARN] brand_new_low_priority_warn`)
    fs.writeFileSync(path.join(regressionDir, `error-${yesterdayStr}.log`), `${baselineLines.join('\n')}\n`, 'utf8')
    fs.writeFileSync(path.join(regressionDir, `error-${todayStr}.log`), `${todayLines.join('\n')}\n`, 'utf8')
    await sessionManager.connect({ mode: 'local', host: '', port: 22, username: '', logDirs: [regressionDir] })

    const prioRes = await callMcpRpc(port, token, {
      id: 11,
      method: 'tools/call',
      params: { name: 'viewlog_analyze_file', arguments: { compareWithYesterday: true } }
    })
    const prioJson = JSON.parse(
      (prioRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as {
      baseline: { newClusterCount: number } | null
      clusters: Array<{ level: string; title: string; count: number; isNew?: boolean }>
    }
    expect(prioJson.baseline?.newClusterCount).toBe(2)
    expect(prioJson.clusters).toHaveLength(15)
    expect(prioJson.clusters[0]).toMatchObject({
      level: 'ERRO',
      count: 1,
      isNew: true
    })
    expect(prioJson.clusters[0].title).toContain('brand_new_checkout_regression')
    // ERRO clusters still rank ahead of newly introduced WARN
    expect(prioJson.clusters.every((c) => c.level === 'ERRO')).toBe(true)

    // Single-file mode with compareWithYesterday returns baseline: null cleanly
    const singleFilePath = path.join(regressionDir, `error-${todayStr}.log`)
    await sessionManager.connect({
      mode: 'local',
      temporary: true,
      host: '',
      port: 22,
      username: '',
      logDirs: [singleFilePath]
    })
    const singleRes = await callMcpRpc(port, token, {
      id: 12,
      method: 'tools/call',
      params: { name: 'viewlog_analyze_file', arguments: { compareWithYesterday: true } }
    })
    const singleJson = JSON.parse(
      (singleRes.json.result as { content: Array<{ text: string }> }).content[0].text
    ) as { file: string; baseline: unknown }
    expect(singleJson.file).toBe(`error-${todayStr}.log`)
    expect(singleJson.baseline).toBeNull()

    // Shared prompt text builder matches server prompts/get output (single source of truth)
    const serverDefaultDaily = await callMcpRpc(port, token, {
      id: 13,
      method: 'prompts/get',
      params: { name: 'daily_bug_triage', arguments: {} }
    })
    const serverText = (
      serverDefaultDaily.json.result as { messages: Array<{ content: { text: string } }> }
    ).messages[0].content.text
    expect(serverText).toBe(buildMcpPromptText('daily_bug_triage'))
  })

  it('enforces sliding-window rate limit and queue depth cap on session tools while sparing status checks', async () => {
    const logDir = makeTmpDir('viewlog-mcp-rl-')
    fs.writeFileSync(
      path.join(logDir, 'error-2026-12-04.log'),
      '2026-12-04T10:00:00.000+08:00 [ERRO] sample error line\n',
      'utf8'
    )

    const { sessionManager, mcp } = createMcpHarness({
      bindPortOverride: 0,
      rateLimitWindowMs: 1200,
      rateLimitBudget: 2,
      maxQueuedCalls: 1
    })
    await sessionManager.connect({
      mode: 'local',
      host: '',
      port: 22,
      username: '',
      logDirs: [logDir]
    })

    const started = await mcp.updateConfig({ enabled: true })
    const port = Number(new URL(started.endpoint).port)
    const token = started.config.token

    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const res = await callMcpRpc(port, token, {
        id: 1,
        method: 'tools/call',
        params: { name, arguments: args }
      })
      return res.json.result as { isError?: boolean; content: Array<{ text: string }> }
    }

    // Two session queries fill the 2-call sliding window
    const first = await callTool('viewlog_analyze_file')
    expect(first.isError).toBeUndefined()
    const second = await callTool('viewlog_list_files')
    expect(second.isError).toBeUndefined()

    // Next session query exceeds window budget and is rejected + audited once (storm coalesced)
    let stateChanges = 0
    const offState = mcp.onStateChange(() => {
      stateChanges++
    })
    const blocked = await callTool('viewlog_list_files')
    expect(blocked.isError).toBe(true)
    expect(blocked.content[0].text).toContain('Rate limit exceeded')
    expect(mcp.getState().recentCalls[0]).toMatchObject({
      tool: 'viewlog_list_files',
      ok: false
    })
    const auditCountAfterFirstBlock = mcp.getState().recentCalls.length
    for (let i = 0; i < 6; i++) {
      const again = await callTool('viewlog_list_files')
      expect(again.isError).toBe(true)
    }
    offState()
    expect(stateChanges).toBe(1)
    expect(mcp.getState().recentCalls.length).toBe(auditCountAfterFirstBlock)
    expect(mcp.getState().recentCalls.some((c) => c.ok && c.tool === 'viewlog_analyze_file')).toBe(
      true
    )

    // Lightweight status tool is never rate-limited
    const status = await callTool('viewlog_get_status')
    expect(status.isError).toBeUndefined()
    expect(JSON.parse(status.content[0].text)).toMatchObject({ rateLimitEnabled: true })

    // Turning off rateLimitEnabled immediately lifts the block
    await mcp.updateConfig({ rateLimitEnabled: false })
    const unblocked = await callTool('viewlog_list_files')
    expect(unblocked.isError).toBeUndefined()

    // Queue depth cap (1 running + 1 queued = 2 max in-flight) rejects burst excess immediately
    await mcp.updateConfig({ rateLimitEnabled: true })
    await new Promise((r) => setTimeout(r, 1250))
    const origList = sessionManager.listFiles.bind(sessionManager)
    const listSpy = vi.spyOn(sessionManager, 'listFiles').mockImplementation(async (opts) => {
      await new Promise((r) => setTimeout(r, 120))
      return origList(opts)
    })
    try {
      const burst = await Promise.all([
        callTool('viewlog_list_files'),
        callTool('viewlog_list_files'),
        callTool('viewlog_list_files'),
        callTool('viewlog_list_files')
      ])
      const okCount = burst.filter((r) => !r.isError).length
      const queueBlocked = burst.filter(
        (r) => r.isError && r.content[0].text.includes('too many concurrent')
      )
      expect(okCount).toBe(2)
      expect(queueBlocked.length).toBeGreaterThanOrEqual(2)
    } finally {
      listSpy.mockRestore()
    }

    // Restart resets sliding window; thrown tool error still releases its concurrency slot
    await mcp.updateConfig({ enabled: false })
    const restarted = await mcp.updateConfig({ enabled: true })
    const restartedPort = Number(new URL(restarted.endpoint).port)
    const callRestarted = async (name: string) => {
      const res = await callMcpRpc(restartedPort, token, {
        id: 2,
        method: 'tools/call',
        params: { name, arguments: {} }
      })
      return res.json.result as { isError?: boolean; content: Array<{ text: string }> }
    }
    const failOnceSpy = vi
      .spyOn(sessionManager, 'listFiles')
      .mockRejectedValueOnce(new Error('transient read error'))
    try {
      const failed = await callRestarted('viewlog_list_files')
      expect(failed.isError).toBe(true)
      expect(failed.content[0].text).toContain('transient read error')
      const recovered = await callRestarted('viewlog_list_files')
      expect(recovered.isError).toBeUndefined()
    } finally {
      failOnceSpy.mockRestore()
    }
  })

  it('reports port-in-use error cleanly without crashing', async () => {
    const blocker = net.createServer()
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())))
    const busyPort = (blocker.address() as net.AddressInfo).port

    const { mcp } = createMcpHarness()
    const res = await mcp.updateConfig({ enabled: true, port: busyPort })
    expect(res.running).toBe(false)
    expect(res.error).toBeTruthy()
  })
})
