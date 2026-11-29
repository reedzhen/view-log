import { execFile, spawn } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { parseCodeLocation } from '../shared/codeLocation'
import { pickLocaleText } from '../shared/locale'
import type { IdeType, OpenInIdeResult } from '../shared/types'

export { parseCodeLocation }

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'vendor',
  'dist',
  'build',
  'out',
  'target',
  '.next',
  '.nuxt',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.vscode'
])

const BLOCKED_CUSTOM_SCHEMES = new Set([
  'file',
  'smb',
  'http',
  'https',
  'javascript',
  'vbscript',
  'data',
  'ms-msdt',
  'search-ms',
  'ms-officecmd',
  'shell',
  'cmd',
  'powershell',
  'about',
  'blob'
])

const JETBRAINS_MAC_APPS: Partial<Record<IdeType, string[]>> = {
  goland: ['GoLand'],
  idea: ['IntelliJ IDEA', 'IntelliJ IDEA CE', 'IntelliJ IDEA Ultimate'],
  pycharm: ['PyCharm', 'PyCharm CE', 'PyCharm Professional'],
  webstorm: ['WebStorm']
}

const JETBRAINS_WIN_APPS: Partial<Record<IdeType, { dirPrefix: string; exe: string }>> = {
  goland: { dirPrefix: 'GoLand', exe: 'goland64.exe' },
  idea: { dirPrefix: 'IntelliJ IDEA', exe: 'idea64.exe' },
  pycharm: { dirPrefix: 'PyCharm', exe: 'pycharm64.exe' },
  webstorm: { dirPrefix: 'WebStorm', exe: 'webstorm64.exe' }
}

const JETBRAINS_LINUX_APPS: Partial<
  Record<IdeType, { bins: string[]; dirPrefix: string; sh: string }>
> = {
  goland: { bins: ['goland'], dirPrefix: 'GoLand', sh: 'goland.sh' },
  idea: {
    bins: ['idea', 'intellij-idea-ultimate', 'intellij-idea-community'],
    dirPrefix: 'idea',
    sh: 'idea.sh'
  },
  pycharm: {
    bins: ['pycharm', 'pycharm-professional', 'pycharm-community'],
    dirPrefix: 'pycharm',
    sh: 'pycharm.sh'
  },
  webstorm: { bins: ['webstorm'], dirPrefix: 'WebStorm', sh: 'webstorm.sh' }
}

/**
 * Normalize an OS file path (POSIX `/Users/...` or Windows `C:\Users\...`) into a valid
 * URI path segment (`/Users/...` or `/C:/Users/...`) for IDE custom URL schemes.
 */
export function toIdeUriPath(filePath: string): string {
  const posix = filePath.replace(/\\/g, '/')
  const withLeading = posix.startsWith('/') ? posix : `/${posix}`
  return withLeading
    .split('/')
    .map((seg, idx) => {
      if (idx === 1 && /^[A-Za-z]:$/.test(seg)) return seg
      return encodeURIComponent(seg)
    })
    .join('/')
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function tryRealpathSync(target: string): string | null {
  try {
    return fs.realpathSync(target)
  } catch {
    return null
  }
}

function isReadableFileSync(target: string): boolean {
  try {
    return fs.statSync(target).isFile()
  } catch {
    return false
  }
}

function isDirectorySync(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false
  }
}

/**
 * Verify candidate is a readable file whose real (symlink-resolved) path stays strictly inside realRoot.
 */
function isSafeFileInsideRoot(root: string, realRoot: string, candidate: string): string | null {
  if (!isInsideRoot(root, candidate) || !isReadableFileSync(candidate)) {
    return null
  }
  const realCandidate = tryRealpathSync(candidate)
  if (!realCandidate || !isInsideRoot(realRoot, realCandidate)) {
    return null
  }
  const relFromRealRoot = path.relative(realRoot, realCandidate)
  return path.resolve(root, relFromRealRoot)
}

/**
 * Fast bounded BFS inside localProjectDir for basename-only stack frames
 * (e.g. Java `OrderService.java:84` or short paths whose prefix differs from local layout).
 */
