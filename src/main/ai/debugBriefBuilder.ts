import fs from 'fs'
import path from 'path'
import { extractBusinessCodeLocations } from '../../shared/codeLocation'
import { pickLocaleText, type Locale } from '../../shared/locale'
import { desensitizeText, getEntryRawText } from '../../shared/logEntry'
import type {
  BuildDebugBriefRequest,
  BuildDebugBriefResult,
  ConnectionStatus,
  ContextRequest,
  ContextResponse,
  DebugBriefCodeSnippet,
  LogEntry
} from '../../shared/types'
import { clampInt } from '../../shared/utils'
import { resolveLocalCodeFile } from '../ideOpener'

const MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024
const MAX_BRIEF_CHARS = 24 * 1024
const CONTEXT_FETCH_TIMEOUT_MS = 1500
const DEFAULT_SNIPPET_RADIUS = 15
const MAX_SNIPPETS_PER_BRIEF = 3
const MAX_TRACE_ENTRIES = 40

const EXT_LANG_MAP: Record<string, string> = {
  '.go': 'go',
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'python',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.scala': 'scala',
  '.rs': 'rust',
  '.rb': 'ruby',
  '.php': 'php',
  '.c': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.h': 'c',
  '.hpp': 'cpp',
  '.swift': 'swift',
  '.cs': 'csharp',
  '.dart': 'dart',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.lua': 'lua',
  '.sh': 'bash',
  '.vue': 'vue',
  '.svelte': 'svelte'
}

interface DebugBriefContextProvider {
  getStatus: () => ConnectionStatus
  readContext: (req: ContextRequest) => Promise<ContextResponse>
}

/**
 * Safely resolve and read a bounded ±radius line snippet around a stack frame location.
 * `resolveLocalCodeFile` already enforces realpath containment inside `localProjectDir`.
 */
export function readLocalCodeSnippet(
  localProjectDir: string | undefined,
  codeLocation: string,
  options?: { radius?: number; maskSensitive?: boolean }
): DebugBriefCodeSnippet | null {
  const trimmedRoot = localProjectDir?.trim()
  if (!trimmedRoot || !codeLocation.trim()) return null

  const root = path.resolve(trimmedRoot)
  const resolved = resolveLocalCodeFile(root, codeLocation)
  if (!resolved?.exists) return null

  let rawBuf: Buffer
  try {
    const st = fs.statSync(resolved.filePath)
    if (!st.isFile() || st.size === 0 || st.size > MAX_SOURCE_FILE_BYTES) return null
    rawBuf = fs.readFileSync(resolved.filePath)
  } catch {
    return null
  }
  if (rawBuf.subarray(0, 4096).includes(0x00)) return null

  const allLines = rawBuf.toString('utf8').split(/\r?\n/)
  if (allLines.length > 0 && allLines[allLines.length - 1] === '') {
    allLines.pop()
  }
  if (allLines.length === 0) return null

  const radius = clampInt(options?.radius, DEFAULT_SNIPPET_RADIUS, 3, 40)
  const targetLine = Math.min(Math.max(1, resolved.line), allLines.length)
  const startLine = Math.max(1, targetLine - radius)
  const endLine = Math.min(allLines.length, targetLine + radius)
  const width = Math.max(4, String(endLine).length)
  const mask = options?.maskSensitive ?? true

  const formatted: string[] = []
  for (let ln = startLine; ln <= endLine; ln++) {
    const rawLine = allLines[ln - 1] ?? ''
    const safeLine = mask ? desensitizeText(rawLine) : rawLine
    formatted.push(`${ln === targetLine ? '>>>' : '   '}${String(ln).padStart(width, ' ')} | ${safeLine}`)
  }

  const rel = path.relative(root, resolved.filePath).split(path.sep).join('/')
  const ext = path.extname(resolved.filePath).toLowerCase()

  return {
    codeLocation,
    relativePath: rel,
    filePath: resolved.filePath,
    targetLine,
    startLine,
    endLine,
    language: EXT_LANG_MAP[ext] ?? '',
    code: formatted.join('\n')
  }
}

