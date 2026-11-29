import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalLogSource } from '../src/main/logsource/localSource'
import { runTraceSearch } from '../src/main/logsource/shared'
import { ProfileStore } from '../src/main/profileStore'
import { SessionManager } from '../src/main/sessionManager'
import { KnownHostsStore } from '../src/main/ssh/knownHosts'
import type { LogEntry } from '../src/shared/types'

const FIXTURES_DIR = path.resolve(__dirname, './fixtures')
const tmpDirs: string[] = []

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

describe('LocalLogSource end-to-end', () => {
  it('lists files grouped by date, searches Chinese & stack lines, traces across same-day files, and reads context', async () => {
    const source = new LocalLogSource(FIXTURES_DIR)
    try {
      const testRes = await source.testConnection()
      expect(testRes.fileCount).toBe(3)

      const groups = await source.listFiles()
      expect(groups.map((g) => g.date)).toEqual(['2026-11-26', '2026-11-25'])
      expect(groups[0].files.map((f) => f.name)).toEqual([
        'error-20261126.log',
        '2026-11-26.log'
      ])

      const chunk = await source.readChunk({ file: '2026-11-26.log', fromEnd: true })
      expect(chunk.entries).toHaveLength(6)
      expect(chunk.entries[2].level).toBe('ERRO')
      expect(chunk.entries[2].stackLines?.length).toBeGreaterThan(3)

      // Search Chinese keyword in service log
      const cnSearch = await source.search({
        file: '2026-11-26.log',
        query: '设备凭证无效'
      })
      expect(cnSearch.entries).toHaveLength(1)
      expect(cnSearch.entries[0].stackLines?.length).toBeGreaterThan(3)

      // Search inside Stack frame file path
      const stackSearch = await source.search({
        file: '2026-11-26.log',
        query: 'device.go:58'
      })
      expect(stackSearch.entries).toHaveLength(1)
      expect(stackSearch.entries[0].matchedLines?.[0]).toBeGreaterThan(
        stackSearch.entries[0].startLine
      )

      // Same-day cross-file TraceId lookup
      const traceRes = await source.traceSearch({
        traceId: '1f0b95a02174eb186a33b6551f2a304b',
        date: '2026-11-26',
        files: ['2026-11-26.log', 'error-20261126.log']
      })
      expect(traceRes.entries).toHaveLength(2)
      expect(traceRes.entries.map((e) => e.sourceFile).sort()).toEqual([
        '2026-11-26.log',
        'error-20261126.log'
      ])

      // Context lookup
      const ctx = await source.readContext({
        file: 'error-20261126.log',
        line: 10,
        radius: 5
      })
      expect(ctx.entries.length).toBeGreaterThan(0)
      expect(ctx.focusLine).toBe(10)
    } finally {
      source.close()
    }
  })

  it('streams appended log entries in startTail and cleans up on stop', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-tail-'))
    tmpDirs.push(dir)
    const logPath = path.join(dir, '2026-11-26.log')
    fs.writeFileSync(
      logPath,
      '2026-11-26T09:00:00.000+08:00 [INFO] {aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa} boot\n'
    )

    const source = new LocalLogSource(dir)
    const received: LogEntry[] = []

    const handle = await source.startTail('2026-11-26.log', 50, {
      onEntries: (entries) => received.push(...entries),
      onError: (err) => {
        throw err
      },
      onClose: () => {}
    })

    expect(received).toHaveLength(1)

    fs.appendFileSync(
      logPath,
      '2026-11-26T09:01:00.000+08:00 [ERRO] {bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb} live error detected\n'
    )

    await new Promise<void>((resolve, reject) => {
      const start = Date.now()
      const timer = setInterval(() => {
        if (received.some((e) => e.message.includes('live error detected'))) {
          clearInterval(timer)
          resolve()
        } else if (Date.now() - start > 3000) {
          clearInterval(timer)
          reject(new Error('Timed out waiting for live tail entry'))
        }
      }, 100)
    })

    handle.stop()
    source.close()
  })

  it('streams .gz archives with bounded tail memory instead of loading full archive', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-gz-'))
    tmpDirs.push(dir)
    const lines: string[] = []
    for (let i = 1; i <= 1500; i++) {
      lines.push(
        `2026-11-26T10:00:00.000+08:00 [INFO] {aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa} line-${i} payload=${'x'.repeat(80)}`
      )
    }
    const gzPath = path.join(dir, '2026-11-26.log.gz')
    fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(lines.join('\n') + '\n', 'utf8')))
    // Also create rotated .gz without `.log.` and a .tar.gz archive that must be ignored
    fs.writeFileSync(
      path.join(dir, 'syslog-20261126.gz'),
      zlib.gzipSync(Buffer.from('Nov 26 10:00:00 host app[1]: syslog archived line\n', 'utf8'))
    )
    fs.writeFileSync(path.join(dir, 'backup-20261126.tar.gz'), Buffer.from('not-a-log', 'utf8'))

    const source = new LocalLogSource(dir)
    try {
      const groups = await source.listFiles()
      const names = groups.flatMap((g) => g.files.map((f) => f.name)).sort()
      expect(names).toEqual(['2026-11-26.log.gz', 'syslog-20261126.gz'])

      const chunk = await source.readChunk({
        file: '2026-11-26.log.gz',
        fromEnd: true,
        limitBytes: 16 * 1024
      })
      expect(chunk.entries.length).toBeGreaterThan(0)
      expect(chunk.entries.length).toBeLessThan(300)
      expect(chunk.entries[chunk.entries.length - 1].message).toContain('line-1500')

      const syslogChunk = await source.readChunk({ file: 'syslog-20261126.gz', fromEnd: true })
      expect(syslogChunk.entries).toHaveLength(1)
      expect(syslogChunk.entries[0].message).toContain('syslog archived line')
    } finally {
      source.close()
    }
  })

  it('filters and analyzes Nginx Access Log and logfmt files accurately on LocalLogSource', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-access-logfmt-'))
    tmpDirs.push(dir)

    fs.writeFileSync(
      path.join(dir, 'access-2026-11-27.log'),
      [
        '198.51.100.10 - - [27/Nov/2026:10:00:00 +0800] "GET /health HTTP/1.1" 200 2 "-" "probe"',
        '198.51.100.11 - - [27/Nov/2026:10:01:00 +0800] "GET /api/users/42 HTTP/1.1" 404 80 "-" "curl/8.4"',
        '198.51.100.12 - - [27/Nov/2026:10:02:00 +0800] "POST /api/pay HTTP/1.1" 502 157 "-" "curl/8.4" request_id=abc12345def67890'
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(dir, 'service-2026-11-27.log'),
      [
        'time=2026-11-27T10:00:00Z level=info service=pay-api msg="boot ok"',
        'time=2026-11-27T10:01:00Z level=warn service=pay-api msg="slow upstream" latency=900ms',
        'time=2026-11-27T10:02:00Z level=error service=pay-api trace_id=abc12345def67890 msg="gateway 502" err="upstream closed"'
      ].join('\n') + '\n',
      'utf8'
    )

    const source = new LocalLogSource(dir)
    try {
      const accessErr = await source.search({
        file: 'access-2026-11-27.log',
        query: '',
        levels: ['ERRO']
      })
      expect(accessErr.entries).toHaveLength(1)
      expect(accessErr.entries[0].http?.statusCode).toBe(502)

      const accessReport = await source.analyzeFile({ file: 'access-2026-11-27.log' })
      expect(accessReport.errorCount).toBe(1)
      expect(accessReport.warnCount).toBe(1)

      const logfmtErr = await source.search({
        file: 'service-2026-11-27.log',
        query: '',
        levels: ['ERRO', 'WARN']
      })
      expect(logfmtErr.entries).toHaveLength(2)
      expect(logfmtErr.entries.map((e) => e.level)).toEqual(['WARN', 'ERRO'])

      const traceRes = await source.traceSearch({
        traceId: 'abc12345def67890',
        date: '2026-11-27',
        files: ['access-2026-11-27.log', 'service-2026-11-27.log']
      })
      expect(traceRes.entries).toHaveLength(2)
      expect(traceRes.entries.map((e) => e.sourceFile).sort()).toEqual([
        'access-2026-11-27.log',
        'service-2026-11-27.log'
      ])
    } finally {
      source.close()
    }
  })

  it('computes exact line numbers on backward pagination with knownEndLine, fast byte-scan readContext, and lossless fast-path search', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-perf-'))
    tmpDirs.push(dir)
    const lines: string[] = []
    for (let i = 1; i <= 1200; i++) {
      if (i === 400) {
        lines.push(
          '2026-11-27T10:00:00.000+08:00 {aaaa1111bbbb2222cccc3333dddd4444} 500 "POST https api.example.com /api/pay HTTP/1.1" 12.3, 10.0.0.1, "", "", 5001, "upstream err", ""'
        )
      } else if (i === 850) {
        lines.push(
          JSON.stringify({
            time: '2026-11-27 10:05:00.000',
            level: 'ERRO',
            traceId: '11112222333344445555666677778888',
            content: 'json fatal boom'
          })
        )
      } else if (i % 2 === 0) {
        lines.push(
          JSON.stringify({
            time: '2026-11-27 10:01:00.000',
            level: 'INFO',
            content: `json-line-${i} padding=${'a'.repeat(60)}`
          })
        )
      } else {
        lines.push(
          `2026-11-27T10:01:00.000+08:00 [INFO] {00000000000000000000000000000001} plain-line-${i} padding=${'b'.repeat(60)}`
        )
      }
    }
    fs.writeFileSync(path.join(dir, '2026-11-27.log'), lines.join('\n') + '\n', 'utf8')

    const source = new LocalLogSource(dir)
    try {
      // 1. Initial tail chunk + backward pagination using knownEndLine matches full scan exactly
      const tail = await source.readChunk({
        file: '2026-11-27.log',
        fromEnd: true,
        limitBytes: 32 * 1024
      })
      expect(tail.hasMoreBefore).toBe(true)
      const prevOffset = Math.max(0, tail.startOffset - 32 * 1024)
      const prevLen = tail.startOffset - prevOffset

      const fastPrev = await source.readChunk({
        file: '2026-11-27.log',
        offset: prevOffset,
        limitBytes: prevLen,
        fromEnd: false,
        knownEndLine: tail.startLine
      })
      const fullScanPrev = await source.readChunk({
        file: '2026-11-27.log',
        offset: prevOffset,
        limitBytes: prevLen,
        fromEnd: false
      })
      expect(fastPrev.startLine).toBe(fullScanPrev.startLine)
      expect(fastPrev.startOffset).toBe(fullScanPrev.startOffset)
      expect(fastPrev.entries.map((e) => e.startLine)).toEqual(
        fullScanPrev.entries.map((e) => e.startLine)
      )
      expect(fastPrev.entries[fastPrev.entries.length - 1].endLine).toBe(tail.startLine - 1)

      // 2. Byte-scan readContext matches exact line window near start and end of file
      const ctxEnd = await source.readContext({ file: '2026-11-27.log', line: 1190, radius: 5 })
      expect(ctxEnd.entries[0].startLine).toBe(1185)
      expect(ctxEnd.entries[ctxEnd.entries.length - 1].startLine).toBe(1195)
      const ctxStart = await source.readContext({ file: '2026-11-27.log', line: 2, radius: 5 })
      expect(ctxStart.entries[0].startLine).toBe(1)

      // 3. Level-only fast-path search still captures both HTTP 500 and JSON ERRO entries
      const errRes = await source.search({
        file: '2026-11-27.log',
        query: '',
        levels: ['ERRO']
      })
      expect(errRes.entries.map((e) => e.startLine)).toEqual([400, 850])
    } finally {
      source.close()
    }
  })

  it('bounds concurrent file searches inside runTraceSearch', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const mockSource = {
      search: async (req: { file: string }) => {
        inFlight++
        if (inFlight > maxInFlight) maxInFlight = inFlight
        await new Promise((r) => setTimeout(r, 15))
        inFlight--
        return {
          entries: [
            {
              id: `${req.file}:1`,
              sourceFile: req.file,
              startLine: 1,
              endLine: 1,
              timestamp: '2026-11-27 10:00:00.000',
              displayTime: '10:00:00.000',
              level: 'INFO' as const,
              message: req.file,
              rawHeader: req.file
            }
          ],
          totalHits: 1,
          truncated: false,
          durationMs: 1,
          engine: 'local' as const
        }
      }
    }

    const files = Array.from({ length: 12 }, (_, i) => `svc-${i}.log`)
    const res = await runTraceSearch(mockSource, {
      traceId: 'trace-123',
      date: '2026-11-27',
      files
    })
    expect(res.entries).toHaveLength(12)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(maxInFlight).toBeGreaterThan(1)
  })

  it('paginates accurately when top remainder is < 16 KB and startOffset splits a UTF-8 Chinese character', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-utf8-page-'))
    tmpDirs.push(dir)

    // Each line contains multi-byte Chinese characters so arbitrary byte offsets land mid-character
    const lines: string[] = []
    for (let i = 1; i <= 500; i++) {
      const hh = String(Math.floor(i / 60) % 24).padStart(2, '0')
      const mm = String(i % 60).padStart(2, '0')
      lines.push(
        `2026-11-27 ${hh}:${mm}:00.000 [INFO] 中文日志条目编号-${String(i).padStart(4, '0')} 支付订单处理成功 payload=${'汉'.repeat(8)}`
      )
    }
    const content = lines.join('\n') + '\n'
    const totalBytes = Buffer.byteLength(content, 'utf8')
    fs.writeFileSync(path.join(dir, '2026-11-27.log'), content, 'utf8')

    const source = new LocalLogSource(dir)
    try {
      // Pick a limitBytes leaving a tiny (< 4 KB) remainder at file start AND landing mid-UTF-8 char
      const tailLimit = totalBytes - 3001
      const tailChunk = await source.readChunk({
        file: '2026-11-27.log',
        fromEnd: true,
        limitBytes: tailLimit
      })
      expect(tailChunk.hasMoreBefore).toBe(true)
      expect(tailChunk.startOffset).toBeLessThan(16 * 1024)
      expect(tailChunk.startOffset).toBeGreaterThan(0)
      expect(tailChunk.entries[0].message).toContain(
        `中文日志条目编号-${String(tailChunk.startLine).padStart(4, '0')}`
      )

      // Request exact remaining bytes at start (< 16 KB) -- must NOT clamp up to 16 KB or overlap
      const topChunk = await source.readChunk({
        file: '2026-11-27.log',
        offset: 0,
        limitBytes: tailChunk.startOffset,
        fromEnd: false,
        knownEndLine: tailChunk.startLine
      })
      expect(topChunk.startOffset).toBe(0)
      expect(topChunk.endOffset).toBe(tailChunk.startOffset)
      expect(topChunk.hasMoreBefore).toBe(false)
      expect(topChunk.startLine).toBe(1)
      expect(topChunk.entries[0].startLine).toBe(1)
      expect(topChunk.entries[topChunk.entries.length - 1].endLine).toBe(tailChunk.startLine - 1)
    } finally {
      source.close()
    }
  })

  it('cleans up overlapping SessionManager.startTail calls when superseded or stopped mid-flight', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-tail-race-'))
    tmpDirs.push(dir)
    fs.writeFileSync(
      path.join(dir, '2026-11-27.log'),
      '2026-11-27 10:00:00.000 [INFO] initial-line\n',
      'utf8'
    )

    const knownHosts = new KnownHostsStore(path.join(dir, 'known_hosts.json'))
    const profiles = new ProfileStore(path.join(dir, 'profiles.json'), {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8')
    })
    const manager = new SessionManager(knownHosts, profiles)
    try {
      await manager.connect({
        mode: 'local',
        host: '',
        port: 22,
        username: '',
        logDir: dir
      })

      const eventsA: string[] = []
      const eventsB: string[] = []
      const p1 = manager
        .startTail({ file: '2026-11-27.log', initialLines: 10 }, (evt) => eventsA.push(evt.type))
        .catch(() => null)
      const p2 = manager
        .startTail({ file: '2026-11-27.log', initialLines: 10 }, (evt) => eventsB.push(evt.type))
        .catch(() => null)

      await Promise.all([p1, p2])
      manager.stopTail()

      // Appending after stopTail must not deliver events to either listener
      const countA = eventsA.length
      const countB = eventsB.length
      fs.appendFileSync(
        path.join(dir, '2026-11-27.log'),
        '2026-11-27 10:00:01.000 [ERRO] after-stop\n',
        'utf8'
      )
      await new Promise((r) => setTimeout(r, 420))
      expect(eventsA.length).toBe(countA)
      expect(eventsB.length).toBe(countB)
    } finally {
      manager.dispose()
    }
  })

  it('decodes split multi-byte UTF-8 characters cleanly in startTail and matches cross-512KB-boundary stacks in fast search', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-utf8-chunk-'))
    tmpDirs.push(dir)

    // 1. Split a 3-byte Chinese UTF-8 character across two tail appends
    const tailPath = path.join(dir, '2026-11-27-utf8.log')
    fs.writeFileSync(tailPath, '2026-11-27T10:00:00.000+08:00 [INFO] init\n', 'utf8')
    const source = new LocalLogSource(dir)
    const received: LogEntry[] = []
    const handle = await source.startTail('2026-11-27-utf8.log', 10, {
      onEntries: (entries) => received.push(...entries),
      onError: (err) => {
        throw err
      },
      onClose: () => {}
    })

    const splitLine = Buffer.from('2026-11-27T10:01:00.000+08:00 [ERRO] 中文跨包校验成功\n', 'utf8')
    // Split right in the middle of the first Chinese character (`中` = 3 bytes)
    const splitPos = splitLine.indexOf(Buffer.from('中', 'utf8')) + 1
    fs.appendFileSync(tailPath, splitLine.subarray(0, splitPos))
    await new Promise((r) => setTimeout(r, 320))
    fs.appendFileSync(tailPath, splitLine.subarray(splitPos))

    await new Promise<void>((resolve, reject) => {
      const start = Date.now()
      const timer = setInterval(() => {
        if (received.some((e) => e.message.includes('中文跨包校验成功'))) {
          clearInterval(timer)
          resolve()
        } else if (Date.now() - start > 3000) {
          clearInterval(timer)
          reject(new Error('Timed out waiting for split UTF-8 tail line'))
        }
      }, 60)
    })
    expect(received.every((e) => !e.message.includes('\uFFFD'))).toBe(true)
    handle.stop()

    // 2. Construct a >600 KB log file where an ERRO header lies just before 512 KB and its stack line crosses 512 KB
    const fillerLine = `2026-11-27T09:00:00.000+08:00 [INFO] normal filler ${'x'.repeat(180)}\n`
    const fillerBytes = Buffer.byteLength(fillerLine, 'utf8')
    const countBeforeBoundary = Math.floor((512 * 1024 - 120) / fillerBytes)
    const parts: string[] = []
    for (let i = 0; i < countBeforeBoundary; i++) {
      parts.push(fillerLine)
    }
    const expectedHeaderLine = countBeforeBoundary + 1
    parts.push('2026-11-27T09:05:00.000+08:00 [ERRO] cross-boundary-header\n')
    parts.push('Stack:\n')
    parts.push(`1. myapp/pkg.CrossBoundary ${'y'.repeat(160)}\n`)
    parts.push('   /workspace/app/internal/cross_boundary_needle.go:99\n')
    parts.push(fillerLine)
    fs.writeFileSync(path.join(dir, '2026-11-27-boundary.log'), parts.join(''), 'utf8')

    // Search for a keyword inside the stack line that sits across the 512 KB chunk boundary
    const stackRes = await source.search({
      file: '2026-11-27-boundary.log',
      query: 'cross_boundary_needle.go:99',
      levels: ['ERRO']
    })
    expect(stackRes.entries).toHaveLength(1)
    expect(stackRes.entries[0].startLine).toBe(expectedHeaderLine)
    expect(stackRes.entries[0].level).toBe('ERRO')
    expect(stackRes.entries[0].stackLines?.some((l) => l.includes('cross_boundary_needle.go:99'))).toBe(
      true
    )

    source.close()
  })
})