function findFileBySuffixBounded(
  root: string,
  realRoot: string,
  targetSuffix: string,
  maxVisits = 4000
): string | null {
  const suffixParts = targetSuffix.split('/').filter(Boolean)
  const targetBase = suffixParts[suffixParts.length - 1]
  if (!targetBase) return null

  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }]
  let head = 0
  let visits = 0
  let basenameFallback: string | null = null

  while (head < queue.length && visits < maxVisits) {
    const { dir, depth } = queue[head++]
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      visits++
      if (visits > maxVisits) break
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && depth < 10) {
          queue.push({ dir: full, depth: depth + 1 })
        }
      } else if ((entry.isFile() || entry.isSymbolicLink()) && entry.name === targetBase) {
        const safeReal = isSafeFileInsideRoot(root, realRoot, full)
        if (!safeReal) continue
        const relPosix = path.relative(root, full).split(path.sep).join('/')
        if (relPosix === targetSuffix || relPosix.endsWith(`/${targetSuffix}`)) {
          return safeReal
        }
        if (!basenameFallback) {
          basenameFallback = safeReal
        }
      }
    }
  }

  return basenameFallback
}

const MAX_RESOLVED_CACHE = 300
const NEGATIVE_CACHE_TTL_MS = 45_000
const resolvedFileCache = new Map<string, { filePath: string | null; cachedAt: number }>()
const installedIdeCache = new Map<string, string | null>()

function readResolvedCache(
  root: string,
  realRoot: string,
  key: string
): { kind: 'positive'; filePath: string } | { kind: 'negative' } | null {
  const hit = resolvedFileCache.get(key)
  if (!hit) return null
  if (hit.filePath !== null) {
    const safe = isSafeFileInsideRoot(root, realRoot, hit.filePath)
    resolvedFileCache.delete(key)
    if (safe) {
      resolvedFileCache.set(key, hit)
      return { kind: 'positive', filePath: safe }
    }
    return null
  }
  if (Date.now() - hit.cachedAt < NEGATIVE_CACHE_TTL_MS) {
    resolvedFileCache.delete(key)
    resolvedFileCache.set(key, hit)
    return { kind: 'negative' }
  }
  resolvedFileCache.delete(key)
  return null
}

function writeResolvedCache(key: string, filePath: string | null): void {
  if (resolvedFileCache.has(key)) {
    resolvedFileCache.delete(key)
  } else if (resolvedFileCache.size >= MAX_RESOLVED_CACHE) {
    const oldest = resolvedFileCache.keys().next().value
    if (oldest !== undefined) resolvedFileCache.delete(oldest)
  }
  resolvedFileCache.set(key, { filePath, cachedAt: Date.now() })
}

export function resolveLocalCodeFile(
  localProjectDir: string,
  codeLocation: string
): { filePath: string; line: number; column?: number; exists: boolean } | null {
  const trimmedDir = localProjectDir?.trim()
  if (!trimmedDir) return null

  const parsed = parseCodeLocation(codeLocation)
  if (!parsed) return null

  const root = path.resolve(trimmedDir)
  const realRoot = tryRealpathSync(root) ?? root
  const cacheKey = `${realRoot}\0${parsed.rawPath}`
  const cached = readResolvedCache(root, realRoot, cacheKey)

  if (cached?.kind === 'positive') {
    return { filePath: cached.filePath, line: parsed.line, column: parsed.column, exists: true }
  }

  if (path.isAbsolute(parsed.rawPath)) {
    const safeAbs = isSafeFileInsideRoot(root, realRoot, path.resolve(parsed.rawPath))
    if (safeAbs) {
      writeResolvedCache(cacheKey, safeAbs)
      return { filePath: safeAbs, line: parsed.line, column: parsed.column, exists: true }
    }
  }

  const normalized = parsed.rawPath.replace(/^[A-Za-z]:/, '').replace(/^\/+/, '')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.some((s) => s === '..')) return null

  for (let strip = 0, maxStrip = Math.max(0, segments.length - 1); strip <= maxStrip; strip++) {
    const suffix = segments.slice(strip).join('/')
    if (!suffix) continue
    const safeCandidate = isSafeFileInsideRoot(root, realRoot, path.resolve(root, suffix))
    if (safeCandidate) {
      writeResolvedCache(cacheKey, safeCandidate)
      return { filePath: safeCandidate, line: parsed.line, column: parsed.column, exists: true }
    }
  }

  if (cached?.kind !== 'negative') {
    const searchSuffix = segments.slice(Math.max(0, segments.length - 3)).join('/')
    const found = findFileBySuffixBounded(root, realRoot, searchSuffix)
    if (found) {
      writeResolvedCache(cacheKey, found)
      return { filePath: found, line: parsed.line, column: parsed.column, exists: true }
    }
    writeResolvedCache(cacheKey, null)
  }

  const fallback = path.resolve(root, normalized)
  if (!isInsideRoot(root, fallback)) return null
  const realFallback = tryRealpathSync(fallback)
  if (realFallback && !isInsideRoot(realRoot, realFallback)) return null
  return { filePath: fallback, line: parsed.line, column: parsed.column, exists: false }
}

