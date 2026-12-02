import { spawn, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { Server as SSHServer } from 'ssh2'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalLogSource } from '../src/main/logsource/localSource'
import { SSHLogSource } from '../src/main/logsource/sshSource'
import { analyzeLogEntries } from '../src/main/parser/issueAnalyzer'
import { parseRawText } from '../src/main/parser/logParser'
import { ProfileStore } from '../src/main/profileStore'
import { SessionManager } from '../src/main/sessionManager'
import { KnownHostsStore } from '../src/main/ssh/knownHosts'
import { SSHConnection } from '../src/main/ssh/sshManager'
import {
  computeIssueBaselineDiff,
  findYesterdayCounterpart,
  normalizeFileSkeleton
} from '../src/shared/issueDiff'
import { formatShiftBriefText } from '../src/shared/logEntry'
import { tryQuickDecode } from '../src/shared/quickDecode'
import {
  matchesExcludeTerms,
  parseSearchQuery,
  setLevelsInQuery,
  toggleLevelInQuery
} from '../src/shared/searchQuery'
import { DEFAULT_SENTINEL_CONFIG } from '../src/shared/sentinel'
import type { DateGroup, LogEntry, LogFileItem } from '../src/shared/types'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

function encodeBase64Url(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
}

async function startSimpleSSHServer(password: string): Promise<{
  port: number
  close: () => Promise<void>
}> {
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
  const children = new Set<ChildProcess>()
  const server = new SSHServer({ hostKeys: [privateKey] }, (client) => {
    client.on('error', () => {})
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === 'tester' && ctx.password === password) {
        ctx.accept()
      } else {
        ctx.reject(['password'])
      }
    })
    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept()
        session.on('exec', (acceptExec, _rejectExec, info) => {
          const stream = acceptExec()
          const child = spawn('/bin/sh', ['-c', info.command], { stdio: ['pipe', 'pipe', 'pipe'] })
          children.add(child)
          child.stdout.on('data', (chunk: Buffer) => stream.write(chunk))
          child.stderr.on('data', (chunk: Buffer) => stream.stderr.write(chunk))
          stream.pipe(child.stdin)
          stream.on('end', () => child.stdin.end())
          child.on('close', (code) => {
            children.delete(child)
            stream.exit(code ?? 0)
            stream.end()
          })
          stream.on('close', () => {
            if (!child.killed) child.kill('SIGTERM')
          })
        })
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    port,
    close: async () => {
      for (const child of children) {
        if (!child.killed) child.kill('SIGTERM')
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

describe('#2 Inline Quick Decode (tryQuickDecode)', () => {
  const fixedNow = Date.UTC(2026, 10, 27, 6, 0, 0) // 2026-11-27 06:00:00 UTC

  it('decodes valid and expired JWTs with localized status and pretty JSON copyValue', () => {
    const expiredJwt = `${encodeBase64Url({ alg: 'HS256', typ: 'JWT' })}.${encodeBase64Url({
      sub: 'user_42',
      exp: Math.floor(fixedNow / 1000) - 3600
    })}.sig123`

    const zhRes = tryQuickDecode(expiredJwt, { nowMs: fixedNow, locale: 'zh-CN' })
    expect(zhRes).not.toBeNull()
    expect(zhRes?.kind).toBe('jwt')
    expect(zhRes?.badge).toBe('JWT')
    expect(zhRes?.preview).toContain('sub=user_42')
    expect(zhRes?.preview).toContain('已过期')
    expect(JSON.parse(zhRes!.copyValue)).toMatchObject({ sub: 'user_42' })

    const validJwt = `${encodeBase64Url({ alg: 'RS256' })}.${encodeBase64Url({
      uid: 99,
      exp: Math.floor(fixedNow / 1000) + 1800
    })}.sig456`
    const enRes = tryQuickDecode(validJwt, { nowMs: fixedNow, locale: 'en-US' })
    expect(enRes?.preview).toContain('sub=99')
    expect(enRes?.preview).toContain('exp valid')
    expect(enRes?.preview).toContain('in 30m')
  })

  it('decodes 10-digit and 13-digit Unix timestamps and rejects phone / snowflake IDs', () => {
    const secRes = tryQuickDecode('1732687200', { nowMs: fixedNow, locale: 'en-US' })
    expect(secRes?.kind).toBe('timestamp')
    expect(secRes?.badge).toBe('Epoch s')
    expect(secRes?.copyValue).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

    const msRes = tryQuickDecode('1732687200456', { nowMs: fixedNow, locale: 'en-US' })
    expect(msRes?.kind).toBe('timestamp')
    expect(msRes?.badge).toBe('Epoch ms')
    expect(msRes?.copyValue).toMatch(/\.456$/)

    expect(tryQuickDecode('13800138000', { nowMs: fixedNow })).toBeNull() // 11-digit phone
    expect(tryQuickDecode('1845678901234567890', { nowMs: fixedNow })).toBeNull() // snowflake ID
    expect(tryQuickDecode('999999999', { nowMs: fixedNow })).toBeNull() // < 1e9
  })

  it('decodes URL-encoded strings and ignores plain strings', () => {
    const urlRes = tryQuickDecode('%E8%AE%A2%E5%8D%95%E8%B6%85%E6%97%B6%3D1')
    expect(urlRes?.kind).toBe('url')
    expect(urlRes?.copyValue).toBe('订单超时=1')

    expect(tryQuickDecode('plain/api/path')).toBeNull()
  })

  it('decodes printable Base64 while rejecting English words, hex IDs, and binary bytes', () => {
    const payload = '{"uid":42,"role":"admin"}'
    const b64 = Buffer.from(payload, 'utf8').toString('base64')
    const b64Res = tryQuickDecode(b64)
    expect(b64Res?.kind).toBe('base64')
    expect(b64Res?.copyValue).toBe(payload)

    // False-positive guards
    expect(tryQuickDecode('Database')).toBeNull()
    expect(tryQuickDecode('Password')).toBeNull()
    expect(tryQuickDecode('abcdef0123456789abcdef0123456789')).toBeNull()
    expect(tryQuickDecode(Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x89, 0x50]).toString('base64'))).toBeNull()
  })
})

