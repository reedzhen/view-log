import fs from 'fs'
import path from 'path'
import { pickLocaleText } from '../../shared/locale'
import { MAX_LOG_DIRS, normalizeLogDirsInput } from '../../shared/types'

/**
 * A single log file is missing, unreadable, or blocked by the path / symlink guards.
 * Cross-file search skips such files instead of aborting.
 */
export class LogFileAccessError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LogFileAccessError'
  }
}

/**
 * Strictly quote any string for safe interpolation in a POSIX sh command.
 * Wraps in single quotes and replaces embedded single quotes with '\''.
 */
export function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new Error(pickLocaleText('参数包含非法空字节', 'Argument contains illegal null byte'))
  }
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/**
 * Normalize a remote POSIX base directory (must be non-empty absolute path).
 */
export function normalizeRemoteBaseDir(logDir: string): string {
  const trimmed = logDir.trim()
  if (!trimmed) {
    throw new Error(pickLocaleText('日志目录不能为空', 'Log directory cannot be empty'))
  }
  if (trimmed.includes('\0')) {
    throw new Error(
      pickLocaleText('日志目录包含非法字符', 'Log directory contains illegal characters')
    )
  }
  const normalized = path.posix.normalize(trimmed)
  if (!normalized.startsWith('/')) {
    throw new Error(
      pickLocaleText(
        '远端日志目录必须为绝对路径，例如 /var/log/app',
        'Remote log directory must be an absolute path, e.g. /var/log/app'
      )
    )
  }
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized
}

/**
 * Safely resolve a relative file path inside a POSIX base directory,
 * blocking directory traversal (`..`), absolute overrides, and null bytes.
 */
export function resolveSafeRemotePath(baseDir: string, relativePath: string): string {
  const cleanBase = normalizeRemoteBaseDir(baseDir)
  const rel = relativePath.trim()
  if (!rel || rel.includes('\0')) {
    throw new LogFileAccessError(pickLocaleText('文件路径非法', 'Invalid file path'))
  }
  if (rel.startsWith('/') || rel.startsWith('~')) {
    throw new LogFileAccessError(
      pickLocaleText('不允许绝对路径或主目录路径', 'Absolute or home paths are not allowed')
    )
  }
  const normalizedRel = path.posix.normalize(rel)
  if (normalizedRel === '.' || normalizedRel === '..' || normalizedRel.startsWith('../')) {
    throw new LogFileAccessError(
      pickLocaleText('检测到越界路径访问，已拦截', 'Path traversal attempt blocked')
    )
  }
  const resolved = path.posix.join(cleanBase, normalizedRel)
  const prefix = cleanBase === '/' ? '/' : `${cleanBase}/`
  if (!resolved.startsWith(prefix)) {
    throw new LogFileAccessError(
      pickLocaleText(
        '目标文件超出授权日志目录范围',
        'Target file is outside the configured log directory'
      )
    )
  }
  return resolved
}

function tryRealpathSync(target: string): string | null {
  try {
    return fs.realpathSync(target)
  } catch {
    return null
  }
}

function lstatExistsSync(target: string): boolean {
  try {
    fs.lstatSync(target)
    return true
  } catch {
    return false
  }
}

/**
 * Safely resolve a relative file path inside a local base directory,
 * blocking `..` traversal, absolute overrides, null bytes, and symlinks escaping `baseDir`.
 */
export function resolveSafeLocalPath(baseDir: string, relativePath: string): string {
  const cleanBase = path.resolve(baseDir)
  const rel = relativePath.trim()
  if (!rel || rel.includes('\0') || path.isAbsolute(rel)) {
    throw new LogFileAccessError(pickLocaleText('文件路径非法', 'Invalid file path'))
  }
  const resolved = path.resolve(cleanBase, rel)
  const relCheck = path.relative(cleanBase, resolved)
  if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    throw new LogFileAccessError(
      pickLocaleText(
        '目标文件超出授权日志目录范围',
        'Target file is outside the configured log directory'
      )
    )
  }
  const realBase = tryRealpathSync(cleanBase)
  if (realBase) {
    let cur = resolved
    while (cur !== cleanBase && !lstatExistsSync(cur)) {
      const parent = path.dirname(cur)
      if (parent === cur) break
      cur = parent
    }
    if (cur !== cleanBase) {
      const realCur = tryRealpathSync(cur)
      const realRel = realCur ? path.relative(realBase, realCur) : '..'
      if (!realRel || realRel.startsWith('..') || path.isAbsolute(realRel)) {
        throw new LogFileAccessError(
          pickLocaleText(
            '检测到软链越界访问，已拦截',
            'Symlink escape outside configured log directory blocked'
          )
        )
      }
    }
  }
  return resolved
}

export interface MountedRoot {
  /** Empty string for single-directory mode; unique single-segment label (no '/') for multi-directory mode. */
  label: string
  /** Normalized absolute directory path. */
  baseDir: string
}

function splitPathSegments(normalizedDir: string, mode: 'remote' | 'local'): string[] {
  const rawSegments =
    mode === 'remote'
      ? normalizedDir.split('/').filter(Boolean)
      : normalizedDir
          .replace(/^[A-Za-z]:/, (drive) => drive[0].toUpperCase())
          .split(/[/\\]+/)
          .filter(Boolean)
  return rawSegments.length > 0 ? rawSegments : ['root']
}

