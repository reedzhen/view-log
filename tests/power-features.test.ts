import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildIdeUrl,
  openCodeLocationInIde,
  resolveLocalCodeFile,
  toIdeUriPath
} from '../src/main/ideOpener'
import { groupFilesByDate } from '../src/main/parser/files'
import { ProfileStore } from '../src/main/profileStore'
import { expandTilde, parseSshConfigText } from '../src/main/ssh/sshConfigParser'
import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  loadWindowState,
  resolveInitialWindowBounds,
  saveWindowState
} from '../src/main/windowState'
import {
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  clampSidebarWidth,
  getEffectiveMaxSidebarWidth
} from '../src/shared/layout'
import {
  DEFAULT_SENTINEL_CONFIG,
  matchSentinelEntries,
  resetSentinelConfig
} from '../src/shared/sentinel'
import { enUS } from '../src/renderer/src/i18n/en-US'
import { zhCN } from '../src/renderer/src/i18n/zh-CN'
import {
  buildInitialSnowState,
  computeCardCornerDrop,
  computeSnowCapProfile,
  depositSnow,
  getSnowCapSpan,
  isInsideCardBounds,
  resolveCardSnowHit,
  settleSnowBins
} from '../src/renderer/src/components/snowfallPhysics'
import { buildMcpPromptText, buildMcpSetupPrompt } from '../src/shared/utils'
import { findStackLocationSpan, parseCodeLocation } from '../src/shared/codeLocation'
import { getActiveLocale, pickLocaleText, setActiveLocale } from '../src/shared/locale'
import {
  computeDynamicFieldStats,
  computeFieldTopN,
  discoverDynamicFields,
  extractEntryDynamicFields,
  formatMetricValue,
  getEntryFieldValue,
  hasAnyDynamicField,
  isClickableDynamicValue,
  isPinnableField
} from '../src/shared/logFields'
import {
  buildTimelineStats,
  diffParsedTimestampMs,
  findClosestEntryBySeconds,
  formatElapsedMs,
  isEntryInTimeRange,
  parseEntryTimestampMs,
  parseTimeInputSeconds
} from '../src/shared/timeline'
import {
  appendExcludeTerm,
  appendPositiveTerm,
  fieldSearchTerm,
  formatPositiveQuery,
  matchesAllTerms,
  MAX_RECENT_SEARCHES,
  parseSearchQuery,
  pickPrimarySearchTerm,
  pushRecentSearch,
  type SearchCondition
} from '../src/shared/searchQuery'
import {
  DEFAULT_IDLE_POLICY,
  isCancelledIpcError,
  matchesProfileQuery,
  normalizeIdlePolicy,
  profileNeedsPasswordPrompt,
  type LogEntry,
  type ServerProfile
} from '../src/shared/types'
import { compileHighlightRegex, isValidRegex, splitHighlightWithRegex } from '../src/shared/logEntry'
import { trimLeadingPartialLineFromBuffer } from '../src/main/logsource/shared'

const tmpDirs: string[] = []
afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

function mkEntry(partial: Partial<LogEntry> & { id: string }): LogEntry {
  return {
    sourceFile: 'app.log',
    startLine: 1,
    endLine: 1,
    timestamp: '2026-11-26 10:00:00.000',
    displayTime: '10:00:00.000',
    level: 'INFO',
    message: 'ok',
    rawHeader: '2026-11-26 10:00:00.000 [INFO] ok',
    ...partial
  }
}