describe('#3 Single-file temporary LocalLogSource & SessionManager', () => {
  it('opens a single plain-text file (even custom extension), restricts sibling access, and supports .gz', async () => {
    const dir = makeTempDir('viewlog-single-')
    const logFile = path.join(dir, 'service-2026-11-27.out')
    const siblingFile = path.join(dir, 'secret-sibling.log')
    const gzFile = path.join(dir, 'archive-2026-11-26.log.gz')

    fs.writeFileSync(
      logFile,
      [
        '2026-11-27 10:00:01 [INFO] Boot complete',
        '2026-11-27 10:00:02 [ERRO] Payment timeout order=99'
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(siblingFile, '2026-11-27 10:00:00 [INFO] sibling secret\n', 'utf8')
    fs.writeFileSync(
      gzFile,
      zlib.gzipSync('2026-11-26 09:00:00 [WARN] Slow query 1200ms\n')
    )

    const src = new LocalLogSource(logFile)
    const testRes = await src.testConnection()
    expect(testRes.fileCount).toBe(1)

    const groups = await src.listFiles()
    expect(groups).toHaveLength(1)
    expect(groups[0].files).toHaveLength(1)
    expect(groups[0].files[0].relativePath).toBe('service-2026-11-27.out')

    const chunk = await src.readChunk({ file: 'service-2026-11-27.out', fromEnd: true })
    expect(chunk.entries).toHaveLength(2)

    // Security boundary: sibling file must be blocked in single-file mode
    await expect(src.readChunk({ file: 'secret-sibling.log', fromEnd: true })).rejects.toThrow()

    const gzSrc = new LocalLogSource(gzFile)
    expect((await gzSrc.testConnection()).fileCount).toBe(1)
    const gzChunk = await gzSrc.readChunk({ file: 'archive-2026-11-26.log.gz', fromEnd: true })
    expect(gzChunk.entries).toHaveLength(1)
    expect(gzChunk.entries[0].level).toBe('WARN')
  })

  it('rejects .tar.gz, .tgz, binary files, and invalid .gz files', async () => {
    const dir = makeTempDir('viewlog-reject-')
    const badCases: Array<[string, Buffer | string, RegExp?]> = [
      ['bundle.tar.gz', zlib.gzipSync('fake tar'), /tar/i],
      ['bundle.tgz', zlib.gzipSync('fake tgz'), /tar/i],
      ['image.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x01]), undefined],
      ['fake.log.gz', 'not actually gzipped', /gzip/i]
    ]
    for (const [name, content, rx] of badCases) {
      const target = path.join(dir, name)
      fs.writeFileSync(target, content)
      await expect(new LocalLogSource(target).testConnection()).rejects.toThrow(rx)
    }
  })

  it('SessionManager temporary connect sets status.temporary without mutating saved profiles', async () => {
    const dataDir = makeTempDir('viewlog-userdata-')
    const logDir = makeTempDir('viewlog-drop-')
    const file = path.join(logDir, 'incident.log')
    fs.writeFileSync(file, '2026-11-27 11:00:00 [ERRO] Boom\n', 'utf8')

    const noopCipher = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8')
    }
    const profiles = new ProfileStore(path.join(dataDir, 'profiles.json'), noopCipher)
    const knownHosts = new KnownHostsStore(path.join(dataDir, 'known_hosts.json'))
    const session = new SessionManager(knownHosts, profiles)

    const status = await session.connect({
      mode: 'local',
      temporary: true,
      host: '',
      port: 22,
      username: '',
      logDirs: [file]
    })
    expect(status.connected).toBe(true)
    expect(status.temporary).toBe(true)
    expect(status.profileId).toBeUndefined()
    expect(status.label).toContain('incident.log')
    expect(profiles.list()).toHaveLength(0)

    session.dispose()
  })
})

describe('#4 Search Noise-Exclusion (parser + Local + SSH integration)', () => {
  it('parses level:ERRO,WARN, -term, -"phrase", literal quotes, and preserves regex mode', () => {
    expect(parseSearchQuery('timeout -health -"kube probe"', false)).toEqual({
      query: 'timeout',
      positiveTerms: ['timeout'],
      excludeTerms: ['health', 'kube probe'],
      levels: []
    })
    expect(parseSearchQuery('"-flag" "level:ERRO" -noise', false)).toEqual({
      query: '-flag level:ERRO',
      positiveTerms: ['-flag', 'level:ERRO'],
      excludeTerms: ['noise'],
      levels: []
    })
    expect(parseSearchQuery('level:error,warning 353013 -health', false)).toEqual({
      query: '353013',
      positiveTerms: ['353013'],
      excludeTerms: ['health'],
      levels: ['ERRO', 'WARN']
    })
    expect(parseSearchQuery('level:warn level:ERRO level:unknown_val', false)).toEqual({
      query: 'level:unknown_val',
      positiveTerms: ['level:unknown_val'],
      excludeTerms: [],
      levels: ['ERRO', 'WARN']
    })
    expect(parseSearchQuery('level:ERRO timeout -health', true)).toEqual({
      query: 'level:ERRO timeout -health',
      positiveTerms: [],
      excludeTerms: [],
      levels: []
    })

    expect(toggleLevelInQuery('353013 -health', false, 'WARN')).toBe('level:WARN 353013 -health')
    expect(toggleLevelInQuery('level:WARN 353013 -health', false, 'ERRO')).toBe(
      'level:ERRO,WARN 353013 -health'
    )
    expect(toggleLevelInQuery('level:ERRO,WARN 353013 -health', false, 'WARN')).toBe(
      'level:ERRO 353013 -health'
    )
    expect(toggleLevelInQuery('level:ERRO 353013 -health', false, 'ERRO')).toBe('353013 -health')
    expect(setLevelsInQuery('foo.*bar', true, ['ERRO', 'WARN'])).toBe('level:ERRO,WARN')
    expect(matchesExcludeTerms('GET /healthz 200', ['health'], false)).toBe(true)
    expect(matchesExcludeTerms('GET /HEALTHZ 200', ['health'], true)).toBe(false)
  })

  it('filters excluded entries accurately in LocalLogSource (plain, level-combo, and stack traces)', async () => {
    const dir = makeTempDir('viewlog-local-exclude-')
    const logPath = path.join(dir, '2026-11-27.log')
    fs.writeFileSync(
      logPath,
      [
        '2026-11-27 10:00:01 [INFO] request timeout on /healthz',
        '2026-11-27 10:00:02 [ERRO] request timeout on /api/order',
        '    at OrderService.submit (order.ts:42)',
        '2026-11-27 10:00:03 [ERRO] request timeout on /api/pay',
        '    at ProbeHelper.check (probe.ts:10)'
      ].join('\n') + '\n',
      'utf8'
    )

    const src = new LocalLogSource(dir)
    const res1 = await src.search({
      file: '2026-11-27.log',
      query: 'timeout',
      excludeTerms: ['healthz', 'ProbeHelper']
    })
    expect(res1.entries).toHaveLength(1)
    expect(res1.entries[0].message).toContain('/api/order')

    // Exclude-only search
    const res2 = await src.search({
      file: '2026-11-27.log',
      query: '',
      excludeTerms: ['healthz', 'pay']
    })
    expect(res2.entries).toHaveLength(1)
    expect(res2.entries[0].message).toContain('/api/order')
  })

  it.skipIf(process.platform === 'win32')(
    'filters excluded entries in SSHLogSource (plain + JSONL) without breaking literal -flag search',
    async () => {
    const dataDir = makeTempDir('viewlog-ssh-data-')
    const logDir = makeTempDir('viewlog-ssh-logs-')
    fs.writeFileSync(
      path.join(logDir, '2026-11-27.log'),
      [
        '2026-11-27 10:00:01 [ERRO] timeout calling /health',
        '2026-11-27 10:00:02 [ERRO] timeout calling /checkout',
        '2026-11-27 10:00:03 [INFO] timeout calling /metrics'
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(logDir, '2026-11-27-json.log'),
      [
        JSON.stringify({ time: '2026-11-27T10:00:01Z', level: 'error', msg: 'timeout /health' }),
        JSON.stringify({ time: '2026-11-27T10:00:02Z', level: 'error', msg: 'timeout /checkout' }),
        JSON.stringify({ time: '2026-11-27T10:00:03Z', level: 'info', msg: 'timeout /checkout' })
      ].join('\n') + '\n',
      'utf8'
    )

    const sshServer = await startSimpleSSHServer('pass123')
    const knownHosts = new KnownHostsStore(path.join(dataDir, 'known_hosts.json'))
    const conn = new SSHConnection(
      {
        host: '127.0.0.1',
        port: sshServer.port,
        username: 'tester',
        authType: 'password',
        password: 'pass123'
      },
      knownHosts
    )
    const src = new SSHLogSource(conn, logDir)
    try {
      await src.testConnection()

      const plainRes = await src.search({
        file: '2026-11-27.log',
        query: 'timeout',
        levels: ['ERRO'],
        excludeTerms: ['health']
      })
      expect(plainRes.entries).toHaveLength(1)
      expect(plainRes.entries[0].message).toContain('/checkout')

      const jsonlRes = await src.search({
        file: '2026-11-27-json.log',
        query: 'timeout',
        levels: ['ERRO'],
        excludeTerms: ['health']
      })
      expect(jsonlRes.entries).toHaveLength(1)
      expect(jsonlRes.entries[0].message).toContain('/checkout')

      // Regression guard: literal `-non-existent-flag-keyword` in `query` stays literal (0 hits)
      const literalFlagRes = await src.search({
        file: '2026-11-27.log',
        query: '-non-existent-flag-keyword'
      })
      expect(literalFlagRes.entries).toHaveLength(0)
    } finally {
      src.close()
      await sshServer.close()
    }
  })
})

describe('#5, #6, #7 Audio Sonar defaults, Compare Yesterday diff, and Shift Brief', () => {
  it('keeps Audio Sonar off by default in SentinelConfig', () => {
    expect(DEFAULT_SENTINEL_CONFIG.sonar).toBe(false)
  })

  it('finds closest earlier-date counterpart across .gz rollover and computes NEW / delta / resolved', () => {
    expect(normalizeFileSkeleton('api/app-2026-11-27.log.gz')).toBe('api/app-<date>.log')

    const makeFile = (relativePath: string, date: string, directory = 'api'): LogFileItem => ({
      relativePath,
      name: path.basename(relativePath),
      directory,
      date,
      category: 'service',
      size: 100,
      isGzip: relativePath.endsWith('.gz')
    })

    const todayFile = makeFile('api/app-2026-11-27.log', '2026-11-27')
    const olderGzFile = makeFile('api/app-2026-11-25.log.gz', '2026-11-25')
    const groups: DateGroup[] = [
      { date: '2026-11-27', files: [todayFile] },
      { date: '2026-11-25', files: [olderGzFile] }
    ]

    expect(findYesterdayCounterpart(todayFile, groups)?.relativePath).toBe('api/app-2026-11-25.log.gz')
    expect(findYesterdayCounterpart(todayFile, [groups[0]])).toBeNull()

    const yesterdayEntries = parseRawText(
      [
        '2026-11-26 10:00:01 [ERRO] Redis connection timeout',
        '2026-11-26 10:00:02 [ERRO] Redis connection timeout',
        '2026-11-26 10:00:03 [WARN] Legacy cache miss'
      ].join('\n'),
      'app-2026-11-26.log'
    )
    const todayEntries = parseRawText(
      [
        '2026-11-27 10:00:01 [ERRO] Redis connection timeout',
        '2026-11-27 10:00:02 [ERRO] Redis connection timeout',
        '2026-11-27 10:00:03 [ERRO] Redis connection timeout',
        '2026-11-27 10:00:04 [ERRO] Payment gateway refused token=supersecret123 phone 13812345678'
      ].join('\n'),
      'app-2026-11-27.log'
    )

    const baselineReport = analyzeLogEntries('app-2026-11-26.log', yesterdayEntries, {
      truncated: false,
      durationMs: 2,
      locale: 'zh-CN'
    })
    const todayReport = analyzeLogEntries('app-2026-11-27.log', todayEntries, {
      truncated: false,
      durationMs: 3,
      locale: 'zh-CN'
    })
    const diff = computeIssueBaselineDiff(todayReport, baselineReport, '2026-11-26')

    expect(diff.newClusterIds).toHaveLength(1)
    expect(diff.resolvedCount).toBe(1)

    const redisCluster = todayReport.clusters.find((c) => c.title.includes('Redis'))
    expect(redisCluster).toBeDefined()
    expect(diff.countDeltaById[redisCluster!.id]).toBe(1)

    // #7 Shift Brief: redacted + includes [NEW] + vs baseline summary
    const briefZh = formatShiftBriefText(todayReport, {
      sourceLabel: 'Prod-API',
      date: '2026-11-27',
      diff,
      locale: 'zh-CN'
    })
    expect(briefZh).toContain('【日志体检简报】Prod-API · app-2026-11-27.log · 2026-11-27')
    expect(briefZh).toContain('[NEW]')
    expect(briefZh).toContain('较 2026-11-26 新增 1 / 已消除 1')
    expect(briefZh).not.toContain('supersecret123')
    expect(briefZh).not.toContain('13812345678')

    // Explicit redaction check when a cluster title retains raw phone/token/IP
    const sensitiveReport = {
      ...todayReport,
      clusters: [
        {
          ...todayReport.clusters[0],
          title: 'SMS failed for 13812345678 token=topsecret999 from 203.0.113.42'
        }
      ]
    }
    const redactedBrief = formatShiftBriefText(sensitiveReport, { locale: 'en-US' })
    expect(redactedBrief).toContain('138****5678')
    expect(redactedBrief).toContain('token=<REDACTED>')
    expect(redactedBrief).toContain('203.0.*.*')
    expect(redactedBrief).not.toContain('topsecret999')

    // Zero-error brief
    const cleanReport = analyzeLogEntries('clean.log', [], {
      truncated: false,
      durationMs: 1,
      locale: 'en-US'
    })
    const cleanBrief = formatShiftBriefText(cleanReport, {
      sourceLabel: 'Prod-API',
      locale: 'en-US'
    })
    expect(cleanBrief).toContain('0 ERRO / 0 WARN')
  })
})

describe.skipIf(process.platform === 'win32')(
  '#8 Watch Regression / Live Tail mid-stack truncation & exact SSH line numbers',
  () => {
    it('trims leading truncated stack fragments with exact line numbers on SSH and Local startTail while preserving pure RAW logs', async () => {
      const logDir = makeTempDir('viewlog-tail-midstack-')
      const khDir = makeTempDir('viewlog-tail-kh-')

      // Build 8 multi-line GoFrame error entries (22 lines each = 176 lines total)
      // `tail -n 100` cuts at line 77 (right inside entry #4's stack trace!)
      const blocks: string[] = []
      for (let i = 1; i <= 8; i++) {
        const sec = String(10 + i).padStart(2, '0')
        const entryLines = [
          `2026-11-28T18:31:${sec}.808+08:00 {aa00bb11c${i}} 200 "POST http api.example.com /api/jobs/dispatch HTTP/1.1" 12.4, 198.51.100.34, "", "", 1401, "目标节点不存在", ""`,
          'Stack:',
          '1. 目标节点不存在'
        ]
        for (let f = 1; f <= 9; f++) {
          entryLines.push(`   ${f}). myapp/internal/logic/job.(*JobService).Dispatch`)
          entryLines.push(`\t/workspace/myapp/internal/logic/job/job.go:${270 + f}`)
        }
        entryLines.push('')
        blocks.push(entryLines.join('\n'))
      }
      const fullContent = `${blocks.join('\n')}\n`
      const totalLines = fullContent.split('\n').length - 1 // 176 lines; entry #5 starts at line 89
      const errFilePath = path.join(logDir, 'error-20261128.log')
      fs.writeFileSync(errFilePath, fullContent, 'utf8')

      // Pure plain-text RAW file (50 lines, no timestamps)
      const rawLines = Array.from({ length: 50 }, (_, idx) => `plain raw output line #${idx + 1}`)
      fs.writeFileSync(path.join(logDir, 'raw-output.log'), `${rawLines.join('\n')}\n`, 'utf8')

      const srv = await startSimpleSSHServer('secret')
      try {
        const conn = new SSHConnection(
          { host: '127.0.0.1', port: srv.port, username: 'tester', password: 'secret' },
          new KnownHostsStore(path.join(khDir, 'known_hosts.json'))
        )
        const sshSource = new SSHLogSource(conn, logDir)
        try {
          const sshReceived: LogEntry[] = []
          const handle = await sshSource.startTail('error-20261128.log', 100, {
            onEntries: (entries) => sshReceived.push(...entries),
            onError: () => {},
            onClose: () => {}
          })

          await new Promise<void>((resolve, reject) => {
            const started = Date.now()
            const t = setInterval(() => {
              if (sshReceived.length > 0) {
                clearInterval(t)
                resolve()
              } else if (Date.now() - started > 3000) {
                clearInterval(t)
                reject(new Error('Timed out waiting for SSH initial tail snapshot'))
              }
            }, 40)
          })

          // Must contain ONLY the 4 complete ERRO entries (#5..#8), 0 orphan RAW fragments, and exact line numbers!
          expect(sshReceived).toHaveLength(4)
          expect(sshReceived.every((e) => e.level === 'ERRO')).toBe(true)
          expect(sshReceived[0].startLine).toBe(89)
          expect(sshReceived[3].endLine).toBe(totalLines - 1) // line 175 (line 176 is trailing blank line)

          // Append a 9th entry and verify line number continuity (`totalLines + 1` = 177)
          fs.appendFileSync(
            errFilePath,
            '2026-11-28T18:32:00.000+08:00 [ERRO] {9999999999} POST /api/jobs/dispatch 1401 目标节点不存在\n',
            'utf8'
          )
          await new Promise<void>((resolve, reject) => {
            const started = Date.now()
            const t = setInterval(() => {
              if (sshReceived.length >= 5) {
                clearInterval(t)
                resolve()
              } else if (Date.now() - started > 3000) {
                clearInterval(t)
                reject(new Error('Timed out waiting for appended SSH tail entry'))
              }
            }, 40)
          })
          expect(sshReceived[4].startLine).toBe(totalLines + 1)
          handle.stop()

          // Pure RAW file must keep all 20 lines intact with exact startLine = 31
          const rawReceived: LogEntry[] = []
          const rawHandle = await sshSource.startTail('raw-output.log', 20, {
            onEntries: (entries) => rawReceived.push(...entries),
            onError: () => {},
            onClose: () => {}
          })
          await new Promise<void>((resolve, reject) => {
            const started = Date.now()
            const t = setInterval(() => {
              if (rawReceived.length >= 20) {
                clearInterval(t)
                resolve()
              } else if (Date.now() - started > 3000) {
                clearInterval(t)
                reject(new Error('Timed out waiting for RAW SSH tail'))
              }
            }, 40)
          })
          expect(rawReceived).toHaveLength(20)
          expect(rawReceived[0].level).toBe('RAW')
          expect(rawReceived[0].startLine).toBe(31)
          rawHandle.stop()
        } finally {
          sshSource.close()
        }
      } finally {
        await srv.close()
      }

      // Also verify LocalLogSource > 128 KB window cut drops leading headless stack slice cleanly
      const bigLocalPath = path.join(logDir, 'big-local-error.log')
      fs.writeFileSync(bigLocalPath, fullContent.repeat(18), 'utf8') // ~200 KB > 128 KB
      const localSource = new LocalLogSource(logDir)
      try {
        const localReceived: LogEntry[] = []
        const localHandle = await localSource.startTail('big-local-error.log', 100, {
          onEntries: (entries) => localReceived.push(...entries),
          onError: () => {},
          onClose: () => {}
        })
        localHandle.stop()
        expect(localReceived.length).toBeGreaterThan(0)
        expect(localReceived.every((e) => e.level === 'ERRO' && Boolean(e.timestamp))).toBe(true)
      } finally {
        localSource.close()
      }
    })
  }
)