/**
 * Normalize, deduplicate, and assign collision-free single-segment mount labels to 1..MAX_LOG_DIRS directories.
 * Single directory gets an empty label so its relative paths remain identical to legacy single-root mode.
 */
export function buildMountedRoots(
  rawDirs: string | readonly string[],
  mode: 'remote' | 'local'
): MountedRoot[] {
  const cleaned = normalizeLogDirsInput(rawDirs)
  if (cleaned.length === 0) {
    throw new Error(pickLocaleText('日志目录不能为空', 'Log directory cannot be empty'))
  }

  const normalizedDirs: string[] = []
  const seen = new Set<string>()
  for (const dir of cleaned) {
    if (dir.includes('\0')) {
      throw new Error(
        pickLocaleText('日志目录包含非法字符', 'Log directory contains illegal characters')
      )
    }
    const norm = mode === 'remote' ? normalizeRemoteBaseDir(dir) : path.resolve(dir)
    const dedupeKey = mode === 'local' && process.platform === 'win32' ? norm.toLowerCase() : norm
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    normalizedDirs.push(norm)
  }

  if (normalizedDirs.length > MAX_LOG_DIRS) {
    throw new Error(
      pickLocaleText(
        `最多支持配置 ${MAX_LOG_DIRS} 个日志目录`,
        `At most ${MAX_LOG_DIRS} log directories are supported`
      )
    )
  }

  if (normalizedDirs.length === 1) {
    return [{ label: '', baseDir: normalizedDirs[0] }]
  }

  const segmentsList = normalizedDirs.map((dir) => splitPathSegments(dir, mode))
  const depths = segmentsList.map(() => 1)

  const currentLabel = (idx: number): string => {
    const segs = segmentsList[idx]
    return segs.slice(-depths[idx]).join('·')
  }

  // Expand colliding roots upward one path segment at a time until distinct or exhausted
  for (;;) {
    const groups = new Map<string, number[]>()
    for (let i = 0; i < normalizedDirs.length; i++) {
      const label = currentLabel(i)
      const list = groups.get(label) ?? []
      list.push(i)
      groups.set(label, list)
    }
    let expanded = false
    for (const indices of groups.values()) {
      if (indices.length <= 1) continue
      for (const idx of indices) {
        if (depths[idx] < segmentsList[idx].length) {
          depths[idx] += 1
          expanded = true
        }
      }
    }
    if (!expanded) break
  }

  const usedLabels = new Set<string>()
  return normalizedDirs.map((baseDir, idx) => {
    let baseLabel = currentLabel(idx)
      .trim()
      .replace(/[/\\\r\n\t]/g, '_')
      .replace(/^~+/, '_')
    if (!baseLabel || baseLabel === '.' || baseLabel === '..') {
      baseLabel = `dir-${idx + 1}`
    }
    let label = baseLabel
    let suffix = 2
    while (usedLabels.has(label)) {
      label = `${baseLabel}#${suffix++}`
    }
    usedLabels.add(label)
    return { label, baseDir }
  })
}

function splitMountedVirtualPath(
  roots: readonly MountedRoot[],
  virtualRelativePath: string
): { root: MountedRoot; innerRelativePath: string } {
  if (roots.length === 0) {
    throw new LogFileAccessError(pickLocaleText('未配置日志目录', 'No log directory configured'))
  }
  if (roots.length === 1 && roots[0].label === '') {
    return { root: roots[0], innerRelativePath: virtualRelativePath }
  }
  const rel = virtualRelativePath.trim()
  if (!rel || rel.includes('\0') || rel.startsWith('/') || rel.startsWith('~') || path.isAbsolute(rel)) {
    throw new LogFileAccessError(pickLocaleText('文件路径非法', 'Invalid file path'))
  }
  const slashIdx = rel.indexOf('/')
  if (slashIdx <= 0 || slashIdx === rel.length - 1) {
    throw new LogFileAccessError(pickLocaleText('文件路径非法', 'Invalid file path'))
  }
  const mountLabel = rel.slice(0, slashIdx)
  const innerRelativePath = rel.slice(slashIdx + 1)
  const root = roots.find((r) => r.label === mountLabel)
  if (!root) {
    throw new LogFileAccessError(
      pickLocaleText(
        '目标文件超出授权日志目录范围',
        'Target file is outside the configured log directory'
      )
    )
  }
  return { root, innerRelativePath }
}

/**
 * Resolve a virtual relative file path against 1..N mounted remote roots,
 * enforcing strict per-root containment and path-traversal guards.
 */
export function resolveMountedRemotePath(
  roots: readonly MountedRoot[],
  virtualRelativePath: string
): { baseDir: string; remotePath: string } {
  const { root, innerRelativePath } = splitMountedVirtualPath(roots, virtualRelativePath)
  return {
    baseDir: root.baseDir,
    remotePath: resolveSafeRemotePath(root.baseDir, innerRelativePath)
  }
}

/**
 * Resolve a virtual relative file path against 1..N mounted local roots,
 * enforcing strict per-root containment and symlink-escape guards.
 */
export function resolveMountedLocalPath(
  roots: readonly MountedRoot[],
  virtualRelativePath: string
): { baseDir: string; localPath: string } {
  const { root, innerRelativePath } = splitMountedVirtualPath(roots, virtualRelativePath)
  return {
    baseDir: root.baseDir,
    localPath: resolveSafeLocalPath(root.baseDir, innerRelativePath)
  }
}