function collectSnippets(
  localProjectDir: string | undefined,
  candidateLocations: string[],
  maskSensitive: boolean
): DebugBriefCodeSnippet[] {
  if (!localProjectDir?.trim() || candidateLocations.length === 0) return []
  const snippets: DebugBriefCodeSnippet[] = []
  const seen = new Set<string>()

  for (const loc of candidateLocations) {
    if (snippets.length >= MAX_SNIPPETS_PER_BRIEF) break
    const snippet = readLocalCodeSnippet(localProjectDir, loc, {
      radius: DEFAULT_SNIPPET_RADIUS,
      maskSensitive
    })
    if (!snippet) continue
    const key = `${snippet.filePath}:${snippet.targetLine}`
    if (seen.has(key)) continue
    seen.add(key)
    snippets.push(snippet)
  }
  return snippets
}

function formatSnippetSection(snippets: DebugBriefCodeSnippet[], locale?: Locale): string[] {
  if (snippets.length === 0) return []
  const out: string[] = [
    '',
    pickLocaleText(
      `### 映射本地源码片段（${snippets.length} 处）`,
      `### Mapped Local Source Snippets (${snippets.length})`,
      locale
    )
  ]
  for (const s of snippets) {
    out.push(`#### \`${s.relativePath}:${s.targetLine}\` (\`${s.filePath}\`)`, `\`\`\`${s.language}`, s.code, '```')
  }
  return out
}

async function fetchContextWithTimeout(
  provider: DebugBriefContextProvider,
  req: ContextRequest
): Promise<ContextResponse | null> {
  let timer: NodeJS.Timeout | null = null
  try {
    return await Promise.race([
      provider.readContext(req),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), CONTEXT_FETCH_TIMEOUT_MS)
        timer.unref?.()
      })
    ])
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function selectTraceEntriesForBrief(entries: LogEntry[]): {
  selected: LogEntry[]
  omittedCount: number
} {
  if (entries.length <= MAX_TRACE_ENTRIES) {
    return { selected: entries, omittedCount: 0 }
  }
  const keepIndices = new Set<number>()
  for (let i = 0; i < Math.min(12, entries.length); i++) keepIndices.add(i)
  for (let i = Math.max(0, entries.length - 12); i < entries.length; i++) keepIndices.add(i)
  for (const priorityLevel of ['ERRO', 'WARN'] as const) {
    for (let i = 0; i < entries.length && keepIndices.size < MAX_TRACE_ENTRIES; i++) {
      if (entries[i].level === priorityLevel) keepIndices.add(i)
    }
  }
  const sortedIdx = Array.from(keepIndices).sort((a, b) => a - b)
  return {
    selected: sortedIdx.map((i) => entries[i]),
    omittedCount: entries.length - sortedIdx.length
  }
}

