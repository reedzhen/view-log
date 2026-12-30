import { describe, expect, it } from 'vitest'
import {
  extractDateFromFilename,
  groupFilesByDate,
  isSupportedLogName
} from '../src/main/parser/files'
import {
  overlayMessageHighlights,
  splitBase64Tokens,
  tokenizeLogMessage
} from '../src/shared/messageTokens'
import { analyzeLogEntries } from '../src/main/parser/issueAnalyzer'
import {
  isLogHeaderStart,
  parseGrepContextOutput,
  parseNumberedLines,
  parseRawText
} from '../src/main/parser/logParser'
import { getEntryRawText } from '../src/shared/logEntry'
import { buildTimelineStats } from '../src/shared/timeline'

describe('file date extraction and grouping', () => {
  it('extracts YYYY-MM-DD and YYYYMMDD from filenames and falls back to mtime', () => {
    expect(extractDateFromFilename('2026-11-26.log', 0)).toBe('2026-11-26')
    expect(extractDateFromFilename('error-20261126.log', 0)).toBe('2026-11-26')
    expect(extractDateFromFilename('app_2026_11_24.log.gz', 0)).toBe('2026-11-24')
    const mtime = new Date(2026, 10, 20, 12, 0, 0).getTime()
    expect(extractDateFromFilename('runtime.log', mtime)).toBe('2026-11-20')
  })

  it('groups files by date descending and puts error logs before service logs', () => {
    const groups = groupFilesByDate([
      { relativePath: '2026-11-25.log', size: 100, mtimeMs: 1000 },
      { relativePath: '2026-11-26.log', size: 320, mtimeMs: 2000 },
      { relativePath: 'error-20261126.log', size: 500, mtimeMs: 2000 },
      { relativePath: 'access-20261126.log', size: 800, mtimeMs: 2000 }
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0].date).toBe('2026-11-26')
    expect(groups[0].files.map((f) => f.name)).toEqual([
      'error-20261126.log',
      '2026-11-26.log',
      'access-20261126.log'
    ])
    expect(groups[1].date).toBe('2026-11-25')
  })
})

