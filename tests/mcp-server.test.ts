import { spawn } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import http from 'http'
import net from 'net'
import os from 'os'
import path from 'path'
import { Server as SSHServer } from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { McpConfigStore } from '../src/main/mcp/mcpConfigStore'
import { LocalMcpServer, VIEWLOG_MCP_TOOLS } from '../src/main/mcp/mcpServer'
import { ProfileStore } from '../src/main/profileStore'
import { SessionManager } from '../src/main/sessionManager'
import { KnownHostsStore } from '../src/main/ssh/knownHosts'

const cleanups: Array<() => Promise<void> | void> = []

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function createMcpHarness(opts?: { idleUnitMs?: number; bindPortOverride?: number }) {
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
  const mcp = new LocalMcpServer(
    mcpStore,
    sessionManager,
    opts?.bindPortOverride !== undefined ? { bindPortOverride: opts.bindPortOverride } : undefined
  )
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
      allowWakeIdleSession: false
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
    const repaired = new McpConfigStore(cfgPath).get()
    expect(repaired).toMatchObject({ enabled: true, port: 18123, maskSensitive: false })
    expect(repaired.token.startsWith('vl_mcp_')).toBe(true)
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
