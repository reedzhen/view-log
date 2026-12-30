import { spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { Server as SSHServer, utils as sshUtils } from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { buildAwkLevelRegex, SSHLogSource } from '../src/main/logsource/sshSource'
import { ProfileStore } from '../src/main/profileStore'
import { SessionManager } from '../src/main/sessionManager'
import { HostKeyMismatchError, KnownHostsStore } from '../src/main/ssh/knownHosts'
import { RemoteExecTimeoutError, SSHConnection } from '../src/main/ssh/sshManager'
import type { ConnectionStatus, LogEntry, TailEvent } from '../src/shared/types'
import { formatLocalYmd } from '../src/shared/utils'

interface TestSSHServerHandle {
  port: number
  close: () => Promise<void>
  activeChildPids: Set<number>
}

function generateHostKeyPem(): string {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  return privateKey
}

async function startEmbeddedSSHServer(options: {
  username: string
  password?: string
  authMode: 'password' | 'keyboard-interactive' | 'publickey'
  allowedPublicKey?: Buffer
  enableForwarding?: boolean
  hostKeyPem?: string
}): Promise<TestSSHServerHandle> {
  const hostKey = options.hostKeyPem ?? generateHostKeyPem()
  const activeChildren = new Set<ChildProcess>()
  const activeChildPids = new Set<number>()

  const server = new SSHServer({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {
      // Expected when client disconnects on host key mismatch or auth failure
    })
    client.on('authentication', (ctx) => {
      if (ctx.username !== options.username) {
        ctx.reject()
        return
      }
      if (options.authMode === 'password' && ctx.method === 'password') {
        if (ctx.password === options.password) {
          ctx.accept()
        } else {
          ctx.reject(['password'])
        }
        return
      }
      if (options.authMode === 'keyboard-interactive' && ctx.method === 'keyboard-interactive') {
        ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => {
          if (answers[0] === options.password) {
            ctx.accept()
          } else {
            ctx.reject(['keyboard-interactive'])
          }
        })
        return
      }
      if (options.authMode === 'publickey' && ctx.method === 'publickey') {
        if (
          options.allowedPublicKey &&
          ctx.key.data.equals(options.allowedPublicKey)
        ) {
          ctx.accept()
        } else {
          ctx.reject(['publickey'])
        }
        return
      }
      ctx.reject([options.authMode])
    })

    client.on('ready', () => {
      if (options.enableForwarding) {
        client.on('tcpip', (accept, reject, info) => {
          const socket = net.connect(info.destPort, info.destIP, () => {
            const upstream = accept()
            upstream.pipe(socket)
            socket.pipe(upstream)
            upstream.on('close', () => socket.destroy())
            socket.on('close', () => upstream.close())
          })
          socket.on('error', () => {
            reject()
          })
        })
      }

      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, _rejectExec, info) => {
          const stream = acceptExec()
          const child = spawn('/bin/sh', ['-c', info.command], {
            stdio: ['pipe', 'pipe', 'pipe']
          })
          activeChildren.add(child)
          if (child.pid) activeChildPids.add(child.pid)

          child.stdout.on('data', (chunk: Buffer) => stream.write(chunk))
          child.stderr.on('data', (chunk: Buffer) => stream.stderr.write(chunk))
          stream.pipe(child.stdin)
          stream.on('end', () => {
            child.stdin.end()
          })

          child.on('close', (code) => {
            activeChildren.delete(child)
            if (child.pid) activeChildPids.delete(child.pid)
            stream.exit(code ?? 0)
            stream.end()
          })

          stream.on('signal', () => {
            child.kill('SIGTERM')
          })
          stream.on('close', () => {
            if (!child.killed) {
              child.kill('SIGTERM')
            }
          })
        })
      })
    })
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })

  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  return {
    port,
    activeChildPids,
    close: async () => {
      for (const child of activeChildren) {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

const cleanups: Array<() => Promise<void> | void> = []
const gsOpts = { shouldAbort: () => false, isUserCancelled: () => false }

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn()
  }
})

function prepareSampleLogDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-logs-'))
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }))

  const srcDir = path.resolve(__dirname, './fixtures')
  for (const name of fs.readdirSync(srcDir)) {
    fs.copyFileSync(path.join(srcDir, name), path.join(dir, name))
  }
  return dir
}

