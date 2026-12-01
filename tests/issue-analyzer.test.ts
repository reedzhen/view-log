import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { LocalLogSource } from '../src/main/logsource/localSource'
import { analyzeLogEntries } from '../src/main/parser/issueAnalyzer'
import { parseRawText } from '../src/main/parser/logParser'
import { extractPrimaryCodeLocation } from '../src/shared/codeLocation'
import { normalizeHttpPathForCluster, stripHttpQuery } from '../src/shared/utils'
import {
  desensitizeText,
  getClusterMaskedText,
  getClusterRawText,
  getReportMaskedText,
  getReportRawText
} from '../src/shared/logEntry'

describe('issue analyzer & desensitizer', () => {
  it('masks sensitive keys, JSON secrets, tokens, phones, and public IPs', () => {
    const raw =
      'error sn:NODE2026000001 deviceKey:deadbeef00112233445566778899aabb phone=13812345678 ip=198.51.100.45 Signature=abc123&OSSAccessKeyId=LTAI5t8Rk {"password":"myJsonPassword!","access_token":"tok_live_999","Authorization":"Bearer eyJhbGciOiJIUzI1NiJ9.aaa.bbb"}'
    const clean = desensitizeText(raw)
    expect(clean).not.toContain('deadbeef00112233445566778899aabb')
    expect(clean).not.toContain('13812345678')
    expect(clean).not.toContain('198.51.100.45')
    expect(clean).not.toContain('LTAI5t8Rk')
    expect(clean).not.toContain('myJsonPassword!')
    expect(clean).not.toContain('tok_live_999')
    expect(clean).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(clean).toContain('deviceKey=<REDACTED>')
    expect(clean).toContain('"password":"<REDACTED>"')
    expect(clean).toContain('"access_token":"<REDACTED>"')
    expect(clean).toContain('138****5678')
    expect(clean).toContain('198.51.*.*')
  })

  it('extracts business code file:line while skipping middleware boilerplate and supporting PHP frames', () => {
    const loc = extractPrimaryCodeLocation([
      'Stack:',
      '1. myapp/internal/middleware.Response',
      '   /workspace/myapp/internal/middleware/response.go:25',
      '2. myapp/internal/logic/queue.parseAckResult',
      '   /workspace/myapp/internal/logic/queue/dispatcher.go:131'
    ])
    expect(loc).toBe('internal/logic/queue/dispatcher.go:131')

    const phpLoc = extractPrimaryCodeLocation([
      '#0 /var/www/html/vendor/laravel/framework/Pipeline.php(128): Closure()',
      '#1 /var/www/html/app/Services/OrderService.php(42): App\\Services\\OrderService->charge()'
    ])
    expect(phpLoc).toBe('app/Services/OrderService.php:42')

    // Cross-midnight cluster preserves chronological firstSeen / lastSeen
    const midnightEntries = parseRawText(
      [
        '2026-11-26T23:59:58.100+08:00 [ERRO] Redis timeout order=101',
        '2026-11-27T00:00:02.500+08:00 [ERRO] Redis timeout order=102'
      ].join('\n'),
      'app.log',
      1
    )
    const midnightReport = analyzeLogEntries('app.log', midnightEntries, {
      truncated: false,
      durationMs: 1
    })
    expect(midnightReport.clusters[0].firstSeen).toBe('23:59:58.100')
    expect(midnightReport.clusters[0].lastSeen).toBe('00:00:02.500')
  })

  it('clusters repeated errors and exports pure original raw and masked logs', () => {
    const firstRawEntry = [
      '2026-11-26T08:42:14.202+08:00 {aaaa1111bbbb2222cccc3333dddd4444} 200 "POST https api.example.com /api/auth/sms-login HTTP/1.1" 751812.439, 198.51.100.45, "", "", 1008, "账号未激活，请联系管理员", ""',
      'Stack:',
      '1. 账号未激活，请联系管理员',
      '   1). myapp/internal/logic/account.(*AuthService).SmsLogin',
      '       /workspace/myapp/internal/logic/account/auth.go:193'
    ].join('\n')
    const thirdRawEntry = [
      '2026-11-26T09:29:24.218+08:00 [ERRO] {11112222333344445555666677770001} 媒体文件上传失败 error:上传令牌无效 sn:NODE2026000001 deviceKey:secret_real_key_123456',
      'Stack:',
      '1. myapp/internal/controller/media.(*MediaController).UploadFile',
      '   /workspace/myapp/internal/controller/media/upload.go:58'
    ].join('\n')
    const raw = [
      firstRawEntry,
      '',
      '2026-11-26T08:45:25.791+08:00 {bbbb1111bbbb2222cccc3333dddd4444} 200 "POST https api.example.com /api/auth/sms-login HTTP/1.1" 437741.193, 198.51.100.46, "", "", 1008, "账号未激活，请联系管理员", ""',
      'Stack:',
      '1. 账号未激活，请联系管理员',
      '   1). myapp/internal/logic/account.(*AuthService).SmsLogin',
      '       /workspace/myapp/internal/logic/account/auth.go:193',
      '',
      thirdRawEntry
    ].join('\n')

    const entries = parseRawText(raw, 'error-20261126.log', 1)
    const report = analyzeLogEntries('error-20261126.log', entries, {
      truncated: false,
      durationMs: 5,
      locale: 'zh-CN'
    })

    expect(report.errorCount).toBe(3)
    expect(report.clusterCount).toBe(2)
    expect(report.clusters[0].count).toBe(2)
    expect(report.clusters[0].codeLocation).toBe('internal/logic/account/auth.go:193')
    expect(report.clusters[1].affectedCtx).toEqual(['NODE2026000001'])

    // Per-hour occurrence slots drive the mini distribution chart on each card
    expect(report.clusters[0].hourly).toHaveLength(24)
    expect(report.clusters[0].hourly[8]).toBe(2)
    expect(report.clusters[1].hourly[9]).toBe(1)
    expect(report.clusters[1].hourly.reduce((a, b) => a + b, 0)).toBe(1)

    // IPC payload omits precomputed duplicate text blobs
    expect('rawText' in report.clusters[0]).toBe(false)
    expect('maskedText' in report.clusters[0]).toBe(false)
    expect('fullRawText' in report).toBe(false)
    expect('fullMaskedText' in report).toBe(false)

    // Single-cluster lazy copy exports verbatim original log without Markdown wrappers or line numbers
    const raw0 = getClusterRawText(report.clusters[0])
    const raw1 = getClusterRawText(report.clusters[1])
    const masked0 = getClusterMaskedText(report.clusters[0])
    const masked1 = getClusterMaskedText(report.clusters[1])
    expect(raw0).toBe(firstRawEntry)
    expect(raw1).toBe(thirdRawEntry)
    expect(masked1).not.toContain('secret_real_key_123456')
    expect(masked1).toContain('deviceKey=<REDACTED>')
    expect(masked0).not.toContain('198.51.100.45')
    expect(masked0).toContain('198.51.*.*')

    // Top-level copy joins all deduplicated raw/masked logs cleanly without wrapper headings
    const fullRaw = getReportRawText(report)
    const fullMasked = getReportMaskedText(report)
    expect(fullRaw).toBe(`${firstRawEntry}\n\n${thirdRawEntry}`)
    expect(fullRaw).not.toContain('## ')
    expect(fullRaw).not.toContain('### #')
    expect(fullRaw).not.toContain('样本')
    expect(fullMasked).toBe(`${masked0}\n\n${masked1}`)
    expect(fullMasked).not.toContain('secret_real_key_123456')
    expect(fullMasked).not.toContain('198.51.100.45')
  })

  it('analyzes fixture error log end-to-end via LocalLogSource', async () => {
    const source = new LocalLogSource(path.resolve(__dirname, './fixtures'))
    try {
      const report = await source.analyzeFile({ file: 'error-20261126.log' })
      expect(report.errorCount).toBe(3)
      expect(report.clusterCount).toBe(3)
      expect(report.clusters.some((c) => c.codeLocation === 'internal/logic/queue/dispatcher.go:131')).toBe(
        true
      )
      const fullRaw = getReportRawText(report)
      const fullMasked = getReportMaskedText(report)
      expect(fullRaw).not.toContain('## error-20261126.log')
      expect(fullRaw).not.toContain('样本')
      expect(fullRaw).toBe(report.clusters.map(getClusterRawText).join('\n\n'))
      expect(fullMasked).toBe(report.clusters.map(getClusterMaskedText).join('\n\n'))
    } finally {
      source.close()
    }
  })

  it('clusters same HTTP endpoint across query params, 3/4-digit IDs, float latency, and empty bizMessage', () => {
    expect(stripHttpQuery('/api/feature-flags/info?tenantId=1061&moduleCode=checkout')).toBe(
      '/api/feature-flags/info'
    )
    expect(normalizeHttpPathForCluster('/api/orders/12345/items/99?tab=1')).toBe(
      '/api/orders/:id/items/:id'
    )

    const raw1 = [
      '2026-11-21T02:12:16.842+08:00 {aaaa1111bbbb2222cccc3333dddd0001} 200 "GET https api.example.com /api/feature-flags/info?tenantId=1061&moduleCode=checkout&configKey=webhook_url HTTP/1.1" 12345.638, 198.51.100.11, "https://example.com/client", "", -1, "", ""',
      'Stack:',
      '1. feature flag not found',
      '   1). myapp/internal/logic/feature_flags.(*FlagService).Info',
      '       /workspace/myapp/internal/logic/feature_flags/flag_service.go:69'
    ].join('\n')
    const raw2 = [
      '2026-11-21T02:26:24.916+08:00 {aaaa1111bbbb2222cccc3333dddd0002} 200 "GET https api.example.com /api/feature-flags/info?tenantId=574&moduleCode=checkout&configKey=webhook_url HTTP/1.1" 98765.758, 198.51.100.22, "https://example.com/client", "", -1, "", ""',
      'Stack:',
      '1. feature flag not found',
      '   1). myapp/internal/logic/feature_flags.(*FlagService).Info',
      '       /workspace/myapp/internal/logic/feature_flags/flag_service.go:69'
    ].join('\n')
    const raw3 = [
      '2026-11-21T02:37:37.665+08:00 {aaaa1111bbbb2222cccc3333dddd0003} 200 "GET https api.example.com /api/feature-flags/info?tenantId=776&moduleCode=checkout&configKey=webhook_url HTTP/1.1" 33333.341, 198.51.100.33, "https://example.com/client", "", -1, "", ""',
      'Stack:',
      '1. feature flag not found',
      '   1). myapp/internal/logic/feature_flags.(*FlagService).Info',
      '       /workspace/myapp/internal/logic/feature_flags/flag_service.go:69'
    ].join('\n')
    const pathParam1 =
      '2026-11-21T03:00:01.000+08:00 {bbbb1111bbbb2222cccc3333dddd0001} 500 "POST https api.example.com /api/orders/1001/cancel HTTP/1.1" 42.100, 198.51.100.44, "", "", -1, "", ""'
    const pathParam2 =
      '2026-11-21T03:00:05.000+08:00 {bbbb1111bbbb2222cccc3333dddd0002} 500 "POST https api.example.com /api/orders/9999/cancel HTTP/1.1" 88.900, 198.51.100.45, "", "", -1, "", ""'

    const entries = parseRawText([raw1, raw2, raw3, pathParam1, pathParam2].join('\n'), 'error-20261121.log', 1)
    const report = analyzeLogEntries('error-20261121.log', entries, {
      truncated: false,
      durationMs: 12,
      sampleFrom: 'head',
      locale: 'zh-CN'
    })

    expect(report.errorCount).toBe(5)
    expect(report.clusterCount).toBe(2)

    const configCluster = report.clusters[0]
    expect(configCluster.count).toBe(3)
    expect(configCluster.httpEndpoint).toBe('GET /api/feature-flags/info')
    expect(configCluster.title).toBe('feature flag not found')
    expect(configCluster.title).not.toContain('<num>')
    expect(configCluster.title).not.toContain('<ip>')
    expect(configCluster.firstSeen).toBe('02:12:16.842')
    expect(configCluster.lastSeen).toBe('02:37:37.665')
    // Original query string and stack remain intact when copying verbatim log
    expect(getClusterRawText(configCluster)).toBe(raw1)

    const orderCluster = report.clusters[1]
    expect(orderCluster.count).toBe(2)
    expect(orderCluster.httpEndpoint).toBe('POST /api/orders/1001/cancel')
    expect(orderCluster.title).toBe('接口返回业务错误码 -1')
  })

  it('supports head and tail sampling modes on LocalLogSource when issues exceed maxEntries', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-analyze-sample-'))
    const logFile = path.join(tmpDir, 'error-20261127.log')
    const lines: string[] = []
    for (let i = 1; i <= 140; i++) {
      const hour = i <= 100 ? '01' : '23'
      const mm = String(Math.floor((i - 1) / 60)).padStart(2, '0')
      const ss = String((i - 1) % 60).padStart(2, '0')
      const tag = i <= 100 ? 'early-db-timeout' : 'late-redis-eof'
      lines.push(`2026-11-27T${hour}:${mm}:${ss}.000+08:00 [ERRO] {1111222233334444} ${tag} seq=${i}`)
    }
    fs.writeFileSync(logFile, `${lines.join('\n')}\n`, 'utf8')

    const source = new LocalLogSource(tmpDir)
    try {
      const headReport = await source.analyzeFile({
        file: 'error-20261127.log',
        maxEntries: 100,
        sampleFrom: 'head'
      })
      expect(headReport.truncated).toBe(true)
      expect(headReport.sampleFrom).toBe('head')
      expect(headReport.errorCount).toBe(100)
      expect(headReport.clusters.some((c) => c.title.includes('early-db-timeout'))).toBe(true)
      expect(headReport.clusters.some((c) => c.title.includes('late-redis-eof'))).toBe(false)

      const tailReport = await source.analyzeFile({
        file: 'error-20261127.log',
        maxEntries: 100,
        sampleFrom: 'tail'
      })
      expect(tailReport.truncated).toBe(true)
      expect(tailReport.sampleFrom).toBe('tail')
      expect(tailReport.errorCount).toBe(100)
      expect(tailReport.clusters.some((c) => c.title.includes('late-redis-eof'))).toBe(true)
      expect(tailReport.clusters.find((c) => c.title.includes('late-redis-eof'))?.count).toBe(40)
    } finally {
      source.close()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('produces clean cross-language titles without synthetic placeholders for Java, C#, PHP, Python, and generic structured logs', () => {
    const raw = [
      // Java / Spring Boot (two occurrences differing by timeout ms & host)
      '2026-11-27 10:01:00.100 [ERROR] org.springframework.dao.DataAccessResourceFailureException: Timed out after 30000 ms while waiting for server (pool=main, host=10.0.0.5)',
      '2026-11-27 10:02:00.200 [ERROR] org.springframework.dao.DataAccessResourceFailureException: Timed out after 30018 ms while waiting for server (pool=main, host=10.0.0.9)',
      // C# / .NET
      '2026-11-27 10:03:00.300 [ERROR] Microsoft.Data.SqlClient.SqlException (0x80131904): Execution Timeout Expired (duration=30001ms, server=db-01)',
      '2026-11-27 10:03:05.400 [ERROR] Microsoft.Data.SqlClient.SqlException (0x80131904): Execution Timeout Expired (duration=30005ms, server=db-02)',
      // PHP / Laravel Monolog with trailing JSON context
      '2026-11-27 10:04:00.500 [ERROR] SQLSTATE[HY000] [2002] Connection refused {"userId":42,"sql":"select * from users where id = 12345"}',
      '2026-11-27 10:04:09.600 [ERROR] SQLSTATE[HY000] [2002] Connection refused {"userId":99,"sql":"select * from users where id = 67890"}',
      // Generic structured WARN with leading context token + integer ms latency
      '2026-11-27 10:32:01.534 [WARN] {worker-01} 等待控制指令回执超时: [getDeviceStatus] 耗时=10000ms (cmd=getDeviceStatus, messageId=550e8400-e29b-41d4-a716-446655440000)',
      '2026-11-27 10:32:50.767 [WARN] {worker-02} 等待控制指令回执超时: [getDeviceStatus] 耗时=10001ms (cmd=getDeviceStatus, messageId=660e8400-e29b-41d4-a716-446655441111)'
    ].join('\n')

    const entries = parseRawText(raw, 'app-20261127.log', 1)
    const report = analyzeLogEntries('app-20261127.log', entries, {
      truncated: false,
      durationMs: 9,
      sampleFrom: 'head',
      locale: 'zh-CN'
    })

    expect(report.errorCount).toBe(6)
    expect(report.warnCount).toBe(2)
    expect(report.clusterCount).toBe(4)

    for (const c of report.clusters) {
      expect(c.count).toBe(2)
      // Display titles and details must never expose synthetic normalization placeholders
      expect(c.title).not.toMatch(/<(?:val|uuid|num|dur|ip|hex)>/)
      if (c.detail) {
        expect(c.detail).not.toMatch(/<(?:val|uuid|num|dur|ip|hex)>/)
      }
    }

    const phpCluster = report.clusters.find((c) => c.title.includes('SQLSTATE[HY000]'))!
    expect(phpCluster.title).toBe('SQLSTATE[HY000] [2002] Connection refused')
    expect(phpCluster.detail).toContain('"userId":42')

    const warnCluster = report.clusters.find((c) => c.level === 'WARN')!
    expect(warnCluster.title).toBe('等待控制指令回执超时: [getDeviceStatus]')
    expect(warnCluster.detail).toContain('耗时=10000ms')
    expect(warnCluster.affectedCtx).toEqual(['worker-01', 'worker-02'])
  })

  it('produces searchable keywords that exist verbatim in raw Python tracebacks', () => {
    const raw = [
      '2026-11-27 12:00:00,123 ERROR worker crashed',
      'Traceback (most recent call last):',
      '  File "/app/services/worker.py", line 42, in process_job',
      '    raise ValueError("invalid state")',
      'ValueError: invalid state'
    ].join('\n')

    const entries = parseRawText(raw, 'worker.log', 1)
    const report = analyzeLogEntries('worker.log', entries, {
      truncated: false,
      durationMs: 2,
      sampleFrom: 'head'
    })

    expect(report.clusters).toHaveLength(1)
    const cluster = report.clusters[0]
    expect(cluster.codeLocation).toBe('/app/services/worker.py:42')
    // searchKeyword must actually match raw Python log text instead of synthetic `worker.py:42`
    expect(raw.includes(cluster.searchKeyword)).toBe(true)
    expect(cluster.searchKeyword).toBe('worker.py", line 42')
  })

  it('clusters Nginx/Apache Access Log 4xx/5xx and logfmt errors cleanly without synthetic placeholders', () => {
    const raw = [
      '198.51.100.12 - - [27/Nov/2026:10:01:00 +0800] "POST /api/orders/1001/pay?from=web HTTP/1.1" 502 157 "-" "curl/8.4"',
      '198.51.100.13 - - [27/Nov/2026:10:02:00 +0800] "POST /api/orders/2002/pay?from=app HTTP/1.1" 502 157 "-" "curl/8.4"',
      '198.51.100.14 - - [27/Nov/2026:10:03:00 +0800] "GET /api/items/99 HTTP/1.1" 404 84 "-" "Mozilla/5.0"',
      '198.51.100.15 - - [27/Nov/2026:10:03:30 +0800] "GET /health HTTP/1.1" 200 12 "-" "kube-probe"',
      'time=2026-11-27T10:04:00Z level=error service=order-api msg="database query timeout" err="dial tcp 10.0.0.5:5432: i/o timeout" duration=3005ms order_id=1001',
      'time=2026-11-27T10:04:10Z level=error service=order-api msg="database query timeout" err="dial tcp 10.0.0.9:5432: i/o timeout" duration=3012ms order_id=1002'
    ].join('\n')

    const entries = parseRawText(raw, 'gateway-20261127.log', 1)
    const report = analyzeLogEntries('gateway-20261127.log', entries, {
      truncated: false,
      durationMs: 4,
      locale: 'zh-CN'
    })

    expect(report.errorCount).toBe(4)
    expect(report.warnCount).toBe(1)
    expect(report.clusterCount).toBe(3)

    const access502 = report.clusters.find((c) => c.httpEndpoint === 'POST /api/orders/1001/pay')!
    expect(access502.count).toBe(2)
    expect(access502.level).toBe('ERRO')
    expect(access502.title).toBe('HTTP 502 请求异常')
    expect(raw.includes(access502.searchKeyword)).toBe(true)

    const access404 = report.clusters.find((c) => c.level === 'WARN')!
    expect(access404.count).toBe(1)
    expect(access404.httpEndpoint).toBe('GET /api/items/99')
    expect(access404.title).toBe('HTTP 404 请求异常')

    const logfmtCluster = report.clusters.find((c) => c.affectedCtx.includes('order-api'))!
    expect(logfmtCluster.count).toBe(2)
    expect(logfmtCluster.title).toContain('database query timeout')
    expect(logfmtCluster.title).not.toMatch(/<(?:val|uuid|num|dur|ip|hex)>/)
    expect(logfmtCluster.detail).toContain('duration=3005ms')
  })
})
