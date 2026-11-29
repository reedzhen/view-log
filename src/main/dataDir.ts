import fs from 'fs'
import path from 'path'

export const LEGACY_CONFIG_FILES = [
  'profiles.json',
  'known_hosts.json',
  'mcp-settings.json',
  'window-state.json'
] as const

export type UserDataSource = 'cli' | 'portable' | 'app-dir' | 'default'

export interface ResolveUserDataOptions {
  platform: NodeJS.Platform
  isPackaged: boolean
  argv: readonly string[]
  env: NodeJS.ProcessEnv
  exePath: string
  defaultUserDataDir: string
  /** Optional probe override for deterministic unit testing across platforms. */
  ensureWritable?: (dirPath: string, createIfMissing: boolean) => boolean
}

export interface ResolvedUserDataDir {
  userDataDir: string
  custom: boolean
  source: UserDataSource
}

export function hasExplicitUserDataDirArg(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === '--user-data-dir' || arg.startsWith('--user-data-dir=')) {
      return true
    }
  }
  return false
}

function normalizeWinPathForCompare(p: string): string {
  return p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
}

export function isProtectedWindowsSystemDir(dirPath: string, env: NodeJS.ProcessEnv): boolean {
  const normalized = normalizeWinPathForCompare(dirPath)
  if (!normalized) return false

  if (/^[a-z]:\\(?:program files(?: \(x86\))?|windows)(?:\\|$)/i.test(normalized)) {
    return true
  }

  const protectedEnvKeys = ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'SystemRoot', 'windir']
  for (const key of protectedEnvKeys) {
    const raw = env[key]?.trim()
    if (!raw) continue
    const root = normalizeWinPathForCompare(raw)
    if (normalized === root || normalized.startsWith(`${root}\\`)) {
      return true
    }
  }
  return false
}

/**
 * Reliable NTFS-safe writability check: creates and deletes a tiny probe file,
 * because `fs.accessSync(..., W_OK)` can report false positives under Windows ACLs.
 */
export function ensureWritableDir(dirPath: string, createIfMissing: boolean): boolean {
  try {
    if (!fs.existsSync(dirPath)) {
      if (!createIfMissing) return false
      fs.mkdirSync(dirPath, { recursive: true })
    }
    if (!fs.statSync(dirPath).isDirectory()) {
      return false
    }
    const probeFile = path.join(dirPath, `.viewlog-write-probe-${process.pid}-${Date.now()}`)
    fs.writeFileSync(probeFile, '')
    fs.unlinkSync(probeFile)
    return true
  } catch {
    return false
  }
}

function joinDir(base: string, child: string, useWin32: boolean): string {
  return useWin32 ? path.win32.join(base, child) : path.join(base, child)
}

function parentDir(filePath: string, useWin32: boolean): string {
  return useWin32 ? path.win32.dirname(filePath) : path.dirname(filePath)
}

/**
 * Resolve the effective Electron `userData` directory before `app.whenReady()`.
 *
 * Windows policy (avoids writing to C:\Users\<user>\AppData\Roaming when possible):
 * 1. Explicit `--user-data-dir` CLI arg always wins (tests / user override).
 * 2. Portable build (`PORTABLE_EXECUTABLE_DIR`): `<portableExeDir>\data` if writable.
 * 3. Packaged installed app: `<exeDir>\data` when already present & writable, or when
 *    `<exeDir>` is writable and outside protected system folders (`Program Files` / `Windows`).
 * 4. Otherwise falls back cleanly to Electron's default `userData` directory.
 */
export function resolveAppUserDataDir(opts: ResolveUserDataOptions): ResolvedUserDataDir {
  if (hasExplicitUserDataDirArg(opts.argv)) {
    return {
      userDataDir: opts.defaultUserDataDir,
      custom: false,
      source: 'cli'
    }
  }

  if (opts.platform !== 'win32') {
    return {
      userDataDir: opts.defaultUserDataDir,
      custom: false,
      source: 'default'
    }
  }

  const probe = opts.ensureWritable ?? ensureWritableDir

  const portableRoot = opts.env['PORTABLE_EXECUTABLE_DIR']?.trim()
  if (portableRoot) {
    const useWin32 = /^[a-zA-Z]:[\\/]/.test(portableRoot) || portableRoot.includes('\\')
    const portableDataDir = joinDir(portableRoot, 'data', useWin32)
    if (probe(portableDataDir, true)) {
      return {
        userDataDir: portableDataDir,
        custom: true,
        source: 'portable'
      }
    }
  }

  if (opts.isPackaged && opts.exePath.trim()) {
    const useWin32 = /^[a-zA-Z]:[\\/]/.test(opts.exePath) || opts.exePath.includes('\\')
    const exeDir = parentDir(opts.exePath, useWin32)
    const appDataDir = joinDir(exeDir, 'data', useWin32)

    // Honor an existing writable `data` directory even if the user explicitly granted ACLs
    if (probe(appDataDir, false)) {
      return {
        userDataDir: appDataDir,
        custom: true,
        source: 'app-dir'
      }
    }

    if (!isProtectedWindowsSystemDir(exeDir, opts.env) && probe(appDataDir, true)) {
      return {
        userDataDir: appDataDir,
        custom: true,
        source: 'app-dir'
      }
    }
  }

  return {
    userDataDir: opts.defaultUserDataDir,
    custom: false,
    source: 'default'
  }
}

/**
 * Non-destructive one-time copy of legacy config JSON files from `%APPDATA%\view-log`
 * into the new app-local `data` directory so upgrading users keep saved connections.
 * Never overwrites existing files in `targetDir` and leaves legacy files untouched.
 */
export function migrateLegacyConfigFiles(
  legacyDir: string,
  targetDir: string
): { migrated: string[] } {
  const migrated: string[] = []
  try {
    if (!legacyDir || !targetDir) return { migrated }
    if (path.resolve(legacyDir).toLowerCase() === path.resolve(targetDir).toLowerCase()) {
      return { migrated }
    }
    if (!fs.existsSync(legacyDir)) return { migrated }

    // Skip if the target directory already has its own profile store
    const targetProfilesPath = path.join(targetDir, 'profiles.json')
    if (fs.existsSync(targetProfilesPath)) {
      return { migrated }
    }

    const legacyProfilesPath = path.join(legacyDir, 'profiles.json')
    const hasAnyLegacyConfig =
      fs.existsSync(legacyProfilesPath) ||
      LEGACY_CONFIG_FILES.some((name) => fs.existsSync(path.join(legacyDir, name)))
    if (!hasAnyLegacyConfig) {
      return { migrated }
    }

    fs.mkdirSync(targetDir, { recursive: true })
    for (const fileName of LEGACY_CONFIG_FILES) {
      const src = path.join(legacyDir, fileName)
      const dest = path.join(targetDir, fileName)
      if (fs.existsSync(src) && !fs.existsSync(dest)) {
        try {
          fs.copyFileSync(src, dest)
          migrated.push(fileName)
        } catch {
          // best-effort per file; never block startup
        }
      }
    }
  } catch {
    // never block app startup
  }
  return { migrated }
}