function clampBlockBody(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const suffix = '\n... [truncated]'
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`
}

function finalizeBriefWithBudget(
  prefixLines: string[],
  logBlockHeading: string,
  logBody: string,
  extraBodyHeading: string | null,
  extraBody: string | null,
  suffixLines: string[],
  locale?: Locale
): { text: string; truncated: boolean } {
  const assemble = (mainText: string, extraText: string | null, notice: string): string => {
    const out = [...prefixLines, '', logBlockHeading, '```text', mainText, '```']
    if (extraBodyHeading && extraText !== null) {
      out.push('', extraBodyHeading, '```text', extraText, '```')
    }
    out.push(...suffixLines)
    if (notice) out.push(notice)
    return out.join('\n')
  }

  const full = assemble(logBody, extraBody, '')
  if (full.length <= MAX_BRIEF_CHARS) return { text: full, truncated: false }

  const notice = pickLocaleText(
    '> [注：排障上下文已按 24 KB 上限自动截断，核心故障与源码已优先保留]',
    '> [Note: Brief was automatically truncated at the 24 KB limit; primary error and code were preserved]',
    locale
  )
  // Drop optional surrounding context first when over budget, then clamp main log body inside its fence
  const skeletonLen = assemble('', null, notice).length
  const clampedMain = clampBlockBody(logBody, Math.max(160, MAX_BRIEF_CHARS - skeletonLen))
  const text = assemble(clampedMain, null, notice)
  return { text, truncated: true }
}

export async function buildDebugBrief(
  req: BuildDebugBriefRequest,
  provider: DebugBriefContextProvider
): Promise<BuildDebugBriefResult> {
  const status = provider.getStatus()
  const locale = req.locale
  const mask = req.maskSensitive ?? true
  const redact = (text: string): string => (mask ? desensitizeText(text) : text)
  const hasLocalProjectDir = Boolean(status.localProjectDir?.trim())
  const modeTag = status.mode === 'ssh' ? 'SSH' : pickLocaleText('本地', 'Local', locale)
  const safeSourceLabel = redact(status.label ? `${status.label} (${modeTag})` : modeTag)

  if (req.kind === 'issue-cluster') {
    const { cluster, file } = req
    const sample = cluster.sampleEntry
    const stackLines = sample.stackLines ?? []
    const candidateLocations = [
      ...(cluster.codeLocation ? [cluster.codeLocation] : []),
      ...extractBusinessCodeLocations(stackLines, MAX_SNIPPETS_PER_BRIEF)
    ]
    const snippets = collectSnippets(status.localProjectDir, candidateLocations, mask)

    let contextIncluded = false
    let contextHeading: string | null = null
    let contextBody: string | null = null
    if (
      req.includeContext !== false &&
      stackLines.length === 0 &&
      status.connected &&
      !status.idleDisconnected &&
      !file.toLowerCase().endsWith('.gz')
    ) {
      const ctxRes = await fetchContextWithTimeout(provider, {
        file,
        line: sample.startLine,
        before: 8,
        after: 8
      })
      if (ctxRes && ctxRes.entries.length > 1) {
        contextIncluded = true
        contextHeading = pickLocaleText(
          `### 前后上下文（第 ${ctxRes.startLine}--${ctxRes.endLine} 行）`,
          `### Surrounding Context (Lines ${ctxRes.startLine}--${ctxRes.endLine})`,
          locale
        )
        contextBody = ctxRes.entries
          .map(
            (e) =>
              `${e.startLine === sample.startLine ? '>>> ' : '    '}[L${e.startLine}] ${redact(getEntryRawText(e))}`
          )
          .join('\n')
      }
    }

    const timeSpan =
      cluster.firstSeen && cluster.lastSeen
        ? cluster.firstSeen === cluster.lastSeen
          ? cluster.lastSeen
          : `${cluster.firstSeen} ~ ${cluster.lastSeen}`
        : ''

    const metaLines: string[] = [
      pickLocaleText(
        `## ViewLog 排障上下文（${mask ? '已脱敏' : '原文'}）`,
        `## ViewLog Debug Brief (${mask ? 'Redacted' : 'Raw'})`,
        locale
      ),
      '',
      `- **${pickLocaleText('日志源', 'Source', locale)}**：${safeSourceLabel} · \`${file}\``,
      `- **${pickLocaleText('级别与频次', 'Level & Count', locale)}**：\`${cluster.level}\` · ${pickLocaleText(`出现 ${cluster.count} 次`, `${cluster.count} occurrence(s)`, locale)}${timeSpan ? `（\`${timeSpan}\`）` : ''}`
    ]

    if (cluster.httpEndpoint || cluster.bizCode) {
      const parts = [
        cluster.httpEndpoint ? `\`${redact(cluster.httpEndpoint)}\`` : '',
        cluster.bizCode ? `\`bizCode: ${cluster.bizCode}\`` : ''
      ].filter(Boolean)
      metaLines.push(
        `- **${pickLocaleText('接口 / 业务码', 'Endpoint / Code', locale)}**：${parts.join(' · ')}`
      )
    }

    if (cluster.affectedCtx.length > 0 || sample.traceId) {
      const parts = [
        cluster.affectedCtx.length > 0
          ? cluster.affectedCtx.map((c) => `\`${redact(c)}\``).join(', ')
          : '',
        sample.traceId ? `\`traceId: ${sample.traceId}\`` : ''
      ].filter(Boolean)
      metaLines.push(
        `- **${pickLocaleText('受影响上下文', 'Context / Trace', locale)}**：${parts.join(' · ')}`
      )
    }

    if (cluster.codeLocation) {
      metaLines.push(`- **${pickLocaleText('定位代码', 'Code Location', locale)}**：\`${cluster.codeLocation}\``)
    }

    const lineRange =
      sample.endLine > sample.startLine ? `${sample.startLine}--${sample.endLine}` : `${sample.startLine}`
    const suffixLines = [
      ...formatSnippetSection(snippets, locale),
      '',
      pickLocaleText(
        '请结合上述日志与本地源码片段分析根因，给出最小修复方案与回归测试建议。',
        'Please analyze the root cause from the logs and local source snippets above, and propose a minimal fix with regression test ideas.',
        locale
      )
    ]

    const clamped = finalizeBriefWithBudget(
      metaLines,
      pickLocaleText(`### 代表日志（第 ${lineRange} 行）`, `### Sample Log Entry (Line ${lineRange})`, locale),
      redact(getEntryRawText(sample)),
      contextHeading,
      contextBody,
      suffixLines,
      locale
    )
    return {
      markdown: clamped.text,
      masked: mask,
      snippetCount: snippets.length,
      hasLocalProjectDir,
      contextIncluded,
      truncated: clamped.truncated
    }
  }

  const { selected, omittedCount } = selectTraceEntriesForBrief(req.entries)
  const distinctFiles = new Set(req.entries.map((e) => e.sourceFile)).size
  const candidateLocations = selected.flatMap((e) =>
    e.stackLines?.length ? extractBusinessCodeLocations(e.stackLines, 2) : []
  )
  const snippets = collectSnippets(status.localProjectDir, candidateLocations, mask)

  const timelineText = selected
    .map(
      (entry) =>
        `[${entry.sourceFile}:${entry.startLine}] ${entry.displayTime || entry.timestamp} ${entry.level}\n${redact(getEntryRawText(entry))}`
    )
    .join('\n---\n')

  const metaLines: string[] = [
    pickLocaleText(
      `## ViewLog Trace 跨文件排障上下文（${mask ? '已脱敏' : '原文'}）`,
      `## ViewLog Cross-File Trace Brief (${mask ? 'Redacted' : 'Raw'})`,
      locale
    ),
    '',
    `- **${pickLocaleText('日志源', 'Source', locale)}**：${safeSourceLabel}`,
    `- **TraceId**：\`${req.traceId}\``,
    `- **${pickLocaleText('日期与命中', 'Date & Hits', locale)}**：\`${req.date || '-'}\` · ${pickLocaleText(`跨 ${distinctFiles} 个文件共 ${req.entries.length} 条`, `${req.entries.length} entry(s) across ${distinctFiles} file(s)`, locale)}${omittedCount > 0 ? pickLocaleText(`（已省略中间 ${omittedCount} 条普通记录）`, ` (${omittedCount} middle info entries omitted)`, locale) : ''}`
  ]

  const suffixLines = [
    ...formatSnippetSection(snippets, locale),
    '',
    pickLocaleText(
      '请按上述跨文件时间线与源码片段追踪请求失败根因，并给出最小修复方案。',
      'Please trace the failure root cause across the chronological timeline and source snippets above, and suggest a minimal fix.',
      locale
    )
  ]

  const clamped = finalizeBriefWithBudget(
    metaLines,
    pickLocaleText('### 时间线日志', '### Chronological Trace Timeline', locale),
    timelineText,
    null,
    null,
    suffixLines,
    locale
  )
  return {
    markdown: clamped.text,
    masked: mask,
    snippetCount: snippets.length,
    hasLocalProjectDir,
    contextIncluded: false,
    truncated: clamped.truncated || omittedCount > 0
  }
}
