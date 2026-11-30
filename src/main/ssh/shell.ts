import fs from 'fs'
import path from 'path'
import { pickLocaleText } from '../../shared/locale'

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