describe('Feature 8: ~/.ssh/config parser & ProfileStore extensions', () => {
  it('parses concrete hosts, expands ~, skips wildcards, and resolves ProxyJump aliases', () => {
    const config = `
# Global defaults
Host *
  User deploy
  IdentityFile ~/.ssh/id_ed25519

Host bastion
  HostName 10.0.0.1
  Port 2222
  User jumpuser
  IdentityFile ~/.ssh/bastion_key

Host prod-api
  HostName 192.168.10.25
  ProxyJump bastion

Host staging-*
  HostName 10.1.1.1

Host direct-box
  HostName 203.0.113.50
  Port 2200
  ProxyJump ops@198.51.100.8:2202
`
    const hosts = parseSshConfigText(config, '/Users/tester', 'tester')
    expect(hosts.map((h) => h.alias)).toEqual(['bastion', 'prod-api', 'direct-box'])

    const prod = hosts.find((h) => h.alias === 'prod-api')!
    expect(prod.host).toBe('192.168.10.25')
    expect(prod.username).toBe('deploy')
    expect(prod.identityFile).toBe(path.join('/Users/tester', '.ssh/id_ed25519'))
    expect(prod.resolvedJumpHost).toEqual({
      host: '10.0.0.1',
      port: 2222,
      username: 'jumpuser',
      identityFile: path.join('/Users/tester', '.ssh/bastion_key')
    })

    const direct = hosts.find((h) => h.alias === 'direct-box')!
    expect(direct.port).toBe(2200)
    expect(direct.resolvedJumpHost).toEqual({
      host: '198.51.100.8',
      port: 2202,
      username: 'ops'
    })
  })

  it('persists privateKey, jumpHost (encrypted jump password), localProjectDir, and preferredIde', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-prof-ext-'))
    tmpDirs.push(dir)
    const filePath = path.join(dir, 'profiles.json')
    const store = new ProfileStore(filePath, {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^ENC:/, '')
    })

    const saved = store.save({
      name: '生产跳板机',
      mode: 'ssh',
      host: '10.0.1.9',
      port: 22,
      username: 'ops',
      authType: 'privateKey',
      privateKeyPath: '~/.ssh/id_ed25519',
      password: 'key-passphrase-secret',
      jumpHost: {
        enabled: true,
        host: '198.51.100.1',
        port: 2222,
        username: 'bastion',
        authType: 'password',
        password: 'jump-password-secret'
      },
      logDirs: ['/var/log/app'],
      localProjectDir: '/Users/dev/my-app',
      preferredIde: 'goland',
      rememberPassword: true
    })

    expect(saved.authType).toBe('privateKey')
    expect(saved.privateKeyPath).toBe('~/.ssh/id_ed25519')
    expect(saved.jumpHost?.enabled).toBe(true)
    expect(saved.jumpHost?.hasSavedPassword).toBe(true)
    expect(saved.localProjectDir).toBe('/Users/dev/my-app')
    expect(saved.preferredIde).toBe('goland')
    expect(store.getPassword(saved.id)).toBe('key-passphrase-secret')
    expect(store.getJumpPassword(saved.id)).toBe('jump-password-secret')

    // Ensure plaintext secrets never appear on disk
    const rawDisk = fs.readFileSync(filePath, 'utf8')
    expect(rawDisk).not.toContain('key-passphrase-secret')
    expect(rawDisk).not.toContain('jump-password-secret')

    // Legacy / removed preferredIde values on disk fall back cleanly to undefined
    const parsed = JSON.parse(rawDisk) as { profiles: Array<Record<string, unknown>> }
    parsed.profiles[0].preferredIde = 'removed-ide'
    fs.writeFileSync(filePath, JSON.stringify(parsed))
    const reloaded = new ProfileStore(filePath, {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`ENC:${plain}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^ENC:/, '')
    })
    expect(reloaded.list()[0]?.preferredIde).toBeUndefined()
  })
})

describe('Feature 1: Local IDE code jump resolver', () => {
  it('resolves relative & remote-prefixed stack paths safely inside localProjectDir and blocks traversal', async () => {
    const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-ide-'))
    tmpDirs.push(projectDir)
    const nestedDir = path.join(projectDir, 'internal', 'logic', 'queue')
    fs.mkdirSync(nestedDir, { recursive: true })
    const targetFile = path.join(nestedDir, 'dispatcher.go')
    fs.writeFileSync(targetFile, 'package queue\n')

    expect(parseCodeLocation('internal/logic/queue/dispatcher.go:131')).toEqual({
      rawPath: 'internal/logic/queue/dispatcher.go',
      line: 131,
      column: undefined
    })

    // Relative path match
    const rel = resolveLocalCodeFile(projectDir, 'internal/logic/queue/dispatcher.go:131')
    expect(rel).toEqual({ filePath: targetFile, line: 131, column: undefined, exists: true })

    // Remote build absolute path match via suffix stripping
    const remote = resolveLocalCodeFile(
      projectDir,
      '/home/ci/workspace/service/internal/logic/queue/dispatcher.go:131'
    )
    expect(remote).toEqual({ filePath: targetFile, line: 131, column: undefined, exists: true })

    // Traversal blocked
    expect(resolveLocalCodeFile(projectDir, '../../etc/passwd.go:1')).toBeNull()

    // URL generation across built-in & custom IDEs
    expect(buildIdeUrl('zed', '/tmp/a.go', 42)).toBe('zed://file/tmp/a.go:42')
    expect(buildIdeUrl('vscode', '/tmp/a.go', 42, 7)).toBe('vscode://file/tmp/a.go:42:7')
    expect(buildIdeUrl('goland', '/tmp/a.go', 42)).toContain('goland://open?')
    expect(buildIdeUrl('pycharm', '/tmp/a.py', 18)).toContain('pycharm://open?')
    expect(buildIdeUrl('phpstorm', '/tmp/a.php', 9)).toContain('phpstorm://open?')
    expect(buildIdeUrl('system', '/tmp/a.rs', 5)).toBeNull()
    expect(
      buildIdeUrl('custom', '/tmp/a.rs', 12, 3, 'windsurf://file{file}:{line}:{col}')
    ).toBe('windsurf://file/tmp/a.rs:12:3')

    // Multi-language stack trace formats (Python, PHP, Java basename fallback)
    expect(parseCodeLocation('  File "/app/services/order.py", line 142, in handle')).toEqual({
      rawPath: '/app/services/order.py',
      line: 142
    })
    expect(parseCodeLocation('in /var/www/app/Controller.php on line 77')).toEqual({
      rawPath: '/var/www/app/Controller.php',
      line: 77
    })
    expect(parseCodeLocation('at com.acme.OrderService.create(OrderService.java:84)')).toEqual({
      rawPath: 'OrderService.java',
      line: 84,
      column: undefined
    })

    // Bounded local basename lookup (Java / Python / Rust nested files)
    const javaDir = path.join(projectDir, 'src', 'main', 'java', 'com', 'acme')
    fs.mkdirSync(javaDir, { recursive: true })
    const javaFile = path.join(javaDir, 'OrderService.java')
    fs.writeFileSync(javaFile, 'class OrderService {}\n')
    expect(
      resolveLocalCodeFile(projectDir, 'at com.acme.OrderService.create(OrderService.java:84)')
    ).toEqual({ filePath: javaFile, line: 84, column: undefined, exists: true })

    // Open helper invokes openExternal with built URL
    let openedUrl = ''
    const res = await openCodeLocationInIde(
      projectDir,
      '/build/repo/internal/logic/queue/dispatcher.go:131',
      'vscode',
      {
        openExternal: async (url) => {
          openedUrl = url
        }
      }
    )
    expect(res.ok).toBe(true)
    expect(openedUrl).toBe(buildIdeUrl('vscode', targetFile, 131))

    // System default editor mode invokes openPath
    let openedSystemPath = ''
    const sysRes = await openCodeLocationInIde(
      projectDir,
      'OrderService.java:84',
      'system',
      {
        openExternal: async () => {},
        openPath: async (p) => {
          openedSystemPath = p
          return ''
        }
      }
    )
    expect(sysRes.ok).toBe(true)
    expect(openedSystemPath).toBe(javaFile)

    // Missing file returns friendly error
    const missing = await openCodeLocationInIde(
      projectDir,
      'internal/logic/nonexistent.go:9',
      'vscode',
      { openExternal: async () => {} }
    )
    expect(missing.ok).toBe(false)
    expect(missing.message).toContain('未找到文件')

    // Empty / whitespace localProjectDir must not fall back to process.cwd()
    expect(resolveLocalCodeFile('   ', 'package.json:1')).toBeNull()

    // Dangerous customIdeUrl schemes must be blocked
    for (const badTpl of [
      'file://{file}',
      'smb://attacker/share{file}',
      'http://evil.example{file}',
      'https://evil.example{file}',
      'ms-msdt:/id PCWDiagnostic?file={file}',
      'javascript:alert(1)//{file}'
    ]) {
      expect(buildIdeUrl('custom', '/tmp/a.go', 1, 1, badTpl)).toBeNull()
    }
    expect(buildIdeUrl('custom', '/tmp/a.go', 1, 1, 'subl://open?url=file://{file}&line={line}')).toContain(
      'subl://'
    )

    // Newly created file at direct path is still found even after a prior negative BFS lookup
    expect(resolveLocalCodeFile(projectDir, 'internal/logic/created_later.go:10')?.exists).toBe(
      false
    )
    const createdLater = path.join(projectDir, 'internal', 'logic', 'created_later.go')
    fs.writeFileSync(createdLater, 'package logic\n')
    expect(resolveLocalCodeFile(projectDir, 'internal/logic/created_later.go:10')).toEqual({
      filePath: createdLater,
      line: 10,
      column: undefined,
      exists: true
    })

    // Symlink escape inside localProjectDir pointing outside root must be rejected (POSIX)
    if (process.platform !== 'win32') {
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-outside-'))
      tmpDirs.push(outsideDir)
      const outsideSecret = path.join(outsideDir, 'secret.go')
      fs.writeFileSync(outsideSecret, 'package secret\n')
      const linkPath = path.join(projectDir, 'internal', 'escaped.go')
      fs.symlinkSync(outsideSecret, linkPath)
      expect(resolveLocalCodeFile(projectDir, 'internal/escaped.go:1')).toBeNull()
    }
  })

  it('clamps out-of-range SSH ports and normalizes fallback names in ProfileStore', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-prof-port-'))
    tmpDirs.push(dir)
    const store = new ProfileStore(path.join(dir, 'profiles.json'), {
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8')
    })
    const savedSsh = store.save({
      name: '',
      mode: 'ssh',
      host: '10.0.0.1',
      port: 99999,
      username: 'ops',
      logDirs: ['/var/log'],
      rememberPassword: false
    })
    expect(savedSsh.port).toBe(22)

    const savedLocal = store.save({
      name: '',
      mode: 'local',
      host: '',
      port: 0,
      username: '',
      logDirs: ['/'],
      rememberPassword: false
    })
    expect(savedLocal.name.length).toBeGreaterThan(0)
  })
})

describe('Feature 2: Timeline Sparkline bucketizer', () => {
  it('builds severity buckets across timestamps and filters entries by selected slice', () => {
    const entries: LogEntry[] = [
      mkEntry({ id: '1', displayTime: '10:00:10.000', level: 'INFO' }),
      mkEntry({ id: '2', displayTime: '10:05:12.000', level: 'WARN' }),
      mkEntry({ id: '3', displayTime: '10:12:01.000', level: 'ERRO' }),
      mkEntry({ id: '4', displayTime: '10:12:30.000', level: 'ERRO' }),
      mkEntry({ id: '5', displayTime: '10:40:00.000', level: 'INFO' })
    ]

    const stats = buildTimelineStats(entries)
    expect(stats).not.toBeNull()
    expect(stats!.totalErro).toBe(2)
    expect(stats!.totalWarn).toBe(1)
    expect(stats!.buckets.length).toBeGreaterThan(2)

    const spikeBucket = stats!.buckets.find((b) => b.erro === 2)!
    expect(spikeBucket).toBeDefined()

    const filtered = entries.filter((e) => isEntryInTimeRange(e, spikeBucket))
    expect(filtered.map((e) => e.id)).toEqual(['3', '4'])
  })
})

describe('Field distribution, field search and saved searches', () => {
  it('counts Top-N field values over loaded entries with normalized paths and skips missing fields', () => {
    const http = (statusCode: number, path: string, clientIp?: string) => ({
      statusCode,
      method: 'GET',
      path,
      ...(clientIp ? { clientIp } : {})
    })
    const entries: LogEntry[] = [
      mkEntry({ id: '1', http: http(200, '/api/orders/101?x=1', '10.0.0.1'), ctx: 'worker-1' }),
      mkEntry({ id: '2', http: http(500, '/api/orders/102', '10.0.0.1') }),
      mkEntry({ id: '3', http: http(500, '/api/cart') }),
      mkEntry({ id: '4', ctx: 'worker-1' }),
      mkEntry({ id: '5' })
    ]

    expect(computeFieldTopN(entries, 'status')).toEqual({
      withField: 3,
      items: [
        { value: '500', count: 2 },
        { value: '200', count: 1 }
      ]
    })
    expect(computeFieldTopN(entries, 'path').items[0]).toEqual({ value: '/api/orders/:id', count: 2 })
    expect(computeFieldTopN(entries, 'clientIp').withField).toBe(2)
    expect(computeFieldTopN(entries, 'ctx')).toEqual({
      withField: 2,
      items: [{ value: 'worker-1', count: 2 }]
    })
    expect(computeFieldTopN(entries, 'bizCode')).toEqual({ withField: 0, items: [] })
    expect(computeFieldTopN(entries, 'status', 1).items).toHaveLength(1)
  })

  it('turns picked values into literal search and exclude terms', () => {
    expect(fieldSearchTerm('10.0.0.1')).toBe('10.0.0.1')
    expect(fieldSearchTerm('/api/v2/orders/:id/items/:uuid')).toBe('/api/v2/orders/')
    expect(fieldSearchTerm('/api/cart')).toBe('/api/cart')
    expect(fieldSearchTerm('/:id')).toBe('')

    expect(formatPositiveQuery('-1001')).toBe('"-1001"')
    expect(formatPositiveQuery('level:ERRO')).toBe('"level:ERRO"')
    expect(parseSearchQuery(formatPositiveQuery('-1001'), false)).toEqual({
      query: '-1001',
      positiveTerms: ['-1001'],
      excludeTerms: [],
      levels: []
    })
    expect(parseSearchQuery(formatPositiveQuery('foo -bar'), false)).toEqual({
      query: 'foo -bar',
      positiveTerms: ['foo -bar'],
      excludeTerms: [],
      levels: []
    })
    expect(formatPositiveQuery('http-nio-8080')).toBe('http-nio-8080')
    expect(formatPositiveQuery('order not found')).toBe('"order not found"')
    expect(formatPositiveQuery('code="500"')).toBe('code="500"')
    expect(parseSearchQuery(formatPositiveQuery('-"flag"'), false)).toEqual({
      query: '-flag',
      positiveTerms: ['-flag'],
      excludeTerms: [],
      levels: []
    })

    // Multi-term AND parsing, selective primary term pick, and Shift-append helper
    expect(parseSearchQuery('500 /api/v2/orders/ "upstream error" -health', false)).toEqual({
      query: '500 /api/v2/orders/ upstream error',
      positiveTerms: ['500', '/api/v2/orders/', 'upstream error'],
      excludeTerms: ['health'],
      levels: []
    })
    expect(pickPrimarySearchTerm(['500', '/api/v2/orders/', '10001'])).toEqual({
      primary: '/api/v2/orders/',
      extra: ['500', '10001']
    })
    expect(matchesAllTerms('POST /api/v2/orders/ 500 timeout', ['/api/v2/orders/', '500'])).toBe(true)
    expect(matchesAllTerms('POST /api/v2/orders/ 200 ok', ['/api/v2/orders/', '500'])).toBe(false)
    expect(appendPositiveTerm('/api/orders/', false, '500')).toBe('/api/orders/ 500')
    expect(appendPositiveTerm('/api/orders/ 500', false, '500')).toBe('/api/orders/ 500')
    expect(appendPositiveTerm('/api/orders/', false, 'upstream timeout')).toBe(
      '/api/orders/ "upstream timeout"'
    )
    expect(appendPositiveTerm('a.*b', true, '500')).toBe('500')

    // Multi-term highlight matches every positive term simultaneously
    const multiRx = compileHighlightRegex(['500', '/api/orders/'], { caseSensitive: false })
    const segs = splitHighlightWithRegex('POST /api/orders/ status=500', multiRx)
    expect(segs.filter((s) => s.highlighted).map((s) => s.text)).toEqual(['/api/orders/', '500'])

    // Trace step-duration timestamp parser & concise elapsed formatter
    const e1 = mkEntry({ id: 't1', timestamp: '2026-11-30 10:00:00.120', displayTime: '10:00:00.120' })
    const e2 = mkEntry({ id: 't2', timestamp: '2026-11-30 10:00:02.960', displayTime: '10:00:02.960' })
    const eTimeOnly = mkEntry({ id: 't4', timestamp: '', displayTime: '10:00:05.000' })
    const ts1 = parseEntryTimestampMs(e1)!
    const ts2 = parseEntryTimestampMs(e2)!
    const tsTimeOnly = parseEntryTimestampMs(eTimeOnly)!
    expect(ts1.hasDate).toBe(true)
    expect(tsTimeOnly.hasDate).toBe(false)
    expect(diffParsedTimestampMs(ts1, ts2)).toBe(2840)
    expect(diffParsedTimestampMs(ts2, ts1)).toBeNull()
    expect(diffParsedTimestampMs(tsTimeOnly, ts2)).toBeNull()
    expect(parseEntryTimestampMs(mkEntry({ id: 't3', timestamp: '', displayTime: '+12ms' }))).toBeNull()
    expect(formatElapsedMs(0)).toBe('0ms')
    expect(formatElapsedMs(14)).toBe('+14ms')
    expect(formatElapsedMs(2840)).toBe('+2.84s')
    expect(formatElapsedMs(2840, false)).toBe('2.84s')
    expect(formatElapsedMs(72_000)).toBe('+1m 12s')

    expect(appendExcludeTerm('ERROR', false, '10.0.0.1')).toBe('ERROR -10.0.0.1')
    expect(appendExcludeTerm('ERROR -10.0.0.1', false, '10.0.0.1')).toBe('ERROR -10.0.0.1')
    expect(appendExcludeTerm('ERROR -"http-nio exec"', false, 'HTTP-NIO EXEC')).toBe(
      'ERROR -"http-nio exec"'
    )
    expect(appendExcludeTerm('', false, 'http-nio exec')).toBe('-"http-nio exec"')
    expect(appendExcludeTerm('a.*b', true, 'worker-1')).toBe('-worker-1')
    expect(appendExcludeTerm('/api/v2/orders/', false, fieldSearchTerm('worker-1'))).toBe(
      '/api/v2/orders/ -worker-1'
    )
  })

  it('computes level distribution via computeFieldTopN while skipping RAW entries', () => {
    const mk = (id: string, level: LogEntry['level']): LogEntry => ({
      id,
      sourceFile: 'a.log',
      startLine: 1,
      endLine: 1,
      timestamp: '2026-12-01 10:00:00',
      displayTime: '10:00:00',
      level,
      message: 'msg',
      rawHeader: ''
    })
    const res = computeFieldTopN([mk('1', 'INFO'), mk('2', 'ERRO'), mk('3', 'INFO'), mk('4', 'RAW')], 'level')
    expect(res).toEqual({
      withField: 3,
      items: [
        { value: 'INFO', count: 2 },
        { value: 'ERRO', count: 1 }
      ]
    })
  })

  it('records recent searches newest first, deduplicates by query+flags and caps length', () => {
    const cond = (query: string, isRegex = false, caseSensitive = false): SearchCondition => ({
      query,
      isRegex,
      caseSensitive
    })
    let recent = pushRecentSearch([], cond('  ORD-8804  '))
    expect(recent).toEqual([cond('ORD-8804')])
    expect(pushRecentSearch(recent, cond('   '))).toBe(recent)
    expect(pushRecentSearch(recent, cond('ORD-8804'))).toBe(recent)

    recent = pushRecentSearch(recent, cond('timeout'))
    recent = pushRecentSearch(recent, cond('ORD-8804', true))
    expect(recent.map((r) => `${r.query}:${r.isRegex}`)).toEqual([
      'ORD-8804:true',
      'timeout:false',
      'ORD-8804:false'
    ])

    recent = pushRecentSearch(recent, cond('ORD-8804', false))
    expect(recent.map((r) => `${r.query}:${r.isRegex}`)).toEqual([
      'ORD-8804:false',
      'ORD-8804:true',
      'timeout:false'
    ])

    for (let i = 0; i < MAX_RECENT_SEARCHES + 4; i++) {
      recent = pushRecentSearch(recent, cond(`term-${i}`))
    }
    expect(recent).toHaveLength(MAX_RECENT_SEARCHES)
    expect(recent[0].query).toBe(`term-${MAX_RECENT_SEARCHES + 3}`)
  })
})

describe('Feature 4: Tail Sentinel matcher', () => {
  it('filters live tail entries by level, keyword, regex, and handles disabled / invalid regex safely', () => {
    const entries: LogEntry[] = [
      mkEntry({ id: '1', level: 'INFO', rawHeader: 'INFO device SN=A01 online' }),
      mkEntry({ id: '2', level: 'WARN', rawHeader: 'WARN retry timeout SN=A01' }),
      mkEntry({ id: '3', level: 'ERRO', rawHeader: 'ERRO panic nil pointer SN=B02' })
    ]

    expect(matchSentinelEntries(entries, { ...DEFAULT_SENTINEL_CONFIG, enabled: false })).toEqual([])

    // Default enabled watches ERRO
    expect(
      matchSentinelEntries(entries, { ...DEFAULT_SENTINEL_CONFIG, enabled: true }).map((e) => e.id)
    ).toEqual(['3'])

    // Keyword across all levels (levels empty)
    expect(
      matchSentinelEntries(entries, {
        ...DEFAULT_SENTINEL_CONFIG,
        enabled: true,
        levels: [],
        keyword: 'SN=A01'
      }).map((e) => e.id)
    ).toEqual(['1', '2'])

    // Regex + level
    expect(
      matchSentinelEntries(entries, {
        ...DEFAULT_SENTINEL_CONFIG,
        enabled: true,
        levels: ['WARN', 'ERRO'],
        keyword: 'timeout|panic',
        isRegex: true
      }).map((e) => e.id)
    ).toEqual(['2', '3'])

    // Invalid regex does not throw
    expect(
      matchSentinelEntries(entries, {
        ...DEFAULT_SENTINEL_CONFIG,
        enabled: true,
        levels: [],
        keyword: '[invalid(',
        isRegex: true
      })
    ).toEqual([])

    // Leaving Live Tail resets active regression rule while keeping sound preference
    const resetMuted = resetSentinelConfig({
      enabled: true,
      levels: ['WARN'],
      keyword: '设备未注册',
      isRegex: true,
      sound: false
    })
    expect(resetMuted).toEqual({
      enabled: false,
      levels: ['ERRO'],
      keyword: '',
      isRegex: false,
      sound: false
    })
    expect(resetSentinelConfig({ ...resetMuted, enabled: true, sound: true }).sound).toBe(true)
  })
})

describe('i18n dictionaries & unified codeLocation parser', () => {
  it('keeps zh-CN and en-US keys and interpolation placeholders in strict parity', () => {
    const zhKeys = Object.keys(zhCN).sort()
    const enKeys = Object.keys(enUS).sort()
    expect(enKeys).toEqual(zhKeys)

    const extractPlaceholders = (s: string): string[] =>
      Array.from(s.matchAll(/\{(\w+)\}/g), (m) => m[1]).sort()

    for (const key of zhKeys as (keyof typeof zhCN)[]) {
      expect(enUS[key].trim().length).toBeGreaterThan(0)
      expect(zhCN[key].trim().length).toBeGreaterThan(0)
      expect(extractPlaceholders(enUS[key])).toEqual(extractPlaceholders(zhCN[key]))
    }
  })

  it('switches main-process active locale cleanly and parses stack spans consistently', () => {
    const prev = getActiveLocale()
    try {
      setActiveLocale('en-US')
      expect(pickLocaleText('中文', 'English')).toBe('English')
      setActiveLocale('zh-CN')
      expect(pickLocaleText('中文', 'English')).toBe('中文')
    } finally {
      setActiveLocale(prev)
    }

    const span = findStackLocationSpan('  File "/app/service/worker.py", line 88, in run')
    expect(span?.loc).toBe('/app/service/worker.py:88')
  })

  it('supports Windows paths in codeLocation, IDE deep-link URLs, expandTilde, and file grouping', () => {
    // 1. Windows drive-letter stack trace parsing
    expect(parseCodeLocation('C:\\Users\\dev\\app\\main.go:42:5')).toEqual({
      rawPath: 'C:/Users/dev/app/main.go',
      line: 42,
      column: 5
    })
    const winSpan = findStackLocationSpan('    at handler (D:\\workspace\\api\\server.ts:108:12)')
    expect(winSpan?.loc).toBe('D:\\workspace\\api\\server.ts:108:12')

    // 2. Windows URI normalization for IDE deep-links
    expect(toIdeUriPath('C:\\Users\\alice\\My Project\\main.go')).toBe(
      '/C:/Users/alice/My%20Project/main.go'
    )
    expect(buildIdeUrl('zed', 'C:\\Users\\alice\\app\\main.go', 42, 7)).toBe(
      'zed://file/C:/Users/alice/app/main.go:42:7'
    )
    expect(buildIdeUrl('vscode', 'D:\\work\\my app\\index.ts', 19)).toBe(
      'vscode://file/D:/work/my%20app/index.ts:19'
    )
    expect(buildIdeUrl('goland', 'C:\\Users\\alice\\app\\main.go', 42)).toBe(
      'goland://open?file=C%3A%2FUsers%2Falice%2Fapp%2Fmain.go&line=42'
    )
    expect(
      buildIdeUrl('custom', 'C:\\Users\\alice\\app\\main.go', 42, 3, 'windsurf://file{file}:{line}')
    ).toBe('windsurf://file/C:/Users/alice/app/main.go:42')

    // 3. Windows tilde & %USERPROFILE% expansion for SSH private keys
    expect(expandTilde('~\\.ssh\\id_ed25519', 'C:\\Users\\alice')).toBe(
      'C:\\Users\\alice\\.ssh\\id_ed25519'
    )
    expect(expandTilde('~/.ssh/id_rsa', 'C:\\Users\\alice')).toBe('C:\\Users\\alice\\.ssh\\id_rsa')
    expect(expandTilde('%USERPROFILE%\\.ssh\\id_ed25519', 'C:\\Users\\alice')).toBe(
      'C:\\Users\\alice\\.ssh\\id_ed25519'
    )

    // 4. Defensive backslash normalization in file grouping
    const groups = groupFilesByDate([
      { relativePath: 'service\\error-20261126.log', size: 128, mtimeMs: 1000 }
    ])
    expect(groups[0].files[0].directory).toBe('service')
    expect(groups[0].files[0].relativePath).toBe('service/error-20261126.log')
  })
})

describe('Responsive sidebar resizing & window bounds persistence', () => {
  it('clamps sidebar width within absolute bounds and dynamic window budget', () => {
    expect(clampSidebarWidth(100, 1360)).toBe(MIN_SIDEBAR_WIDTH)
    expect(clampSidebarWidth(900, 1360)).toBe(MAX_SIDEBAR_WIDTH)
    expect(clampSidebarWidth(340, 1360)).toBe(340)
    expect(clampSidebarWidth(Number.NaN, 1360)).toBe(DEFAULT_SIDEBAR_WIDTH)

    // On a narrow 760px window, main content keeps >= 420px so sidebar caps at 340px
    expect(getEffectiveMaxSidebarWidth(760)).toBe(340)
    expect(clampSidebarWidth(440, 760)).toBe(340)

    // Even on minimum 680px window, sidebar caps at 260px and never drops below MIN_SIDEBAR_WIDTH
    expect(getEffectiveMaxSidebarWidth(680)).toBe(260)
    expect(clampSidebarWidth(400, 680)).toBe(260)
    expect(getEffectiveMaxSidebarWidth(500)).toBe(MIN_SIDEBAR_WIDTH)
  })

  it('resolves and persists window bounds safely across screen sizes and unplugged monitors', () => {
    const laptop = { x: 0, y: 25, width: 1280, height: 775 }
    const external = { x: 1280, y: 0, width: 2560, height: 1440 }

    // First launch on compact laptop fits within workArea instead of overflowing
    expect(resolveInitialWindowBounds(null, [laptop], laptop)).toEqual({
      width: 1280,
      height: 775,
      isMaximized: false
    })

    // First launch on large monitor uses default size
    expect(resolveInitialWindowBounds(null, [external], external)).toEqual({
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      isMaximized: false
    })

    // Saved state on active monitor restores cleanly and clamps undersized dimensions
    expect(
      resolveInitialWindowBounds(
        { width: 500, height: 300, x: 1400, y: 120, isMaximized: true },
        [laptop, external],
        laptop
      )
    ).toEqual({
      width: MIN_WINDOW_WIDTH,
      height: MIN_WINDOW_HEIGHT,
      x: 1400,
      y: 120,
      isMaximized: true
    })

    // Saved state from an unplugged external display falls back centered onto primary display
    expect(
      resolveInitialWindowBounds(
        { width: 1100, height: 700, x: 2000, y: 200, isMaximized: false },
        [laptop],
        laptop
      )
    ).toEqual({
      width: 1100,
      height: 700,
      isMaximized: false
    })

    // Persistence round-trip
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-winstate-'))
    tmpDirs.push(dir)
    const stateFile = path.join(dir, 'window-state.json')
    expect(loadWindowState(stateFile)).toBeNull()
    saveWindowState(stateFile, { width: 1024, height: 700, x: 80, y: 60, isMaximized: false })
    expect(loadWindowState(stateFile)).toEqual({
      width: 1024,
      height: 700,
      x: 80,
      y: 60,
      isMaximized: false
    })
  })

  it('reuses precompiled highlight regex safely across multiple spans without stale lastIndex', () => {
    const rx = compileHighlightRegex('err', { caseSensitive: false })
    expect(rx).not.toBeNull()
    expect(splitHighlightWithRegex('first ERR second err', rx)).toEqual([
      { text: 'first ', highlighted: false },
      { text: 'ERR', highlighted: true },
      { text: ' second ', highlighted: false },
      { text: 'err', highlighted: true }
    ])
    expect(splitHighlightWithRegex('err at start', rx)).toEqual([
      { text: 'err', highlighted: true },
      { text: ' at start', highlighted: false }
    ])
    expect(splitHighlightWithRegex('no match here', rx)).toEqual([
      { text: 'no match here', highlighted: false }
    ])
  })

  it('normalizes idle policy, trims split UTF-8 buffers accurately, and checks profile/regex helpers', () => {
    expect(normalizeIdlePolicy({ timeoutMinutes: 30, disconnectDuringTail: false })).toEqual({
      timeoutMinutes: 30,
      disconnectDuringTail: false
    })
    expect(
      normalizeIdlePolicy({ timeoutMinutes: 5 as unknown as 15, disconnectDuringTail: true })
    ).toEqual({ timeoutMinutes: 15, disconnectDuringTail: true })
    expect(
      normalizeIdlePolicy({ timeoutMinutes: 60 as unknown as 30, disconnectDuringTail: false })
    ).toEqual({ timeoutMinutes: 30, disconnectDuringTail: false })
    for (const bad of ['60', '5', [5], {}, 'constructor', 'toString', NaN, Infinity, -1, 999]) {
      expect(
        normalizeIdlePolicy(
          { timeoutMinutes: bad as unknown as 15, disconnectDuringTail: undefined },
          DEFAULT_IDLE_POLICY
        )
      ).toEqual(DEFAULT_IDLE_POLICY)
    }

    // Split right inside a 3-byte Chinese UTF-8 character (`中` = E4 B8 AD): trailing 1 byte 0xAD + `abc\nnext\n`
    const full = Buffer.from('中abc\nnext\n', 'utf8')
    const splitBuf = full.subarray(2) // starts at byte 2 (0xAD), exact 5 bytes before `next\n`
    const trimmed = trimLeadingPartialLineFromBuffer(splitBuf, 100, false)
    expect(trimmed.droppedLeadingLine).toBe(true)
    expect(trimmed.startOffset).toBe(105) // exact raw byte offset (NOT 107 from \uFFFD expansion)
    expect(trimmed.text).toBe('next\n')

    const baseProfile: ServerProfile = {
      id: 'p1',
      name: 'Prod API',
      mode: 'ssh',
      host: '10.0.0.8',
      port: 22,
      username: 'ops',
      authType: 'password',
      logDirs: ['/var/log/api'],
      rememberPassword: true,
      hasSavedPassword: false,
      createdAt: '2026-11-27T00:00:00Z',
      updatedAt: '2026-11-27T00:00:00Z'
    }
    expect(profileNeedsPasswordPrompt(baseProfile)).toBe(true)
    expect(profileNeedsPasswordPrompt({ ...baseProfile, hasSavedPassword: true })).toBe(false)
    expect(matchesProfileQuery(baseProfile, '10.0.0.8')).toBe(true)
    expect(matchesProfileQuery(baseProfile, 'nonexistent')).toBe(false)
    expect(isCancelledIpcError(new Error('Remote command superseded by newer request'))).toBe(true)
    expect(
      isCancelledIpcError(new Error('Remote command cancelled because connection closed'))
    ).toBe(true)
    expect(isCancelledIpcError(new Error('Permission denied'))).toBe(false)
    expect(isValidRegex('^err.*\\d+$')).toBe(true)
    expect(isValidRegex('[unclosed')).toBe(false)
  })

  it('discovers dynamic JSON / logfmt fields, computes latency percentiles, and guards non-metric IDs', () => {
    const jsonEntries: LogEntry[] = [
      {
        id: 'j1',
        sourceFile: 'api.jsonl',
        startLine: 1,
        endLine: 1,
        timestamp: '2026-12-01T10:00:01Z',
        displayTime: '10:00:01',
        level: 'INFO',
        message: 'checkout ok',
        isJson: true,
        rawHeader: JSON.stringify({
          time: '2026-12-01T10:00:01Z',
          level: 'INFO',
          msg: 'checkout ok',
          user_id: 10086001,
          latency: '120ms',
          merchant: { id: 'M_01', tier: 'gold' },
          extra: '{"region":"cn-hz"}'
        })
      },
      {
        id: 'j2',
        sourceFile: 'api.jsonl',
        startLine: 2,
        endLine: 2,
        timestamp: '2026-12-01T10:00:02Z',
        displayTime: '10:00:02',
        level: 'WARN',
        message: 'checkout slow',
        isJson: true,
        rawHeader: JSON.stringify({
          time: '2026-12-01T10:00:02Z',
          level: 'WARN',
          msg: 'checkout slow',
          user_id: 10086002,
          latency: '1.5s',
          merchant: { id: 'M_01', tier: 'gold' },
          extra: '{"region":"cn-sh"}'
        })
      },
      {
        id: 'j3',
        sourceFile: 'api.jsonl',
        startLine: 3,
        endLine: 3,
        timestamp: '2026-12-01T10:00:03Z',
        displayTime: '10:00:03',
        level: 'INFO',
        message: 'checkout fast',
        isJson: true,
        rawHeader: JSON.stringify({
          time: '2026-12-01T10:00:03Z',
          level: 'INFO',
          msg: 'checkout fast',
          user_id: 10086003,
          latency: '40ms',
          merchant: { id: 'M_02', tier: 'silver' },
          extra: '{"region":"cn-hz"}'
        })
      }
    ]

    expect(hasAnyDynamicField(jsonEntries)).toBe(true)
    const f1 = extractEntryDynamicFields(jsonEntries[0])
    // Core envelope fields are excluded while nested objects & JSON strings flatten to 1 level
    expect(f1.time).toBeUndefined()
    expect(f1.msg).toBeUndefined()
    expect(f1['merchant.id']).toBe('M_01')
    expect(f1['extra.region']).toBe('cn-hz')
    expect(getEntryFieldValue(jsonEntries[1], 'latency')).toBe('1.5s')

    const discovered = discoverDynamicFields(jsonEntries).map((d) => d.name)
    expect(discovered).toContain('latency')
    expect(discovered).toContain('merchant.id')
    expect(discovered).toContain('extra.region')

    // Mixed ms / s values normalize into ms for accurate Min / Avg / P95 / Max
    const latencyStats = computeDynamicFieldStats(jsonEntries, 'latency')
    expect(latencyStats.withField).toBe(3)
    expect(latencyStats.numeric).not.toBeNull()
    expect(latencyStats.numeric!.unit).toBe('ms')
    expect(latencyStats.numeric!.min).toBe(40)
    expect(latencyStats.numeric!.max).toBe(1500)
    expect(latencyStats.numeric!.p95).toBe(1500)
    expect(formatMetricValue(latencyStats.numeric!.max, latencyStats.numeric!.unit)).toBe('1.5s')
    expect(formatMetricValue(latencyStats.numeric!.min, latencyStats.numeric!.unit)).toBe('40ms')

    // Discrete identifier keys (`user_id`) never produce misleading latency percentiles
    const userIdStats = computeDynamicFieldStats(jsonEntries, 'user_id')
    expect(userIdStats.numeric).toBeNull()

    // logfmt extraction supports quoted values and skips envelope fields
    const logfmtEntry: LogEntry = {
      id: 'lf1',
      sourceFile: 'worker.log',
      startLine: 1,
      endLine: 1,
      timestamp: '2026-12-01 10:00:01',
      displayTime: '10:00:01',
      level: 'INFO',
      message: 'level=info service="pay-worker" cost_ms=85 retries=2',
      rawHeader: '2026-12-01 10:00:01 level=info service="pay-worker" cost_ms=85 retries=2'
    }
    expect(extractEntryDynamicFields(logfmtEntry)).toEqual({
      service: 'pay-worker',
      cost_ms: '85',
      retries: '2'
    })

    expect(isClickableDynamicValue('M_01')).toBe(true)
    expect(isClickableDynamicValue('7')).toBe(false)
    expect(isClickableDynamicValue('42')).toBe(false)
    expect(isClickableDynamicValue('a')).toBe(false)

    // Pin eligibility matches dynamic field extractor rules (dotted top-level keys allowed, envelope/oversized blocked)
    expect(isPinnableField('merchant.id', 'M_01')).toBe(true)
    expect(isPinnableField('k8s.pod.name', 'api-01')).toBe(true)
    expect(isPinnableField('msg', 'checkout ok')).toBe(false)
    expect(isPinnableField('logger', 'api.router')).toBe(false)
    expect(isPinnableField('extra.message', 'nested msg')).toBe(false)
    expect(isPinnableField('note', 'x'.repeat(200))).toBe(false)
  })

  it('parses flexible time jump inputs and locates closest entry in chunk', () => {
    expect(parseTimeInputSeconds('14:20')).toBe(14 * 3600 + 20 * 60)
    expect(parseTimeInputSeconds('09:05:30')).toBe(9 * 3600 + 5 * 60 + 30)
    expect(parseTimeInputSeconds('14：20')).toBe(14 * 3600 + 20 * 60)
    expect(parseTimeInputSeconds('0815')).toBe(8 * 3600 + 15 * 60)
    expect(parseTimeInputSeconds('235959')).toBe(86399)
    expect(parseTimeInputSeconds('24:00')).toBeNull()
    expect(parseTimeInputSeconds('12:60')).toBeNull()
    expect(parseTimeInputSeconds('not-a-time')).toBeNull()

    const entries: LogEntry[] = [
      {
        id: 't1',
        sourceFile: 'a.log',
        startLine: 1,
        endLine: 1,
        timestamp: '2026-12-01 10:00:00',
        displayTime: '10:00:00',
        level: 'INFO',
        message: 'a',
        rawHeader: ''
      },
      {
        id: 't2',
        sourceFile: 'a.log',
        startLine: 2,
        endLine: 2,
        timestamp: '2026-12-01 14:20:03',
        displayTime: '14:20:03',
        level: 'ERRO',
        message: 'b',
        rawHeader: ''
      },
      {
        id: 't3',
        sourceFile: 'a.log',
        startLine: 3,
        endLine: 3,
        timestamp: '2026-12-01 14:25:00',
        displayTime: '14:25:00',
        level: 'INFO',
        message: 'c',
        rawHeader: ''
      }
    ]
    expect(findClosestEntryBySeconds(entries, 14 * 3600 + 20 * 60)?.id).toBe('t2')
    expect(findClosestEntryBySeconds(entries, 15 * 3600)?.id).toBe('t3')

    // Cross-midnight chunk (`23:00..01:00`) locates 00:02 and 01:30 near midnight/end rather than 23:00
    const midnightChunk: LogEntry[] = [
      { ...entries[0], id: 'm1', timestamp: '2026-11-30 23:00:00', displayTime: '23:00:00' },
      { ...entries[0], id: 'm2', timestamp: '2026-11-30 23:50:00', displayTime: '23:50:00' },
      { ...entries[0], id: 'm3', timestamp: '2026-12-01 00:05:00', displayTime: '00:05:00' },
      { ...entries[0], id: 'm4', timestamp: '2026-12-01 01:00:00', displayTime: '01:00:00' }
    ]
    expect(findClosestEntryBySeconds(midnightChunk, 2 * 60)?.id).toBe('m3')
    expect(findClosestEntryBySeconds(midnightChunk, 3600 + 30 * 60)?.id).toBe('m4')
    expect(findClosestEntryBySeconds(midnightChunk, 23 * 3600 + 30 * 60)?.id).toBe('m2')
  })

  it('generates bilingual shared MCP scenario prompts consistently', () => {
    expect(buildMcpPromptText('daily_bug_triage', {}, 'zh-CN')).toContain('otherFilesInDate')
    expect(buildMcpPromptText('daily_bug_triage', {}, 'en-US')).toContain('otherFilesInDate')
    expect(buildMcpPromptText('trace_request', {}, 'zh-CN')).toContain('<粘贴 TraceId>')
    expect(buildMcpPromptText('trace_request', {}, 'en-US')).toContain('<paste traceId>')
    expect(buildMcpPromptText('release_regression_check', { date: '2026-12-03' }, 'zh-CN')).toContain(
      'date: "2026-12-03"'
    )
    const zhSetup = buildMcpSetupPrompt('http://127.0.0.1:17820/mcp', 'vl_mcp_demo', 'zh-CN')
    const enSetup = buildMcpSetupPrompt('http://127.0.0.1:17820/mcp', 'vl_mcp_demo', 'en-US')
    expect(zhSetup).toContain('http://127.0.0.1:17820/mcp')
    expect(zhSetup).toContain('Authorization: Bearer vl_mcp_demo')
    expect(zhSetup).toContain('viewlog_get_status')
    expect(enSetup).toContain('http://127.0.0.1:17820/mcp')
    expect(enSetup).toContain('Authorization: Bearer vl_mcp_demo')
    expect(enSetup).toContain('viewlog_get_status')
  })

  it('keeps home snowfall cap non-self-intersecting, bounded under long deposition, and safe on narrow cards', () => {
    const card = { left: 120, top: 180, width: 680, height: 390 }
    const span = getSnowCapSpan(card)
    expect(span.width).toBeGreaterThan(600)
    expect(span.right - span.left).toBeCloseTo(span.width, 6)

    const state = buildInitialSnowState(span.width)
    const initialProfile = computeSnowCapProfile(card, state.bins)
    expect(initialProfile.topPoints.length).toBe(state.bins.length)
    expect(initialProfile.bottomPoints.length).toBe(state.bins.length)

    // Top ridge never drops below bottom lip (no endpoint self-intersection) and corners pinch cleanly
    for (let i = 0; i < initialProfile.topPoints.length; i++) {
      const top = initialProfile.topPoints[i]
      const bot = initialProfile.bottomPoints[i]
      expect(Number.isFinite(top.x) && Number.isFinite(top.y)).toBe(true)
      expect(Number.isFinite(bot.x) && Number.isFinite(bot.y)).toBe(true)
      expect(top.y).toBeLessThanOrEqual(bot.y + 1e-6)
    }
    expect(initialProfile.topPoints[0].y).toBeCloseTo(initialProfile.bottomPoints[0].y, 6)
    expect(initialProfile.topPoints.at(-1)!.y).toBeCloseTo(
      initialProfile.bottomPoints.at(-1)!.y,
      6
    )

    // Prolonged snowfall (2000 hits across full span) never flattens drifts into a uniform plateau
    for (let i = 0; i < 2000; i++) {
      const u = ((i * 0.61803398875) % 1 + 1) % 1
      depositSnow(state, u, 0.12)
    }
    const inner = Array.from(state.bins.slice(12, state.bins.length - 12))
    const minH = Math.min(...inner)
    const maxH = Math.max(...inner)
    const meanH = inner.reduce((a, b) => a + b, 0) / inner.length
    const stdDev = Math.sqrt(
      inner.reduce((acc, h) => acc + (h - meanH) * (h - meanH), 0) / inner.length
    )
    expect(maxH).toBeLessThanOrEqual(8.5 + 1e-6)
    expect(maxH - minH).toBeGreaterThan(2)
    expect(stdDev).toBeGreaterThan(0.6)

    // Compaction settles accumulated snow back toward initial drifts without undercutting them
    const beforeSettle = state.bins[Math.floor(state.bins.length / 2)]
    expect(settleSnowBins(state, 50)).toBe(true)
    expect(state.bins[Math.floor(state.bins.length / 2)]).toBeLessThanOrEqual(beforeSettle)
    for (let i = 1; i < state.bins.length - 1; i++) {
      expect(state.bins[i]).toBeGreaterThanOrEqual(state.initialBins[i] - 1e-6)
    }

    // Invalid inputs & degenerate narrow/zero card widths never throw or produce NaN
    expect(depositSnow(state, Number.NaN, 0.1)).toBe(false)
    expect(depositSnow(state, 0.5, -1)).toBe(false)
    expect(settleSnowBins(state, 0)).toBe(false)
    expect(computeCardCornerDrop(0, 0)).toBe(0)
    expect(computeSnowCapProfile({ left: 0, top: 0, width: 0, height: 0 }, state.bins).topPoints).toEqual([])
    expect(computeSnowCapProfile({ left: 0, top: 0, width: 20, height: 20 }, state.bins).topPoints).toEqual([])

    // Collision catches 100% of top-edge hits including valley-to-peak horizontal wind drift (no tunneling)
    const peakBins = new Float32Array(state.bins.length).fill(0.5)
    const midBin = Math.floor(peakBins.length / 2)
    peakBins[midBin] = 7.2
    const midX = span.left + (midBin / (peakBins.length - 1)) * span.width
    const tunnelCheck = resolveCardSnowHit(card.top - 1.2, midX, card.top - 0.2, card, peakBins)
    expect(tunnelCheck.hit).toBe(true)
    expect(tunnelCheck.depositU).toBeCloseTo(0.5, 1)

    // Rounded-corner shoulders outside capSpan still stop snowflakes cleanly without leaking into the card
    const leftCornerX = card.left + 2
    const leftCornerRimY = card.top + computeCardCornerDrop(2, card.width)
    expect(resolveCardSnowHit(leftCornerRimY - 2, leftCornerX, leftCornerRimY + 0.5, card, peakBins)).toEqual({
      hit: true,
      depositU: null
    })

    // Flakes already deep beside/behind the card or outside horizontal bounds do not falsely deposit on top
    expect(resolveCardSnowHit(card.top + 80, midX, card.top + 82, card, peakBins)).toEqual({
      hit: false,
      depositU: null
    })
    expect(resolveCardSnowHit(card.top - 2, card.left - 1, card.top + 1, card, peakBins)).toEqual({
      hit: false,
      depositU: null
    })
    expect(resolveCardSnowHit(Number.NaN, midX, card.top, card, peakBins)).toEqual({
      hit: false,
      depositU: null
    })

    // Spawn exclusion helper protects the card rectangle and snow-cap headroom
    expect(isInsideCardBounds(midX, card.top + 40, card)).toBe(true)
    expect(isInsideCardBounds(midX, card.top - 4, card)).toBe(true)
    expect(isInsideCardBounds(midX, card.top - 20, card)).toBe(false)
    expect(isInsideCardBounds(card.left - 5, card.top + 40, card)).toBe(false)
    expect(isInsideCardBounds(midX, card.top + 40, null)).toBe(false)
  })
})