describe('structured and generic log parser', () => {
  it('parses structured service logs with multi-line Stack traces', () => {
    const sample = [
      '2026-11-26T08:42:01.465+08:00 [WARN] {11112222333344445555666677770002} auth failed: token is empty',
      '2026-11-26T09:29:24.218+08:00 [ERRO] {11112222333344445555666677770001} 媒体文件上传失败 error:上传令牌无效',
      'Stack:',
      '1.  myapp/internal/controller/media.(*MediaController).UploadFile',
      '    /workspace/myapp/internal/controller/media/upload.go:58',
      '',
      '2026-11-26T09:47:13.586+08:00 [INFO] {11112222333344445555666677770003} ok'
    ].join('\n')

    const entries = parseRawText(sample, '2026-11-26.log', 1)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({
      startLine: 1,
      endLine: 1,
      level: 'WARN',
      traceId: '11112222333344445555666677770002',
      displayTime: '08:42:01.465'
    })
    expect(entries[1]).toMatchObject({
      startLine: 2,
      endLine: 5,
      level: 'ERRO',
      traceId: '11112222333344445555666677770001'
    })
    expect(entries[1].stackLines).toHaveLength(3)
    expect(entries[0].stackLines).toBeUndefined()
    expect(entries[0].matchedLines).toBeUndefined()
    expect(getEntryRawText(entries[1])).toBe(
      [
        '2026-11-26T09:29:24.218+08:00 [ERRO] {11112222333344445555666677770001} 媒体文件上传失败 error:上传令牌无效',
        'Stack:',
        '1.  myapp/internal/controller/media.(*MediaController).UploadFile',
        '    /workspace/myapp/internal/controller/media/upload.go:58'
      ].join('\n')
    )
    expect(entries[2].startLine).toBe(7)
    expect(entries[2].level).toBe('INFO')
  })

  it('parses HTTP error logs with method, path, bizCode, and Stack', () => {
    const sample = [
      '2026-11-26T09:29:24.218+08:00 {11112222333344445555666677770001} 200 "POST http api.example.com /api/media/upload HTTP/1.1" 4534.385, 198.51.100.22, "", "", 1413, "上传令牌无效", ""',
      'Stack:',
      '1. 上传令牌无效',
      '   1).  myapp/internal/logic/media.(*MediaService).UploadFile'
    ].join('\n')

    const entries = parseRawText(sample, 'error-20261126.log', 10)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      startLine: 10,
      endLine: 13,
      level: 'ERRO',
      traceId: '11112222333344445555666677770001',
      http: {
        statusCode: 200,
        method: 'POST',
        path: '/api/media/upload',
        clientIp: '198.51.100.22',
        bizCode: '1413',
        bizMessage: '上传令牌无效'
      }
    })
    expect(entries[0].stackLines).toHaveLength(3)
  })

  it('reconstructs full entry and matchedLines from grep -n -B/-A output when hit is inside Stack', () => {
    const grepOut = [
      '1-2026-11-26T08:42:01.465+08:00 [WARN] {11112222333344445555666677770002} unrelated warn',
      '2-2026-11-26T09:29:24.218+08:00 [ERRO] {11112222333344445555666677770001} 媒体文件上传失败',
      '3-Stack:',
      '4-1.  myapp/internal/controller/media.(*MediaController).UploadFile',
      '5:    /workspace/myapp/internal/controller/media/upload.go:58',
      '6-',
      '7-2026-11-26T09:47:13.586+08:00 [INFO] {11112222333344445555666677770003} unrelated info'
    ].join('\n')

    const entries = parseGrepContextOutput(grepOut, '2026-11-26.log')
    expect(entries).toHaveLength(1)
    expect(entries[0].startLine).toBe(2)
    expect(entries[0].matchedLines).toEqual([5])
    expect(entries[0].stackLines).toHaveLength(3)
  })

  it('falls back cleanly on non-timestamped plain log lines', () => {
    const entries = parseRawText('plain line A\nplain line B\n', 'custom.log', 1)
    expect(entries).toHaveLength(2)
    expect(entries[0].level).toBe('RAW')
    expect(entries[1].startLine).toBe(2)
  })

  it('extracts subdirectory metadata and prioritizes service directory in multi-dir roots', () => {
    const groups = groupFilesByDate([
      { relativePath: 'mqtt/2026-11-26.log', size: 966, mtimeMs: 2000 },
      { relativePath: 'sql/2026-11-26.log', size: 15000, mtimeMs: 2000 },
      { relativePath: 'service/2026-11-26.log', size: 49000, mtimeMs: 2000 },
      { relativePath: 'service/error-20261126.log', size: 1200, mtimeMs: 2000 },
      { relativePath: 'asynq/2026-11-25.log', size: 4200, mtimeMs: 1000 }
    ])
    expect(groups).toHaveLength(2)
    expect(groups[0].files.map((f) => `${f.directory}/${f.name}`)).toEqual([
      'service/error-20261126.log',
      'service/2026-11-26.log',
      'mqtt/2026-11-26.log',
      'sql/2026-11-26.log'
    ])
    expect(groups[1].files[0].directory).toBe('asynq')
  })

  it('parses JSONL logs with ctx, embedded Stack, multiline content, and omits redundant jsonFields object', () => {
    const sample = [
      JSON.stringify({
        time: '2026-11-26 14:02:32.947',
        level: 'INFO',
        traceId: '11112222333344445555666677770009',
        ctx: 'NODE2026000001',
        content: '收到业务数据上报: [statusChanged]'
      }),
      JSON.stringify({
        time: '2026-11-26 14:02:30.745',
        content: '\n---|---\n| :8001 | POST | /api/auth/login |\n| :8001 | GET | /api/health |'
      }),
      JSON.stringify({
        time: '2026-11-26 14:03:01.100',
        level: 'ERRO',
        traceId: '11112222333344445555666677770009',
        content: '文件上传失败\nStack:\n1. myapp/internal/logic.Upload\n   /app/upload.go:88'
      })
    ].join('\n')

    const entries = parseRawText(sample, 'worker/2026-11-26.log', 1)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({
      isJson: true,
      level: 'INFO',
      displayTime: '14:02:32.947',
      traceId: '11112222333344445555666677770009',
      ctx: 'NODE2026000001',
      message: '收到业务数据上报: [statusChanged]'
    })
    expect('jsonFields' in entries[0]).toBe(false)
    expect(entries[1].isJson).toBe(true)
    expect(entries[1].level).toBe('INFO')
    expect(entries[1].multilineBody?.length).toBe(3)
    expect(entries[2].level).toBe('ERRO')
    expect(entries[2].stackLines).toEqual([
      'Stack:',
      '1. myapp/internal/logic.Upload',
      '   /app/upload.go:88'
    ])
  })

  it('applies the HTTP summary to JSON content carrying the plain-text HTTP body', () => {
    const httpContent = (status: number, path: string, biz: string, bizMsg: string): string =>
      `${status} "POST https api.example.com ${path} HTTP/1.1" 742705.145, 198.51.100.40, "https://example.com/", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", ${biz}, "${bizMsg}", ""`
    const sample = [
      JSON.stringify({
        time: '2026-11-30 17:28:40.097',
        level: 'ERRO',
        traceId: '11112222333344445555666677770010',
        content: `${httpContent(200, '/api/auth/mini-phone-login', '1008', '该手机号未开通员工账号')}\nStack:\n1. 该手机号未开通员工账号\n   1).  myapp/internal/logic/auth.(*Auth).Login`
      }),
      JSON.stringify({ time: '2026-11-30 17:28:41.000', content: httpContent(200, '/api/project/list', '0', '') }),
      JSON.stringify({ time: '2026-11-30 17:28:42.000', content: httpContent(404, '/api/missing', '0', '') }),
      JSON.stringify({ time: '2026-11-30 17:28:43.000', content: httpContent(502, '/open/device/control', '0', '') }),
      JSON.stringify({
        time: '2026-11-30 17:28:31.041',
        level: 'WARN',
        traceId: '11112222333344445555666677770011',
        content: 'auth failed: token is empty, url: /api/auth/profile'
      })
    ].join('\n')

    const entries = parseRawText(sample, 'service/2026-11-30.log', 1)
    expect(entries).toHaveLength(5)
    expect(entries[0]).toMatchObject({
      isJson: true,
      level: 'ERRO',
      traceId: '11112222333344445555666677770010',
      message: 'POST /api/auth/mini-phone-login -- [1008] 该手机号未开通员工账号',
      http: {
        statusCode: 200,
        method: 'POST',
        path: '/api/auth/mini-phone-login',
        clientIp: '198.51.100.40',
        bizCode: '1008',
        bizMessage: '该手机号未开通员工账号'
      }
    })
    expect(entries[0].stackLines?.[0]).toBe('Stack:')
    // Business code `0` is success: no bizCode, level inferred from status when JSON has no `level`
    expect(entries.slice(1, 4).map((e) => [e.level, e.http?.statusCode, 'bizCode' in e.http!])).toEqual([
      ['HTTP', 200, false],
      ['WARN', 404, false],
      ['ERRO', 502, false]
    ])
    expect(entries[4]).toMatchObject({ level: 'WARN', message: 'auth failed: token is empty, url: /api/auth/profile' })
    expect('http' in entries[4]).toBe(false)
  })

  it('parses Java Log4j/Spring, PHP Laravel, C# Serilog/ASP.NET, Python Traceback, and standalone stack traces', () => {
    const sample = [
      // 1. Java Log4j `[thread]HH:mm:ss  Method: ...` with JSON params (including array `"time":[...]`) + exception + stack
      '[http-nio-8090-exec-10]08:53:29  Method: com.acme.FtpService.load(FtpService.java:98)',
      '{"method":["load"],"path":["/resource/a.jpg"],"time":["1714265607033"]}',
      'java.io.IOException: Error loading file from FTP server',
      '\tat com.acme.FtpService.load(FtpService.java:98)',
      '\tat java.lang.Thread.run(Thread.java:748)',
      // 2. Java Spring Boot / Logback with comma milliseconds & bare level
      '2026-11-27 10:04:00,123  ERROR 12345 --- [main] c.a.OrderService : Order sync failed',
      '\tat com.acme.OrderService.sync(OrderService.java:42)',
      // 3. PHP Laravel / Monolog bracketed timestamp + channel.LEVEL:
      '[2026-11-27 10:05:00] production.ERROR: SQLSTATE[HY000] [2002] Connection refused',
      '#0 /var/www/app/Database.php(42): PDO->__construct()',
      // 4. C# Serilog `[HH:mm:ss ERR]` & spaced timezone
      '[10:06:00 ERR] Payment gateway timeout',
      '2026-11-27 10:06:05.321 +08:00 [WRN] Retry attempt 2',
      // 5. ASP.NET Core console `fail:` prefix
      'fail: MyApp.Workers.InvoiceWorker[0]',
      '      System.InvalidOperationException: Sequence contains no elements',
      // 6. Python logging with comma ms + Traceback
      '2026-11-27 10:07:00,456 - ERROR - app.worker - Failed to parse payload',
      'Traceback (most recent call last):',
      '  File "/app/worker.py", line 88, in handle',
      'ValueError: invalid literal for int()',
      // 7. Go stdlib / Nginx slash date
      '2026/11/27 10:08:00 [error] 102#0: *42 upstream timed out'
    ].join('\n')

    const entries = parseRawText(sample, 'mixed.log', 1)
    expect(entries).toHaveLength(8)

    expect(entries[0]).toMatchObject({
      level: 'ERRO',
      displayTime: '08:53:29',
      ctx: 'http-nio-8090-exec-10'
    })
    expect(entries[0].message).toContain('java.io.IOException: Error loading file from FTP server')
    expect(entries[0].stackLines?.length).toBe(4)

    expect(entries[1]).toMatchObject({
      level: 'ERRO',
      displayTime: '10:04:00.123'
    })
    expect(entries[1].stackLines).toEqual(['\tat com.acme.OrderService.sync(OrderService.java:42)'])

    expect(entries[2]).toMatchObject({
      level: 'ERRO',
      displayTime: '10:05:00',
      ctx: 'production',
      message: 'SQLSTATE[HY000] [2002] Connection refused'
    })
    expect(entries[2].stackLines).toEqual(['#0 /var/www/app/Database.php(42): PDO->__construct()'])

    expect(entries[3]).toMatchObject({ level: 'ERRO', displayTime: '10:06:00', message: 'Payment gateway timeout' })
    expect(entries[4]).toMatchObject({ level: 'WARN', displayTime: '10:06:05.321', message: 'Retry attempt 2' })
    expect(entries[5]).toMatchObject({ level: 'ERRO' })
    expect(entries[6]).toMatchObject({ level: 'ERRO', displayTime: '10:07:00.456' })
    expect(entries[6].stackLines?.length).toBe(3)
    expect(entries[7]).toMatchObject({ level: 'ERRO', displayTime: '10:08:00' })
  })

  it('folds standalone timeless Java/Python stack traces and orphan mid-stack slices instead of exploding into RAW lines', () => {
    const raw = [
      '\tat redis.clients.jedis.Connection.connect(Connection.java:184)',
      '\tat java.net.Socket.connect(Unknown Source)',
      'Caused by: java.net.SocketTimeoutException: connect timed out',
      '\t... 78 more',
      'java.lang.NullPointerException: missing key',
      '\tat com.acme.Cache.get(Cache.java:51)',
      'Traceback (most recent call last):',
      '  File "/app/main.py", line 12, in run',
      'RuntimeError: boom'
    ].join('\n')

    const entries = parseRawText(raw, 'globleErrorLog.log', 1)
    expect(entries.every((e) => e.level === 'ERRO')).toBe(true)
    expect(entries).toHaveLength(3)
    expect(entries[0].stackLines?.length).toBe(3)
    expect(entries[1].message).toBe('java.lang.NullPointerException: missing key')
    expect(entries[1].stackLines).toEqual(['\tat com.acme.Cache.get(Cache.java:51)'])
    expect(entries[2].message).toBe('Traceback (most recent call last):')
    expect(entries[2].stackLines?.length).toBe(2)
  })

  it('preserves exact endLine when blank lines immediately follow a log header before stack lines', () => {
    const entries = parseNumberedLines(
      [
        { lineNo: 10, text: '2026-11-27 10:00:00.000 [ERRO] database failure' },
        { lineNo: 11, text: '' },
        { lineNo: 12, text: '  at com.acme.Repo.query(Repo.java:88)', isMatch: true },
        { lineNo: 13, text: '' }
      ],
      'app.log'
    )
    expect(entries).toHaveLength(1)
    expect(entries[0].startLine).toBe(10)
    expect(entries[0].endLine).toBe(12)
    expect(entries[0].matchedLines).toEqual([12])
  })

  it('recognizes rotated .gz filenames without .log. while rejecting .tar.gz and .tgz archives', () => {
    expect(isSupportedLogName('syslog.1.gz')).toBe(true)
    expect(isSupportedLogName('messages-20261126.gz')).toBe(true)
    expect(isSupportedLogName('access-20261126.gz')).toBe(true)
    expect(isSupportedLogName('error-2026-11-26.gz')).toBe(true)
    expect(isSupportedLogName('backup-20261126.tar.gz')).toBe(false)
    expect(isSupportedLogName('app.log.tar.gz')).toBe(false)
    expect(isSupportedLogName('bundle.tgz')).toBe(false)

    const groups = groupFilesByDate([
      { relativePath: 'syslog-20261126.gz', size: 2048, mtimeMs: 1000 },
      { relativePath: 'access-20261126.gz', size: 4096, mtimeMs: 1000 },
      { relativePath: 'error-20261126.gz', size: 1024, mtimeMs: 1000 }
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0].files.map((f) => [f.name, f.category, f.isGzip])).toEqual([
      ['error-20261126.gz', 'error', true],
      ['syslog-20261126.gz', 'service', true],
      ['access-20261126.gz', 'access', true]
    ])
  })

  it('parses Nginx/Apache Common & Combined Access Logs (IPv4/IPv6/vhost/trace_id) and feeds TimelineSparkline', () => {
    const sample = [
      '198.51.100.12 - - [27/Nov/2026:10:04:00 +0800] "POST /api/v1/orders?id=123 HTTP/1.1" 502 157 "https://example.com" "curl/8.4.0" request_id=9f8e7d6c5b4a3210',
      '2001:db8::1 - alice [27/Nov/2026:10:05:12 +0800] "GET /missing HTTP/2.0" 404 - "-" "Mozilla/5.0"',
      'api.example.com:443 10.0.0.8 - - [27/Nov/2026:10:06:30 +0800] "GET /health HTTP/1.1" 200 12',
      '10.0.0.9 - - [27/Nov/2026:10:07:00 +0800] "-" 400 0 "-" "-"'
    ].join('\n')

    const lines = sample.split('\n')
    expect(lines.every((l) => isLogHeaderStart(l))).toBe(true)

    const entries = parseRawText(sample, 'access.log', 1)
    expect(entries).toHaveLength(4)
    expect(entries[0]).toMatchObject({
      level: 'ERRO',
      timestamp: '2026-11-27T10:04:00+08:00',
      displayTime: '10:04:00',
      traceId: '9f8e7d6c5b4a3210',
      http: {
        statusCode: 502,
        method: 'POST',
        path: '/api/v1/orders?id=123',
        clientIp: '198.51.100.12'
      }
    })
    expect(entries[1]).toMatchObject({
      level: 'WARN',
      displayTime: '10:05:12',
      http: {
        statusCode: 404,
        method: 'GET',
        path: '/missing',
        clientIp: '2001:db8::1'
      }
    })
    expect(entries[2]).toMatchObject({
      level: 'HTTP',
      displayTime: '10:06:30',
      http: {
        statusCode: 200,
        method: 'GET',
        path: '/health',
        clientIp: '10.0.0.8'
      }
    })
    expect(entries[3]).toMatchObject({
      level: 'WARN',
      http: { statusCode: 400, method: '', path: '-' }
    })

    const timeline = buildTimelineStats(entries)
    expect(timeline).not.toBeNull()
    expect(timeline?.totalErro).toBe(1)
    expect(timeline?.totalWarn).toBe(2)
  })

  it('parses logfmt lines (quotes, escapes, epoch ts, trace_id, embedded stack) without false positives on plain key=value text', () => {
    const sample = [
      'time=2026-11-27T10:04:00.123Z level=error service=order-api trace_id=11112222333344445555666677770002 msg="database \\"primary\\" timeout" err="dial tcp 10.0.0.5:5432: i/o timeout" retries=3',
      'ts=1732673040 lvl=warn caller=handler.go:42 msg="slow query" duration=1520ms',
      't=2026-11-27T10:05:00+08:00 lvl=eror component=worker msg="panic recovered" stack="goroutine 1:\\n/app/worker.go:88"',
      'foo=bar baz=123',
      'plain text with key=value in middle'
    ].join('\n')

    const rawLines = sample.split('\n')
    expect(isLogHeaderStart(rawLines[0])).toBe(true)
    expect(isLogHeaderStart(rawLines[1])).toBe(true)
    expect(isLogHeaderStart(rawLines[2])).toBe(true)
    // Missing log signature (no time/level) or unkeyed prose must NOT trigger logfmt
    expect(isLogHeaderStart(rawLines[3])).toBe(false)
    expect(isLogHeaderStart(rawLines[4])).toBe(false)

    const entries = parseRawText(rawLines.slice(0, 3).join('\n'), 'app.log', 1)
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({
      level: 'ERRO',
      displayTime: '10:04:00.123',
      ctx: 'order-api',
      traceId: '11112222333344445555666677770002'
    })
    expect(entries[0].message).toBe(
      'database "primary" timeout: dial tcp 10.0.0.5:5432: i/o timeout retries=3'
    )
    expect(entries[1]).toMatchObject({
      level: 'WARN',
      ctx: 'handler.go:42',
      message: 'slow query duration=1520ms'
    })
    expect(entries[1].displayTime).toMatch(/^\d{2}:\d{2}:\d{2}\.000$/)
    expect(entries[2]).toMatchObject({
      level: 'ERRO',
      startLine: 3,
      endLine: 3,
      ctx: 'worker',
      message: 'panic recovered'
    })
    expect(entries[2].stackLines).toEqual(['Stack:', 'goroutine 1:', '/app/worker.go:88'])
    // Single-line embedded stack must export verbatim rawHeader without duplicating stackLines
    expect(getEntryRawText(entries[2])).toBe(rawLines[2])

    const nonLogfmt = parseRawText(rawLines.slice(3).join('\n'), 'plain.log', 1)
    expect(nonLogfmt.every((e) => e.level === 'RAW')).toBe(true)
  })

  it('omits empty optional keys for Structured Clone and caps cluster sample stacks', () => {
    const plain = parseRawText('2026-11-27 10:00:00.000 [INFO] simple healthcheck ok', 'app.log', 1)
    expect(plain).toHaveLength(1)
    // Ensure undefined optional keys are not allocated as own enumerable slots
    expect(Object.keys(plain[0]).sort()).toEqual(
      [
        'displayTime',
        'endLine',
        'id',
        'level',
        'message',
        'rawHeader',
        'sourceFile',
        'startLine',
        'timestamp'
      ].sort()
    )

    const grepParsed = parseGrepContextOutput(
      ['10:2026-11-27 10:02:00.000 [ERRO] boom', '11-java.lang.RuntimeException: boom'].join('\n'),
      'svc.log'
    )
    const deepEntry = {
      ...grepParsed[0],
      stackLines: Array.from({ length: 150 }, (_, i) => `\tat pkg.Frame.f${i}(Frame.java:${i + 1})`)
    }
    const report = analyzeLogEntries('svc.log', [deepEntry], { truncated: false })
    expect(report.clusters).toHaveLength(1)
    expect('matchedLines' in report.clusters[0].sampleEntry).toBe(false)
    expect(report.clusters[0].sampleEntry.stackLines).toHaveLength(121)
    expect(report.clusters[0].sampleEntry.stackLines?.[120]).toContain('30 more lines')
  })

  it('parses sequence-prefixed ring logs (calibrated & uncalibrated) and compact [module]level logs', () => {
    const sample = [
      '#1 时间未校准 · 开机 00:00:20 启动/信息 启动 SampleNode 1.2.0 (10200)',
      '#3 时间未校准 · 开机 00:00:21 系统/警告 上次恢复记录 pending=true reason=none',
      '#4 2026-11-27 08:21:06 系统/信息 配置: /var/lib/demo/config/B/runtime.bin',
      '状态文件: /var/lib/demo/data/node.state',
      '#39 2026-11-27 08:21:09 任务/错误 任务通道异常: 上游接口超时',
      '#271 2026-11-27 15:09:11 指标/警告 指标校准 reset=0 pending=0（不自动补偿）',
      '2026-11-27 08:34:46[网络]warn连接断开，进入重连退避',
      '2026-11-27 08:34:46[网络]error连接未就绪，失败于会话读写',
      '2026-11-27 08:35:17[指标]info任务事件 seq=236 action=done batch=1024'
    ].join('\n')

    const entries = parseRawText(sample, 'NODE001_ring_20261127.log', 1)
    expect(entries).toHaveLength(8)

    expect(entries[0]).toMatchObject({
      level: 'INFO',
      ctx: '启动',
      displayTime: '+00:00:20',
      timestamp: '时间未校准 · 开机 00:00:20',
      message: '启动 SampleNode 1.2.0 (10200)'
    })
    expect(entries[1]).toMatchObject({
      level: 'WARN',
      ctx: '系统',
      displayTime: '+00:00:21'
    })
    expect(entries[2]).toMatchObject({
      startLine: 3,
      endLine: 4,
      level: 'INFO',
      ctx: '系统',
      displayTime: '08:21:06',
      message: '配置: /var/lib/demo/config/B/runtime.bin',
      stackLines: ['状态文件: /var/lib/demo/data/node.state']
    })
    expect(entries[3]).toMatchObject({
      level: 'ERRO',
      ctx: '任务',
      displayTime: '08:21:09',
      message: '任务通道异常: 上游接口超时'
    })
    expect(entries[4]).toMatchObject({
      level: 'WARN',
      ctx: '指标',
      displayTime: '15:09:11'
    })
    expect(entries[5]).toMatchObject({
      level: 'WARN',
      ctx: '网络',
      displayTime: '08:34:46',
      message: '连接断开，进入重连退避'
    })
    expect(entries[6]).toMatchObject({
      level: 'ERRO',
      ctx: '网络',
      displayTime: '08:34:46',
      message: '连接未就绪，失败于会话读写'
    })
    expect(entries[7]).toMatchObject({
      level: 'INFO',
      ctx: '指标',
      displayTime: '08:35:17',
      message: '任务事件 seq=236 action=done batch=1024'
    })

    // Header start detector matches new formats without falsely matching PHP `#0 /path` frames
    expect(isLogHeaderStart('#271 2026-11-27 15:09:11 指标/警告 指标校准')).toBe(true)
    expect(isLogHeaderStart('#1 时间未校准 · 开机 00:00:20 启动/信息 启动')).toBe(true)
    expect(isLogHeaderStart('2026-11-27 08:35:17[指标]info任务事件 seq=236')).toBe(true)
    expect(isLogHeaderStart('#0 /var/www/app/Database.php(42): PDO->__construct()')).toBe(false)

    // Timeline excludes uncalibrated `+00:00:20` uptime entries so span starts at calibrated 08:21
    const timeline = buildTimelineStats(entries)
    expect(timeline).not.toBeNull()
    expect(timeline?.spanLabel.startsWith('08:21')).toBe(true)

    // Bracket-prefixed fast path accepts real bracket headers while rejecting non-header lines
    expect(isLogHeaderStart('[2026-11-27 10:04:00] production.ERROR: boom')).toBe(true)
    expect(isLogHeaderStart('[http-nio-8090-exec-10]11:22:43 Method: Svc.run')).toBe(true)
    expect(isLogHeaderStart('[10:04:00 ERR] serilog failure')).toBe(true)
    expect(isLogHeaderStart('[worker] info ready')).toBe(true)
    expect(isLogHeaderStart('[0, 1, 2, 3]')).toBe(false)

    // Issue analysis picks up ERRO & WARN clusters cleanly
    const report = analyzeLogEntries('ring.log', entries, { truncated: false })
    expect(report.errorCount).toBe(2)
    expect(report.warnCount).toBe(3)
  })

  it('tokenizes log messages semantically and overlays cross-token search highlights cleanly', () => {
    const msg =
      'ack cmd=syncConfig id=00000000-0000-4000-8000-000000000001 error=- queued=true body={"cmd":"syncConfig","retryCount":0}'
    const tokens = tokenizeLogMessage(msg)
    // Bounded LRU cache returns the exact cached token array on repeated scroll mounts
    expect(tokenizeLogMessage(msg)).toBe(tokens)

    expect(tokens.map((t) => `${t.kind}:${t.text}`)).toEqual([
      'plain:ack ',
      'key:cmd',
      'dim:=',
      'val:syncConfig',
      'plain: ',
      'key:id',
      'dim:=',
      'val:00000000-0000-4000-8000-000000000001',
      'plain: ',
      'key:error',
      'dim:=-',
      'plain: ',
      'key:queued',
      'dim:=',
      'plain:true ',
      'key:body',
      'dim:={',
      'key:"cmd"',
      'dim::',
      'val:"syncConfig"',
      'dim:,',
      'key:"retryCount"',
      'dim::',
      'plain:0',
      'dim:}'
    ])

    // Error values keep highest priority; paths/URLs and quoted/unquoted msg= prose stay consistent
    const errMsg =
      'POST /api/device/control path=/api/device path="/api/v2/info" url=https://example.com/a?x=1 url="https://example.com/b" peer=198.51.100.23 error=timeout error="https://err.example/x" 状态=异常 msg="设备正在切换 WiFi" message=连接恢复'
    const errTokens = tokenizeLogMessage(errMsg)
    expect(errTokens).toContainEqual({ kind: 'path', text: '/api/device/control' })
    expect(errTokens).toContainEqual({ kind: 'path', text: '/api/device' })
    expect(errTokens).toContainEqual({ kind: 'path', text: '"/api/v2/info"' })
    expect(errTokens).toContainEqual({ kind: 'path', text: 'https://example.com/a?x=1' })
    expect(errTokens).toContainEqual({ kind: 'path', text: '"https://example.com/b"' })
    expect(errTokens).toContainEqual({ kind: 'erro', text: 'timeout' })
    expect(errTokens).toContainEqual({ kind: 'erro', text: '"https://err.example/x"' })
    expect(errTokens).toContainEqual({ kind: 'key', text: '状态' })
    expect(errTokens).toContainEqual({ kind: 'val', text: '异常' })
    expect(errTokens).toContainEqual({ kind: 'key', text: 'msg' })
    expect(errTokens).toContainEqual({ kind: 'plain', text: '"设备正在切换 WiFi" ' })
    expect(errTokens).toContainEqual({ kind: 'plain', text: '连接恢复' })

    const quotedRuns = overlayMessageHighlights(errTokens, errMsg, /切换 WiFi|\/api\/v2/gi)
    expect(quotedRuns.filter((r) => r.highlighted).map((r) => r.text)).toEqual([
      '/api/v2',
      '切换 WiFi'
    ])
    expect(quotedRuns.map((r) => r.text).join('')).toBe(errMsg)

    // Cross-token search highlight (`cmd=syncConfig`) merges into a single highlighted run
    const runs = overlayMessageHighlights(tokenizeLogMessage(msg), msg, /cmd=syncConfig/gi)
    expect(runs.find((r) => r.highlighted)?.text).toBe('cmd=syncConfig')
    expect(runs.map((r) => r.text).join('')).toBe(msg)
  })

  it('detects foldable Base64 payloads while preserving inline JSON highlighting, search matches, and false-positive guards', () => {
    // 1. Huge raw JPEG Base64 (> 4000 chars) inside an inline JSON log preserves surrounding JSON highlighting
    const jpegPayload = `/9j/2wCEAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcU${'AbCdEf0123456789+/ZyXwVuTsRqPoNm'.repeat(160)}==`
    const checkinMsg = `/root/workspace/__flow_work/__flow_builds/36fe1c64-427b-43ad-801f-3de206b792b8/workspace/jiuhemiv2_RM2V/addons/hotel_serve/logic/order/order_job.go:958: 同步入住人: {"Addr":"陕西省安康市","Name":"高依婷","Photo":"${jpegPayload}","Status":"ok"}`

    const tokens = tokenizeLogMessage(checkinMsg)
    expect(tokens.map((t) => t.text).join('')).toBe(checkinMsg)
    const b64Tokens = tokens.filter((t) => t.kind === 'base64')
    expect(b64Tokens).toHaveLength(1)
    expect(b64Tokens[0].text).toBe(jpegPayload)
    expect(b64Tokens[0].base64).toMatchObject({ mediaLabel: 'JPEG' })
    expect(b64Tokens[0].base64!.bytes).toBeGreaterThan(3800)
    // Surrounding JSON keys before AND after the 5KB payload remain syntax-highlighted
    expect(tokens).toContainEqual({ kind: 'key', text: '"Name"' })
    expect(tokens).toContainEqual({ kind: 'key', text: '"Photo"' })
    expect(tokens).toContainEqual({ kind: 'key', text: '"Status"' })

    // 2. Data URI (including JSON-escaped `\/` and shorter >= 64 char payloads) + key=value generic/PDF Base64
    const pngDataUri = `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==`
    const escapedJpegUri = `data:image\\/jpeg;base64,\\/9j\\/4AAQSkZJRgABAQEASABIAAD\\/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL\\/wAALCAABAAEBAREA`
    const genericBase64 = Buffer.from(
      JSON.stringify({
        userId: 123456,
        name: '测试用户',
        roles: ['admin', 'operator'],
        note: 'long encoded payload for folding test 2026-12-01'
      }),
      'utf8'
    ).toString('base64')
    const pdfBase64 = `JVBERi0xLjQKJeLjz9MKMyAwIG9iago8PC9UeXBlL1BhZ2U+PgplbmRvYmoK${'0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ+/'.repeat(2)}`

    const multiMsg = `avatar="${pngDataUri}" raw="${escapedJpegUri}" payload=${genericBase64} doc=${pdfBase64}`
    const multiPlainTokens = splitBase64Tokens(multiMsg)
    expect(multiPlainTokens.map((t) => t.text).join('')).toBe(multiMsg)
    const multiB64 = multiPlainTokens.filter((t) => t.kind === 'base64')
    expect(multiB64.map((t) => t.base64?.mediaLabel)).toEqual(['PNG', 'JPEG', undefined, 'PDF'])

    // 2b. Base64 sentinel landing right across MAX_SYNTAX_LEN (4000) stays intact and lossless
    const boundaryPrefix = `${'x'.repeat(3994)} img=`
    const boundaryMsg = `${boundaryPrefix}${pngDataUri} tail=ok`
    const boundaryTokens = tokenizeLogMessage(boundaryMsg)
    expect(boundaryTokens.map((t) => t.text).join('')).toBe(boundaryMsg)
    expect(boundaryTokens.filter((t) => t.kind === 'base64')).toHaveLength(1)

    // 3. Search highlight outside Base64 keeps Base64 un-expanded; search inside or across boundary attaches matchRanges
    const outsideRuns = overlayMessageHighlights(tokens, checkinMsg, /高依婷/gi)
    const outsideB64 = outsideRuns.find((r) => r.kind === 'base64')
    expect(outsideB64?.matchRanges).toBeUndefined()
    expect(outsideRuns.some((r) => r.highlighted && r.text === '高依婷')).toBe(true)

    const insideRuns = overlayMessageHighlights(tokens, checkinMsg, /2wCEAAYEBQY/gi)
    const insideB64 = insideRuns.find((r) => r.kind === 'base64')
    expect(insideB64?.matchRanges).toEqual([[4, 15]])
    expect(insideB64?.text.slice(4, 15)).toBe('2wCEAAYEBQY')

    const crossRuns = overlayMessageHighlights(tokens, checkinMsg, /"Photo":"\/9j\//gi)
    const crossB64 = crossRuns.find((r) => r.kind === 'base64')
    expect(crossB64?.matchRanges).toEqual([[0, 4]])
    expect(crossRuns.some((r) => r.highlighted && r.text.includes('"Photo":"'))).toBe(true)

    // 4. False-positive guards: long paths, URLs, hex hashes, JWTs, kebab slugs, short base64, low entropy
    const jwtPart = Buffer.from(
      JSON.stringify({
        sub: 'user-99887766',
        org: 'example-hotel-group',
        scopes: ['read:orders', 'write:orders', 'sync:guests', 'audit:logs'],
        iat: 1733040000
      }),
      'utf8'
    ).toString('base64url')
    const nonBase64Samples = [
      '/root/workspace/__flow_work/__flow_builds/36fe1c64-427b-43ad-801f-3de206b792b8/workspace/jiuhemiv2_RM2V/addons/hotel_serve/logic/order/order_job.go:958',
      '/usr/local/share/applications/deep/nested/DirectoryName123/AnotherDir456/SubFolder789/ComponentModule012/HandlerService345/TargetFile678',
      'https://api.example.com/v1/hotels/reservations/CheckInRecords2026/SyncBatchDataWithPartnerSystemForOrderProcessing9876543210',
      `sha512=${'a1b2c3d4e5f60718293a4b5c6d7e8f90'.repeat(4)}`,
      `Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${jwtPart}.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c`,
      'slug=hotel-order-sync-worker-v2-2026-12-01-region-cn-east-PrimaryNode-03-ActiveCheckInRecordProcessor-BatchHandler-Pipeline-Item',
      `digest=${Buffer.from('short-sha256-digest-value-123456').toString('base64')}`,
      `noise=${'A1b2'.repeat(40)}`
    ]
    for (const sample of nonBase64Samples) {
      expect(splitBase64Tokens(sample).some((t) => t.kind === 'base64'), sample).toBe(false)
    }
  })

  it('folds orphan Go and GoFrame stack slices without false positives on compiler output, lists, or plain RAW logs', () => {
    const goOrphanSlice = [
      '\t/workspace/myapp/internal/logic/media/media.go:418',
      '2). myapp/internal/logic/job.(*JobService).getTargetNode',
      '\t/workspace/myapp/internal/logic/job/job.go:278',
      '',
      '2026-11-28T18:31:13.808+08:00 [ERRO] {aa00bb11c0} POST /api/jobs/dispatch 1401 目标节点不存在'
    ].join('\n')

    const goEntries = parseRawText(goOrphanSlice, 'error-20261128.log', 101)
    expect(goEntries).toHaveLength(2)
    expect(goEntries.some((e) => e.level === 'RAW')).toBe(false)
    expect(goEntries[0].level).toBe('ERRO')
    expect(goEntries[0].stackLines).toHaveLength(2)
    expect(goEntries[1]).toMatchObject({
      startLine: 105,
      level: 'ERRO',
      displayTime: '18:31:13.808'
    })

    const panicSlice = [
      'goroutine 18 [chan receive, 5 minutes]:',
      'main.workerLoop(0x1400012c000)',
      '\t/app/cmd/server/main.go:84 +0x1a4'
    ].join('\n')
    const panicEntries = parseRawText(panicSlice, 'panic.log', 1)
    expect(panicEntries).toHaveLength(1)
    expect(panicEntries[0].level).toBe('ERRO')
    expect(panicEntries[0].stackLines).toHaveLength(2)

    // False-positive guards for generic logs:
    // 1. Unindented compiler/linter output & plain file references must stay independent RAW lines
    const buildOutput = [
      'main.go:42:10: undefined: runServer',
      '/var/log/nginx/error.log:100',
      'plain build summary line'
    ].join('\n')
    const buildEntries = parseRawText(buildOutput, 'build.txt', 1)
    expect(buildEntries).toHaveLength(3)
    expect(buildEntries.every((e) => e.level === 'RAW')).toBe(true)

    // 2. Timestamped log without explicit level + numbered checklist / `Stack:` prose must stay INFO
    const checklistLog = [
      '2026-11-28 10:00:00 startup checklist completed',
      '1. Check database pool',
      '2) Bind HTTP listener on :8080',
      'Stack: worker pool ready'
    ].join('\n')
    const checklistEntries = parseRawText(checklistLog, 'app.log', 1)
    expect(checklistEntries).toHaveLength(1)
    expect(checklistEntries[0].level).toBe('INFO')

    // 3. Logback / SLF4J `[thread] ERROR` and lowercase `[auth] error` must preserve ERRO + ctx
    const logbackSample = [
      '2026-11-28 10:01:02.345 [main] ERROR com.example.OrderApp - Failed to bind port',
      '2026-11-28 10:01:03.000 [auth-worker] error token signature invalid'
    ].join('\n')
    const logbackEntries = parseRawText(logbackSample, 'app.log', 1)
    expect(logbackEntries).toHaveLength(2)
    expect(logbackEntries[0]).toMatchObject({ level: 'ERRO', ctx: 'main' })
    expect(logbackEntries[1]).toMatchObject({ level: 'ERRO', ctx: 'auth-worker' })

    // 4. Non-hex (prefixed / ULID) braced traceIds parse structured HTTP & service logs
    // while short context tags like `{worker-01}` remain in message for affectedCtx extraction
    const mixedTraceSample = [
      '2026-12-09T13:10:40.123+08:00 {tr9988aabb112233} 200 "POST http api.example.com /api/device/control HTTP/1.1" 38.4, 198.51.100.42, "", "", 400, "参数错误", ""',
      '2026-12-09T13:10:41.000+08:00 [ERRO] {01ARZ3NDEKTSV4RRFFQ69G5FAV} dispatch failed',
      '2026-12-09 10:32:01.534 [WARN] {worker-01} timeout waiting for ack'
    ].join('\n')
    const mixedTraceEntries = parseRawText(mixedTraceSample, 'error-20261209.log', 1)
    expect(mixedTraceEntries).toHaveLength(3)
    expect(mixedTraceEntries[0]).toMatchObject({
      level: 'ERRO',
      traceId: 'tr9988aabb112233',
      http: { method: 'POST', path: '/api/device/control', bizCode: '400', bizMessage: '参数错误' }
    })
    expect(mixedTraceEntries[1]).toMatchObject({
      level: 'ERRO',
      traceId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
      message: 'dispatch failed'
    })
    expect(mixedTraceEntries[2].traceId).toBeUndefined()
    expect(mixedTraceEntries[2].message).toContain('{worker-01}')
  })
})