/**
 * Build an IDE deep-link URL for jumping directly to file:line across popular or custom IDEs.
 */
export function buildIdeUrl(
  ide: IdeType,
  filePath: string,
  line: number,
  column?: number,
  customIdeUrl?: string
): string | null {
  const colSuffix = column && column > 0 ? `:${column}` : ''
  const encodedPath = toIdeUriPath(filePath)
  const normalizedRawPath = filePath.replace(/\\/g, '/')
  switch (ide) {
    case 'cursor':
    case 'vscode':
    case 'zed':
      return `${ide}://file${encodedPath}:${line}${colSuffix}`
    case 'goland':
    case 'idea':
    case 'pycharm':
    case 'webstorm':
      return `${ide}://open?file=${encodeURIComponent(normalizedRawPath)}&line=${line}`
    case 'system':
      return null
    case 'custom': {
      const tpl = (customIdeUrl ?? '').trim()
      const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(tpl)
      if (!schemeMatch || BLOCKED_CUSTOM_SCHEMES.has(schemeMatch[1].toLowerCase())) {
        return null
      }
      return tpl
        .replace(/\{file\}/g, encodedPath)
        .replace(/\{rawFile\}/g, encodeURIComponent(normalizedRawPath))
        .replace(/\{line\}/g, String(line))
        .replace(/\{col\}/g, String(column ?? 1))
    }
    default:
      return `cursor://file${encodedPath}:${line}${colSuffix}`
  }
}

function findInstalledMacApp(ide: IdeType, appNames: string[]): string | null {
  if (process.platform !== 'darwin') return null
  const cacheKey = `mac:${ide}`
  if (installedIdeCache.has(cacheKey)) {
    const hit = installedIdeCache.get(cacheKey)!
    if (!hit || fs.existsSync(hit)) return hit
  }
  const roots = ['/Applications', path.join(os.homedir(), 'Applications')]
  for (const name of appNames) {
    for (const root of roots) {
      const bundle = path.join(root, `${name}.app`)
      if (fs.existsSync(bundle)) {
        installedIdeCache.set(cacheKey, bundle)
        return bundle
      }
    }
  }
  installedIdeCache.set(cacheKey, null)
  return null
}

function findInstalledWinJetBrainsExe(
  ide: IdeType,
  spec: { dirPrefix: string; exe: string }
): string | null {
  if (process.platform !== 'win32') return null
  const cacheKey = `win:${ide}`
  if (installedIdeCache.has(cacheKey)) {
    const hit = installedIdeCache.get(cacheKey)!
    if (!hit || fs.existsSync(hit)) return hit
  }
  const roots = [
    process.env['LOCALAPPDATA'] ? path.join(process.env['LOCALAPPDATA'], 'Programs') : '',
    process.env['ProgramFiles'] ? path.join(process.env['ProgramFiles'], 'JetBrains') : ''
  ].filter(Boolean)

  for (const root of roots) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    const matchingDirs = entries
      .filter((e) => e.isDirectory() && e.name.toLowerCase().startsWith(spec.dirPrefix.toLowerCase()))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const dirName of matchingDirs) {
      const candidate = path.join(root, dirName, 'bin', spec.exe)
      if (isReadableFileSync(candidate)) {
        installedIdeCache.set(cacheKey, candidate)
        return candidate
      }
    }
  }
  installedIdeCache.set(cacheKey, null)
  return null
}

