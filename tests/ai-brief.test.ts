import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildDebugBrief, readLocalCodeSnippet } from '../src/main/ai/debugBriefBuilder'
import { analyzeLogEntries } from '../src/main/parser/issueAnalyzer'
import { parseRawText } from '../src/main/parser/logParser'
import { extractBusinessCodeLocations } from '../src/shared/codeLocation'
import type { ConnectionStatus, ContextRequest, ContextResponse, LogEntry, LogLevel } from '../src/shared/types'

const tmpDirs: string[] = []

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function makeProvider(
  status: ConnectionStatus,
  readContext?: (req: ContextRequest) => Promise<ContextResponse>
) {
  return {
    getStatus: () => status,
    readContext:
      readContext ??
      (async () => ({ file: '', entries: [], focusLine: 1, startLine: 1, endLine: 1 }))
  }
}

function mkTraceEntry(i: number, level: LogLevel, message: string, sourceFile = 'svc.log'): LogEntry {
  const sec = String(i % 60).padStart(2, '0')
  return {
    id: `${sourceFile}:${i}`,
    sourceFile,
    startLine: i,
    endLine: i,
    timestamp: `2026-11-27T10:00:${sec}.000Z`,
    displayTime: `10:00:${sec}`,
    level,
    traceId: 'trace-id',
    message,
    rawHeader: message
  }
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

describe('AI Debug Brief builder (Stage 1)', () => {
  it('extracts deduplicated business code locations while skipping middleware frames', () => {
    expect(
      extractBusinessCodeLocations(
        [
          'Stack:',
          '1. myapp/internal/middleware.Response',
          '   /workspace/myapp/internal/middleware/response.go:25',
          '2. myapp/internal/controller/media.(*MediaController).UploadFile',
          '   /workspace/myapp/internal/controller/media/upload.go:58',
          '3. myapp/internal/logic/media.(*MediaService).VerifyToken',
          '   /workspace/myapp/internal/logic/media/verify.go:104',
          '4. duplicate frame',
          '   /workspace/myapp/internal/controller/media/upload.go:58'
        ],
        3
      )
    ).toEqual([
      'internal/controller/media/upload.go:58',
      'internal/logic/media/verify.go:104'
    ])
  })

  it('reads redacted local source snippets with >>> marker and enforces traversal/size/binary guards', () => {
    const repoDir = makeTmpDir('viewlog-repo-')
    const srcFile = path.join(repoDir, 'internal', 'controller', 'media', 'upload.go')
    fs.mkdirSync(path.dirname(srcFile), { recursive: true })
    const lines = Array.from({ length: 30 }, (_, idx) =>
      idx + 1 === 18
        ? '  secret := "password=super_secret_123 ip=198.51.100.88"'
        : `  // line ${idx + 1}`
    )
    fs.writeFileSync(srcFile, `${lines.join('\n')}\n`, 'utf8')

    const snippet = readLocalCodeSnippet(
      repoDir,
      '/workspace/myapp/internal/controller/media/upload.go:18',
      { radius: 3, maskSensitive: true }
    )
    expect(snippet).toMatchObject({
      relativePath: 'internal/controller/media/upload.go',
      targetLine: 18,
      language: 'go'
    })
    expect(snippet!.code).toContain('>>>  18 |')
    expect(snippet!.code).toContain('password=<REDACTED>')
    expect(snippet!.code).toContain('198.51.*.*')
    expect(snippet!.code).not.toContain('super_secret_123')

    const outsideFile = path.join(path.dirname(repoDir), `outside-${Date.now()}.go`)
    fs.writeFileSync(outsideFile, 'package secret\n', 'utf8')
    try {
      expect(readLocalCodeSnippet(repoDir, `../${path.basename(outsideFile)}:1`)).toBeNull()
    } finally {
      fs.rmSync(outsideFile, { force: true })
    }

    const binFile = path.join(repoDir, 'internal', 'bin.go')
    fs.writeFileSync(binFile, Buffer.from([0x61, 0x00, 0x62, 0x0a]))
    expect(readLocalCodeSnippet(repoDir, 'internal/bin.go:1')).toBeNull()
  })

  it('builds redacted issue-cluster brief with mapped local source snippets', async () => {
    const repoDir = makeTmpDir('viewlog-brief-repo-')
    const srcFile = path.join(repoDir, 'internal', 'controller', 'media', 'upload.go')
    fs.mkdirSync(path.dirname(srcFile), { recursive: true })
    fs.writeFileSync(
      srcFile,
      'package media\nfunc UploadFile() error {\n  return verifyToken()\n}\n',
      'utf8'
    )

    const raw = [
      '2026-11-27T09:29:24.218+08:00 [ERRO] {11112222333344445555666677770001} 媒体文件上传失败 deviceKey:real_secret_key_999 phone=13812345678 ip=198.51.100.22',
      'Stack:',
      '1. myapp/internal/controller/media.(*MediaController).UploadFile',
      '   /workspace/myapp/internal/controller/media/upload.go:3'
    ].join('\n')

    const report = analyzeLogEntries('error-20261127.log', parseRawText(raw, 'error-20261127.log', 1), {
      truncated: false,
      locale: 'zh-CN'
    })

    const brief = await buildDebugBrief(
      { kind: 'issue-cluster', file: 'error-20261127.log', cluster: report.clusters[0], locale: 'zh-CN' },
      makeProvider(
        { connected: true, mode: 'ssh', label: 'prod-api', logDirs: ['/var/log/app'], localProjectDir: repoDir },
        async () => {
          throw new Error('should not fetch context when stack is present')
        }
      )
    )

    expect(brief).toMatchObject({
      masked: true,
      snippetCount: 1,
      hasLocalProjectDir: true,
      contextIncluded: false
    })
    expect(brief.markdown).toContain('deviceKey=<REDACTED>')
    expect(brief.markdown).toContain('138****5678')
    expect(brief.markdown).toContain('198.51.*.*')
    expect(brief.markdown).not.toContain('real_secret_key_999')
    expect(brief.markdown).toContain('```go')
    expect(brief.markdown).toContain('>>>   3 |   return verifyToken()')
  })

  it('fetches surrounding context for stackless issues and degrades gracefully on failure', async () => {
    const raw =
      '198.51.100.12 - - [27/Nov/2026:10:01:02 +0800] "POST /api/orders/1001/pay HTTP/1.1" 502 157 "-" "curl/8.4"'
    const report = analyzeLogEntries(
      'access-2026-11-27.log',
      parseRawText(raw, 'access-2026-11-27.log', 100),
      { truncated: false, locale: 'zh-CN' }
    )
    const status: ConnectionStatus = { connected: true, mode: 'local', label: 'gateway' }

    const withCtx = await buildDebugBrief(
      { kind: 'issue-cluster', file: 'access-2026-11-27.log', cluster: report.clusters[0], locale: 'zh-CN' },
      makeProvider(status, async () => ({
        file: 'access-2026-11-27.log',
        focusLine: 100,
        startLine: 99,
        endLine: 101,
        entries: parseRawText(
          `198.51.100.12 - - [27/Nov/2026:10:01:00 +0800] "GET /api/orders/1001 HTTP/1.1" 200 842 "-" "curl/8.4"\n${raw}`,
          'access-2026-11-27.log',
          99
        )
      }))
    )
    expect(withCtx.contextIncluded).toBe(true)
    expect(withCtx.markdown).toContain('前后上下文')
    expect(withCtx.markdown).toContain('>>> [L100]')
    expect(withCtx.markdown).toContain('198.51.*.*')

    const degraded = await buildDebugBrief(
      { kind: 'issue-cluster', file: 'access-2026-11-27.log', cluster: report.clusters[0], locale: 'zh-CN' },
      makeProvider(status, async () => {
        throw new Error('remote timeout')
      })
    )
    expect(degraded.contextIncluded).toBe(false)
    expect(degraded.markdown).toContain('POST /api/orders/1001/pay')
  })

  it('builds trace brief across files with omission of excess middle INFO lines and 24 KB cap', async () => {
    const traceEntries = Array.from({ length: 55 }, (_, idx) => {
      const i = idx + 1
      return i === 28
        ? mkTraceEntry(i, 'ERRO', 'critical middle failure', 'error.log')
        : mkTraceEntry(i, 'INFO', `step ${i} token=secret_${i}`)
    })

    const res = await buildDebugBrief(
      { kind: 'trace', traceId: 'trace-abc', date: '2026-11-27', entries: traceEntries, locale: 'en-US' },
      makeProvider({ connected: true, mode: 'local', label: 'local-test' })
    )

    expect(res.truncated).toBe(true)
    expect(res.markdown).toContain('critical middle failure')
    expect(res.markdown).toContain('token=<REDACTED>')
    expect(res.markdown).not.toContain('secret_1')
    expect(res.markdown.length).toBeLessThanOrEqual(24 * 1024)
  })

  it('blocks symlink escape, handles NaN radius, prioritizes ERRO over WARN, preserves snippets on 24 KB budget, and redacts metadata', async () => {
    const repoDir = makeTmpDir('viewlog-brief-hardening-')
    const srcFile = path.join(repoDir, 'internal', 'service', 'pay.go')
    fs.mkdirSync(path.dirname(srcFile), { recursive: true })
    fs.writeFileSync(srcFile, 'package service\nfunc Charge() error {\n  return nil\n}\n', 'utf8')

    const nanSnippet = readLocalCodeSnippet(repoDir, 'internal/service/pay.go:2', { radius: Number.NaN })
    expect(nanSnippet!.code).toContain('>>>   2 | func Charge() error {')

    if (process.platform !== 'win32') {
      const outsideDir = makeTmpDir('viewlog-brief-outside-')
      const secretFile = path.join(outsideDir, 'leak.go')
      fs.writeFileSync(secretFile, 'package leak\n// top-secret\n', 'utf8')
      fs.symlinkSync(secretFile, path.join(repoDir, 'internal', 'leak.go'))
      expect(readLocalCodeSnippet(repoDir, 'internal/leak.go:1')).toBeNull()
    }

    const giantStack = [
      '   /workspace/app/internal/service/pay.go:2',
      ...Array.from({ length: 420 }, (_, i) => `   /workspace/app/frame_${i}.go:${i + 1} detail=${'A'.repeat(60)}`)
    ]
    const brief = await buildDebugBrief(
      {
        kind: 'issue-cluster',
        file: 'error.log',
        cluster: {
          id: 'c1',
          level: 'ERRO',
          title: 'giant stack boom',
          count: 3,
          firstSeen: '10:00:00',
          lastSeen: '10:01:00',
          httpEndpoint: 'POST /api/pay?token=raw_ep_secret_888',
          affectedCtx: ['198.51.100.77', 'user-13911112222'],
          codeLocation: 'internal/service/pay.go:2',
          searchKeyword: 'giant stack boom',
          sampleEntry: {
            ...mkTraceEntry(1, 'ERRO', 'giant stack boom', 'error.log'),
            endLine: giantStack.length + 1,
            ctx: 'ctx-13812345678',
            rawHeader: '2026-11-27 10:00:00 [ERRO] giant stack boom',
            stackLines: giantStack
          }
        },
        locale: 'en-US'
      },
      makeProvider({ connected: true, mode: 'ssh', label: 'prod-198.51.100.55', localProjectDir: repoDir })
    )
    expect(brief.truncated).toBe(true)
    expect(brief.markdown.length).toBeLessThanOrEqual(24 * 1024)
    expect(brief.markdown).toContain('func Charge() error {')
    expect(brief.markdown).toContain('prod-198.51.*.*')
    expect(brief.markdown).not.toContain('raw_ep_secret_888')
    expect(brief.markdown).toContain('139****2222')
    expect(((brief.markdown.match(/```/g) ?? []).length) % 2).toBe(0)

    const warnHeavyTrace = Array.from({ length: 45 }, (_, idx) => {
      const i = idx + 1
      const level = i === 25 ? 'ERRO' : i <= 22 ? 'WARN' : 'INFO'
      return mkTraceEntry(i, level, level === 'ERRO' ? 'MUST_KEEP_MIDDLE_ERRO' : `msg-${i}`)
    })
    const traceBrief = await buildDebugBrief(
      { kind: 'trace', traceId: 'trace-warn-heavy', date: '2026-11-27', entries: warnHeavyTrace, locale: 'en-US' },
      makeProvider({ connected: true, mode: 'local', label: 'local' })
    )
    expect(traceBrief.markdown).toContain('MUST_KEEP_MIDDLE_ERRO')
  })

  it('caches per-root basename index so batch missed stack frames scan the directory tree once', async () => {
    const repoDir = makeTmpDir('viewlog-ide-index-cache-')
    for (let d = 0; d < 6; d++) {
      const sub = path.join(repoDir, `pkg_${d}`)
      fs.mkdirSync(sub, { recursive: true })
      fs.writeFileSync(path.join(sub, `mod_${d}.go`), `package pkg_${d}\nfunc Run() {}\n`, 'utf8')
    }

    const { resolveLocalCodeFile } = await import('../src/main/ideOpener')
    const { vi } = await import('vitest')
    const spy = vi.spyOn(fs, 'readdirSync')
    try {
      // 25 distinct missing files must trigger only 1 directory tree traversal (7 dirs: root + 6 subdirs)
      for (let i = 0; i < 25; i++) {
        const res = resolveLocalCodeFile(repoDir, `/vendor/third_party/missing_${i}.go:${i + 1}`)
        expect(res?.exists).toBe(false)
      }
      expect(spy.mock.calls.length).toBeLessThanOrEqual(7)

      // Positive lookup via the same cached index still resolves cleanly with 0 extra readdirSync calls
      const callsBeforeHit = spy.mock.calls.length
      const hit = resolveLocalCodeFile(repoDir, '/remote/build/mod_3.go:2')
      expect(hit?.exists).toBe(true)
      expect(hit?.filePath).toContain(path.join('pkg_3', 'mod_3.go'))
      expect(spy.mock.calls.length).toBe(callsBeforeHit)
    } finally {
      spy.mockRestore()
    }
  })
})
