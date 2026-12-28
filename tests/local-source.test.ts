import fs from 'fs'
import os from 'os'
import path from 'path'
import zlib from 'zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { LocalLogSource } from '../src/main/logsource/localSource'
import {
  runGlobalSearch,
  runTraceSearch,
  type BudgetedSearchResponse,
  type RunGlobalSearchOptions
} from '../src/main/logsource/shared'
import { ProfileStore } from '../src/main/profileStore'
import { SessionManager } from '../src/main/sessionManager'
import { KnownHostsStore } from '../src/main/ssh/knownHosts'
import { RemoteExecTimeoutError } from '../src/main/ssh/sshManager'
import type { DateGroup, GlobalSearchProgress, LogEntry, LogFileItem } from '../src/shared/types'
import { filterDateGroupsByDays, formatLocalYmd, parseDateSearchToken } from '../src/shared/utils'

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
        query: '上传令牌无效'
      })
      expect(cnSearch.entries).toHaveLength(1)
      expect(cnSearch.entries[0].stackLines?.length).toBeGreaterThan(3)

      // Search inside Stack frame file path
      const stackSearch = await source.search({
        file: '2026-11-26.log',
        query: 'upload.go:58'
      })
      expect(stackSearch.entries).toHaveLength(1)
      expect(stackSearch.entries[0].matchedLines?.[0]).toBeGreaterThan(
        stackSearch.entries[0].startLine
      )

      // Same-day cross-file TraceId lookup
      const traceRes = await source.traceSearch({
        traceId: '11112222333344445555666677770001',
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
        before: 5,
        after: 5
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
      const ctxEnd = await source.readContext({ file: '2026-11-27.log', line: 1190, before: 5, after: 5 })
      expect(ctxEnd.entries[0].startLine).toBe(1185)
      expect(ctxEnd.entries[ctxEnd.entries.length - 1].startLine).toBe(1195)
      const ctxStart = await source.readContext({ file: '2026-11-27.log', line: 2, before: 5, after: 5 })
      expect(ctxStart.entries[0].startLine).toBe(1)
      // Asymmetric window used by "load more" paging; each side is capped
      const ctxPaged = await source.readContext({ file: '2026-11-27.log', line: 600, before: 120, after: 10 })
      expect(ctxPaged.startLine).toBe(480)
      expect(ctxPaged.endLine).toBe(610)
      const ctxCapped = await source.readContext({ file: '2026-11-27.log', line: 900, before: 9999 })
      expect(ctxCapped.startLine).toBe(700)

      // Trailing blank lines at the context window edge must not report premature EOF
      const blankLines = [
        ...Array.from({ length: 14 }, (_, i) => `2026-11-27T10:00:00Z [INFO] line ${i + 1}`),
        '', // line 15 (window end for line=10, after=5)
        '2026-11-27T10:00:01Z [INFO] line 16 after blank'
      ]
      fs.writeFileSync(path.join(dir, '2026-11-28.log'), `${blankLines.join('\n')}\n`, 'utf8')
      const ctxBlankEdge = await source.readContext({
        file: '2026-11-28.log',
        line: 10,
        before: 5,
        after: 5
      })
      expect(ctxBlankEdge.endLine).toBe(15)
      const ctxRealEof = await source.readContext({
        file: '2026-11-28.log',
        line: 12,
        before: 5,
        after: 10
      })
      expect(ctxRealEof.endLine).toBe(16)

      // Multi-term AND search across header + stack trace records both matched lines
      fs.writeFileSync(
        path.join(dir, 'multi-and-2026-11-28.log'),
        [
          '2026-11-28T10:00:00.000Z [ERRO] payment timeout orderId=ORD-1',
          'Stack:',
          '1. shop/payment.(*Client).Charge',
          '   /workspace/shop/payment/stripe.go:88',
          '2026-11-28T10:00:01.000Z [ERRO] payment timeout orderId=ORD-2',
          'Stack:',
          '1. shop/payment.(*Client).Charge',
          '   /workspace/shop/payment/paypal.go:42'
        ].join('\n') + '\n',
        'utf8'
      )
      const andRes = await source.search({
        file: 'multi-and-2026-11-28.log',
        query: 'payment timeout',
        extraTerms: ['stripe.go']
      })
      expect(andRes.entries).toHaveLength(1)
      expect(andRes.entries[0].message).toContain('ORD-1')
      expect(andRes.entries[0].matchedLines).toEqual([1, 4])

      // Single-line logfmt with embedded stack must not write invalid line numbers into matchedLines
      fs.writeFileSync(
        path.join(dir, 'logfmt-stack-2026-11-28.log'),
        'time=2026-11-28T10:00:00Z level=error msg="charge failed" stack="at pay.go:10\\nat stripe.go:88\\nat main.go:1"\n',
        'utf8'
      )
      const logfmtAndRes = await source.search({
        file: 'logfmt-stack-2026-11-28.log',
        query: 'charge failed',
        extraTerms: ['stripe.go']
      })
      expect(logfmtAndRes.entries).toHaveLength(1)
      expect(logfmtAndRes.entries[0].matchedLines).toEqual([1])

      // globalSearch with empty query + extraTerms resolves primary term identically to single-file search
      const groups = await source.listFiles()
      const globalExtraOnly = await source.globalSearch(
        { searchId: 'extra-only', query: '', extraTerms: ['stripe.go'], days: 7 },
        groups,
        { shouldAbort: () => false, isUserCancelled: () => false, onProgress: () => {} }
      )
      expect(globalExtraOnly.totalHits).toBe(2)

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
        logDirs: [dir]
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

const gsOpts = { shouldAbort: () => false, isUserCancelled: () => false }
const MB = 1024 * 1024

function ymdOffset(daysAgo: number): string {
  const now = new Date()
  return formatLocalYmd(new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo))
}

function mkFile(relativePath: string, size: number, date = ymdOffset(0)): LogFileItem {
  return {
    relativePath,
    directory: '',
    name: relativePath,
    date,
    category: 'service',
    size,
    isGzip: relativePath.endsWith('.gz')
  }
}

function mkGroups(files: LogFileItem[]): DateGroup[] {
  return [{ date: files[0].date, files }]
}

function mkEntry(file: string, message: string, timestamp = `${ymdOffset(0)} 10:00:00`, line = 1): LogEntry {
  return {
    id: `${file}:${line}`,
    sourceFile: file,
    startLine: line,
    endLine: line,
    timestamp,
    displayTime: '10:00:00',
    level: 'ERRO',
    message,
    rawHeader: `${timestamp} [ERRO] ${message}`
  }
}

function mkResult(entries: LogEntry[], truncated = false): BudgetedSearchResponse {
  return { entries, totalHits: entries.length, truncated, durationMs: 1, engine: 'rg' }
}

function runFake(
  files: LogFileItem[],
  searchFile: RunGlobalSearchOptions['searchFile'],
  extra?: Partial<RunGlobalSearchOptions>
): ReturnType<typeof runGlobalSearch> {
  return runGlobalSearch({ searchId: 'gs', query: 'boom', days: 7 }, mkGroups(files), {
    ...gsOpts,
    engine: 'rg',
    maxFiles: 40,
    timeBudgetMs: 25_000,
    searchFile,
    ...extra
  })
}

describe('global search', () => {
  it('caps the date window to 7 days and filters by directory and .gz', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-global-search-'))
    tmpDirs.push(dir)
    fs.mkdirSync(path.join(dir, 'api'))
    const [d0, d2, d6, d9] = [0, 2, 6, 9].map(ymdOffset)
    fs.writeFileSync(
      path.join(dir, `service-${d0}.log`),
      [
        `${d0}T10:00:00.000+08:00 [ERRO] db_timeout user=alice`,
        `${d0}T10:01:00.000+08:00 [WARN] db_timeout healthcheck`,
        `${d0}T10:02:00.000+08:00 [ERRO] db_timeout user=bob`
      ].join('\n') + '\n'
    )
    fs.writeFileSync(
      path.join(dir, 'api', `gateway-${d2}.log`),
      `${d2}T09:15:00.000+08:00 [ERRO] db_timeout upstream=orders\n`
    )
    fs.writeFileSync(
      path.join(dir, `archive-${d6}.log.gz`),
      zlib.gzipSync(Buffer.from(`${d6}T08:00:00.000+08:00 [ERRO] db_timeout archived_hit\n`))
    )
    fs.writeFileSync(
      path.join(dir, `old-${d9}.log`),
      `${d9}T08:00:00.000+08:00 [ERRO] db_timeout ancient_should_not_appear\n`
    )

    const source = new LocalLogSource(dir)
    const groups = await source.listFiles()

    const withEpoch: DateGroup[] = [...groups, { date: '1970-01-01', files: [] }]
    expect(filterDateGroupsByDays(withEpoch, 7).map((g) => g.date)).toEqual([d0, d2, d6])
    const fixedNow = new Date(2026, 10, 30, 12, 0, 0)
    const dayGroup = (date: string): DateGroup => ({ date, files: [] })
    expect(filterDateGroupsByDays([dayGroup('2026-11-29')], 1, fixedNow).map((g) => g.date)).toEqual([
      '2026-11-29'
    ])
    expect(
      filterDateGroupsByDays(['2026-11-30', '2026-11-29'].map(dayGroup), 1, fixedNow).map(
        (g) => g.date
      )
    ).toEqual(['2026-11-30'])
    expect(parseDateSearchToken('2026-12-18')).toBe('2026-12-18')
    expect(parseDateSearchToken('20261218')).toBe('2026-12-18')
    expect(parseDateSearchToken('2026/12')).toBe('2026-12')
    expect(parseDateSearchToken('12-5')).toBe('-12-05')
    expect(parseDateSearchToken('12/18')).toBe('-12-18')
    expect(parseDateSearchToken('1401')).toBeNull()
    expect(parseDateSearchToken('error')).toBeNull()
    expect(
      filterDateGroupsByDays(
        ['2026-11-23', '2026-11-17', '2026-11-16'].map(dayGroup),
        7,
        fixedNow
      ).map((g) => g.date)
    ).toEqual(['2026-11-23', '2026-11-17'])

    const progressEvents: GlobalSearchProgress[] = []
    const res = await source.globalSearch(
      {
        searchId: 'gs-1',
        query: 'db_timeout',
        excludeTerms: ['healthcheck'],
        levels: ['ERRO'],
        days: 30,
        includeGzip: true
      },
      groups,
      { ...gsOpts, onProgress: (p) => progressEvents.push(p) }
    )
    expect(res.days).toBe(7)
    expect(res.totalHits).toBe(4)
    expect(res.entries.some((e) => /ancient_should_not_appear|healthcheck/.test(e.message))).toBe(false)
    expect(res.entries[0].sourceFile).toBe(`archive-${d6}.log.gz`)
    expect(res.entries[res.entries.length - 1].sourceFile).toBe(`service-${d0}.log`)
    expect(progressEvents.length).toBeGreaterThanOrEqual(3)

    const dirRes = await source.globalSearch(
      { searchId: 'gs-2', query: 'db_timeout', days: 7, directory: 'api' },
      groups,
      gsOpts
    )
    expect(dirRes.totalHits).toBe(1)
    expect(dirRes.entries[0].sourceFile).toBe(`api/gateway-${d2}.log`)

    const noGzipRes = await source.globalSearch(
      { searchId: 'gs-3', query: 'db_timeout', days: 7 },
      groups,
      gsOpts
    )
    expect(noGzipRes.entries.some((e) => e.message.includes('archived_hit'))).toBe(false)
    source.close()
  })

  it('stops at the total hit cap, per-file cap and scan budget', async () => {
    const files = [1, 2, 3, 4, 5].map((n) => mkFile(`f${n}.log`, 10 * MB))
    const capped = await runFake(files, async ({ file, maxMatches }) =>
      mkResult(Array.from({ length: maxMatches }, (_, i) => mkEntry(file.relativePath, 'boom', undefined, i + 1)), true)
    )
    expect(capped.totalHits).toBe(200)
    expect(capped.scannedFiles).toBe(4)
    expect(capped.truncatedReason).toBe('max_matches')

    const perFile = await runFake(files.slice(0, 1), async ({ file }) =>
      mkResult([mkEntry(file.relativePath, 'boom')], true)
    )
    expect(perFile.truncatedReason).toBe('per_file')

    // Oversized file is tail-sampled (8 MB counted), next 10 MB file crosses the 15 MB budget
    const sampled: Record<string, boolean> = {}
    const budget = await runFake(
      [mkFile('huge.log', 512 * MB), ...files],
      async ({ file, sampledTail }) => {
        sampled[file.relativePath] = sampledTail
        return mkResult([])
      },
      { largeFileThresholdBytes: 256 * MB, cumulativeScanBytesBudget: 15 * MB }
    )
    expect(sampled).toEqual({ 'huge.log': true, 'f1.log': false })
    expect(budget.truncatedReason).toBe('budget')
    expect(budget.scannedFiles).toBe(2)
  })

  it('skips per-file timeouts, stops on first timeout when asked, and aborts on other errors', async () => {
    const files = [mkFile('slow.log', MB), mkFile('normal.log', MB)]
    const searchFile: RunGlobalSearchOptions['searchFile'] = async ({ file }) => {
      if (file.relativePath === 'slow.log') throw new RemoteExecTimeoutError(8)
      return mkResult([mkEntry(file.relativePath, 'boom')])
    }
    const skipped = await runFake(files, searchFile)
    expect(skipped.skippedFiles).toBe(1)
    expect(skipped.totalHits).toBe(1)

    const stopped = await runFake(files, searchFile, { stopOnFileTimeout: true })
    expect(stopped.truncatedReason).toBe('budget')
    expect(stopped.totalHits).toBe(0)

    await expect(
      runFake(files, async () => {
        throw new Error('SSH connection unavailable')
      })
    ).rejects.toThrow(/SSH connection unavailable/)
  })

  it('prefilters plain files in one batch and fully searches only hit files', async () => {
    const files = [1, 2, 3, 4, 5].map((n) => mkFile(`f${n}.log`, 1000))
    const batches: string[][] = []
    const searched: string[] = []
    const res = await runFake(
      files,
      async ({ file }) => {
        searched.push(file.relativePath)
        return mkResult([mkEntry(file.relativePath, '设备不存在')])
      },
      {
        prefilterBatch: async (batch) => {
          batches.push(batch.map((f) => f.relativePath))
          return { matchedPaths: new Set(['f2.log']), skippedPaths: new Set(['f1.log']) }
        }
      }
    )
    expect(batches).toEqual([files.map((f) => f.relativePath)])
    expect(searched).toEqual(['f2.log'])
    expect(res.skippedFiles).toBe(1)
    expect(res.scannedFiles).toBe(4)
    expect(res.totalHits).toBe(1)
  })

  it('keeps partial results on user stop, sorts mixed timestamps, and ignores archives past maxFiles', async () => {
    let cancelled = false
    const stopped = await runFake(
      [mkFile('a.log', MB), mkFile('b.log', MB)],
      async ({ file }) => {
        cancelled = true
        return mkResult([mkEntry(file.relativePath, 'boom')], true)
      },
      { isUserCancelled: () => cancelled }
    )
    expect(stopped.truncatedReason).toBe('cancelled')
    expect(stopped.totalHits).toBe(1)
    expect(stopped.fileSummaries[0]?.truncated).toBe(true)

    // ISO 'T' and space separators sort chronologically instead of by ASCII
    const d0 = ymdOffset(0)
    const sorted = await runFake([mkFile('space.log', MB), mkFile('iso.log', MB)], async ({ file }) =>
      mkResult([
        file.relativePath === 'space.log'
          ? mkEntry('space.log', 'later', `${d0} 10:00:00`)
          : mkEntry('iso.log', 'earlier', `${d0}T08:00:00.000+08:00`)
      ])
    )
    expect(sorted.entries.map((e) => e.message)).toEqual(['earlier', 'later'])

    const archivePastCap = await runGlobalSearch(
      { searchId: 'gs', query: 'boom', days: 7, includeGzip: true },
      mkGroups([mkFile('a.log', 256), mkFile('big.log.gz', 80 * MB)]),
      { ...gsOpts, engine: 'local', maxFiles: 1, timeBudgetMs: 15_000, searchFile: async () => mkResult([]) }
    )
    expect(archivePastCap.skippedFiles).toBe(0)
  })

  it('local search folds Unicode case, caps .gz decompression, and stops mid-file', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-gs-local-'))
    tmpDirs.push(dir)
    const d0 = ymdOffset(0)
    fs.writeFileSync(
      path.join(dir, `unicode-${d0}.log`),
      `${d0} 11:00:00 [ERRO] ПРИВЕТ_МИР CAFÉ_AUTH\n${d0} 11:00:01 [ERRO] ПРИВЕТ_МИР second_hit\n`
    )
    const filler = `${d0} 12:00:00 [INFO] ${'z'.repeat(512)}\n`.repeat(2000)
    fs.writeFileSync(path.join(dir, `stream-${d0}.log`), filler + `${d0} 12:59:59 [ERRO] late_eof_needle\n`)
    // Last match sits right before the 32 MB decompression cap and must still be flushed
    const padLine = `${d0} 00:00:00 [INFO] ${'x'.repeat(1000)}\n`
    const padCount = Math.floor((32 * MB - 120) / Buffer.byteLength(padLine))
    fs.writeFileSync(
      path.join(dir, `huge-${d0}.log.gz`),
      zlib.gzipSync(
        Buffer.from(padLine.repeat(padCount) + `${d0} 00:00:01 [ERRO] gz_tail_boundary_hit\n` + padLine.repeat(200))
      )
    )

    const source = new LocalLogSource(dir)
    try {
      const file = `unicode-${d0}.log`
      expect((await source.search({ file, query: 'привет_мир' })).totalHits).toBe(2)
      expect((await source.search({ file, query: 'привет_мир', caseSensitive: true })).totalHits).toBe(0)

      const streamRes = await source.search(
        { file: `stream-${d0}.log`, query: 'late_eof_needle' },
        { shouldStop: () => true, maxDecompressedBytes: 0 }
      )
      expect(streamRes.totalHits).toBe(0)
      expect(streamRes.budgetCapped).toBe(true)

      const gzRes = await source.globalSearch(
        { searchId: 'gs-gz-cap', query: 'gz_tail_boundary_hit', days: 7, includeGzip: true },
        await source.listFiles(),
        gsOpts
      )
      expect(gzRes.truncatedReason).toBe('budget')
      expect(gzRes.totalHits).toBe(1)
    } finally {
      source.close()
    }
  })

  it('SessionManager reuses the listed files and honors cancel during listing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-sm-gs-'))
    tmpDirs.push(dir)
    const logDir = path.join(dir, 'logs')
    fs.mkdirSync(logDir)
    const d0 = ymdOffset(0)
    fs.writeFileSync(path.join(logDir, `app-${d0}.log`), `${d0} 10:00:00 [ERRO] db_timeout\n`)
    const sm = new SessionManager(
      new KnownHostsStore(path.join(dir, 'known_hosts.json')),
      new ProfileStore(path.join(dir, 'profiles.json'), {
        isEncryptionAvailable: () => false,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8')
      })
    )
    try {
      await sm.connect({ mode: 'local', host: '', port: 22, username: '', logDirs: [logDir] })
      const res = await sm.globalSearch({ searchId: 'sm-1', query: 'db_timeout', days: 99 })
      expect(res.days).toBe(7)
      expect(res.totalHits).toBe(1)

      ;(sm as unknown as { fileListCache: unknown }).fileListCache = null
      const pending = sm.globalSearch({ searchId: 'sm-2', query: 'db_timeout', days: 7 })
      sm.cancelGlobalSearch()
      const cancelled = await pending
      expect(cancelled.truncatedReason).toBe('cancelled')
      expect(cancelled.scannedFiles).toBe(0)
    } finally {
      sm.dispose()
    }
  })

  it('binary-searches local logs by timestamp, supports bidirectional pagination, and rejects .gz', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-timejump-local-'))
    tmpDirs.push(dir)
    const pad = 'x'.repeat(240)
    const lines: string[] = []
    // ~720 KB file spanning 08:00:00 .. 19:59:00 with an interleaved multiline stack
    for (let i = 0; i < 2400; i++) {
      const sec = 8 * 3600 + i * 18
      const hh = String(Math.floor(sec / 3600)).padStart(2, '0')
      const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0')
      const ss = String(sec % 60).padStart(2, '0')
      lines.push(`2026-12-01 ${hh}:${mm}:${ss} [INFO] seq=${i} payload=${pad}`)
      if (i === 1200) {
        lines.push('  at OrderService.submit (/app/order.ts:42:10)')
        lines.push('  at Router.handle (/app/router.ts:88:4)')
      }
    }
    fs.writeFileSync(path.join(dir, 'big-2026-12-01.log'), lines.join('\n') + '\n')
    fs.writeFileSync(path.join(dir, 'raw-2026-12-01.log'), 'plain text without timestamps\n'.repeat(200))
    fs.writeFileSync(path.join(dir, 'arc-2026-12-01.log.gz'), zlib.gzipSync('2026-12-01 10:00:00 [INFO] hi\n'))

    // Cross-midnight file (23:00:00 -> 01:59:42)
    const midnightLines: string[] = []
    for (let i = 0; i < 600; i++) {
      const sec = (23 * 3600 + i * 18) % 86400
      const day = sec >= 23 * 3600 ? '2026-11-30' : '2026-12-01'
      const hh = String(Math.floor(sec / 3600)).padStart(2, '0')
      const mm = String(Math.floor((sec % 3600) / 60)).padStart(2, '0')
      const ss = String(sec % 60).padStart(2, '0')
      midnightLines.push(`${day} ${hh}:${mm}:${ss} [INFO] mseq=${i} ${pad}`)
    }
    fs.writeFileSync(path.join(dir, 'midnight.log'), midnightLines.join('\n') + '\n')

    const source = new LocalLogSource(dir)
    try {
      // 1. Mid-file binary search to 14:00:00 (seq=1200)
      const mid = await source.jumpToTime({
        file: 'big-2026-12-01.log',
        targetSeconds: 14 * 3600,
        limitBytes: 64 * 1024
      })
      expect(mid.status).toBe('matched')
      expect(mid.entries.length).toBeGreaterThan(0)
      expect(mid.hasMoreBefore).toBe(true)
      expect(mid.hasMoreAfter).toBe(true)
      expect(mid.fileTimeSpan).toEqual({ start: '08:00:00', end: '19:59:42' })
      const focused = mid.entries.find((e) => e.id === mid.focusEntryId)
      expect(focused).toBeDefined()
      expect(focused!.displayTime).toBe('14:00:00')

      // 2. Forward pagination resumes on exact line boundary with knownStartLine (including trailing blank lines)
      const nextChunk = await source.readChunk({
        file: 'big-2026-12-01.log',
        offset: mid.endOffset,
        limitBytes: 64 * 1024,
        fromEnd: false,
        knownStartLine: mid.endLine + 1
      })
      expect(nextChunk.startLine).toBe(mid.endLine + 1)
      expect(nextChunk.entries[0].startLine).toBe(mid.endLine + 1)

      const blankLines = [
        '2026-12-01 10:00:00 [INFO] line-1',
        '2026-12-01 10:00:01 [INFO] line-2',
        '',
        '',
        '2026-12-01 10:00:02 [INFO] line-5',
        '2026-12-01 10:00:03 [INFO] line-6'
      ]
      fs.writeFileSync(path.join(dir, 'blanks.log'), blankLines.join('\n') + '\n')
      const blankCutoff = Buffer.byteLength(blankLines.slice(0, 4).join('\n') + '\n', 'utf8')
      const b1 = await source.readChunk({
        file: 'blanks.log',
        offset: 0,
        limitBytes: blankCutoff,
        fromEnd: false
      })
      expect(b1.entries[b1.entries.length - 1].endLine).toBe(2)
      expect(b1.endLine).toBe(4)
      const b2 = await source.readChunk({
        file: 'blanks.log',
        offset: b1.endOffset,
        limitBytes: 4096,
        fromEnd: false,
        knownStartLine: b1.endLine + 1
      })
      expect(b2.startLine).toBe(5)
      expect(b2.entries[0].startLine).toBe(5)

      // 3. Skip line count mode produces approximateLineNumbers with non-colliding IDs
      const approx = await source.readChunk({
        file: 'big-2026-12-01.log',
        offset: mid.startOffset,
        limitBytes: 32 * 1024,
        fromEnd: false,
        skipLineCount: true
      })
      expect(approx.approximateLineNumbers).toBe(true)
      expect(approx.startLine).toBe(0)
      expect(approx.entries[0].startLine).toBe(0)

      // 4. Boundary statuses: before_start / after_end / no_timestamps / .gz rejected
      const before = await source.jumpToTime({
        file: 'big-2026-12-01.log',
        targetSeconds: 6 * 3600,
        limitBytes: 64 * 1024
      })
      expect(before.status).toBe('before_start')
      expect(before.startOffset).toBe(0)

      const after = await source.jumpToTime({
        file: 'big-2026-12-01.log',
        targetSeconds: 22 * 3600,
        limitBytes: 64 * 1024
      })
      expect(after.status).toBe('after_end')
      expect(after.hasMoreAfter).toBe(false)

      const noTs = await source.jumpToTime({
        file: 'raw-2026-12-01.log',
        targetSeconds: 12 * 3600,
        limitBytes: 32 * 1024
      })
      expect(noTs.status).toBe('no_timestamps')

      await expect(
        source.jumpToTime({ file: 'arc-2026-12-01.log.gz', targetSeconds: 10 * 3600 })
      ).rejects.toThrow(/\.gz|压缩|compressed/i)

      // 5. Cross-midnight file accurately lands on 00:30:00 on day 2, 23:30 on day 1, and treats 12:00 as after_end
      const cross = await source.jumpToTime({
        file: 'midnight.log',
        targetSeconds: 30 * 60,
        limitBytes: 48 * 1024
      })
      expect(cross.status).toBe('matched')
      const crossFocus = cross.entries.find((e) => e.id === cross.focusEntryId)
      expect(crossFocus?.displayTime).toBe('00:30:00')

      const crossMidday = await source.jumpToTime({
        file: 'midnight.log',
        targetSeconds: 12 * 3600,
        limitBytes: 48 * 1024
      })
      expect(crossMidday.status).toBe('after_end')
    } finally {
      source.close()
    }
  })

  it('supports scanning, reading, global searching, and tracing across multiple local directories', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-local-multidir-'))
    tmpDirs.push(root)
    const dirA = path.join(root, 'order', 'logs')
    const dirB = path.join(root, 'payment', 'logs')
    const dirC = path.join(root, 'nginx')
    fs.mkdirSync(path.join(dirA, 'service'), { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    fs.mkdirSync(dirC, { recursive: true })

    const today = ymdOffset(0)
    const traceId = 'tr-multi-99887766'
    fs.writeFileSync(
      path.join(dirA, 'service', `${today}.log`),
      `${today} 10:00:01.000 [INFO] [${traceId}] order created\n`,
      'utf8'
    )
    fs.writeFileSync(
      path.join(dirB, `${today}.log`),
      `${today} 10:00:02.000 [ERRO] [${traceId}] payment failed: multi_root_needle\n`,
      'utf8'
    )
    fs.writeFileSync(
      path.join(dirC, `access-${today}.log`),
      `${today} 10:00:03.000 [HTTP] POST /pay 500 multi_root_needle\n`,
      'utf8'
    )

    const source = new LocalLogSource([dirA, dirB, dirC])
    try {
      const groups = await source.listFiles()
      const allFiles = groups.flatMap((g) => g.files)
      expect(allFiles.map((f) => f.relativePath).sort()).toEqual([
        `nginx/access-${today}.log`,
        `order·logs/service/${today}.log`,
        `payment·logs/${today}.log`
      ])

      const chunkA = await source.readChunk({
        file: `order·logs/service/${today}.log`,
        fromEnd: true
      })
      expect(chunkA.entries[0].message).toContain('order created')

      const gsAll = await source.globalSearch(
        { searchId: 'md-1', query: 'multi_root_needle', days: 7 },
        groups,
        { shouldAbort: () => false, isUserCancelled: () => false }
      )
      expect(gsAll.totalHits).toBe(2)

      const gsFiltered = await source.globalSearch(
        { searchId: 'md-2', query: 'multi_root_needle', days: 7, directory: 'nginx' },
        groups,
        { shouldAbort: () => false, isUserCancelled: () => false }
      )
      expect(gsFiltered.totalHits).toBe(1)
      expect(gsFiltered.fileSummaries[0].file).toBe(`nginx/access-${today}.log`)

      const traceRes = await source.traceSearch({
        traceId,
        files: allFiles.map((f) => f.relativePath)
      })
      expect(traceRes.entries).toHaveLength(2)
      expect(traceRes.entries.map((e) => e.sourceFile).sort()).toEqual([
        `order·logs/service/${today}.log`,
        `payment·logs/${today}.log`
      ])
    } finally {
      source.close()
    }

    // Strict validation: missing directory or non-directory file in multi-dir mode fails clearly
    const missingDir = path.join(root, 'missing-service-logs')
    const badMissing = new LocalLogSource([dirA, missingDir])
    await expect(badMissing.listFiles()).rejects.toThrow(missingDir)

    const filePath = path.join(dirB, `${today}.log`)
    const badFile = new LocalLogSource([dirA, filePath])
    await expect(badFile.listFiles()).rejects.toThrow(filePath)
  })

  it('isolates date-bearing mount labels from date grouping and collapses equivalent dirs in SessionManager', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-local-date-label-'))
    tmpDirs.push(root)
    const datedMount = path.join(root, 'release-2025-01-01', 'logs')
    const plainMount = path.join(root, 'release-2025-02-01', 'logs')
    fs.mkdirSync(path.join(datedMount, '2026-11-26'), { recursive: true })
    fs.mkdirSync(plainMount, { recursive: true })

    const today = ymdOffset(0)
    fs.writeFileSync(path.join(datedMount, `app-${today}.log`), `${today} 09:00:00 [INFO] dated\n`, 'utf8')
    fs.writeFileSync(path.join(datedMount, 'app.log'), `${today} 09:01:00 [INFO] mtime-based\n`, 'utf8')
    fs.writeFileSync(path.join(datedMount, '2026-11-26', 'sub.log'), '2026-11-26 09:00:00 [INFO] inner-date\n', 'utf8')
    fs.writeFileSync(path.join(plainMount, `${today}.log`), `${today} 09:02:00 [INFO] plain\n`, 'utf8')

    const source = new LocalLogSource([datedMount, plainMount])
    try {
      const groups = await source.listFiles()
      const byRel = new Map(groups.flatMap((g) => g.files).map((f) => [f.relativePath, f.date]))
      expect(byRel.get(`release-2025-01-01·logs/app-${today}.log`)).toBe(today)
      expect(byRel.get('release-2025-01-01·logs/app.log')).toBe(today)
      expect(byRel.get('release-2025-01-01·logs/2026-11-26/sub.log')).toBe('2026-11-26')
    } finally {
      source.close()
    }

    const smDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-sm-dedupe-'))
    tmpDirs.push(smDir)
    const sm = new SessionManager(
      new KnownHostsStore(path.join(smDir, 'kh.json')),
      new ProfileStore(path.join(smDir, 'profiles.json'), {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8')
      })
    )
    try {
      const dupInput = {
        mode: 'local' as const,
        host: '',
        port: 22,
        username: '',
        logDirs: [plainMount, `${plainMount}${path.sep}`]
      }
      const tested = await sm.testConnection(dupInput)
      expect(tested.ok).toBe(true)
      expect(tested.message).not.toMatch(/2 个目录|All 2 directories/)

      const status = await sm.connect(dupInput)
      expect(status.logDirs).toEqual([path.resolve(plainMount)])
    } finally {
      sm.disconnect()
    }
  })

  it('honors caller-supplied tailId for synchronous initial snapshots and sorts mixed-format trace timestamps chronologically', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-tailid-trace-'))
    tmpDirs.push(dir)

    const traceId = 'tr9988aabb112233'
    // Mixed timestamp formats across two files: ISO `T` (earlier) vs space-separated (later)
    fs.writeFileSync(
      path.join(dir, 'service-2026-12-09.log'),
      [
        `2026-12-09T13:10:39.980+08:00 [INFO] {${traceId}} step-1 received request`,
        `2026-12-09T13:10:40.420+08:00 [ERRO] {${traceId}} step-4 failed dispatch`
      ].join('\n') + '\n',
      'utf8'
    )
    fs.writeFileSync(
      path.join(dir, 'mqtt-2026-12-09.log'),
      [
        `2026-12-09 13:10:40.090 [INFO] {${traceId}} step-2 publish mqtt`,
        `2026-12-09 13:10:40.290 [ERRO] {${traceId}} step-3 mqtt ack timeout`
      ].join('\n') + '\n',
      'utf8'
    )

    const source = new LocalLogSource(dir)
    try {
      const trace = await source.traceSearch({
        traceId,
        files: ['mqtt-2026-12-09.log', 'service-2026-12-09.log']
      })
      expect(trace.entries.map((e) => e.displayTime)).toEqual([
        '13:10:39.980',
        '13:10:40.090',
        '13:10:40.290',
        '13:10:40.420'
      ])
    } finally {
      source.close()
    }

    // SessionManager.startTail uses caller-supplied tailId so synchronous initial entries match immediately
    const smDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-sm-tailid-'))
    tmpDirs.push(smDir)
    const sm = new SessionManager(
      new KnownHostsStore(path.join(smDir, 'kh.json')),
      new ProfileStore(path.join(smDir, 'profiles.json'), {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from(s, 'utf8'),
        decryptString: (b) => b.toString('utf8')
      })
    )
    try {
      await sm.connect({ mode: 'local', host: '', port: 22, username: '', logDirs: [dir] })
      const clientTailId = 'client-preassigned-tail-01'
      const receivedTailIds: string[] = []
      let initialBatchCount = 0
      const res = await sm.startTail(
        { file: 'service-2026-12-09.log', initialLines: 10, tailId: clientTailId },
        (evt) => {
          receivedTailIds.push(evt.tailId)
          if (evt.type === 'entries' && evt.tailId === clientTailId) {
            initialBatchCount += evt.entries?.length ?? 0
          }
        }
      )
      expect(res.tailId).toBe(clientTailId)
      expect(initialBatchCount).toBe(2)
      expect(receivedTailIds.every((id) => id === clientTailId)).toBe(true)
    } finally {
      sm.disconnect()
    }
  })

  it('handles giant single lines linearly, skips bare INFO/CJK headers safely, tail-seeks >8MB files, and skips >16MB tail line count', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-local-perf-'))
    tmpDirs.push(dir)

    // 1. Giant >600 KB single line without newline + bare INFO / CJK info skip vs genuine ERRO with "info" in body
    const giantLine = `2026-12-28 10:00:00 [INFO] payload=${'a'.repeat(650_000)}`
    fs.writeFileSync(
      path.join(dir, 'mixed-2026-12-28.log'),
      [
        giantLine,
        '2026-12-28 10:00:01 INFO bare info line with error=none',
        '2026-12-28 10:00:02 系统/信息 正常信息日志',
        '2026-12-28 10:00:03 ERROR get info failed on worker',
        '2026-12-28 10:00:04 系统/错误 上游连接中断'
      ].join('\n') + '\n',
      'utf8'
    )

    // 2. >8 MB file for tail-seek analyzeFile (early error before 8 MB window must not be scanned; late error must match with exact lineNo)
    const padLine = `2026-12-28 08:00:00 INFO ${'p'.repeat(1000)}\n`
    const padCount = 9000 // ~9.2 MB
    const tailSeekLines = [
      '2026-12-28 07:00:00 ERROR very-early-error-outside-8mb-window\n',
      padLine.repeat(padCount),
      '2026-12-28 23:59:59 ERROR late-tail-error-inside-8mb-window\n'
    ]
    fs.writeFileSync(path.join(dir, 'big-tail-2026-12-28.log'), tailSeekLines.join(''), 'utf8')

    // 3. >16 MB file for startTail skipping full prefix newline count
    const hugePad = `2026-12-28 09:00:00 INFO ${'h'.repeat(1000)}\n`
    fs.writeFileSync(
      path.join(dir, 'huge-tail-2026-12-28.log'),
      hugePad.repeat(17_000) + '2026-12-28 23:59:58 ERROR huge-tail-last-entry\n',
      'utf8'
    )

    const source = new LocalLogSource(dir)
    try {
      const mixedRes = await source.search({
        file: 'mixed-2026-12-28.log',
        query: '',
        levels: ['ERRO'],
        maxMatches: 50
      })
      expect(mixedRes.entries).toHaveLength(2)
      expect(mixedRes.entries[0].message).toContain('get info failed')
      expect(mixedRes.entries[1].message).toContain('上游连接中断')

      const tailReport = await source.analyzeFile({
        file: 'big-tail-2026-12-28.log',
        sampleFrom: 'tail',
        maxEntries: 100
      })
      expect(tailReport.truncated).toBe(true)
      expect(tailReport.errorCount).toBe(1)
      expect(tailReport.clusters[0].title).toContain('late-tail-error-inside-8mb-window')
      expect(tailReport.clusters[0].sampleEntry.startLine).toBe(padCount + 2)

      // startTail on >16 MB skips prefix line scan -> starts from approximate line 1 instead of 17000+
      const tailEntries: number[] = []
      const handle = await source.startTail('huge-tail-2026-12-28.log', 5, {
        onEntries: (es) => tailEntries.push(...es.map((e) => e.startLine)),
        onError: () => {},
        onClose: () => {}
      })
      handle.stop()
      expect(tailEntries.length).toBeGreaterThan(0)
      expect(tailEntries[tailEntries.length - 1]).toBeLessThan(1000)
    } finally {
      source.close()
    }
  })
})