function isExecutableFileSync(target: string): boolean {
  try {
    if (!fs.statSync(target).isFile()) return false
    fs.accessSync(target, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function findInstalledLinuxJetBrainsBin(
  ide: IdeType,
  opts?: {
    platform?: NodeJS.Platform
    homeDir?: string
    pathEnv?: string
    installRoots?: string[]
  }
): string | null {
  const platform = opts?.platform ?? process.platform
  if (platform !== 'linux') return null
  const spec = JETBRAINS_LINUX_APPS[ide]
  if (!spec) return null

  const useCache = !opts
  const cacheKey = `linux:${ide}`
  if (useCache && installedIdeCache.has(cacheKey)) {
    const hit = installedIdeCache.get(cacheKey)!
    if (!hit || isExecutableFileSync(hit)) return hit
  }

  const homeDir = opts?.homeDir ?? os.homedir()
  const pathDirs = (opts?.pathEnv ?? process.env['PATH'] ?? '')
    .split(':')
    .map((d) => d.trim())
    .filter(Boolean)
  const binDirs = Array.from(
    new Set([
      path.join(homeDir, '.local', 'share', 'JetBrains', 'Toolbox', 'scripts'),
      ...pathDirs,
      '/snap/bin',
      path.join(homeDir, '.local', 'bin')
    ])
  )

  for (const dir of binDirs) {
    for (const bin of spec.bins) {
      const candidate = path.join(dir, bin)
      if (isExecutableFileSync(candidate)) {
        if (useCache) installedIdeCache.set(cacheKey, candidate)
        return candidate
      }
    }
  }

  const installRoots = opts?.installRoots ?? [
    '/opt',
    path.join(homeDir, '.local', 'share', 'JetBrains')
  ]
  for (const root of installRoots) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    const matchingDirs = entries
      .filter((e) => e.isDirectory() && e.name.toLowerCase().startsWith(spec.dirPrefix.toLowerCase()))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const dirName of matchingDirs) {
      const candidate = path.join(root, dirName, 'bin', spec.sh)
      if (isExecutableFileSync(candidate)) {
        if (useCache) installedIdeCache.set(cacheKey, candidate)
        return candidate
      }
    }
  }

  if (useCache) installedIdeCache.set(cacheKey, null)
  return null
}

function openWithMacApp(appPath: string, filePath: string, line: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile('/usr/bin/open', ['-na', appPath, '--args', '--line', String(line), filePath], (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function openWithDetachedBin(binPath: string, filePath: string, line: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(binPath, ['--line', String(line), filePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: process.platform === 'win32'
    })
    child.once('error', reject)
    child.once('spawn', () => {
      child.unref()
      resolve()
    })
  })
}

async function tryLaunchJetBrainsStandalone(
  ide: IdeType,
  filePath: string,
  line: number
): Promise<boolean> {
  const macApps = JETBRAINS_MAC_APPS[ide]
  if (macApps) {
    const bundle = findInstalledMacApp(ide, macApps)
    if (bundle) {
      try {
        await openWithMacApp(bundle, filePath, line)
        return true
      } catch {
        // Fall through to URL scheme
      }
    }
  }
  const winSpec = JETBRAINS_WIN_APPS[ide]
  if (winSpec) {
    const exe = findInstalledWinJetBrainsExe(ide, winSpec)
    if (exe) {
      try {
        await openWithDetachedBin(exe, filePath, line)
        return true
      } catch {
        // Fall through to URL scheme
      }
    }
  }
  const linuxBin = findInstalledLinuxJetBrainsBin(ide)
  if (linuxBin) {
    try {
      await openWithDetachedBin(linuxBin, filePath, line)
      return true
    } catch {
      // Fall through to URL scheme
    }
  }
  return false
}

interface IdeLauncher {
  openExternal: (url: string) => Promise<void>
  openPath?: (filePath: string) => Promise<string>
}

function buildOpenedResult(filePath: string, line: number, url?: string): OpenInIdeResult {
  const base = path.basename(filePath)
  return {
    ok: true,
    filePath,
    url,
    message: pickLocaleText(`已打开 ${base}:${line}`, `Opened ${base}:${line}`)
  }
}

export async function openCodeLocationInIde(
  localProjectDir: string,
  codeLocation: string,
  ide: IdeType,
  launcher: IdeLauncher | ((url: string) => Promise<void>),
  customIdeUrl?: string
): Promise<OpenInIdeResult> {
  const openExternal = typeof launcher === 'function' ? launcher : launcher.openExternal
  const openPath = typeof launcher === 'function' ? undefined : launcher.openPath

  if (!localProjectDir || !localProjectDir.trim()) {
    return {
      ok: false,
      message: pickLocaleText(
        '请先在连接配置中设置「本地源码目录」',
        'Please set a Local Source Directory in Connection Settings first'
      )
    }
  }
  const root = path.resolve(localProjectDir.trim())
  if (!isDirectorySync(root)) {
    return {
      ok: false,
      message: pickLocaleText(
        `本地源码目录不存在：${root}`,
        `Local source directory does not exist: ${root}`
      )
    }
  }

  const resolved = resolveLocalCodeFile(root, codeLocation)
  if (!resolved) {
    return {
      ok: false,
      message: pickLocaleText(
        `无法解析代码位置：${codeLocation}`,
        `Unable to parse code location: ${codeLocation}`
      )
    }
  }
  if (!resolved.exists) {
    return {
      ok: false,
      filePath: resolved.filePath,
      message: pickLocaleText(
        `在本地源码目录中未找到文件：${codeLocation}`,
        `File not found in local source directory: ${codeLocation}`
      )
    }
  }

  if (ide === 'system') {
    if (!openPath) {
      return {
        ok: false,
        message: pickLocaleText(
          '当前环境不支持系统默认打开',
          'System default app launcher is unavailable in this environment'
        )
      }
    }
    try {
      const errMsg = await openPath(resolved.filePath)
      if (errMsg) {
        return {
          ok: false,
          filePath: resolved.filePath,
          message: pickLocaleText(`打开文件失败：${errMsg}`, `Failed to open file: ${errMsg}`)
        }
      }
      return {
        ok: true,
        filePath: resolved.filePath,
        message: pickLocaleText(
          `已使用系统默认应用打开 ${path.basename(resolved.filePath)}`,
          `Opened ${path.basename(resolved.filePath)} with system default app`
        )
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        filePath: resolved.filePath,
        message: pickLocaleText(`打开文件失败：${reason}`, `Failed to open file: ${reason}`)
      }
    }
  }

  if (await tryLaunchJetBrainsStandalone(ide, resolved.filePath, resolved.line)) {
    return buildOpenedResult(resolved.filePath, resolved.line)
  }

  const url = buildIdeUrl(ide, resolved.filePath, resolved.line, resolved.column, customIdeUrl)
  if (!url) {
    return {
      ok: false,
      filePath: resolved.filePath,
      message:
        ide === 'custom'
          ? pickLocaleText(
              '请先配置合法的自定义 IDE URL 模板，例如 windsurf://file{file}:{line}',
              'Please configure a valid custom IDE URL template, e.g. windsurf://file{file}:{line}'
            )
          : pickLocaleText('无法生成 IDE 跳转链接', 'Unable to build IDE deep-link URL')
    }
  }

  try {
    await openExternal(url)
    return buildOpenedResult(resolved.filePath, resolved.line, url)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      filePath: resolved.filePath,
      url,
      message: pickLocaleText(`唤起 IDE 失败：${reason}`, `Failed to launch IDE: ${reason}`)
    }
  }
}