describe.skipIf(process.platform === 'win32')('SSHLogSource real SSH protocol integration', () => {
  it('connects with password auth, lists daily logs, paginates, searches Chinese/Stack/special chars, traces cross-file, reads context, and tails live', async () => {
    const logDir = prepareSampleLogDir()
    const knownHostsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-kh-'))
    cleanups.push(() => fs.rmSync(knownHostsDir, { recursive: true, force: true }))

    const srv = await startEmbeddedSSHServer({
      username: 'loguser',
      password: 'test-password-123',
      authMode: 'password'
    })
    cleanups.push(() => srv.close())

    const knownHosts = new KnownHostsStore(path.join(knownHostsDir, 'known_hosts.json'))
    const conn = new SSHConnection(
      {
        host: '127.0.0.1',
        port: srv.port,
        username: 'loguser',
        password: 'test-password-123'
      },
      knownHosts
    )
    const source = new SSHLogSource(conn, logDir)
    cleanups.push(() => source.close())

    // 1. Test connection & fingerprint
    const testRes = await source.testConnection()
    expect(testRes.fileCount).toBe(3)
    expect(testRes.fingerprint?.startsWith('SHA256:')).toBe(true)

    // 2. Daily grouped file list
    const groups = await source.listFiles()
    expect(groups.map((g) => g.date)).toEqual(['2026-11-26', '2026-11-25'])
    expect(groups[0].files.map((f) => f.name)).toEqual([
      'error-20261126.log',
      '2026-11-26.log'
    ])

    // 3. Read chunk & pagination
    const chunk = await source.readChunk({ file: '2026-11-26.log', fromEnd: true })
    expect(chunk.entries).toHaveLength(6)
    expect(chunk.entries[2].level).toBe('ERRO')
    expect(chunk.entries[2].stackLines?.length).toBeGreaterThan(3)

    // 4. Remote keyword search (Chinese + multi-line Stack preserved)
    const cnRes = await source.search({
      file: '2026-11-26.log',
      query: '上传令牌无效'
    })
    expect(cnRes.entries).toHaveLength(1)
    expect(cnRes.entries[0].traceId).toBe('11112222333344445555666677770001')
    expect(cnRes.entries[0].stackLines?.length).toBeGreaterThan(3)

    // 5. Remote search matching inside Stack frame
    const stackRes = await source.search({
      file: 'error-20261126.log',
      query: 'dispatcher.go:131'
    })
    expect(stackRes.entries).toHaveLength(1)
    expect(stackRes.entries[0].http?.path).toBe('/api/jobs/dispatch')
    expect(stackRes.entries[0].matchedLines?.[0]).toBeGreaterThan(stackRes.entries[0].startLine)

    // 6. Keyword starting with hyphen (ensures `-e` guards grep flags) & zero hits
    const dashRes = await source.search({
      file: '2026-11-26.log',
      query: '-non-existent-flag-keyword'
    })
    expect(dashRes.entries).toHaveLength(0)

    // 7. Same-day cross-file TraceId lookup
    const traceRes = await source.traceSearch({
      traceId: '11112222333344445555666677770001',
      files: ['2026-11-26.log', 'error-20261126.log']
    })
    expect(traceRes.entries).toHaveLength(2)
    expect(traceRes.entries.map((e) => e.sourceFile).sort()).toEqual([
      '2026-11-26.log',
      'error-20261126.log'
    ])

    // 8. Context reading via sed -n
    const ctx = await source.readContext({
      file: 'error-20261126.log',
      line: 12,
      before: 4,
      after: 4
    })
    expect(ctx.entries.length).toBeGreaterThan(0)
    const ctxPaged = await source.readContext({ file: 'error-20261126.log', line: 12, before: 6, after: 5 })
    expect(ctxPaged.startLine).toBe(6)
    expect(ctxPaged.entries[0].startLine).toBeGreaterThanOrEqual(6)

    // Trailing blank line at the remote sed window edge must still preserve actual endLine
    fs.writeFileSync(
      path.join(logDir, 'blank-edge-2026-11-26.log'),
      `${[
        ...Array.from({ length: 14 }, (_, i) => `2026-11-26T10:00:00Z [INFO] line ${i + 1}`),
        '',
        '2026-11-26T10:00:01Z [INFO] line 16 after blank'
      ].join('\n')}\n`,
      'utf8'
    )
    const sshBlankEdge = await source.readContext({
      file: 'blank-edge-2026-11-26.log',
      line: 10,
      before: 5,
      after: 5
    })
    expect(sshBlankEdge.endLine).toBe(15)
    const sshRealEof = await source.readContext({
      file: 'blank-edge-2026-11-26.log',
      line: 12,
      before: 5,
      after: 10
    })
    expect(sshRealEof.endLine).toBe(16)

    // 8b. JSONL file fast search & level filter over SSH
    fs.writeFileSync(
      path.join(logDir, 'json-2026-11-26.log'),
      [
        JSON.stringify({
          time: '2026-11-26 14:02:30.698',
          level: 'INFO',
          traceId: '11112222333344445555666677778888',
          ctx: 'DEV2026000001',
          content: 'MQTT connected'
        }),
        JSON.stringify({
          time: '2026-11-26 14:02:32.947',
          level: 'ERRO',
          traceId: '11112222333344445555666677778888',
          ctx: 'DEV2026000001',
          content: '设备上报解析失败'
        })
      ].join('\n') + '\n'
    )
    const jsonLevelRes = await source.search({
      file: 'json-2026-11-26.log',
      query: '',
      levels: ['ERRO']
    })
    expect(jsonLevelRes.entries).toHaveLength(1)
    expect(jsonLevelRes.entries[0].ctx).toBe('DEV2026000001')
    expect(jsonLevelRes.entries[0].isJson).toBe(true)

    // 8b2. Multi-term AND search over SSH (both JSONL pipe & multi-line plain+stack post-filter)
    const jsonAndRes = await source.search({
      file: 'json-2026-11-26.log',
      query: 'DEV2026000001',
      extraTerms: ['设备上报解析失败']
    })
    expect(jsonAndRes.entries).toHaveLength(1)
    expect(jsonAndRes.entries[0].level).toBe('ERRO')

    // Numeric extraTerm in JSONL pipe must not collide with `-n` line-number prefixes and trip `-m` early
    const jsonLineNoLines: string[] = []
    for (let i = 1; i <= 45; i++) {
      jsonLineNoLines.push(
        JSON.stringify({
          time: '2026-11-26 08:00:00.000',
          level: i === 42 ? 'ERRO' : 'INFO',
          path: '/api/orders',
          status: i === 42 ? 503 : 200
        })
      )
    }
    fs.writeFileSync(
      path.join(logDir, 'json-lineno-2026-11-26.log'),
      `${jsonLineNoLines.join('\n')}\n`
    )
    const jsonNumericAndRes = await source.search({
      file: 'json-lineno-2026-11-26.log',
      query: '/api/orders',
      extraTerms: ['5'],
      maxMatches: 3
    })
    expect(jsonNumericAndRes.entries).toHaveLength(1)
    expect(jsonNumericAndRes.entries[0].startLine).toBe(42)
    expect(jsonNumericAndRes.truncated).toBe(false)
    const plainAndRes = await source.search({
      file: 'error-20261126.log',
      query: '1008',
      extraTerms: ['auth.go']
    })
    expect(plainAndRes.entries.length).toBeGreaterThan(0)
    expect(plainAndRes.entries.every((e) => e.stackLines?.some((l) => l.includes('auth.go')))).toBe(
      true
    )

    // 8c. SSH analyzeFile head vs tail sampling over real SSH channel
    const sampleLines: string[] = []
    for (let i = 1; i <= 140; i++) {
      const hour = i <= 100 ? '01' : '23'
      const mm = String(Math.floor((i - 1) / 60)).padStart(2, '0')
      const ss = String((i - 1) % 60).padStart(2, '0')
      const msg = i <= 100 ? 'ssh-early-err' : 'ssh-late-err'
      sampleLines.push(`2026-11-26T${hour}:${mm}:${ss}.000+08:00 [ERRO] {aaaa1111bbbb2222} ${msg} seq=${i}`)
    }
    fs.writeFileSync(path.join(logDir, 'error-sample-20261126.log'), `${sampleLines.join('\n')}\n`)
    const sshHeadReport = await source.analyzeFile({
      file: 'error-sample-20261126.log',
      maxEntries: 100,
      sampleFrom: 'head'
    })
    expect(sshHeadReport.truncated).toBe(true)
    expect(sshHeadReport.sampleFrom).toBe('head')
    expect(sshHeadReport.errorCount).toBe(100)
    expect(sshHeadReport.clusters.some((c) => c.title.includes('ssh-early-err'))).toBe(true)
    expect(sshHeadReport.clusters.some((c) => c.title.includes('ssh-late-err'))).toBe(false)

    const sshTailReport = await source.analyzeFile({
      file: 'error-sample-20261126.log',
      maxEntries: 100,
      sampleFrom: 'tail'
    })
    expect(sshTailReport.truncated).toBe(true)
    expect(sshTailReport.sampleFrom).toBe('tail')
    expect(sshTailReport.errorCount).toBe(100)
    expect(sshTailReport.clusters.some((c) => c.title.includes('ssh-late-err'))).toBe(true)
    expect(sshTailReport.clusters.find((c) => c.title.includes('ssh-late-err'))?.count).toBe(40)

    // 9. Path traversal blocked before touching SSH
    await expect(source.readChunk({ file: '../etc/passwd' })).rejects.toThrow(/越界|非法|超出/)

    // 10. Live tail -F receives appended entries and terminates remote child cleanly
    const tailed: LogEntry[] = []
    const tailHandle = await source.startTail('2026-11-26.log', 10, {
      onEntries: (entries) => tailed.push(...entries),
      onError: () => {},
      onClose: () => {}
    })

    await new Promise<void>((resolve, reject) => {
      const start = Date.now()
      const timer = setInterval(() => {
        if (tailed.length > 0) {
          clearInterval(timer)
          resolve()
        } else if (Date.now() - start > 3000) {
          clearInterval(timer)
          reject(new Error('Timed out waiting for initial tail entries'))
        }
      }, 100)
    })

    fs.appendFileSync(
      path.join(logDir, '2026-11-26.log'),
      '2026-11-26T12:00:01.000+08:00 [ERRO] {cccccccccccccccccccccccccccccccc} ssh live tail works\n'
    )

    await new Promise<void>((resolve, reject) => {
      const start = Date.now()
      const timer = setInterval(() => {
        if (tailed.some((e) => e.message.includes('ssh live tail works'))) {
          clearInterval(timer)
          resolve()
        } else if (Date.now() - start > 4000) {
          clearInterval(timer)
          reject(new Error('Timed out waiting for appended tail entry over SSH'))
        }
      }, 100)
    })

    tailHandle.stop()
    await new Promise((r) => setTimeout(r, 300))
    expect(srv.activeChildPids.size).toBe(0)
  })

  it('supports keyboard-interactive PAM auth and blocks wrong password / rotated host key', async () => {
    const logDir = prepareSampleLogDir()
    const knownHostsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-kh-pam-'))
    cleanups.push(() => fs.rmSync(knownHostsDir, { recursive: true, force: true }))
    const knownHosts = new KnownHostsStore(path.join(knownHostsDir, 'known_hosts.json'))

    const srv = await startEmbeddedSSHServer({
      username: 'ops',
      password: 'pam-password',
      authMode: 'keyboard-interactive'
    })
    cleanups.push(() => srv.close())

    // Wrong password rejected with clear message
    const badConn = new SSHConnection(
      { host: '127.0.0.1', port: srv.port, username: 'ops', password: 'wrong' },
      knownHosts
    )
    await expect(badConn.connect()).rejects.toThrow(/认证失败/)
    badConn.close()

    // Correct keyboard-interactive succeeds
    const goodConn = new SSHConnection(
      { host: '127.0.0.1', port: srv.port, username: 'ops', password: 'pam-password' },
      knownHosts
    )
    const source = new SSHLogSource(goodConn, logDir)
    const res = await source.testConnection()
    expect(res.fileCount).toBe(3)
    source.close()

    // Simulate rotated host key on same host:port -> triggers HostKeyMismatchError
    const srv2 = await startEmbeddedSSHServer({
      username: 'ops',
      password: 'pam-password',
      authMode: 'keyboard-interactive',
      hostKeyPem: generateHostKeyPem()
    })
    cleanups.push(() => srv2.close())

    // Record key on srv2 port first, then mismatch by mutating known_hosts
    const khPath = path.join(knownHostsDir, 'known_hosts.json')
    const raw = JSON.parse(fs.readFileSync(khPath, 'utf8'))
    raw.hosts[`[127.0.0.1]:${srv2.port}`] = {
      fingerprint: 'SHA256:FakeOldFingerprint',
      firstSeenAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
    fs.writeFileSync(khPath, JSON.stringify(raw))

    const mismatchConn = new SSHConnection(
      { host: '127.0.0.1', port: srv2.port, username: 'ops', password: 'pam-password' },
      knownHosts
    )
    await expect(mismatchConn.connect()).rejects.toBeInstanceOf(HostKeyMismatchError)
    mismatchConn.close()
  })

  it('connects with privateKey auth through a ProxyJump bastion host and lists remote logs', async () => {
    const logDir = prepareSampleLogDir()
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-jump-'))
    cleanups.push(() => fs.rmSync(tempDir, { recursive: true, force: true }))
    const knownHosts = new KnownHostsStore(path.join(tempDir, 'known_hosts.json'))

    // Generate a real client RSA keypair for publickey authentication
    const clientKeyPem = generateHostKeyPem()
    const keyPath = path.join(tempDir, 'id_test_rsa')
    fs.writeFileSync(keyPath, clientKeyPem, { mode: 0o600 })
    const parsedKey = sshUtils.parseKey(clientKeyPem)
    if (parsedKey instanceof Error) throw parsedKey
    const allowedPubKey = parsedKey.getPublicSSH()

    // Bastion server (publickey + tcpip forwarding)
    const bastion = await startEmbeddedSSHServer({
      username: 'bastion',
      authMode: 'publickey',
      allowedPublicKey: allowedPubKey,
      enableForwarding: true
    })
    cleanups.push(() => bastion.close())

    // Target server (publickey)
    const target = await startEmbeddedSSHServer({
      username: 'appuser',
      authMode: 'publickey',
      allowedPublicKey: allowedPubKey
    })
    cleanups.push(() => target.close())

    const conn = new SSHConnection(
      {
        host: '127.0.0.1',
        port: target.port,
        username: 'appuser',
        authType: 'privateKey',
        privateKeyPath: keyPath,
        jumpHost: {
          host: '127.0.0.1',
          port: bastion.port,
          username: 'bastion',
          authType: 'privateKey',
          privateKeyPath: keyPath
        }
      },
      knownHosts
    )
    const source = new SSHLogSource(conn, logDir)
    cleanups.push(() => source.close())

    const res = await source.testConnection()
    expect(res.fileCount).toBe(3)
    expect(res.fingerprint?.startsWith('SHA256:')).toBe(true)

    const groups = await source.listFiles()
    expect(groups.map((g) => g.date)).toEqual(['2026-11-26', '2026-11-25'])
    source.close()
  })

  it('computes exact SSH backward pagination line numbers with knownEndLine and throttles sustained live tail without starvation', async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-perf-'))
    cleanups.push(() => fs.rmSync(logDir, { recursive: true, force: true }))
    const knownHostsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-kh-perf-'))
    cleanups.push(() => fs.rmSync(knownHostsDir, { recursive: true, force: true }))

    const lines = Array.from(
      { length: 900 },
      (_, idx) =>
        `2026-11-27T09:00:00.000+08:00 [INFO] {aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa} ssh-row-${idx + 1} ${'z'.repeat(70)}`
    )
    const filePath = path.join(logDir, '2026-11-27.log')
    fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8')

    const srv = await startEmbeddedSSHServer({
      username: 'ops',
      password: 'pw',
      authMode: 'password'
    })
    cleanups.push(() => srv.close())

    const conn = new SSHConnection(
      { host: '127.0.0.1', port: srv.port, username: 'ops', password: 'pw' },
      new KnownHostsStore(path.join(knownHostsDir, 'known_hosts.json'))
    )
    const source = new SSHLogSource(conn, logDir)
    cleanups.push(() => source.close())

    // 1. Verify knownEndLine fast pagination matches full-scan line numbers
    const tail = await source.readChunk({
      file: '2026-11-27.log',
      fromEnd: true,
      limitBytes: 32 * 1024
    })
    const prevOffset = Math.max(0, tail.startOffset - 32 * 1024)
    const prevLen = tail.startOffset - prevOffset
    const fastPrev = await source.readChunk({
      file: '2026-11-27.log',
      offset: prevOffset,
      limitBytes: prevLen,
      fromEnd: false,
      knownEndLine: tail.startLine
    })
    const fullPrev = await source.readChunk({
      file: '2026-11-27.log',
      offset: prevOffset,
      limitBytes: prevLen,
      fromEnd: false
    })
    expect(fastPrev.startLine).toBe(fullPrev.startLine)
    expect(fastPrev.entries[fastPrev.entries.length - 1].endLine).toBe(tail.startLine - 1)

    // 2. Verify high-frequency writes (< 80ms interval) still flush smoothly without debounce starvation
    let batchCount = 0
    const received: LogEntry[] = []
    const handle = await source.startTail('2026-11-27.log', 10, {
      onEntries: (entries) => {
        batchCount++
        received.push(...entries)
      },
      onError: () => {},
      onClose: () => {}
    })

    // Wait for initial batch
    await new Promise((r) => setTimeout(r, 200))
    const initialBatches = batchCount

    // Append every 25ms for 350ms (would starve an 80ms debounce forever)
    for (let i = 0; i < 14; i++) {
      fs.appendFileSync(
        filePath,
        `2026-11-27T09:05:00.000+08:00 [ERRO] {bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb} burst-${i}\n`
      )
      await new Promise((r) => setTimeout(r, 25))
    }

    // Even while burst was ongoing (before idle gap), throttled flushes must have delivered live batches
    expect(batchCount).toBeGreaterThan(initialBatches)
    await new Promise((r) => setTimeout(r, 180))
    expect(received.some((e) => e.message.includes('burst-13'))).toBe(true)

    handle.stop()
  })

  it('auto-disconnects idle SSH sessions (including active Tail by default), blocks silent reads, and restores on explicit reconnect()', async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-idle-ssh-'))
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-idle-store-'))
    cleanups.push(() => fs.rmSync(logDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rmSync(storeDir, { recursive: true, force: true }))

    fs.writeFileSync(
      path.join(logDir, '2026-11-27.log'),
      '2026-11-27T10:00:00.000+08:00 [INFO] {cccccccccccccccccccccccccccccccc} idle-test-line\n',
      'utf8'
    )

    const srv = await startEmbeddedSSHServer({
      username: 'ops',
      password: 'pw',
      authMode: 'password'
    })
    cleanups.push(() => srv.close())

    const knownHosts = new KnownHostsStore(path.join(storeDir, 'known_hosts.json'))
    const profiles = new ProfileStore(path.join(storeDir, 'profiles.json'), {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8')
    })
    // 1 policy minute = 25ms in test (15m => 375ms) for stable CI timing
    const manager = new SessionManager(knownHosts, profiles, { idleUnitMs: 25 })
    cleanups.push(() => manager.dispose())

    const statusHistory: ConnectionStatus[] = []
    manager.onStatusChange((st) => statusHistory.push(st))
    manager.setIdlePolicy({ timeoutMinutes: 15, disconnectDuringTail: true })

    await manager.connect({
      mode: 'ssh',
      host: '127.0.0.1',
      port: srv.port,
      username: 'ops',
      password: 'pw',
      logDirs: [logDir]
    })

    // Start live tail and verify default disconnectDuringTail=true stops Tail & disconnects SSH
    const tailEvents: TailEvent[] = []
    await manager.startTail({ file: '2026-11-27.log', initialLines: 10 }, (evt) =>
      tailEvents.push(evt)
    )

    await new Promise((r) => setTimeout(r, 600))

    expect(manager.getStatus().connected).toBe(true)
    expect(manager.getStatus().idleDisconnected).toBe(true)
    expect(statusHistory.some((s) => s.idleDisconnected === true)).toBe(true)
    expect(tailEvents.some((e) => e.type === 'status' && e.status === 'stopped')).toBe(true)

    // Regular reads must be rejected rather than silently reconnecting
    await expect(
      manager.readChunk({ file: '2026-11-27.log', fromEnd: true })
    ).rejects.toThrow(/重连|重新连接|Reconnect/)

    // Explicit reconnect() restores connectivity and allows reading again
    const reconnected = await manager.reconnect()
    expect(reconnected.connected).toBe(true)
    expect(reconnected.idleDisconnected).toBe(false)

    const chunk = await manager.readChunk({ file: '2026-11-27.log', fromEnd: true })
    expect(chunk.entries.some((e) => e.message.includes('idle-test-line'))).toBe(true)

    // When disconnectDuringTail is false, active Tail suspends idle timeout until stopped
    manager.setIdlePolicy({ timeoutMinutes: 15, disconnectDuringTail: false })
    await manager.startTail({ file: '2026-11-27.log', initialLines: 10 }, () => {})
    await new Promise((r) => setTimeout(r, 550))
    expect(manager.getStatus().idleDisconnected).toBe(false)

    manager.stopTail()
    await new Promise((r) => setTimeout(r, 600))
    expect(manager.getStatus().idleDisconnected).toBe(true)

    // Local directory sessions must never auto-disconnect on SSH idle timeout
    await manager.connect({
      mode: 'local',
      host: '',
      port: 22,
      username: '',
      logDirs: [logDir]
    })
    await new Promise((r) => setTimeout(r, 550))
    expect(manager.getStatus().connected).toBe(true)
    expect(manager.getStatus().idleDisconnected).toBe(false)
  })

  it('handles SSH combined keyword+level search without early INFO starvation, Serilog [HH:mm:ss ERR], and gzip tail trimming', async () => {
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-search-'))
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-search-store-'))
    cleanups.push(() => fs.rmSync(logDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rmSync(storeDir, { recursive: true, force: true }))

    // 1. Plain log: 350 INFO hits for `timeout` followed by 3 ERRO hits for `timeout` + Serilog format
    const plainLines: string[] = []
    for (let i = 1; i <= 350; i++) {
      plainLines.push(`2026-11-27 10:00:00.000 [INFO] normal timeout config check #${i}`)
    }
    plainLines.push('2026-11-27 10:05:00.000 [ERRO] upstream timeout failure alpha')
    plainLines.push('[10:05:01 ERR] serilog timeout failure beta')
    plainLines.push('2026-11-27 10:05:02.000 [ERRO] upstream timeout failure gamma')
    fs.writeFileSync(path.join(logDir, '2026-11-27.log'), plainLines.join('\n') + '\n', 'utf8')

    // 2. JSONL log: 350 INFO hits for `timeout` followed by 2 ERROR hits
    const jsonLines: string[] = []
    for (let i = 1; i <= 350; i++) {
      jsonLines.push(
        JSON.stringify({ time: '2026-11-27T10:00:00Z', level: 'INFO', msg: `timeout probe ${i}` })
      )
    }
    jsonLines.push(
      JSON.stringify({ time: '2026-11-27T10:06:00Z', level: 'ERROR', msg: 'timeout fatal 1' })
    )
    jsonLines.push(
      JSON.stringify({ time: '2026-11-27T10:06:01Z', level: 'ERROR', msg: 'timeout fatal 2' })
    )
    fs.writeFileSync(path.join(logDir, 'json-2026-11-27.log'), jsonLines.join('\n') + '\n', 'utf8')

    // 3. Compressed .gz log larger than 16 KB so remote `tail -c` slices mid-line
    const zlib = await import('zlib')
    const gzLines = Array.from(
      { length: 400 },
      (_, idx) => `2026-11-27 11:00:00.000 [INFO] 压缩归档日志行-${idx + 1} payload=${'文'.repeat(20)}`
    )
    fs.writeFileSync(
      path.join(logDir, 'archive-2026-11-27.log.gz'),
      zlib.gzipSync(Buffer.from(gzLines.join('\n') + '\n', 'utf8'))
    )

    const srv = await startEmbeddedSSHServer({
      username: 'ops',
      password: 'pw',
      authMode: 'password'
    })
    cleanups.push(() => srv.close())

    const knownHosts = new KnownHostsStore(path.join(storeDir, 'known_hosts.json'))
    const conn = new SSHConnection(
      { host: '127.0.0.1', port: srv.port, username: 'ops', password: 'pw' },
      knownHosts
    )
    const source = new SSHLogSource(conn, logDir)
    cleanups.push(() => source.close())

    // Combined keyword + ERRO search must find all 3 late ERRO lines despite 350 earlier INFO hits
    const plainRes = await source.search({
      file: '2026-11-27.log',
      query: 'timeout',
      levels: ['ERRO'],
      maxMatches: 200
    })
    expect(plainRes.entries).toHaveLength(3)
    expect(plainRes.entries.map((e) => e.startLine)).toEqual([351, 352, 353])

    // Level-only search must match Serilog `[10:05:01 ERR]`
    const serilogRes = await source.search({
      file: '2026-11-27.log',
      query: '',
      levels: ['ERRO']
    })
    expect(serilogRes.entries.some((e) => e.message.includes('serilog timeout failure beta'))).toBe(
      true
    )

    // Combined keyword + ERRO on JSONL must use remote level pipe and return exact line numbers
    const jsonRes = await source.search({
      file: 'json-2026-11-27.log',
      query: 'timeout',
      levels: ['ERRO'],
      maxMatches: 200
    })
    expect(jsonRes.entries).toHaveLength(2)
    expect(jsonRes.entries.map((e) => e.startLine)).toEqual([351, 352])

    // Remote .gz readChunk with small limitBytes must trim leading cut fragment cleanly
    const gzChunk = await source.readChunk({
      file: 'archive-2026-11-27.log.gz',
      fromEnd: true,
      limitBytes: 4096
    })
    expect(gzChunk.entries.length).toBeGreaterThan(10)
    expect(gzChunk.entries[0].level).toBe('INFO')
    expect(gzChunk.entries[0].rawHeader.startsWith('2026-11-27')).toBe(true)

    // Remote sampleFrom='tail' on a > 8 MB file must preserve exact file line numbers relative to line 1
    const padLine = `2026-11-27 09:00:00.000 [INFO] ${'x'.repeat(900)}\n`
    const prefixCount = 9200 // ~8.6 MB > 8 MB tail window
    const tailBlock = [
      '2026-11-27 23:59:50.000 [WARN] single-line-mqtt-timeout cmd=setWifi',
      '2026-11-27 23:59:51.000 [INFO] trailing-info-must-be-trimmed payload={"k":"v"}',
      '2026-11-27 23:59:55.000 [ERRO] stack-preserved-error',
      'Stack:',
      '1. stack-preserved-error',
      '   /workspace/myapp/internal/handler/demo.go:42',
      '2026-11-27 23:59:56.000 [INFO] info-after-stack-must-be-trimmed',
      '2026-11-27 23:59:58.000 [ERROR] php-stack-error',
      '#0 /var/www/app/OrderService.php(88): charge()',
      '2026-11-27 23:59:59.000 [ERRO] late-ssh-tail-sentinel'
    ].join('\n') + '\n'
    const bigPath = path.join(logDir, 'big-2026-11-27.log')
    fs.writeFileSync(bigPath, padLine.repeat(prefixCount) + tailBlock, 'utf8')

    const tailSampleRes = await source.search({
      file: 'big-2026-11-27.log',
      query: '',
      levels: ['ERRO', 'WARN'],
      sampleFrom: 'tail',
      maxMatches: 100
    })
    expect(tailSampleRes.truncated).toBe(true)
    expect(tailSampleRes.entries).toHaveLength(4)
    expect(tailSampleRes.entries[0].level).toBe('WARN')
    expect(tailSampleRes.entries[0].stackLines ?? []).toHaveLength(0)
    expect(tailSampleRes.entries[1].message).toContain('stack-preserved-error')
    expect(tailSampleRes.entries[1].stackLines?.some((l) => l.includes('demo.go:42'))).toBe(true)
    expect(tailSampleRes.entries[2].message).toContain('php-stack-error')
    expect(tailSampleRes.entries[2].stackLines?.some((l) => l.includes('OrderService.php(88)'))).toBe(true)
    expect(tailSampleRes.entries[3].startLine).toBe(prefixCount + 10)
    expect(tailSampleRes.entries[3].message).toContain('late-ssh-tail-sentinel')

    // Head-mode analyzeFile on the same 8.6 MB file must also find all 4 entries accurately with stacks intact
    const headAnalyzeRes = await source.analyzeFile({
      file: 'big-2026-11-27.log',
      sampleFrom: 'head',
      maxEntries: 100
    })
    expect(headAnalyzeRes.truncated).toBe(false)
    expect(headAnalyzeRes.errorCount).toBe(3)
    expect(headAnalyzeRes.warnCount).toBe(1)
    expect(headAnalyzeRes.clusters.some((c) => c.codeLocation === 'internal/handler/demo.go:42')).toBe(true)
    expect(headAnalyzeRes.clusters.some((c) => c.codeLocation === 'app/OrderService.php:88')).toBe(true)

    // 4. Rotated .gz without `.log.` (included), .tar.gz (excluded), plus remote Nginx Access Log & logfmt level/analyze
    fs.writeFileSync(
      path.join(logDir, 'syslog-20261127.gz'),
      zlib.gzipSync(Buffer.from('Nov 27 12:00:00 srv kernel: remote archived syslog\n', 'utf8'))
    )
    fs.writeFileSync(path.join(logDir, 'dump-20261127.tar.gz'), Buffer.from('tarball', 'utf8'))
    fs.writeFileSync(
      path.join(logDir, 'nginx-access-2026-11-27.log'),
      [
        '198.51.100.1 - - [27/Nov/2026:12:00:00 +0800] "GET /ping HTTP/1.1" 200 2 "-" "probe"',
        '198.51.100.2 - - [27/Nov/2026:12:01:00 +0800] "GET /missing HTTP/1.1" 404 90 "-" "curl/8.4"',
        '198.51.100.3 - - [27/Nov/2026:12:02:00 +0800] "POST /api/checkout HTTP/1.1" 502 157 "-" "curl/8.4"'
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(logDir, 'logfmt-2026-11-27.log'),
      [
        'time=2026-11-27T12:00:00Z level=info service=billing msg="ready"',
        'time=2026-11-27T12:01:00Z level=warn service=billing msg="retrying" attempt=2',
        'time=2026-11-27T12:02:00Z level=error service=billing msg="charge failed" err="card declined"'
      ].join('\n') + '\n',
      'utf8'
    )

    const listedNames = (await source.listFiles()).flatMap((g) => g.files.map((f) => f.name))
    expect(listedNames).toContain('syslog-20261127.gz')
    expect(listedNames).not.toContain('dump-20261127.tar.gz')

    const sshAccessReport = await source.analyzeFile({ file: 'nginx-access-2026-11-27.log' })
    expect(sshAccessReport.errorCount).toBe(1)
    expect(sshAccessReport.warnCount).toBe(1)
    expect(sshAccessReport.clusters[0].httpEndpoint).toBe('POST /api/checkout')

    const sshLogfmtReport = await source.analyzeFile({ file: 'logfmt-2026-11-27.log' })
    expect(sshLogfmtReport.errorCount).toBe(1)
    expect(sshLogfmtReport.warnCount).toBe(1)
    expect(sshLogfmtReport.clusters[0].affectedCtx).toContain('billing')

    // 5. Remote symlink escape and unreadable file permissions must fail explicitly instead of leaking or returning empty
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-outside-'))
    cleanups.push(() => fs.rmSync(outsideDir, { recursive: true, force: true }))
    const outsideSecret = path.join(outsideDir, 'etc-shadow.log')
    fs.writeFileSync(outsideSecret, '2026-11-27 12:00:00 [ERRO] secret-outside\n', 'utf8')
    fs.symlinkSync(outsideSecret, path.join(logDir, 'symlink-20261127.log'))

    const namesAfterSymlink = (await source.listFiles()).flatMap((g) => g.files.map((f) => f.name))
    expect(namesAfterSymlink).not.toContain('symlink-20261127.log')
    await expect(source.readChunk({ file: 'symlink-20261127.log' })).rejects.toThrow(/软链|symlink/i)
    await expect(source.search({ file: 'symlink-20261127.log', query: 'secret' })).rejects.toThrow(
      /软链|symlink/i
    )

    if (process.getuid?.() !== 0) {
      const noReadPath = path.join(logDir, 'unreadable-20261127.log')
      fs.writeFileSync(noReadPath, '2026-11-27 12:00:00 [ERRO] locked\n', 'utf8')
      fs.chmodSync(noReadPath, 0o000)
      cleanups.push(() => {
        try {
          fs.chmodSync(noReadPath, 0o644)
        } catch {
          // ignore
        }
      })
      await expect(source.readChunk({ file: 'unreadable-20261127.log' })).rejects.toThrow(
        /权限|Permission/i
      )
    }

    // 6. SSH globalSearch enforces hard 7-day cap, runs serially across plain + .gz files,
    // skips unreadable files without aborting, and leaves zero leaked child processes.
    // Uses an isolated historical archive directory (2020-11) so date-window anchoring is invariant across system dates.
    const gsDir = path.join(logDir, 'gs-archive')
    fs.mkdirSync(gsDir, { recursive: true })
    fs.writeFileSync(
      path.join(gsDir, 'old-2020-11-10.log'),
      '2020-11-10 10:00:00 [ERRO] remote_gs_needle ancient_excluded\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(gsDir, 'app-2020-11-27.log'),
      '2020-11-27 12:05:00 [ERRO] remote_gs_needle active_hit\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(gsDir, 'app-2020-11-25.log.gz'),
      zlib.gzipSync(Buffer.from('2020-11-25 08:30:00 [ERRO] remote_gs_needle gzip_hit\n', 'utf8'))
    )
    if (process.getuid?.() !== 0) {
      const gsNoRead = path.join(gsDir, 'unreadable-2020-11-26.log')
      fs.writeFileSync(gsNoRead, '2020-11-26 09:00:00 [ERRO] remote_gs_needle locked\n', {
        mode: 0o000
      })
      cleanups.push(() => {
        try {
          fs.chmodSync(gsNoRead, 0o644)
        } catch {
          // ignore
        }
      })
    }

    const gsSource = new SSHLogSource(conn, gsDir)
    cleanups.push(() => gsSource.close())
    const sshGroups = await gsSource.listFiles()
    const sshProgress: number[] = []
    const sshGs = await gsSource.globalSearch(
      { searchId: 'ssh-gs-1', query: 'remote_gs_needle', days: 30, includeGzip: true },
      sshGroups,
      { ...gsOpts, onProgress: (p) => sshProgress.push(p.scannedFiles) }
    )
    expect(sshGs.days).toBe(7)
    expect(sshGs.totalHits).toBe(2)
    expect(sshGs.entries.map((e) => e.sourceFile)).toEqual([
      'app-2020-11-25.log.gz',
      'app-2020-11-27.log'
    ])
    expect(sshGs.entries.some((e) => e.message.includes('ancient_excluded'))).toBe(false)
    expect(sshProgress.length).toBeGreaterThan(0)
    if (process.getuid?.() !== 0) {
      expect(sshGs.skippedFiles).toBe(1)
    }

    // 6b. Batch prefilter over real SSH: 6 plain files (2 CJK hits, 4 misses) + 2 symlink escapes (file + dir),
    // verifies single-batch prefilter skips misses, blocks symlinks inside prefilterRemoteBatch, and uses LC_ALL=C without -i for pure CJK
    const batchDir = path.join(logDir, 'gs-batch')
    fs.mkdirSync(batchDir, { recursive: true })
    const batchOutsideDir = path.join(logDir, 'outside-secret-dir')
    fs.mkdirSync(batchOutsideDir, { recursive: true })
    const outsideLog = path.join(batchOutsideDir, 'outside-secret-2020-11-27.log')
    fs.writeFileSync(outsideLog, '2020-11-27 12:00:00 [ERRO] 设备不存在 secret_leak\n', 'utf8')
    fs.symlinkSync(outsideLog, path.join(batchDir, 'link-2020-11-27.log'))
    fs.symlinkSync(batchOutsideDir, path.join(batchDir, 'escape-sub'))
    for (let k = 1; k <= 4; k++) {
      fs.writeFileSync(
        path.join(batchDir, `miss-${k}-2020-11-2${k}.log`),
        `2020-11-2${k} 10:00:00 [INFO] normal heartbeat ${k}\n`,
        'utf8'
      )
    }
    fs.writeFileSync(
      path.join(batchDir, 'hit-a-2020-11-27.log'),
      '2020-11-27 15:20:33 [ERRO] POST /open/device/control 1401 设备不存在\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(batchDir, 'hit-b-2020-11-26.log'),
      '2020-11-26 14:10:00 [ERRO] POST /open/device/control 1401 设备不存在\n',
      'utf8'
    )
    let batchExecCount = 0
    const origExec = conn.exec.bind(conn)
    const countingConn = Object.create(conn) as SSHConnection
    countingConn.exec = (async (...args: Parameters<SSHConnection['exec']>) => {
      batchExecCount++
      return origExec(...args)
    }) as SSHConnection['exec']
    const batchSource = new SSHLogSource(countingConn, batchDir)
    cleanups.push(() => batchSource.close())
    const listedBatchGroups = await batchSource.listFiles()
    // Inject symlinked file & symlinked-subdir file (created after listFiles or forged) so prefilterRemoteBatch guards are directly exercised
    const batchGroups = listedBatchGroups.map((g, idx) =>
      idx === 0
        ? {
            ...g,
            files: [
              ...g.files,
              {
                relativePath: 'link-2020-11-27.log',
                directory: '',
                name: 'link-2020-11-27.log',
                date: g.date,
                category: 'service' as const,
                size: 128,
                isGzip: false
              },
              {
                relativePath: 'escape-sub/outside-secret-2020-11-27.log',
                directory: 'escape-sub',
                name: 'outside-secret-2020-11-27.log',
                date: g.date,
                category: 'service' as const,
                size: 128,
                isGzip: false
              }
            ]
          }
        : g
    )
    batchExecCount = 0
    const batchRes = await batchSource.globalSearch(
      { searchId: 'ssh-gs-batch-cjk', query: '设备不存在', days: 7, includeGzip: false },
      batchGroups,
      gsOpts
    )
    expect(batchRes.totalHits).toBe(2)
    expect(batchRes.entries.some((e) => e.message.includes('secret_leak'))).toBe(false)
    expect(batchRes.entries.map((e) => e.sourceFile)).toEqual([
      'hit-b-2020-11-26.log',
      'hit-a-2020-11-27.log'
    ])
    // 1 caps probe + 1 batch prefilter (8 files) + 2 hit extractions = 4 execs
    expect(batchExecCount).toBeLessThanOrEqual(4)
    expect(batchRes.scannedFiles).toBe(6)
    expect(batchRes.skippedFiles).toBe(2)

    // 7. SSH globalSearch wraps full pipelines in a single outer `timeout ... sh -c` so exit 124/143
    // is never masked by downstream `tail -n` or `grep` pipes, and fails fast on grep/rg exit 2 errors
    const observedCmds: string[] = []
    const stubConn = {
      cancelSlot: () => {},
      exec: async (cmd: string) => {
        observedCmds.push(cmd)
        if (cmd.includes('command -v rg')) {
          return { stdout: '1 0 0 1\n', stderr: '', exitCode: 0 }
        }
        if (cmd.includes('huge-2020-11-27.log')) {
          return { stdout: '', stderr: '', exitCode: 124 }
        }
        return {
          stdout: '1:2020-11-27 12:10:00 [ERRO] timeout_follow_hit\n',
          stderr: '',
          exitCode: 0
        }
      }
    } as unknown as SSHConnection
    const stubGroups = [
      {
        date: '2020-11-27',
        files: [
          {
            relativePath: 'huge-2020-11-27.log',
            directory: '',
            name: 'huge-2020-11-27.log',
            date: '2020-11-27',
            category: 'service' as const,
            size: 300 * 1024 * 1024,
            isGzip: false
          },
          {
            relativePath: 'ok-2020-11-27.log.gz',
            directory: '',
            name: 'ok-2020-11-27.log.gz',
            date: '2020-11-27',
            category: 'service' as const,
            size: 1024,
            isGzip: true
          }
        ]
      }
    ]
    const timeoutSource = new SSHLogSource(stubConn, '/var/log')
    const timeoutRes = await timeoutSource.globalSearch(
      { searchId: 'ssh-timeout-wrap', query: 'timeout_follow_hit', days: 7, includeGzip: true },
      stubGroups,
      gsOpts
    )
    expect(timeoutRes.skippedFiles).toBe(1)
    expect(timeoutRes.scannedFiles).toBe(1)
    expect(timeoutRes.totalHits).toBe(1)
    expect(timeoutRes.entries[0]?.sourceFile).toBe('ok-2020-11-27.log.gz')
    const hugeCmd = observedCmds.find((c) => c.includes('huge-2020-11-27.log')) ?? ''
    const gzCmd = observedCmds.find((c) => c.includes('ok-2020-11-27.log.gz')) ?? ''
    expect(hugeCmd).toContain('timeout 8 sh -c ')
    expect(hugeCmd).toContain('_ "$F"')
    expect(gzCmd).toContain('timeout 8 sh -c ')
    expect(gzCmd).toContain('_ "$F"')

    // 8. Remote rg/grep exit 2 without __VIEWLOG_NO_FILE__ sentinel aborts immediately instead of skipping all files
    let badRegexExecCount = 0
    const badRegexConn = {
      cancelSlot: () => {},
      exec: async (cmd: string) => {
        if (cmd.includes('command -v rg')) {
          return { stdout: '1 0 0 1\n', stderr: '', exitCode: 0 }
        }
        badRegexExecCount++
        return {
          stdout: '',
          stderr: 'rg: regex parse error: look-around is not supported',
          exitCode: 2
        }
      }
    } as unknown as SSHConnection
    const badRegexSource = new SSHLogSource(badRegexConn, '/var/log')
    await expect(
      badRegexSource.globalSearch(
        { searchId: 'ssh-bad-regex', query: '(?=unsupported)', isRegex: true, days: 7 },
        stubGroups,
        gsOpts
      )
    ).rejects.toThrow(/regex parse error/)
    expect(badRegexExecCount).toBe(1)

    // 9. Pure CJK fixed-string uses LC_ALL=C without -i under grep; batch prefilter timeout skips batch without retry
    const cjkCmds: string[] = []
    const grepStubConn = {
      cancelSlot: () => {},
      exec: async (cmd: string) => {
        cjkCmds.push(cmd)
        if (cmd.includes('command -v rg')) {
          return { stdout: '0 1 0 1\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '', stderr: '', exitCode: 124 }
      }
    } as unknown as SSHConnection
    const plainBatchGroups = [
      {
        date: '2020-11-27',
        files: [
          {
            relativePath: 'a-2020-11-27.log',
            directory: '',
            name: 'a-2020-11-27.log',
            date: '2020-11-27',
            category: 'service' as const,
            size: 1024,
            isGzip: false
          },
          {
            relativePath: 'b-2020-11-27.log',
            directory: '',
            name: 'b-2020-11-27.log',
            date: '2020-11-27',
            category: 'service' as const,
            size: 1024,
            isGzip: false
          }
        ]
      }
    ]
    const grepBatchSource = new SSHLogSource(grepStubConn, '/var/log')
    const grepTimeoutRes = await grepBatchSource.globalSearch(
      { searchId: 'ssh-cjk-prefilter-timeout', query: '设备不存在', days: 7 },
      plainBatchGroups,
      gsOpts
    )
    expect(grepTimeoutRes.skippedFiles).toBe(2)
    expect(grepTimeoutRes.scannedFiles).toBe(0)
    expect(cjkCmds.length).toBe(2) // 1 caps + 1 timed-out prefilter batch (no retry)
    expect(cjkCmds[1]).toContain('LC_ALL=C timeout 8 ')
    expect(cjkCmds[1]).toContain('grep -a -l -F -e ')
    expect(cjkCmds[1]).not.toContain(' -i ')

    // Non-ASCII case-foldable query (Cyrillic / accented Latin) keeps -i and avoids LC_ALL=C byte folding
    cjkCmds.length = 0
    await grepBatchSource.globalSearch(
      { searchId: 'ssh-cyrillic-case-fold', query: 'привет', caseSensitive: false, days: 7 },
      plainBatchGroups,
      gsOpts
    )
    expect(cjkCmds[0]).toContain('grep -a -l -F -i -e ')
    expect(cjkCmds[0]).not.toContain('LC_ALL=C ')

    // 10. Without remote `timeout`, large files are tail-sampled sooner and the first timeout ends the search
    const noTimeoutCmds: string[] = []
    const noTimeoutConn = {
      cancelSlot: () => {},
      exec: async (cmd: string) => {
        noTimeoutCmds.push(cmd)
        if (cmd.includes('command -v rg')) {
          return { stdout: '0 1 0 0\n', stderr: '', exitCode: 0 }
        }
        throw new RemoteExecTimeoutError(9)
      }
    } as unknown as SSHConnection
    const bigFile = {
      ...plainBatchGroups[0].files[0],
      relativePath: 'big-2020-11-27.log',
      name: 'big-2020-11-27.log',
      size: 100 * 1024 * 1024
    }
    const noTimeoutRes = await new SSHLogSource(noTimeoutConn, '/var/log').globalSearch(
      { searchId: 'ssh-no-timeout', query: 'boom', days: 7 },
      [{ ...plainBatchGroups[0], files: [bigFile, ...plainBatchGroups[0].files] }],
      gsOpts
    )
    expect(noTimeoutCmds).toHaveLength(2)
    expect(noTimeoutCmds[1]).toContain('tail -c ')
    expect(noTimeoutCmds[1]).not.toContain('timeout ')
    expect(noTimeoutRes.truncatedReason).toBe('budget')
  })

  it('binary-searches remote logs by timestamp in one RTT, handles boundaries, and blocks symlink / .gz', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-timejump-'))
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-timejump-out-'))
    const knownHostsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-timejump-kh-'))
    cleanups.push(
      () => fs.rmSync(dir, { recursive: true, force: true }),
      () => fs.rmSync(outsideDir, { recursive: true, force: true }),
      () => fs.rmSync(knownHostsDir, { recursive: true, force: true })
    )

    const pad = 'y'.repeat(240)
    const lines: string[] = []
    for (let i = 0; i < 2400; i++) {
      const sec = 8 * 3600 + i * 18
      const hh = String(Math.floor(sec / 3600)).padStart(2, '0')
      const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0')
      const ss = String(sec % 60).padStart(2, '0')
      lines.push(`2026-12-01 ${hh}:${mm}:${ss} [INFO] rseq=${i} payload=${pad}`)
    }
    fs.writeFileSync(path.join(dir, 'remote-2026-12-01.log'), lines.join('\n') + '\n')
    const midnightLines: string[] = []
    for (let i = 0; i < 600; i++) {
      const sec = (23 * 3600 + i * 18) % 86400
      const day = sec >= 23 * 3600 ? '2026-11-30' : '2026-12-01'
      const hh = String(Math.floor(sec / 3600)).padStart(2, '0')
      const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0')
      const ss = String(sec % 60).padStart(2, '0')
      midnightLines.push(`${day} ${hh}:${mm}:${ss} [INFO] rmseq=${i} ${pad}`)
    }
    fs.writeFileSync(path.join(dir, 'remote-midnight.log'), midnightLines.join('\n') + '\n')
    // 3-day rolling log (`2026-11-29 10:00` .. `2026-12-01 08:00`) to verify prev-day resolution matches localSource
    const threeDayLines: string[] = []
    const startEpoch = Date.UTC(2026, 10, 29, 10, 0, 0)
    const endEpoch = Date.UTC(2026, 11, 1, 8, 0, 0)
    for (let t = startEpoch; t <= endEpoch; t += 180_000) {
      const d = new Date(t)
      const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}:00`
      threeDayLines.push(`${iso} [INFO] multi=${iso} ${pad}`)
    }
    fs.writeFileSync(path.join(dir, 'remote-3day.log'), threeDayLines.join('\n') + '\n')
    fs.writeFileSync(path.join(dir, 'plain-no-ts.log'), 'no timestamp here\n'.repeat(150))
    fs.writeFileSync(path.join(dir, 'arc-2026-12-01.log.gz'), Buffer.from([0x1f, 0x8b, 0x08]))
    const secretFile = path.join(outsideDir, 'secret.log')
    fs.writeFileSync(secretFile, '2026-12-01 10:00:00 [INFO] secret\n')
    fs.symlinkSync(secretFile, path.join(dir, 'escape.log'))

    const server = await startEmbeddedSSHServer({
      username: 'ops',
      password: 'pw',
      authMode: 'password'
    })
    cleanups.push(() => server.close())
    const knownHosts = new KnownHostsStore(path.join(knownHostsDir, 'known_hosts.json'))
    const conn = new SSHConnection(
      {
        host: '127.0.0.1',
        port: server.port,
        username: 'ops',
        password: 'pw'
      },
      knownHosts
    )
    await conn.connect()
    const source = new SSHLogSource(conn, dir)
    cleanups.push(() => source.close())
    try {
      const mid = await source.jumpToTime({
        file: 'remote-2026-12-01.log',
        targetSeconds: 14 * 3600,
        limitBytes: 64 * 1024
      })
      expect(mid.status).toBe('matched')
      expect(mid.entries.length).toBeGreaterThan(0)
      expect(mid.hasMoreBefore).toBe(true)
      expect(mid.hasMoreAfter).toBe(true)
      expect(mid.fileTimeSpan).toEqual({ start: '08:00:00', end: '19:59:42' })
      const focused = mid.entries.find((e) => e.id === mid.focusEntryId)
      expect(focused?.displayTime).toBe('14:00:00')

      // Forward chunk pagination continues exact line numbers seamlessly
      const later = await source.readChunk({
        file: 'remote-2026-12-01.log',
        offset: mid.endOffset,
        limitBytes: 64 * 1024,
        fromEnd: false,
        knownStartLine: mid.endLine + 1
      })
      expect(later.startLine).toBe(mid.endLine + 1)

      const before = await source.jumpToTime({
        file: 'remote-2026-12-01.log',
        targetSeconds: 5 * 3600,
        limitBytes: 64 * 1024
      })
      expect(before.status).toBe('before_start')
      expect(before.startOffset).toBe(0)

      const after = await source.jumpToTime({
        file: 'remote-2026-12-01.log',
        targetSeconds: 23 * 3600,
        limitBytes: 64 * 1024
      })
      expect(after.status).toBe('after_end')
      expect(after.hasMoreAfter).toBe(false)

      const noTs = await source.jumpToTime({
        file: 'plain-no-ts.log',
        targetSeconds: 12 * 3600,
        limitBytes: 32 * 1024
      })
      expect(noTs.status).toBe('no_timestamps')

      // Cross-midnight remote file: 00:30 hits day 2, 23:30 hits day 1, 12:00 reports after_end (matches localSource)
      const crossDay2 = await source.jumpToTime({
        file: 'remote-midnight.log',
        targetSeconds: 30 * 60,
        limitBytes: 48 * 1024
      })
      expect(crossDay2.status).toBe('matched')
      expect(crossDay2.entries.find((e) => e.id === crossDay2.focusEntryId)?.displayTime).toBe(
        '00:30:00'
      )

      const crossDay1 = await source.jumpToTime({
        file: 'remote-midnight.log',
        targetSeconds: 23 * 3600 + 30 * 60,
        limitBytes: 48 * 1024
      })
      expect(crossDay1.status).toBe('matched')
      expect(crossDay1.entries.find((e) => e.id === crossDay1.focusEntryId)?.displayTime).toBe(
        '23:30:00'
      )

      const crossMidday = await source.jumpToTime({
        file: 'remote-midnight.log',
        targetSeconds: 12 * 3600,
        limitBytes: 48 * 1024
      })
      expect(crossMidday.status).toBe('after_end')

      // 3-day remote log (`2026-11-29 10:00` .. `2026-12-01 08:00`): 23:00 and 09:00 both land on `2026-11-30`
      const threeDay23 = await source.jumpToTime({
        file: 'remote-3day.log',
        targetSeconds: 23 * 3600,
        limitBytes: 48 * 1024
      })
      expect(threeDay23.status).toBe('matched')
      expect(threeDay23.entries.find((e) => e.id === threeDay23.focusEntryId)?.timestamp).toBe(
        '2026-11-30 23:00:00'
      )

      const threeDay09 = await source.jumpToTime({
        file: 'remote-3day.log',
        targetSeconds: 9 * 3600,
        limitBytes: 48 * 1024
      })
      expect(threeDay09.status).toBe('matched')
      expect(threeDay09.entries.find((e) => e.id === threeDay09.focusEntryId)?.timestamp).toBe(
        '2026-11-30 09:00:00'
      )

      await expect(
        source.jumpToTime({ file: 'arc-2026-12-01.log.gz', targetSeconds: 10 * 3600 })
      ).rejects.toThrow(/\.gz|压缩|compressed/i)
      await expect(
        source.jumpToTime({ file: 'escape.log', targetSeconds: 10 * 3600 })
      ).rejects.toThrow(/软链|symlink/i)
      await expect(
        source.jumpToTime({ file: '../secret.log', targetSeconds: 10 * 3600 })
      ).rejects.toThrow(/越界|非法|超出|escape/i)
    } finally {
      source.close()
    }
  })

  it('supports multi-directory SSH scanning, cross-root global search prefilter, trace, tail, and strict errors', async () => {
    const srv = await startEmbeddedSSHServer({
      username: 'ops',
      password: 'pw',
      authMode: 'password'
    })
    cleanups.push(srv.close)

    const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-multidir-'))
    cleanups.push(() => fs.rmSync(sandbox, { recursive: true, force: true }))
    const dirA = path.join(sandbox, 'order', 'logs')
    const dirB = path.join(sandbox, 'payment', 'logs')
    const dirC = path.join(sandbox, 'nginx')
    const outsideSecret = path.join(sandbox, 'secret.txt')
    fs.mkdirSync(path.join(dirA, 'service'), { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    fs.mkdirSync(dirC, { recursive: true })
    fs.writeFileSync(outsideSecret, 'TOP_SECRET_OUTSIDE\n', 'utf8')

    const today = formatLocalYmd(new Date())
    const traceId = 'tr-ssh-multi-12345'
    fs.writeFileSync(
      path.join(dirA, 'service', `${today}.log`),
      `${today} 11:00:01.000 [INFO] [${traceId}] ssh order accepted\n`,
      'utf8'
    )
    fs.writeFileSync(
      path.join(dirB, `${today}.log`),
      `${today} 11:00:02.000 [ERRO] [${traceId}] ssh payment timeout: cross_root_hit\n`,
      'utf8'
    )
    fs.writeFileSync(
      path.join(dirC, `access-${today}.log`),
      `${today} 11:00:03.000 [HTTP] POST /checkout 502 cross_root_hit\n`,
      'utf8'
    )
    fs.symlinkSync(outsideSecret, path.join(dirA, `escape-${today}.log`))

    const khDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-multi-kh-'))
    cleanups.push(() => fs.rmSync(khDir, { recursive: true, force: true }))
    const knownHosts = new KnownHostsStore(path.join(khDir, 'known_hosts.json'))
    const conn = new SSHConnection(
      { host: '127.0.0.1', port: srv.port, username: 'ops', password: 'pw' },
      knownHosts
    )
    const source = new SSHLogSource(conn, [dirA, dirB, dirC])

    try {
      const testRes = await source.testConnection()
      expect(testRes.fileCount).toBe(3)
      const groups = testRes.groups ?? []
      const allFiles = groups.flatMap((g) => g.files)
      expect(allFiles.map((f) => f.relativePath).sort()).toEqual([
        `nginx/access-${today}.log`,
        `order·logs/service/${today}.log`,
        `payment·logs/${today}.log`
      ])

      const chunk = await source.readChunk({
        file: `order·logs/service/${today}.log`,
        fromEnd: true
      })
      expect(chunk.entries[0].message).toContain('ssh order accepted')

      // Global search batches files from multiple remote baseDirs and runs per-root prefilter safely
      const gsRes = await source.globalSearch(
        { searchId: 'ssh-md-1', query: 'cross_root_hit', days: 7 },
        groups,
        { shouldAbort: () => false, isUserCancelled: () => false }
      )
      expect(gsRes.totalHits).toBe(2)
      expect(gsRes.fileSummaries.map((f) => f.file).sort()).toEqual([
        `nginx/access-${today}.log`,
        `payment·logs/${today}.log`
      ])

      const traceRes = await source.traceSearch({
        traceId,
        files: allFiles.map((f) => f.relativePath)
      })
      expect(traceRes.entries).toHaveLength(2)

      // Exercise readContext, jumpToTime, and startTail on a mounted virtual path
      const ctxRes = await source.readContext({
        file: `order·logs/service/${today}.log`,
        line: 1,
        before: 5,
        after: 5
      })
      expect(ctxRes.entries[0].message).toContain('ssh order accepted')

      const jumpRes = await source.jumpToTime({
        file: `order·logs/service/${today}.log`,
        targetSeconds: 11 * 3600 + 1
      })
      expect(jumpRes.status).toBe('matched')

      const tailEntries: LogEntry[] = []
      const tailHandle = await source.startTail(`order·logs/service/${today}.log`, 10, {
        onEntries: (items) => tailEntries.push(...items),
        onError: () => {},
        onClose: () => {}
      })
      try {
        await new Promise((r) => setTimeout(r, 200))
        fs.appendFileSync(
          path.join(dirA, 'service', `${today}.log`),
          `${today} 11:00:09.000 [INFO] ssh multi-root live line\n`,
          'utf8'
        )
        const deadline = Date.now() + 3000
        while (
          Date.now() < deadline &&
          !tailEntries.some((e) => e.message.includes('ssh multi-root live line'))
        ) {
          await new Promise((r) => setTimeout(r, 80))
        }
        expect(tailEntries.some((e) => e.message.includes('ssh multi-root live line'))).toBe(true)
      } finally {
        tailHandle.stop()
      }

      // Partial root failure isolation during cross-root prefilter: chmod 000 on dirB must NOT drop dirC hits
      fs.chmodSync(dirB, 0o000)
      try {
        const partialGs = await source.globalSearch(
          { searchId: 'ssh-md-partial', query: 'cross_root_hit', days: 7 },
          groups,
          { shouldAbort: () => false, isUserCancelled: () => false }
        )
        expect(partialGs.totalHits).toBe(1)
        expect(partialGs.fileSummaries.map((f) => f.file)).toEqual([`nginx/access-${today}.log`])
        expect(partialGs.skippedFiles).toBe(1)
      } finally {
        fs.chmodSync(dirB, 0o755)
      }

      // Symlink escape inside dirA must still be blocked
      await expect(
        source.readChunk({ file: `order·logs/escape-${today}.log`, fromEnd: true })
      ).rejects.toThrow(/软链|symlink/i)
    } finally {
      source.close()
    }

    // Equivalent trailing-slash remote paths collapse to 1 mounted root in SessionManager
    const smDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-sm-dedupe-'))
    cleanups.push(() => fs.rmSync(smDir, { recursive: true, force: true }))
    const sm = new SessionManager(
      knownHosts,
      new ProfileStore(path.join(smDir, 'profiles.json'), {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8')
      })
    )
    try {
      const dupSshInput = {
        mode: 'ssh' as const,
        host: '127.0.0.1',
        port: srv.port,
        username: 'ops',
        password: 'pw',
        logDirs: [dirA, `${dirA}/`]
      }
      const tested = await sm.testConnection(dupSshInput)
      expect(tested.ok).toBe(true)
      expect(tested.message).not.toMatch(/2 个目录|All 2 directories/)
      const st = await sm.connect(dupSshInput)
      expect(st.logDirs).toEqual([dirA])
    } finally {
      sm.disconnect()
    }

    // Strict check: missing 2nd remote directory reports exact missing path
    const missingDir = path.join(sandbox, 'nonexistent-remote-dir')
    const conn2 = new SSHConnection(
      { host: '127.0.0.1', port: srv.port, username: 'ops', password: 'pw' },
      knownHosts
    )
    const badSource = new SSHLogSource(conn2, [dirA, missingDir])
    try {
      await expect(badSource.testConnection()).rejects.toThrow(missingDir)
    } finally {
      badSource.close()
    }
  })

  it('keeps remote awk level scanning mawk-safe, preserves cap-boundary stacks, covers >256B formats, and wires rg/awk dual branches', async () => {
    // 1. Strict mawk regex compatibility: zero POSIX `[:...:]` classes and zero `{n}` interval quantifiers
    const fullAwkRe = buildAwkLevelRegex(['ERRO', 'WARN', 'INFO', 'DEBU', 'HTTP'])
    expect(fullAwkRe).not.toMatch(/\[:[a-z]+:\]/)
    expect(fullAwkRe).not.toMatch(/\{\d+(?:,\d*)?\}/)

    // 2. Stubbed SSH capability branches: (hasRg=0, hasAwk=1) vs (hasRg=1, hasAwk=1)
    const runStubBranch = async (capsLine: string, file: string): Promise<string> => {
      let captured = ''
      const stubConn = {
        cancelSlot: () => {},
        exec: async (cmd: string) => {
          if (cmd.includes('command -v rg')) {
            return { stdout: `${capsLine}\n`, stderr: '', exitCode: 0 }
          }
          captured = cmd
          return { stdout: '', stderr: '', exitCode: 0 }
        }
      } as unknown as SSHConnection
      const src = new SSHLogSource(stubConn, '/var/log')
      await src.search({ file, query: '', levels: ['ERRO', 'WARN'], maxMatches: 50 })
      return captured
    }

    const awkPlainCmd = await runStubBranch('0 0 0 0 1', 'app-2026-12-28.log')
    expect(awkPlainCmd).toContain('LC_ALL=C awk -v cap=51')
    expect(awkPlainCmd).not.toContain('[:space:]')
    expect(awkPlainCmd).not.toMatch(/\{\d+(?:,\d*)?\}/)

    const awkGzCmd = await runStubBranch('1 0 0 0 1', 'app-2026-12-28.log.gz')
    expect(awkGzCmd).toContain('gzip -dc')
    expect(awkGzCmd).toContain('LC_ALL=C awk -v cap=51')

    const rgTrimCmd = await runStubBranch('1 0 0 0 1', 'app-2026-12-28.log')
    expect(rgTrimCmd).toContain('rg --no-heading')
    expect(rgTrimCmd).toContain('| LC_ALL=C awk ')

    // 3. Real SSH execution: bare levels, >256B access/logfmt/indented-JSON, cap-boundary stack preservation, and .gz scan
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-awk-edge-'))
    const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ssh-awk-store-'))
    cleanups.push(() => fs.rmSync(logDir, { recursive: true, force: true }))
    cleanups.push(() => fs.rmSync(storeDir, { recursive: true, force: true }))

    const longUrl = `/api/orders/export?${'filter=alpha_beta_gamma&'.repeat(12)}end=1`
    expect(longUrl.length).toBeGreaterThan(260)
    const longMsg = 'x'.repeat(280)

    const mixedFormatLines = [
      '2026-12-28 10:00:00.100 ERROR Spring Boot bare error hit',
      '[2026-12-28 10:00:01] production.ERROR: Laravel bare error hit',
      '2026-12-28 10:00:02 SEVERE Tomcat severe bare hit',
      '2026-12-28 10:00:03 WARN Python bare warning hit',
      `198.51.100.12 - - [28/Dec/2026:10:01:00 +0800] "GET ${longUrl} HTTP/1.1" 502 157 "-" "curl/8.4"`,
      `time=2026-12-28T10:01:05Z msg="${longMsg}" level=error service=worker`,
      `  {"time":"2026-12-28T10:01:10Z","msg":"${longMsg}","level":"ERROR"}`,
      '2026-12-28 10:01:15 INFO normal ignored line'
    ].join('\n') + '\n'
    fs.writeFileSync(path.join(logDir, 'formats-2026-12-28.log'), mixedFormatLines, 'utf8')

    const capStackLines = [
      // Triggers awkRe (`error:`) as hit #1 while filtered out later as INFO, forcing hit #3 to land exactly on cap=3
      '2026-12-28 10:10:00 [INFO] error: benign-info-noise',
      '2026-12-28 10:10:01 [ERRO] second-hit real-failure',
      'Stack:',
      '   /workspace/app/internal/order/pay.go:42',
      '2026-12-28 10:10:02 [ERRO] third-hit boundary-failure',
      'Stack:',
      '   /workspace/app/internal/order/refund.go:88',
      '2026-12-28 10:10:03 [INFO] trailing info line'
    ].join('\n') + '\n'
    fs.writeFileSync(path.join(logDir, 'capstack-2026-12-28.log'), capStackLines, 'utf8')

    const zlib = await import('zlib')
    fs.writeFileSync(
      path.join(logDir, 'gzawk-2026-12-28.log.gz'),
      zlib.gzipSync(
        Buffer.from(
          [
            '2026-12-28 11:00:00 INFO quiet',
            '2026-12-28 11:00:01 ERROR gz-bare-error',
            'Stack:',
            '   /workspace/app/internal/gz/job.go:19',
            '2026-12-28 11:00:02 INFO after-gz-error'
          ].join('\n') + '\n',
          'utf8'
        )
      )
    )

    const srv = await startEmbeddedSSHServer({
      username: 'ops',
      password: 'pw',
      authMode: 'password'
    })
    cleanups.push(() => srv.close())

    const knownHosts = new KnownHostsStore(path.join(storeDir, 'known_hosts.json'))
    const conn = new SSHConnection(
      { host: '127.0.0.1', port: srv.port, username: 'ops', password: 'pw' },
      knownHosts
    )
    const source = new SSHLogSource(conn, logDir)
    cleanups.push(() => source.close())

    // All 7 bare-level + >256B lines must match cleanly
    const fmtRes = await source.search({
      file: 'formats-2026-12-28.log',
      query: '',
      levels: ['ERRO', 'WARN'],
      maxMatches: 50
    })
    expect(fmtRes.entries).toHaveLength(7)
    expect(fmtRes.entries.some((e) => e.message.includes('Spring Boot bare error hit'))).toBe(true)
    expect(fmtRes.entries.some((e) => e.message.includes('Laravel bare error hit'))).toBe(true)
    expect(fmtRes.entries.some((e) => e.message.includes('Tomcat severe bare hit'))).toBe(true)
    expect(fmtRes.entries.some((e) => e.message.includes('Python bare warning hit'))).toBe(true)
    expect(fmtRes.entries.some((e) => e.http?.statusCode === 502)).toBe(true)
    expect(fmtRes.entries.some((e) => e.ctx === 'worker')).toBe(true)
    expect(fmtRes.entries.some((e) => e.isJson && e.level === 'ERRO')).toBe(true)

    // Cap-boundary stack preservation: hit #1 is INFO noise, so hit #3 (`refund.go:88`) lands exactly
    // on cap=3 (maxMatches+1) and must still retain its full stack trace instead of exiting mid-entry.
    const capRes = await source.search({
      file: 'capstack-2026-12-28.log',
      query: '',
      levels: ['ERRO'],
      maxMatches: 2
    })
    expect(capRes.entries).toHaveLength(2)
    expect(capRes.entries[0].stackLines?.some((l) => l.includes('pay.go:42'))).toBe(true)
    expect(capRes.entries[1].message).toContain('third-hit boundary-failure')
    expect(capRes.entries[1].stackLines?.some((l) => l.includes('refund.go:88'))).toBe(true)

    const excludeCapRes = await source.search({
      file: 'capstack-2026-12-28.log',
      query: '',
      levels: ['ERRO'],
      excludeTerms: ['real-failure'],
      maxMatches: 2
    })
    expect(excludeCapRes.entries).toHaveLength(1)
    expect(excludeCapRes.entries[0].message).toContain('third-hit boundary-failure')
    expect(excludeCapRes.entries[0].stackLines?.some((l) => l.includes('refund.go:88'))).toBe(true)

    // .gz level-only awk scan preserves stack and trims trailing INFO
    const gzRes = await source.search({
      file: 'gzawk-2026-12-28.log.gz',
      query: '',
      levels: ['ERRO'],
      maxMatches: 50
    })
    expect(gzRes.entries).toHaveLength(1)
    expect(gzRes.entries[0].message).toContain('gz-bare-error')
    expect(gzRes.entries[0].stackLines?.some((l) => l.includes('job.go:19'))).toBe(true)

    // 4. CRLF (\r\n) logs under awk level scan: bare ERROR, level=error, and CJK 网络/错误 must all match
    const crlfRaw = [
      '2026-12-28 12:00:00 ERROR',
      'time=2026-12-28T12:00:01Z msg="crlf-logfmt" level=error',
      '2026-12-28 12:00:02 网络/错误',
      '2026-12-28 12:00:03 INFO benign-crlf-info'
    ].join('\r\n') + '\r\n'
    fs.writeFileSync(path.join(logDir, 'crlf-2026-12-28.log'), crlfRaw, 'utf8')
    const crlfRes = await source.search({
      file: 'crlf-2026-12-28.log',
      query: '',
      levels: ['ERRO'],
      maxMatches: 50
    })
    expect(crlfRes.entries).toHaveLength(3)

    // 5. INFO lines containing `error:` are pre-skipped by awk without starving real ERRO hits;
    //    unskippable false positives hitting cap truthfully report `truncated: true`.
    const noisyInfoLines = [
      ...Array.from({ length: 8 }, (_, i) => `2026-12-28 12:10:0${i} [INFO] error: noise-${i}`),
      '2026-12-28 12:10:10 [ERRO] real-err-after-info-noise-1',
      '2026-12-28 12:10:11 [ERRO] real-err-after-info-noise-2'
    ].join('\n') + '\n'
    fs.writeFileSync(path.join(logDir, 'infonoise-2026-12-28.log'), noisyInfoLines, 'utf8')
    const infoNoiseRes = await source.search({
      file: 'infonoise-2026-12-28.log',
      query: '',
      levels: ['ERRO'],
      maxMatches: 2
    })
    expect(infoNoiseRes.entries).toHaveLength(2)
    expect(infoNoiseRes.entries[0].message).toContain('real-err-after-info-noise-1')

    const fpCapConn = {
      cancelSlot: () => {},
      exec: async (cmd: string) => {
        if (cmd.includes('command -v rg')) return { stdout: '1 0 0 0 1\n', stderr: '', exitCode: 0 }
        // Simulate rg hitting cap=3 (maxMatches=2 -> cap=3) with 3 INFO false positives
        return {
          stdout: [
            '1:2026-12-28 12:11:00 [INFO] level=error fp1',
            '2:2026-12-28 12:11:01 [INFO] level=error fp2',
            '3:2026-12-28 12:11:02 [INFO] level=error fp3'
          ].join('\n') + '\n',
          stderr: '',
          exitCode: 0
        }
      }
    } as unknown as SSHConnection
    const fpCapSrc = new SSHLogSource(fpCapConn, '/var/log')
    const fpCapRes = await fpCapSrc.search({
      file: 'fp.log',
      query: '',
      levels: ['ERRO'],
      maxMatches: 2
    })
    expect(fpCapRes.entries).toHaveLength(0)
    expect(fpCapRes.truncated).toBe(true)

    // 6. JSONL numeric exclude term (`-500`) must not drop line #500 when `500` is only the line number
    const jsonlLines: string[] = []
    for (let i = 1; i <= 502; i++) {
      if (i === 500) {
        jsonlLines.push(JSON.stringify({ time: '2026-12-28T12:20:00Z', level: 'error', msg: 'keep-target-entry', status: 404 }))
      } else if (i === 501) {
        jsonlLines.push(JSON.stringify({ time: '2026-12-28T12:20:01Z', level: 'error', msg: 'drop-status-500', status: 500 }))
      } else {
        jsonlLines.push(JSON.stringify({ time: '2026-12-28T12:20:00Z', level: 'info', msg: `ok-${i}` }))
      }
    }
    fs.writeFileSync(path.join(logDir, 'numex-2026-12-28.log'), `${jsonlLines.join('\n')}\n`, 'utf8')
    const numExRes = await source.search({
      file: 'numex-2026-12-28.log',
      query: '',
      levels: ['ERRO'],
      excludeTerms: ['500'],
      maxMatches: 20
    })
    expect(numExRes.entries).toHaveLength(1)
    expect(numExRes.entries[0].startLine).toBe(500)
    expect(numExRes.entries[0].message).toContain('keep-target-entry')

    // 7. Piped command returning exit 0 with rotated-file stderr containing remotePath skips cleanly in globalSearch;
    //    tail sample command guards wc -l at 32 MB and readContext uses LC_ALL=C sed -n.
    const capturedAuxCmds: string[] = []
    const pipedErrConn = {
      cancelSlot: () => {},
      exec: async (cmd: string) => {
        capturedAuxCmds.push(cmd)
        if (cmd.includes('command -v rg')) return { stdout: '1 0 0 0 1\n', stderr: '', exitCode: 0 }
        if (cmd.includes('__VIEWLOG_SKIP__:')) {
          return {
            stdout: '/var/log/vanished-2026-12-28.log\n/var/log/ok-2026-12-28.log\n',
            stderr: '',
            exitCode: 0
          }
        }
        if (cmd.includes('vanished-2026-12-28.log')) {
          return {
            stdout: '',
            stderr: 'rg: /var/log/vanished-2026-12-28.log: No such file or directory',
            exitCode: 0
          }
        }
        if (cmd.includes('sed -n')) {
          return { stdout: '2026-12-28 12:30:00 [ERRO] ctx-line\n', stderr: '', exitCode: 0 }
        }
        return { stdout: '1:2026-12-28 12:30:00 [ERRO] ok-hit\n', stderr: '', exitCode: 0 }
      }
    } as unknown as SSHConnection
    const pipedErrSrc = new SSHLogSource(pipedErrConn, '/var/log')
    const gsSkipRes = await pipedErrSrc.globalSearch(
      { searchId: 'gs-piped-vanish', query: '', levels: ['ERRO'], days: 7 },
      [
        {
          date: '2026-12-28',
          files: [
            { relativePath: 'vanished-2026-12-28.log', directory: '', name: 'vanished-2026-12-28.log', date: '2026-12-28', category: 'service', size: 100, isGzip: false },
            { relativePath: 'ok-2026-12-28.log', directory: '', name: 'ok-2026-12-28.log', date: '2026-12-28', category: 'service', size: 100, isGzip: false }
          ]
        }
      ],
      { shouldAbort: () => false, isUserCancelled: () => false, onProgress: () => {} }
    )
    expect(gsSkipRes.skippedFiles).toBe(1)
    expect(gsSkipRes.totalHits).toBe(1)

    await pipedErrSrc.search({ file: 'ok-2026-12-28.log', query: '', levels: ['ERRO'], sampleFrom: 'tail' })
    const tailMetaCmd = capturedAuxCmds.find((c) => c.includes('LINES_BEFORE')) ?? ''
    expect(tailMetaCmd).toContain('if [ "$SKIP" -le 33554432 ]')

    await pipedErrSrc.readContext({ file: 'ok-2026-12-28.log', line: 5, before: 5, after: 5 })
    const sedCmd = capturedAuxCmds.find((c) => c.includes('sed -n')) ?? ''
    expect(sedCmd).toContain('LC_ALL=C sed -n')
  })
})
