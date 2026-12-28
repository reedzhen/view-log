import fs from 'fs'
import os from 'os'
import path from 'path'
import { describe, expect, it } from 'vitest'
import { LocalLogSource } from '../src/main/logsource/localSource'
import { analyzeLogEntries } from '../src/main/parser/issueAnalyzer'
import { parseRawText } from '../src/main/parser/logParser'
import { extractPrimaryCodeLocation } from '../src/shared/codeLocation'
import { computeIssueBaselineDiff } from '../src/shared/issueDiff'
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
      truncated: false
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
      locale: 'zh-CN'
    })

    expect(report.errorCount).toBe(3)
    expect(report.clusterCount).toBe(2)
    expect(report.clusters[0].count).toBe(2)
    expect(report.clusters[0].codeLocation).toBe('internal/logic/account/auth.go:193')
    expect(report.clusters[1].affectedCtx).toEqual(['NODE2026000001'])

    // IPC payload omits unused fields and precomputed duplicate text blobs
    expect('hourly' in report.clusters[0]).toBe(false)
    expect('durationMs' in report).toBe(false)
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

  it('merges cross-format dynamic entities via Drain-lite templates without over-merging distinct errors', () => {
    const raw = [
      // Dynamic MQTT topic paths + alphanumeric client IDs
      '2026-12-08 10:01:00 [ERRO] mqtt publish failed on /sys/DEV20260001/down retry 1/3',
      '2026-12-08 10:02:00 [ERRO] mqtt publish failed on /sys/DEV20269999/down retry 2/3',
      // Quoted dynamic usernames & free-text CJK/ASCII entities (Drain-lite token similarity)
      "2026-12-08 10:03:00 [ERRO] User 'alice_prod' permission denied on resource billing",
      "2026-12-08 10:04:00 [ERRO] User 'bob_staging' permission denied on resource billing",
      '2026-12-08 10:05:00 [ERRO] 同步门店 万达广场店 离线设备配置失败',
      '2026-12-08 10:06:00 [ERRO] 同步门店 银泰城店 离线设备配置失败',
      // Distinct errors with same token length must stay separate (no over-merging)
      '2026-12-08 10:07:00 [ERRO] 清理缓存 订单索引 过期任务超时失败',
      '2026-12-08 10:08:00 [ERRO] connect mysql failed',
      '2026-12-08 10:09:00 [ERRO] connect redis failed'
    ].join('\n')

    const entries = parseRawText(raw, 'mqtt-20261208.log', 1)
    const report = analyzeLogEntries('mqtt-20261208.log', entries, {
      truncated: false,
      locale: 'zh-CN'
    })

    expect(report.errorCount).toBe(9)
    expect(report.clusterCount).toBe(6)

    const counts = report.clusters.map((c) => c.count).sort((a, b) => b - a)
    expect(counts).toEqual([2, 2, 2, 1, 1, 1])

    for (const c of report.clusters) {
      expect(c.title).not.toContain('<*>')
    }

    // Merged dynamic clusters must use static template spans for searchKeyword so "Find in Log"
    // and "Watch Regression" match every occurrence instead of pinning only the first entity.
    const mqttCluster = report.clusters.find((c) => c.title.includes('mqtt publish'))!
    expect(mqttCluster.searchKeyword).not.toContain('DEV20260001')
    expect('mqtt publish failed on /sys/DEV20260001/down retry 1/3').toContain(mqttCluster.searchKeyword)
    expect('mqtt publish failed on /sys/DEV20269999/down retry 2/3').toContain(mqttCluster.searchKeyword)

    const userCluster = report.clusters.find((c) => c.title.includes('permission denied'))!
    expect(userCluster.searchKeyword).not.toContain('alice_prod')
    expect("User 'alice_prod' permission denied on resource billing").toContain(userCluster.searchKeyword)
    expect("User 'bob_staging' permission denied on resource billing").toContain(userCluster.searchKeyword)

    const storeCluster = report.clusters.find((c) => c.title.includes('离线设备配置失败'))!
    expect(storeCluster.searchKeyword).not.toContain('万达广场店')
    expect('同步门店 万达广场店 离线设备配置失败').toContain(storeCluster.searchKeyword)
    expect('同步门店 银泰城店 离线设备配置失败').toContain(storeCluster.searchKeyword)
  })

  it('preserves semantic error codes, JSON/Chinese/quoted error reasons, and static tech path segments', () => {
    const raw = [
      // Semantic error codes in middle/end of message & HTTP/1.1 status codes must not collapse
      '2026-12-08 10:00:00 [ERRO] gateway code=401 auth failed',
      '2026-12-08 10:00:01 [ERRO] gateway code=500 auth failed',
      '2026-12-08 10:00:02 [ERRO] upstream request failed status: 404',
      '2026-12-08 10:00:03 [ERRO] upstream request failed status: 503',
      '2026-12-08 10:00:04 [ERRO] rpc errcode=1001 call failed',
      '2026-12-08 10:00:05 [ERRO] rpc errcode=2002 call failed',
      '2026-12-08 10:00:06 [ERRO] upstream returned HTTP/1.1 502',
      '2026-12-08 10:00:07 [ERRO] upstream returned HTTP/1.1 503',
      '2026-12-08 10:00:08 [ERRO] proxy http.status=404 upstream miss',
      '2026-12-08 10:00:09 [ERRO] proxy http.status=500 upstream crash',
      // Distinct JSON `error` field values >= 12 chars must stay separate
      JSON.stringify({
        time: '2026-12-08T10:00:10Z',
        level: 'error',
        msg: 'payment failed',
        error: 'insufficient_balance'
      }),
      JSON.stringify({
        time: '2026-12-08T10:00:11Z',
        level: 'error',
        msg: 'payment failed',
        error: 'card_expired_err'
      }),
      // Distinct Chinese `error:` reasons >= 12 chars and Node Error: codes must stay separate
      '2026-12-08 10:00:12 [ERRO] 同步失败 error:目标服务拒绝连接或鉴权不通过',
      '2026-12-08 10:00:13 [ERRO] 同步失败 error:数据库唯一索引冲突导致写入中断',
      '2026-12-08 10:00:14 [ERRO] Error: ECONNREFUSED',
      '2026-12-08 10:00:15 [ERRO] Error: EHOSTUNREACH',
      // Quoted distinct error messages with IP/port or `/` stay separate, while same cause merges across IPs
      '2026-12-08 10:00:16 [ERRO] upstream error: "dial tcp 10.0.0.5:5432: connection refused"',
      '2026-12-08 10:00:17 [ERRO] upstream error: "dial tcp 10.0.0.9:5432: connection refused"',
      '2026-12-08 10:00:18 [ERRO] upstream error: "dial tcp 10.0.0.5:6379: broken pipe"',
      '2026-12-08 10:00:19 [ERRO] transport failed: "i/o timeout"',
      '2026-12-08 10:00:20 [ERRO] transport failed: "read/write on closed pipe"',
      // Apostrophes in English prose and static tech path segments stay distinct
      "2026-12-08 10:00:21 [ERRO] can't read /etc/app.conf, don't retry",
      "2026-12-08 10:00:22 [ERRO] can't write /var/log/out.log, don't retry",
      '2026-12-08 10:00:23 [ERRO] auth call failed on /api/oauth2/token',
      '2026-12-08 10:00:24 [ERRO] auth call failed on /api/sha256/verify',
      // Quoted dynamic paths merge across device IDs while keeping distinct static paths separate
      '2026-12-08 10:00:25 [ERRO] publish failed on "/sys/DEV20260001/down"',
      '2026-12-08 10:00:26 [ERRO] publish failed on "/sys/DEV20269999/down"',
      '2026-12-08 10:00:27 [ERRO] publish failed on "/billing/invoices/export"'
    ].join('\n')

    const entries = parseRawText(raw, 'mixed-20261208.log', 1)
    const report = analyzeLogEntries('mixed-20261208.log', entries, {
      truncated: false,
      locale: 'zh-CN'
    })

    expect(report.errorCount).toBe(28)
    // Only the two `connection refused` IP variants and two `/sys/DEV.../down` variants merge (28 - 2 = 26)
    expect(report.clusterCount).toBe(26)
    const mergedCounts = report.clusters
      .filter((c) => c.count > 1)
      .map((c) => c.count)
      .sort((a, b) => b - a)
    expect(mergedCounts).toEqual([2, 2])
  })

  it('keeps baseline diff fingerprints stable across code line-number drift and order changes', () => {
    const yesterdayRaw = [
      '2026-12-07T09:00:00.000+08:00 {aaaa1111bbbb2222} 200 "POST https api.example.com /open/device/activate HTTP/1.1" 12.3, 198.51.100.1, "", "", 1203, "设备未注册", ""',
      'Stack:',
      '1. 设备未注册',
      '   1). myapp/internal/logic/device.(*Device).Activate',
      '       /workspace/myapp/internal/logic/device/device.go:1107',
      '2026-12-07 09:10:00 [ERRO] 同步门店 银泰城店 离线设备配置失败',
      '2026-12-07 09:11:00 [ERRO] 同步门店 万达广场店 离线设备配置失败'
    ].join('\n')

    const todayRaw = [
      // Line number drifted from 1107 -> 1112 after code edit
      '2026-12-08T09:00:00.000+08:00 {bbbb1111bbbb2222} 200 "POST https api.example.com /open/device/activate HTTP/1.1" 15.1, 198.51.100.2, "", "", 1203, "设备未注册", ""',
      'Stack:',
      '1. 设备未注册',
      '   1). myapp/internal/logic/device.(*Device).Activate',
      '       /workspace/myapp/internal/logic/device/device.go:1112',
      '2026-12-08T09:05:00.000+08:00 {cccc1111bbbb2222} 200 "POST https api.example.com /open/device/activate HTTP/1.1" 11.8, 198.51.100.3, "", "", 1203, "设备未注册", ""',
      'Stack:',
      '1. 设备未注册',
      '   1). myapp/internal/logic/device.(*Device).Activate',
      '       /workspace/myapp/internal/logic/device/device.go:1112',
      // Reversed order of dynamic entities still converges to the exact same template fingerprint
      '2026-12-08 09:10:00 [ERRO] 同步门店 大悦城店 离线设备配置失败',
      '2026-12-08 09:11:00 [ERRO] 同步门店 凯德广场店 离线设备配置失败'
    ].join('\n')

    const yesterdayReport = analyzeLogEntries(
      'error-20261207.log',
      parseRawText(yesterdayRaw, 'error-20261207.log', 1),
      { truncated: false, locale: 'zh-CN' }
    )
    const todayReport = analyzeLogEntries(
      'error-20261208.log',
      parseRawText(todayRaw, 'error-20261208.log', 1),
      { truncated: false, locale: 'zh-CN' }
    )

    const diff = computeIssueBaselineDiff(todayReport, yesterdayReport, '2026-12-07')
    expect(diff.newClusterIds).toEqual([])
    expect(diff.resolvedCount).toBe(0)

    const deviceCluster = todayReport.clusters.find((c) => c.title === '设备未注册')!
    expect(deviceCluster.codeLocation).toBe('internal/logic/device/device.go:1112')
    expect(diff.countDeltaById[deviceCluster.id]).toBe(1)

    // 1 occurrence yesterday vs 2 occurrences today (template wildcard drift) must not falsely report NEW
    const singleYesterday = analyzeLogEntries(
      'store-20261207.log',
      parseRawText('2026-12-07 09:10:00 [ERRO] 同步门店 银泰城店 离线设备配置失败', 'store-20261207.log', 1),
      { truncated: false, locale: 'zh-CN' }
    )
    const multiToday = analyzeLogEntries(
      'store-20261208.log',
      parseRawText(
        [
          '2026-12-08 09:10:00 [ERRO] 同步门店 大悦城店 离线设备配置失败',
          '2026-12-08 09:11:00 [ERRO] 同步门店 凯德广场店 离线设备配置失败'
        ].join('\n'),
        'store-20261208.log',
        1
      ),
      { truncated: false, locale: 'zh-CN' }
    )
    const oneVsManyDiff = computeIssueBaselineDiff(multiToday, singleYesterday, '2026-12-07')
    expect(oneVsManyDiff.newClusterIds).toEqual([])
    expect(oneVsManyDiff.resolvedCount).toBe(0)
    expect(oneVsManyDiff.countDeltaById[multiToday.clusters[0].id]).toBe(1)

    // Reverse direction (2 occurrences yesterday vs 1 occurrence today) and 1-vs-1 different entity
    const manyVsOneDiff = computeIssueBaselineDiff(singleYesterday, multiToday, '2026-12-07')
    expect(manyVsOneDiff.newClusterIds).toEqual([])
    expect(manyVsOneDiff.resolvedCount).toBe(0)
    expect(manyVsOneDiff.countDeltaById[singleYesterday.clusters[0].id]).toBe(-1)

    const singleTodayOther = analyzeLogEntries(
      'store-20261208.log',
      parseRawText('2026-12-08 09:12:00 [ERRO] 同步门店 万达广场店 离线设备配置失败', 'store-20261208.log', 1),
      { truncated: false, locale: 'zh-CN' }
    )
    const oneVsOneDiff = computeIssueBaselineDiff(singleTodayOther, singleYesterday, '2026-12-07')
    expect(oneVsOneDiff.newClusterIds).toEqual([])
    expect(oneVsOneDiff.resolvedCount).toBe(0)
    expect(oneVsOneDiff.countDeltaById[singleTodayOther.clusters[0].id]).toBe(0)

    // Distinct short ASCII triples must never falsely match across days
    const mysqlYesterday = analyzeLogEntries(
      'db-20261207.log',
      parseRawText('2026-12-07 09:10:00 [ERRO] connect mysql failed', 'db-20261207.log', 1),
      { truncated: false }
    )
    const redisToday = analyzeLogEntries(
      'db-20261208.log',
      parseRawText('2026-12-08 09:10:00 [ERRO] connect redis failed', 'db-20261208.log', 1),
      { truncated: false }
    )
    const distinctDiff = computeIssueBaselineDiff(redisToday, mysqlYesterday, '2026-12-07')
    expect(distinctDiff.newClusterIds).toEqual([redisToday.clusters[0].id])
    expect(distinctDiff.resolvedCount).toBe(1)
  })

  it('merges trailing comma-colon request context (e.g. `, url: /api/...`) into one cluster while preserving distinct causes', () => {
    const raw = [
      '2026-12-25 00:51:00 [WARN] auth parse token failed: 令牌解析失败: token has invalid claims: token is expired, url: /api/auth/profile',
      '2026-12-25 17:12:00 [WARN] auth parse token failed: 令牌解析失败: token has invalid claims: token is expired, url: /api/device/list?page=1&token=secret123',
      '2026-12-25 05:42:00 [WARN] auth failed: token is empty, url: /api/auth/profile',
      '2026-12-25 05:43:00 [WARN] auth failed: token is empty, url: /api/report/device-online/list',
      '2026-12-25 05:44:00 [WARN] auth failed: token is empty, url: /api/role/list',
      '2026-12-25 05:56:00 [WARN] auth failed: token is empty, url: /api/menu/list',
      // Trailing context with extra fields keeps detail while still merging by cause
      '2026-12-25 06:00:00 [WARN] rate limit exceeded, ip: 198.51.100.10, url: /api/order/create?uid=1',
      '2026-12-25 06:01:00 [WARN] rate limit exceeded, ip: 198.51.100.11, url: /api/order/export?uid=2',
      // Tail containing a semantic cause (`reason:`) must NOT be peeled or merged across causes
      '2026-12-25 06:10:00 [ERRO] request rejected, url: /api/pay, reason: insufficient_balance',
      '2026-12-25 06:11:00 [ERRO] request rejected, url: /api/pay, reason: card_expired'
    ].join('\n')

    const entries = parseRawText(raw, 'service-2026-12-25.log', 1)
    const report = analyzeLogEntries('service-2026-12-25.log', entries, {
      truncated: false,
      locale: 'zh-CN'
    })

    expect(report.warnCount).toBe(8)
    expect(report.errorCount).toBe(2)
    // 2 distinct ERRO reasons + 3 merged WARN groups = 5 clusters total
    expect(report.clusterCount).toBe(5)

    const emptyTokenCluster = report.clusters.find((c) => c.title === 'auth failed: token is empty')!
    expect(emptyTokenCluster).toBeDefined()
    expect(emptyTokenCluster.count).toBe(4)
    expect(emptyTokenCluster.detail).toBeUndefined()
    expect(emptyTokenCluster.affectedCtx).toEqual([
      '/api/auth/profile',
      '/api/report/device-online/list',
      '/api/role/list',
      '/api/menu/list'
    ])
    expect(emptyTokenCluster.searchKeyword).toBe('auth failed: token is empty')

    const expiredCluster = report.clusters.find((c) => c.title.includes('token is expired'))!
    expect(expiredCluster).toBeDefined()
    expect(expiredCluster.count).toBe(2)
    expect(expiredCluster.detail).toBeUndefined()
    // Query params stripped before adding to affectedCtx
    expect(expiredCluster.affectedCtx).toEqual(['/api/auth/profile', '/api/device/list'])

    const rateLimitCluster = report.clusters.find((c) => c.title === 'rate limit exceeded')!
    expect(rateLimitCluster).toBeDefined()
    expect(rateLimitCluster.count).toBe(2)
    expect(rateLimitCluster.detail).toContain('ip: 198.51.100.10')
    expect(rateLimitCluster.affectedCtx).toEqual(['/api/order/create', '/api/order/export'])

    // Baseline diff matches across days even when different URLs were hit
    const yesterdayEntries = parseRawText(
      '2026-12-24 09:00:00 [WARN] auth failed: token is empty, url: /api/transfer/list',
      'service-2026-12-24.log',
      1
    )
    const yesterdayReport = analyzeLogEntries('service-2026-12-24.log', yesterdayEntries, {
      truncated: false,
      locale: 'zh-CN'
    })
    const diff = computeIssueBaselineDiff(report, yesterdayReport, '2026-12-24')
    expect(diff.newClusterIds).not.toContain(emptyTokenCluster.id)
    expect(diff.countDeltaById[emptyTokenCluster.id]).toBe(3)
  })
})
