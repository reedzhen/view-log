import { spawnSync } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { pathToFileURL } from 'url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isProtectedWindowsSystemDir,
  migrateLegacyConfigFiles,
  resolveAppUserDataDir
} from '../src/main/dataDir'
import { findInstalledLinuxJetBrainsBin } from '../src/main/ideOpener'
import { McpConfigStore } from '../src/main/mcp/mcpConfigStore'
import { LocalMcpServer } from '../src/main/mcp/mcpServer'
import { ProfileStore, type SecretCipher } from '../src/main/profileStore'
import { SessionManager } from '../src/main/sessionManager'
import { KnownHostsStore } from '../src/main/ssh/knownHosts'
import { RemoteExecCancelledError, SSHConnection } from '../src/main/ssh/sshManager'
import {
  UpdateChecker,
  compareSemver,
  isNewerVersion,
  isTrustedReleaseUrl,
  isTrustedRepoDownloadUrl,
  parseReleaseTagFromRedirectUrl,
  parseSha256Digest,
  resolveBaseInstallMode,
  selectMacInstallerAsset,
  type AutoUpdaterDriver
} from '../src/main/updateChecker'
import {
  getThemeOption,
  normalizeThemeMode,
  resolveSavedThemeId
} from '../src/renderer/src/utils/themes'
import {
  clampFloatingDialogOffset
} from '../src/shared/layout'
import { hasCaseFoldableChars } from '../src/shared/utils'

const tmpDirs: string[] = []
const cleanupCallbacks: Array<() => Promise<void> | void> = []

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-lifecycle-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (cleanupCallbacks.length > 0) await cleanupCallbacks.pop()!()
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true })
})

describe('Windows app-local data directory resolution', () => {
  const defaultWinDir = 'C:\\Users\\alice\\AppData\\Roaming\\view-log'

  it('resolves CLI, macOS/dev defaults, portable, writable NSIS app-dir, Program Files, and read-only fallbacks', () => {
    expect(
      isProtectedWindowsSystemDir('C:\\Program Files\\ViewLog', { ProgramFiles: 'C:\\Program Files' })
    ).toBe(true)
    expect(isProtectedWindowsSystemDir('C:\\Program Files (x86)\\ViewLog', {})).toBe(true)
    expect(isProtectedWindowsSystemDir('D:\\ViewLog', {})).toBe(false)

    const cases: Array<{
      input: Parameters<typeof resolveAppUserDataDir>[0]
      expected: ReturnType<typeof resolveAppUserDataDir>
    }> = [
      {
        input: {
          platform: 'win32',
          isPackaged: true,
          argv: ['ViewLog.exe', '--user-data-dir=D:\\tmp-profile'],
          env: { PORTABLE_EXECUTABLE_DIR: 'D:\\PortableViewLog' },
          exePath: 'D:\\ViewLog\\ViewLog.exe',
          defaultUserDataDir: 'D:\\tmp-profile',
          ensureWritable: () => true
        },
        expected: { userDataDir: 'D:\\tmp-profile', custom: false, source: 'cli' }
      },
      {
        input: {
          platform: 'darwin',
          isPackaged: true,
          argv: ['ViewLog'],
          env: {},
          exePath: '/Applications/ViewLog.app/Contents/MacOS/ViewLog',
          defaultUserDataDir: '/Users/alice/Library/Application Support/view-log',
          ensureWritable: () => true
        },
        expected: {
          userDataDir: '/Users/alice/Library/Application Support/view-log',
          custom: false,
          source: 'default'
        }
      },
      {
        input: {
          platform: 'linux',
          isPackaged: true,
          argv: ['/opt/ViewLog/view-log'],
          env: {},
          exePath: '/opt/ViewLog/view-log',
          defaultUserDataDir: '/home/alice/.config/view-log',
          ensureWritable: () => true
        },
        expected: {
          userDataDir: '/home/alice/.config/view-log',
          custom: false,
          source: 'default'
        }
      },
      {
        input: {
          platform: 'win32',
          isPackaged: false,
          argv: ['electron.exe', '.'],
          env: {},
          exePath: 'D:\\dev\\node_modules\\electron\\dist\\electron.exe',
          defaultUserDataDir: defaultWinDir,
          ensureWritable: () => true
        },
        expected: { userDataDir: defaultWinDir, custom: false, source: 'default' }
      },
      {
        input: {
          platform: 'win32',
          isPackaged: true,
          argv: ['ViewLog.exe'],
          env: { PORTABLE_EXECUTABLE_DIR: 'E:\\Tools\\ViewLog' },
          exePath: 'C:\\Users\\alice\\AppData\\Local\\Temp\\ns123\\ViewLog.exe',
          defaultUserDataDir: defaultWinDir,
          ensureWritable: () => true
        },
        expected: { userDataDir: 'E:\\Tools\\ViewLog\\data', custom: true, source: 'portable' }
      },
      {
        input: {
          platform: 'win32',
          isPackaged: true,
          argv: ['ViewLog.exe'],
          env: { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' },
          exePath: 'D:\\Apps\\ViewLog\\ViewLog.exe',
          defaultUserDataDir: defaultWinDir,
          ensureWritable: (_dir, create) => create
        },
        expected: { userDataDir: 'D:\\Apps\\ViewLog\\data', custom: true, source: 'app-dir' }
      },
      {
        input: {
          platform: 'win32',
          isPackaged: true,
          argv: ['ViewLog.exe'],
          env: { ProgramFiles: 'C:\\Program Files' },
          exePath: 'C:\\Program Files\\ViewLog\\ViewLog.exe',
          defaultUserDataDir: defaultWinDir,
          ensureWritable: (_dir, create) => create
        },
        expected: { userDataDir: defaultWinDir, custom: false, source: 'default' }
      },
      {
        input: {
          platform: 'win32',
          isPackaged: true,
          argv: ['ViewLog.exe'],
          env: { PORTABLE_EXECUTABLE_DIR: 'Z:\\ReadOnlyShare' },
          exePath: 'Z:\\ReadOnlyShare\\ViewLog.exe',
          defaultUserDataDir: defaultWinDir,
          ensureWritable: () => false
        },
        expected: { userDataDir: defaultWinDir, custom: false, source: 'default' }
      }
    ]

    for (const c of cases) {
      expect(resolveAppUserDataDir(c.input)).toEqual(c.expected)
    }
  })

  it('works with real filesystem writability checks for app-local data creation', () => {
    const root = makeTmpDir()
    const fakeExe = path.join(root, 'ViewLog.exe')
    const res = resolveAppUserDataDir({
      platform: 'win32',
      isPackaged: true,
      argv: [fakeExe],
      env: {},
      exePath: fakeExe,
      defaultUserDataDir: path.join(root, 'default-appdata')
    })
    expect(res).toEqual({
      userDataDir: path.join(root, 'data'),
      custom: true,
      source: 'app-dir'
    })
    expect(fs.readdirSync(res.userDataDir)).toEqual([])
  })
})

describe('legacy config migration & DPAPI error handling', () => {
  it('copies legacy JSON files once without removing originals and never overwrites existing target configs', () => {
    const legacyDir = makeTmpDir()
    const targetDir = path.join(makeTmpDir(), 'data')

    fs.writeFileSync(path.join(legacyDir, 'profiles.json'), '{"version":1,"profiles":[{"id":"p1"}]}')
    fs.writeFileSync(path.join(legacyDir, 'known_hosts.json'), '{"hosts":{"[h]:22":{"fingerprint":"fp"}}}')
    fs.writeFileSync(path.join(legacyDir, 'mcp-settings.json'), '{"enabled":false}')
    fs.writeFileSync(path.join(legacyDir, 'window-state.json'), '{"width":1200,"height":800}')

    const first = migrateLegacyConfigFiles(legacyDir, targetDir)
    expect(first.migrated).toEqual([
      'profiles.json',
      'known_hosts.json',
      'mcp-settings.json',
      'window-state.json'
    ])
    expect(fs.readFileSync(path.join(targetDir, 'profiles.json'), 'utf8')).toContain('"p1"')
    expect(fs.existsSync(path.join(legacyDir, 'profiles.json'))).toBe(true)

    fs.writeFileSync(path.join(targetDir, 'profiles.json'), '{"version":1,"profiles":[{"id":"p2"}]}')
    expect(migrateLegacyConfigFiles(legacyDir, targetDir).migrated).toEqual([])
    expect(fs.readFileSync(path.join(targetDir, 'profiles.json'), 'utf8')).toContain('"p2"')
  })

  it('throws a clear user-facing error instead of raw cipher exception when decryption fails', () => {
    const dir = makeTmpDir()
    const cipher: SecretCipher = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, 'utf8'),
      decryptString: () => {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString')
      }
    }
    const store = new ProfileStore(path.join(dir, 'profiles.json'), cipher)
    const saved = store.save({
      name: 'Portable Server',
      mode: 'ssh',
      host: '10.0.0.1',
      port: 22,
      username: 'ops',
      password: 'secret',
      logDirs: ['/var/log'],
      rememberPassword: true
    })

    expect(() => store.getPassword(saved.id)).toThrow(/解密|decrypt/i)
  })
})

describe('SSHConnection and LocalMcpServer fast shutdown teardown', () => {
  it('immediately aborts an in-flight SSH handshake on close() without waiting for readyTimeout', async () => {
    const dir = makeTmpDir()
    const knownHosts = new KnownHostsStore(path.join(dir, 'known_hosts.json'))

    const hangingServer = net.createServer((socket) => {
      cleanupCallbacks.push(() => {
        socket.destroy()
      })
    })
    await new Promise<void>((resolve) => hangingServer.listen(0, '127.0.0.1', resolve))
    cleanupCallbacks.push(() => new Promise<void>((resolve) => hangingServer.close(() => resolve())))
    const port = (hangingServer.address() as net.AddressInfo).port

    const conn = new SSHConnection(
      { host: '127.0.0.1', port, username: 'ops', password: 'pw', readyTimeoutMs: 15000 },
      knownHosts
    )

    const startedAt = Date.now()
    const connectPromise = conn.connect()
    setTimeout(() => conn.close(), 60)

    await expect(connectPromise).rejects.toBeInstanceOf(RemoteExecCancelledError)
    expect(Date.now() - startedAt).toBeLessThan(2000)
  })

  it('disposeSync() synchronously shuts down the local MCP HTTP server and releases its port', async () => {
    const dir = makeTmpDir()
    const cfgStore = new McpConfigStore(path.join(dir, 'mcp-settings.json'))
    const profiles = new ProfileStore(path.join(dir, 'profiles.json'), {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => ''
    })
    const session = new SessionManager(new KnownHostsStore(path.join(dir, 'known_hosts.json')), profiles)
    const mcp = new LocalMcpServer(cfgStore, session, { bindPortOverride: 0 })

    expect((await mcp.updateConfig({ enabled: true })).running).toBe(true)
    mcp.disposeSync()
    expect(mcp.getState().running).toBe(false)
    session.dispose()
  })
})

describe('version bumping and release artifact organization', () => {
  it('bumps SemVer patch/minor/major cleanly and verifies Git release tags', async () => {
    const bumpModUrl = pathToFileURL(path.resolve('scripts/bump-version.mjs')).href
    const { bumpPackageVersion, computeNextVersion, verifyTagMatchesPackage } = (await import(
      bumpModUrl
    )) as {
      computeNextVersion: (current: string, target: string) => string
      bumpPackageVersion: (pkgPath: string, target: string) => { previous: string; next: string }
      verifyTagMatchesPackage: (
        pkgPath: string,
        rawTag: string
      ) => { ok: boolean; tagVersion: string; packageVersion: string }
    }

    expect(computeNextVersion('1.0.0', 'patch')).toBe('1.0.1')
    expect(computeNextVersion('1.2.9', 'minor')).toBe('1.3.0')
    expect(computeNextVersion('1.2.9', 'major')).toBe('2.0.0')
    expect(computeNextVersion('1.0.0', '2.5.0')).toBe('2.5.0')
    expect(() => computeNextVersion('1.0.0', 'invalid')).toThrow(/Invalid SemVer/)

    const dir = makeTmpDir()
    const pkgPath = path.join(dir, 'package.json')
    fs.writeFileSync(pkgPath, '{\n  "name": "view-log",\n  "version": "1.0.0"\n}\n', 'utf8')

    expect(bumpPackageVersion(pkgPath, 'patch')).toEqual({ previous: '1.0.0', next: '1.0.1' })
    expect(JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version).toBe('1.0.1')

    expect(verifyTagMatchesPackage(pkgPath, 'v1.0.1').ok).toBe(true)
    expect(verifyTagMatchesPackage(pkgPath, 'refs/tags/v1.0.1').ok).toBe(true)
    expect(verifyTagMatchesPackage(pkgPath, 'v1.0.0').ok).toBe(false)

    const cliOk = spawnSync(
      process.execPath,
      [path.resolve('scripts/bump-version.mjs'), '--verify-tag', 'v1.0.1'],
      { cwd: dir, encoding: 'utf8' }
    )
    expect(cliOk.status).toBe(0)

    const cliMismatch = spawnSync(
      process.execPath,
      [path.resolve('scripts/bump-version.mjs'), '--verify-tag', 'v1.0.9'],
      { cwd: dir, encoding: 'utf8' }
    )
    expect(cliMismatch.status).toBe(1)
  })

  it('replaces older version installers while preserving ViewLog.app and sibling Windows packages', async () => {
    const organizeModUrl = pathToFileURL(path.resolve('scripts/organize-release.mjs')).href
    const { organizeRelease } = (await import(organizeModUrl)) as {
      organizeRelease: (releaseDir: string, mode?: string) => void
    }

    const releaseDir = makeTmpDir()
    const macDir = path.join(releaseDir, 'mac-arm64')
    const winDir = path.join(releaseDir, 'win-x64')
    fs.mkdirSync(path.join(macDir, 'ViewLog.app'), { recursive: true })
    fs.mkdirSync(winDir, { recursive: true })

    // Existing older v1.0.0 installers & updater metadata
    fs.writeFileSync(path.join(macDir, 'ViewLog-1.0.0-mac-arm64.dmg'), 'old-dmg')
    fs.writeFileSync(path.join(winDir, 'ViewLog-1.0.0-win-x64-setup.exe'), 'old-setup')
    fs.writeFileSync(path.join(winDir, 'ViewLog-1.0.0-win-x64-setup.exe.blockmap'), 'old-map')
    fs.writeFileSync(path.join(winDir, 'ViewLog-1.0.0-win-x64-portable.exe'), 'old-portable')
    fs.writeFileSync(path.join(winDir, 'latest.yml'), 'version: 1.0.0')

    // Newly emitted v1.0.1 installers at release/ root
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-mac-arm64.dmg'), 'new-dmg')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-mac-arm64.dmg.blockmap'), 'map')
    fs.writeFileSync(path.join(releaseDir, 'latest-mac.yml'), 'version: 1.0.1')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-win-x64-setup.exe'), 'new-setup')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-win-x64-setup.exe.blockmap'), 'new-map')
    fs.writeFileSync(path.join(releaseDir, 'latest.yml'), 'version: 1.0.1')

    organizeRelease(releaseDir, 'all')

    expect(fs.readdirSync(macDir).sort()).toEqual(['ViewLog-1.0.1-mac-arm64.dmg', 'ViewLog.app'])
    expect(fs.readdirSync(winDir).sort()).toEqual([
      'ViewLog-1.0.1-win-x64-setup.exe',
      'latest.yml'
    ])
    expect(fs.existsSync(path.join(releaseDir, 'ViewLog-1.0.1-mac-arm64.dmg.blockmap'))).toBe(false)
    expect(fs.existsSync(path.join(releaseDir, 'ViewLog-1.0.1-win-x64-setup.exe.blockmap'))).toBe(
      false
    )
    expect(fs.existsSync(path.join(releaseDir, 'latest-mac.yml'))).toBe(false)

    // Re-running with no new top-level installers must be idempotent and keep current artifacts
    organizeRelease(releaseDir, 'all')
    expect(fs.readdirSync(macDir).sort()).toEqual(['ViewLog-1.0.1-mac-arm64.dmg', 'ViewLog.app'])
    expect(fs.readdirSync(winDir).sort()).toEqual([
      'ViewLog-1.0.1-win-x64-setup.exe',
      'latest.yml'
    ])

    // Linux mode replaces stale deb/AppImage/updater metadata, cleans linux-unpacked & deb blockmaps, and preserves mac/win
    const linuxDir = path.join(releaseDir, 'linux-x64')
    fs.mkdirSync(linuxDir, { recursive: true })
    fs.writeFileSync(path.join(linuxDir, 'ViewLog-1.0.0-linux-amd64.deb'), 'old-deb')
    fs.writeFileSync(path.join(linuxDir, 'ViewLog-1.0.0-linux-x86_64.AppImage'), 'old-appimage')
    fs.writeFileSync(path.join(linuxDir, 'latest-linux.yml'), 'version: 1.0.0')
    fs.mkdirSync(path.join(releaseDir, 'linux-unpacked'), { recursive: true })
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-amd64.deb'), 'new-deb')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-amd64.deb.blockmap'), 'deb-map')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-x86_64.AppImage'), 'new-appimage')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-x86_64.AppImage.blockmap'), 'map')
    fs.writeFileSync(path.join(releaseDir, 'latest-linux.yml'), 'version: 1.0.1')

    organizeRelease(releaseDir, 'linux')
    expect(fs.readdirSync(linuxDir).sort()).toEqual([
      'ViewLog-1.0.1-linux-amd64.deb',
      'ViewLog-1.0.1-linux-x86_64.AppImage',
      'ViewLog-1.0.1-linux-x86_64.AppImage.blockmap',
      'latest-linux.yml'
    ])
    expect(fs.existsSync(path.join(releaseDir, 'linux-unpacked'))).toBe(false)
    expect(fs.existsSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-amd64.deb.blockmap'))).toBe(
      false
    )
    expect(fs.readdirSync(macDir).sort()).toEqual(['ViewLog-1.0.1-mac-arm64.dmg', 'ViewLog.app'])
  })

  it.skipIf(process.platform === 'win32')(
    'discovers Linux JetBrains binaries via Toolbox scripts, PATH, and versioned install roots',
    () => {
    const root = makeTmpDir()
    const homeDir = path.join(root, 'home')
    const binDir = path.join(root, 'bin')
    const optDir = path.join(root, 'opt')
    fs.mkdirSync(binDir, { recursive: true })
    fs.mkdirSync(optDir, { recursive: true })

    // Non-linux platforms always return null
    expect(
      findInstalledLinuxJetBrainsBin('goland', {
        platform: 'darwin',
        homeDir,
        pathEnv: binDir,
        installRoots: [optDir]
      })
    ).toBeNull()

    // 1. Versioned /opt install root prefers newer version and requires executable permission
    const oldSh = path.join(optDir, 'GoLand-2024.3', 'bin', 'goland.sh')
    const newSh = path.join(optDir, 'GoLand-2025.1', 'bin', 'goland.sh')
    fs.mkdirSync(path.dirname(oldSh), { recursive: true })
    fs.mkdirSync(path.dirname(newSh), { recursive: true })
    fs.writeFileSync(oldSh, '#!/bin/sh\n', { mode: 0o755 })
    fs.writeFileSync(newSh, '#!/bin/sh\n', { mode: 0o755 })

    expect(
      findInstalledLinuxJetBrainsBin('goland', {
        platform: 'linux',
        homeDir,
        pathEnv: binDir,
        installRoots: [optDir]
      })
    ).toBe(newSh)

    // 2. Non-executable file in PATH is skipped; executable PATH binary wins over /opt
    const pathGoland = path.join(binDir, 'goland')
    fs.writeFileSync(pathGoland, '#!/bin/sh\n', { mode: 0o644 })
    expect(
      findInstalledLinuxJetBrainsBin('goland', {
        platform: 'linux',
        homeDir,
        pathEnv: binDir,
        installRoots: [optDir]
      })
    ).toBe(newSh)

    fs.chmodSync(pathGoland, 0o755)
    expect(
      findInstalledLinuxJetBrainsBin('goland', {
        platform: 'linux',
        homeDir,
        pathEnv: binDir,
        installRoots: [optDir]
      })
    ).toBe(pathGoland)

    // 3. JetBrains Toolbox script takes top priority
    const toolboxGoland = path.join(
      homeDir,
      '.local',
      'share',
      'JetBrains',
      'Toolbox',
      'scripts',
      'goland'
    )
    fs.mkdirSync(path.dirname(toolboxGoland), { recursive: true })
    fs.writeFileSync(toolboxGoland, '#!/bin/sh\n', { mode: 0o755 })

    expect(
      findInstalledLinuxJetBrainsBin('goland', {
        platform: 'linux',
        homeDir,
        pathEnv: binDir,
        installRoots: [optDir]
      })
    ).toBe(toolboxGoland)

    // 4. PhpStorm Linux binary discovery
    const phpstormSh = path.join(optDir, 'PhpStorm-2025.1', 'bin', 'phpstorm.sh')
    fs.mkdirSync(path.dirname(phpstormSh), { recursive: true })
    fs.writeFileSync(phpstormSh, '#!/bin/sh\n', { mode: 0o755 })
    expect(
      findInstalledLinuxJetBrainsBin('phpstorm', {
        platform: 'linux',
        homeDir,
        pathEnv: binDir,
        installRoots: [optDir]
      })
    ).toBe(phpstormSh)
  })

  it('defaults to Slate theme in dark mode while preserving explicit and legacy choices', () => {
    expect(getThemeOption(null).id).toBe('slate')
    expect(getThemeOption('non-existent').id).toBe('slate')
    expect(getThemeOption('slate').id).toBe('slate')
    expect(getThemeOption('linear').id).toBe('linear')
    expect(getThemeOption('absolutely').id).toBe('absolutely')
    expect(getThemeOption('one-dark').id).toBe('linear')
    expect(getThemeOption('lobster').id).toBe('absolutely')
    expect(getThemeOption('github').id).toBe('slate')
    expect(resolveSavedThemeId(null, null)).toBe('slate')
    expect(resolveSavedThemeId(null, 'linear')).toBe('slate')
    expect(resolveSavedThemeId(null, 'absolutely')).toBe('absolutely')
    expect(resolveSavedThemeId(null, 'dracula')).toBe('linear')
    expect(resolveSavedThemeId(null, 'one-dark')).toBe('linear')
    expect(resolveSavedThemeId('linear', 'linear')).toBe('linear')
    expect(resolveSavedThemeId('invalid', 'absolutely')).toBe('slate')
    expect(normalizeThemeMode(null)).toBe('dark')
    expect(normalizeThemeMode('invalid')).toBe('dark')
    expect(normalizeThemeMode('system')).toBe('system')
    expect(normalizeThemeMode('light')).toBe('light')
  })

  it('resolves macOS signing identity for local self-signed certs, env overrides, and CI ad-hoc fallback', async () => {
    const modPath = pathToFileURL(path.resolve(process.cwd(), 'scripts/package-mac.mjs')).href
    const {
      DEFAULT_LOCAL_MAC_IDENTITY,
      parseValidCodesignIdentities,
      resolveMacSignOptions,
      buildElectronBuilderMacArgs
    } = (await import(modPath)) as {
      DEFAULT_LOCAL_MAC_IDENTITY: string
      parseValidCodesignIdentities: (output: string) => string[]
      resolveMacSignOptions: (opts: {
        env?: Record<string, string | undefined>
        validIdentities?: string[]
      }) => { identity: string; timestamp?: string; source: string }
      buildElectronBuilderMacArgs: (
        target: string,
        signOptions: { identity: string; timestamp?: string }
      ) => string[]
    }

    const parsed = parseValidCodesignIdentities(
      [
        '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "ViewLog Local Dev"',
        '  2) 0123456789ABCDEF0123456789ABCDEF01234567 "ViewLog Local Dev"',
        '  3) FEDCBA9876543210FEDCBA9876543210FEDCBA98 "Developer ID Application: Reed Zhen (TEAM123456)"',
        '     3 valid identities found'
      ].join('\n')
    )
    expect(parsed).toEqual([
      DEFAULT_LOCAL_MAC_IDENTITY,
      'Developer ID Application: Reed Zhen (TEAM123456)'
    ])

    // Auto-selects local ViewLog cert outside CI with offline timestamp=none
    const localOpt = resolveMacSignOptions({ env: {}, validIdentities: parsed })
    expect(localOpt).toEqual({
      identity: DEFAULT_LOCAL_MAC_IDENTITY,
      timestamp: 'none',
      source: 'local-cert'
    })
    expect(buildElectronBuilderMacArgs('dir', localOpt)).toEqual([
      '--mac',
      'dir',
      '--arm64',
      '--publish',
      'never',
      `-c.mac.identity=${DEFAULT_LOCAL_MAC_IDENTITY}`,
      '-c.mac.timestamp=none'
    ])

    // Ignores unrelated certs and skips local auto-discovery on CI
    expect(
      resolveMacSignOptions({ env: {}, validIdentities: ['Other Dev Cert'] })
    ).toEqual({ identity: '-', source: 'ad-hoc' })
    expect(
      resolveMacSignOptions({ env: { CI: 'true' }, validIdentities: parsed })
    ).toEqual({ identity: '-', source: 'ad-hoc' })

    // Explicit env overrides: ad-hoc "-", custom self-signed cert, and Apple Developer ID cert
    expect(
      resolveMacSignOptions({
        env: { VIEWLOG_MAC_IDENTITY: '-' },
        validIdentities: parsed
      })
    ).toEqual({ identity: '-', source: 'env' })
    expect(
      resolveMacSignOptions({
        env: { VIEWLOG_MAC_IDENTITY: 'Custom Local Sign' },
        validIdentities: parsed
      })
    ).toEqual({ identity: 'Custom Local Sign', timestamp: 'none', source: 'env' })
    expect(
      resolveMacSignOptions({
        env: { CSC_NAME: 'Reed Zhen (TEAM123456)' },
        validIdentities: parsed
      })
    ).toEqual({ identity: 'Reed Zhen (TEAM123456)', source: 'env' })

    expect(buildElectronBuilderMacArgs('dmg', { identity: '-' })).toEqual([
      '--mac',
      'dmg',
      '--arm64',
      '--publish',
      'never'
    ])
    expect(() => buildElectronBuilderMacArgs('zip', { identity: '-' })).toThrow(
      /Unsupported macOS packaging target/
    )
  })

  it('checks GitHub Releases updates with SemVer, trusted URLs, 24h cooldown, silent auto-errors, and dismiss persistence', async () => {
    expect(compareSemver('v1.0.2', '1.0.1')).toBe(1)
    expect(compareSemver('1.0.2-beta.1', '1.0.2')).toBe(-1)
    expect(compareSemver('1.0.2-beta.2', '1.0.2-beta.10')).toBe(-1)
    expect(isNewerVersion('v1.1.0', '1.0.9')).toBe(true)
    expect(isNewerVersion('1.0.1', '1.0.1')).toBe(false)
    expect(isNewerVersion('invalid', '1.0.1')).toBe(false)

    expect(isTrustedReleaseUrl('https://github.com/reedzhen/view-log/releases/tag/v1.0.2')).toBe(
      true
    )
    expect(isTrustedReleaseUrl('http://github.com/reedzhen/view-log/releases/tag/v1.0.2')).toBe(
      false
    )
    expect(isTrustedReleaseUrl('https://evil.example/ViewLog.dmg')).toBe(false)

    const dir = makeTmpDir()
    const stateFile = path.join(dir, 'update-state.json')
    let nowMs = Date.parse('2026-11-29T10:00:00.000Z')
    let fetchCalls = 0
    let nextResponse: () => Promise<Response> = async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v1.0.2',
          html_url: 'https://github.com/reedzhen/view-log/releases/tag/v1.0.2',
          body: '- Faster remote grep\n- macOS local signing',
          published_at: '2026-11-29T09:00:00Z',
          draft: false,
          prerelease: false
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )

    const mockFetch: typeof fetch = async () => {
      fetchCalls++
      return nextResponse()
    }

    const checker = new UpdateChecker({
      filePath: stateFile,
      currentVersion: '1.0.1',
      fetchImpl: mockFetch,
      now: () => nowMs
    })

    // 1. Auto check finds v1.0.2
    const found = await checker.check({ manual: false })
    expect(fetchCalls).toBe(1)
    expect(found.status).toBe('available')
    expect(found.latestVersion).toBe('1.0.2')
    expect(checker.getDownloadTargetUrl()).toBe(
      'https://github.com/reedzhen/view-log/releases/tag/v1.0.2'
    )

    // 2. Within 24h cooldown, auto check does not hit network again
    nowMs += 60 * 60 * 1000
    await checker.check({ manual: false })
    expect(fetchCalls).toBe(1)

    // 3. Dismiss v1.0.2 persists across restarts
    checker.dismissVersion('1.0.2')
    expect(checker.getState().dismissedVersion).toBe('1.0.2')

    const restarted = new UpdateChecker({
      filePath: stateFile,
      currentVersion: '1.0.1',
      fetchImpl: mockFetch,
      now: () => nowMs
    })
    expect(restarted.getState().status).toBe('available')
    expect(restarted.getState().dismissedVersion).toBe('1.0.2')

    // 4. After cooldown, background network failure fails silently without error field
    nowMs += 25 * 60 * 60 * 1000
    nextResponse = async () => {
      throw new Error('ECONNREFUSED')
    }
    const silentFail = await restarted.check({ manual: false })
    expect(fetchCalls).toBe(2)
    expect(silentFail.status).toBe('available')
    expect(silentFail.error).toBeUndefined()

    // 5. Manual check surfaces localized error on failure
    const manualFail = await restarted.check({ manual: true })
    expect(fetchCalls).toBe(3)
    expect(manualFail.status).toBe('error')
    expect(manualFail.error).toBeTruthy()

    // 6. Disabling autoCheck skips background checks
    restarted.setAutoCheck(false)
    nowMs += 25 * 60 * 60 * 1000
    await restarted.check({ manual: false })
    expect(fetchCalls).toBe(3)

    // 7. Once upgraded to v1.0.2, stale cache & dismissedVersion are cleared on startup
    const upgraded = new UpdateChecker({
      filePath: stateFile,
      currentVersion: '1.0.2',
      fetchImpl: mockFetch,
      now: () => nowMs
    })
    expect(upgraded.getState().status).toBe('idle')
    expect(upgraded.getState().latestVersion).toBeUndefined()
    expect(upgraded.getState().dismissedVersion).toBeUndefined()
  })

  it('resolves platform install modes, validates release assets, and handles auto-update & macOS SHA256 downloads', async () => {
    // 1. Platform runtime capability matrix
    expect(resolveBaseInstallMode({ platform: 'win32', isPackaged: true, env: {} })).toBe('auto')
    expect(
      resolveBaseInstallMode({
        platform: 'win32',
        isPackaged: true,
        env: { PORTABLE_EXECUTABLE_DIR: 'D:\\ViewLog' }
      })
    ).toBe('manual')
    expect(
      resolveBaseInstallMode({
        platform: 'linux',
        isPackaged: true,
        env: { APPIMAGE: '/home/u/ViewLog.AppImage' }
      })
    ).toBe('auto')
    expect(resolveBaseInstallMode({ platform: 'linux', isPackaged: true, env: {} })).toBe('manual')
    expect(resolveBaseInstallMode({ platform: 'darwin', isPackaged: false, env: {} })).toBe(
      'installer'
    )
    expect(resolveBaseInstallMode({ platform: 'win32', isPackaged: false, env: {} })).toBe('manual')

    // 2. Repo download URL & SHA256 digest guards
    expect(
      isTrustedRepoDownloadUrl(
        'https://github.com/reedzhen/view-log/releases/download/v2.2.0/ViewLog-2.2.0-mac-arm64.dmg'
      )
    ).toBe(true)
    expect(
      isTrustedRepoDownloadUrl(
        'https://github.com/other/repo/releases/download/v2.2.0/ViewLog-2.2.0-mac-arm64.dmg'
      )
    ).toBe(false)
    expect(parseSha256Digest(`sha256:${'A'.repeat(64)}`)).toBe('a'.repeat(64))
    expect(parseSha256Digest('sha256:short')).toBeUndefined()
    expect(parseSha256Digest('md5:1234')).toBeUndefined()

    const dmgPayload = Buffer.from('fake-dmg-content-v2.2.0-verified')
    const validSha = crypto.createHash('sha256').update(dmgPayload).digest('hex')
    const picked = selectMacInstallerAsset(
      [
        {
          name: '../evil-mac-arm64.dmg',
          browser_download_url:
            'https://github.com/reedzhen/view-log/releases/download/v2.2.0/evil.dmg',
          digest: `sha256:${validSha}`
        },
        {
          name: 'ViewLog-2.2.0-mac-arm64.dmg',
          browser_download_url:
            'https://github.com/reedzhen/view-log/releases/download/v2.2.0/ViewLog-2.2.0-mac-arm64.dmg',
          digest: `sha256:${validSha}`,
          size: dmgPayload.byteLength
        }
      ],
      'arm64'
    )
    expect(picked?.name).toBe('ViewLog-2.2.0-mac-arm64.dmg')
    expect(picked?.sha256).toBe(validSha)

    // 3. Windows NSIS auto-update flow (with metadata, progress, install, cancel, and fallback when latest.yml missing)
    const winDir = makeTmpDir()
    let winAssets: Array<{ name: string }> = [{ name: 'ViewLog-2.2.0-win-x64-setup.exe' }]
    let quitAndInstallCalled = 0
    let cancelDriverCalled = 0
    let driverMode: 'success' | 'hang' | 'fail' = 'success'

    const mockDriver: AutoUpdaterDriver = {
      download({ onProgress }) {
        let rejectHang: ((err: Error) => void) | null = null
        const promise = new Promise<void>((resolve, reject) => {
          rejectHang = reject
          if (driverMode === 'success') {
            onProgress({ percent: 55, transferred: 550, total: 1000 })
            resolve()
          } else if (driverMode === 'fail') {
            reject(new Error('network reset'))
          }
        })
        return {
          promise,
          cancel: () => {
            cancelDriverCalled++
            rejectHang?.(new Error('cancelled'))
          }
        }
      },
      quitAndInstall() {
        quitAndInstallCalled++
      }
    }

    const winChecker = new UpdateChecker({
      filePath: path.join(winDir, 'update-state.json'),
      currentVersion: '2.1.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      env: {},
      autoUpdaterDriver: mockDriver,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v2.2.0',
            html_url: 'https://github.com/reedzhen/view-log/releases/tag/v2.2.0',
            assets: winAssets
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    })

    // Missing latest.yml gracefully falls back to manual
    const fallbackState = await winChecker.check({ manual: true })
    expect(fallbackState.status).toBe('available')
    expect(fallbackState.installMode).toBe('manual')

    // With latest.yml, supports auto download -> restart & install
    winAssets = [{ name: 'ViewLog-2.2.0-win-x64-setup.exe' }, { name: 'latest.yml' }]
    const autoState = await winChecker.check({ manual: true })
    expect(autoState.installMode).toBe('auto')

    const observedProgress: number[] = []
    winChecker.onStateChange((s) => {
      if (s.status === 'downloading' && typeof s.downloadProgress === 'number') {
        observedProgress.push(s.downloadProgress)
      }
    })
    const downloadedState = await winChecker.downloadUpdate()
    expect(downloadedState.status).toBe('downloaded')
    expect(observedProgress).toContain(55)
    expect(await winChecker.installUpdate()).toEqual({ ok: true })
    expect(quitAndInstallCalled).toBe(1)
    expect(winChecker.isInstallingUpdate()).toBe(true)

    // Cancel an in-flight auto download restores 'available'
    const winCancelChecker = new UpdateChecker({
      filePath: path.join(makeTmpDir(), 'update-state.json'),
      currentVersion: '2.1.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      env: {},
      autoUpdaterDriver: mockDriver,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            tag_name: 'v2.2.0',
            html_url: 'https://github.com/reedzhen/view-log/releases/tag/v2.2.0',
            assets: [{ name: 'latest.yml' }]
          }),
          { status: 200 }
        )
    })
    await winCancelChecker.check({ manual: true })
    driverMode = 'hang'
    const inflight = winCancelChecker.downloadUpdate()
    const cancelled = winCancelChecker.cancelDownload()
    await inflight
    expect(cancelDriverCalled).toBe(1)
    expect(cancelled.status).toBe('available')

    // 4. macOS DMG download with redirect validation, SHA256 check, auto-open, cache reuse & corruption guard
    const macDir = makeTmpDir()
    const openedPaths: string[] = []
    let macDownloadFetches = 0
    let macDownloadBehavior: 'redirect-ok' | 'redirect-evil' | 'corrupt' = 'redirect-ok'

    const macFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('api.github.com')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v2.2.0',
            html_url: 'https://github.com/reedzhen/view-log/releases/tag/v2.2.0',
            assets: [
              {
                name: 'ViewLog-2.2.0-mac-arm64.dmg',
                browser_download_url:
                  'https://github.com/reedzhen/view-log/releases/download/v2.2.0/ViewLog-2.2.0-mac-arm64.dmg',
                digest: `sha256:${validSha}`,
                size: dmgPayload.byteLength
              }
            ]
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      macDownloadFetches++
      if (url.startsWith('https://github.com/reedzhen/view-log/releases/download/')) {
        const nextLocation =
          macDownloadBehavior === 'redirect-evil'
            ? 'https://evil.example/ViewLog.dmg'
            : 'https://release-assets.githubusercontent.com/github-production-release-asset/ViewLog.dmg'
        return new Response(null, { status: 302, headers: { location: nextLocation } })
      }
      const bodyBytes =
        macDownloadBehavior === 'corrupt' ? Buffer.from('tampered-bytes') : dmgPayload
      return new Response(bodyBytes, {
        status: 200,
        headers: { 'content-length': String(bodyBytes.byteLength) }
      })
    }

    const macChecker = new UpdateChecker({
      filePath: path.join(macDir, 'update-state.json'),
      currentVersion: '2.1.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      fetchImpl: macFetch,
      openInstallerPath: async (p) => {
        openedPaths.push(p)
        return ''
      }
    })

    const macFound = await macChecker.check({ manual: true })
    expect(macFound.status).toBe('available')
    expect(macFound.installMode).toBe('installer')

    // Rejects untrusted redirect domain
    macDownloadBehavior = 'redirect-evil'
    const evilRes = await macChecker.downloadUpdate()
    expect(evilRes.status).toBe('error')
    expect(openedPaths).toHaveLength(0)

    // Rejects SHA256 mismatch and removes .part file
    macDownloadBehavior = 'corrupt'
    const corruptRes = await macChecker.downloadUpdate()
    expect(corruptRes.status).toBe('error')
    expect(corruptRes.error).toMatch(/SHA256/i)
    expect(fs.readdirSync(path.join(macDir, 'updates'))).toEqual([])

    // Succeeds on valid redirect + SHA256, opens DMG automatically
    macDownloadBehavior = 'redirect-ok'
    macDownloadFetches = 0
    const okRes = await macChecker.downloadUpdate()
    expect(okRes.status).toBe('downloaded')
    expect(openedPaths).toHaveLength(1)
    expect(openedPaths[0]).toMatch(/ViewLog-2\.2\.0-mac-arm64\.dmg$/)
    expect(fs.existsSync(openedPaths[0])).toBe(true)
    expect(macDownloadFetches).toBe(2) // initial github.com + 1 trusted redirect

    // Re-opening via installUpdate() works without re-downloading
    expect(await macChecker.installUpdate()).toEqual({ ok: true })
    expect(openedPaths).toHaveLength(2)

    // Restarting before upgrade reuses verified cached DMG without network download
    const macRestarted = new UpdateChecker({
      filePath: path.join(macDir, 'update-state.json'),
      currentVersion: '2.1.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      fetchImpl: macFetch,
      openInstallerPath: async (p) => {
        openedPaths.push(p)
        return ''
      }
    })
    macDownloadFetches = 0
    const reused = await macRestarted.downloadUpdate()
    expect(reused.status).toBe('downloaded')
    expect(macDownloadFetches).toBe(0)
    expect(openedPaths).toHaveLength(3)

    // Removing the local DMG and invoking installUpdate resets state to available
    fs.rmSync(openedPaths[0], { force: true })
    await expect(macRestarted.installUpdate()).rejects.toThrow(/不存在|removed/i)
    expect(macRestarted.getState().status).toBe('available')

    // Starting on upgraded v2.2.0 cleans up stale DMG files in updates/
    fs.writeFileSync(path.join(macDir, 'updates', 'ViewLog-2.2.0-mac-arm64.dmg'), dmgPayload)
    const macUpgraded = new UpdateChecker({
      filePath: path.join(macDir, 'update-state.json'),
      currentVersion: '2.2.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      fetchImpl: macFetch
    })
    expect(macUpgraded.getState().status).toBe('idle')
    expect(fs.readdirSync(path.join(macDir, 'updates'))).toEqual([])

    // Legacy cache written before in-app updater bypasses 24h cooldown once to hydrate asset metadata
    const legacyDir = makeTmpDir()
    const legacyStatePath = path.join(legacyDir, 'update-state.json')
    const nowIso = '2026-12-01T10:00:00.000Z'
    fs.writeFileSync(
      legacyStatePath,
      JSON.stringify({
        version: 1,
        autoCheck: true,
        lastCheckedAt: nowIso,
        cachedLatest: {
          version: '2.2.0',
          releaseUrl: 'https://github.com/reedzhen/view-log/releases/tag/v2.2.0'
        }
      })
    )
    const legacyMac = new UpdateChecker({
      filePath: legacyStatePath,
      currentVersion: '2.1.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      now: () => Date.parse(nowIso) + 60_000,
      fetchImpl: macFetch
    })
    expect(legacyMac.getState().installMode).toBe('manual')
    const hydrated = await legacyMac.check({ manual: false })
    expect(hydrated.installMode).toBe('installer')
  })

  it('falls back to github.com releases/latest redirect on API 403/429 and guards timeout, race, and stream cancel', async () => {
    // 1. Redirect URL parser: valid tags, relative paths, no-release, and security guards
    expect(
      parseReleaseTagFromRedirectUrl(
        'https://github.com/reedzhen/view-log/releases/tag/v2.8.0/?foo=1'
      )
    ).toEqual({
      kind: 'tag',
      version: '2.8.0',
      releaseUrl: 'https://github.com/reedzhen/view-log/releases/tag/v2.8.0'
    })
    expect(parseReleaseTagFromRedirectUrl('/reedzhen/view-log/releases/tag/v2.8.1')).toEqual({
      kind: 'tag',
      version: '2.8.1',
      releaseUrl: 'https://github.com/reedzhen/view-log/releases/tag/v2.8.1'
    })
    expect(
      parseReleaseTagFromRedirectUrl('https://github.com/reedzhen/view-log/releases')
    ).toEqual({ kind: 'no-release' })
    for (const bad of [
      'https://evil.example/reedzhen/view-log/releases/tag/v2.9.0',
      'http://github.com/reedzhen/view-log/releases/tag/v2.9.0',
      'https://github.com/other/repo/releases/tag/v2.9.0',
      'https://github.com/reedzhen/view-log/releases/tag/nightly'
    ]) {
      expect(parseReleaseTagFromRedirectUrl(bad)).toBeNull()
    }

    // 2. API 403/429 fallback, same-version cache preservation, WAF 403 distinction, and diagnostics
    const validSha = 'b'.repeat(64)
    let apiMode: 'rate-limit' | 'waf-403' | 'ok' | '502' = 'rate-limit'
    let fallbackMode: 'v2.8.0' | 'no-release' | 'evil' | 'timeout' = 'v2.8.0'
    const errorLogs: string[] = []
    const seenUrls: string[] = []

    const checker = new UpdateChecker({
      filePath: path.join(makeTmpDir(), 'update-state.json'),
      currentVersion: '2.7.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      onErrorLog: (detail) => errorLogs.push(detail),
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString()
        seenUrls.push(url)
        if (url.includes('api.github.com')) {
          if (apiMode === 'rate-limit') {
            return new Response('rate limit', {
              status: 403,
              headers: { 'x-ratelimit-remaining': '0' }
            })
          }
          if (apiMode === 'waf-403') return new Response('blocked', { status: 403 })
          if (apiMode === '502') return new Response('bad gateway', { status: 502 })
          return new Response(
            JSON.stringify({
              tag_name: 'v2.8.0',
              html_url: 'https://github.com/reedzhen/view-log/releases/tag/v2.8.0',
              body: '- Real release notes',
              assets: [
                {
                  name: 'ViewLog-2.8.0-mac-arm64.dmg',
                  browser_download_url:
                    'https://github.com/reedzhen/view-log/releases/download/v2.8.0/ViewLog-2.8.0-mac-arm64.dmg',
                  digest: `sha256:${validSha}`,
                  size: 12345
                }
              ]
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (fallbackMode === 'timeout') {
          const err = new Error('The operation was aborted.')
          err.name = 'AbortError'
          throw err
        }
        const location =
          fallbackMode === 'evil'
            ? 'https://evil.example/reedzhen/view-log/releases/tag/v2.8.0'
            : fallbackMode === 'no-release'
              ? 'https://github.com/reedzhen/view-log/releases'
              : 'https://github.com/reedzhen/view-log/releases/tag/v2.8.0'
        return new Response(null, { status: 302, headers: { location } })
      }
    })

    // Fresh fallback discovery degrades to manual (never downloads without verified SHA256)
    const fallbackFound = await checker.check({ manual: true })
    expect(fallbackFound.status).toBe('available')
    expect(fallbackFound.latestVersion).toBe('2.8.0')
    expect(fallbackFound.installMode).toBe('manual')
    expect(checker.getDownloadTargetUrl()).toBe(
      'https://github.com/reedzhen/view-log/releases/tag/v2.8.0'
    )
    expect(errorLogs).toHaveLength(0)

    // Hydrate via API 200 -> subsequent rate-limit fallback for same version preserves cached metadata
    apiMode = 'ok'
    expect((await checker.check({ manual: true })).installMode).toBe('installer')
    apiMode = 'rate-limit'
    const preserved = await checker.check({ manual: true })
    expect(preserved.installMode).toBe('installer')

    // Fallback no-release -> up-to-date
    fallbackMode = 'no-release'
    expect((await checker.check({ manual: true })).status).toBe('up-to-date')

    // Explicit rate limit + rejected fallback -> rate-limit message + primary/fallback diagnostic log
    fallbackMode = 'evil'
    const rateErr = await checker.check({ manual: true })
    expect(rateErr.status).toBe('error')
    expect(rateErr.error).toMatch(/受限|rate limit/i)
    expect(errorLogs.at(-1)).toMatch(/api HTTP 403 \(ratelimit-remaining=0\).*Fallback redirect rejected/)

    // Plain firewall 403 (no rate-limit header) + failed fallback -> unreachable message, not rate-limit
    apiMode = 'waf-403'
    const wafErr = await checker.check({ manual: true })
    expect(wafErr.status).toBe('error')
    expect(wafErr.error).toMatch(/无法连接|Could not reach/i)
    expect(wafErr.error).not.toMatch(/受限|rate limit/i)

    // Fallback timeout -> timeout message
    apiMode = 'rate-limit'
    fallbackMode = 'timeout'
    expect((await checker.check({ manual: true })).error).toMatch(/超时|timed out/i)

    // Non-rate-limit HTTP 502 skips fallback and logs status
    seenUrls.length = 0
    apiMode = '502'
    const err502 = await checker.check({ manual: true })
    expect(seenUrls).toHaveLength(1)
    expect(err502.error).toMatch(/无法连接|Could not reach/i)
    expect(errorLogs.at(-1)).toContain('HTTP 502')

    // 3. response.json() stays covered by request timeout and releases inflight lock
    let hangBody = true
    const timeoutChecker = new UpdateChecker({
      filePath: path.join(makeTmpDir(), 'update-state.json'),
      currentVersion: '2.7.0',
      timeoutMs: 40,
      fetchImpl: async (_input, init) => {
        if (!hangBody) {
          return new Response(
            JSON.stringify({
              tag_name: 'v2.8.0',
              html_url: 'https://github.com/reedzhen/view-log/releases/tag/v2.8.0',
              assets: []
            }),
            { status: 200 }
          )
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              'abort',
              () => {
                const err = new Error('The operation was aborted.')
                err.name = 'AbortError'
                controller.error(err)
              },
              { once: true }
            )
          }
        })
        return new Response(stream, { status: 200 })
      }
    })
    expect((await timeoutChecker.check({ manual: true })).error).toMatch(/超时|timed out/i)
    hangBody = false
    expect((await timeoutChecker.check({ manual: true })).latestVersion).toBe('2.8.0')

    // 4. In-flight background check does not overwrite active downloadUpdate() status or progress
    let releaseCheckFetch!: (res: Response) => void
    let emitProgress!: (p: { percent: number; transferred: number; total: number }) => void
    let finishDownload!: () => void
    let nowMs = Date.parse('2026-12-10T00:00:00.000Z')
    let calls = 0
    const raceChecker = new UpdateChecker({
      filePath: path.join(makeTmpDir(), 'update-state.json'),
      currentVersion: '2.7.0',
      platform: 'win32',
      arch: 'x64',
      isPackaged: true,
      env: {},
      now: () => nowMs,
      autoUpdaterDriver: {
        download({ onProgress }) {
          emitProgress = onProgress
          return {
            promise: new Promise<void>((resolve) => {
              finishDownload = resolve
            }),
            cancel() {}
          }
        },
        quitAndInstall() {}
      },
      fetchImpl: async () => {
        if (++calls === 1) {
          return new Response(
            JSON.stringify({
              tag_name: 'v2.8.0',
              html_url: 'https://github.com/reedzhen/view-log/releases/tag/v2.8.0',
              assets: [{ name: 'latest.yml' }]
            }),
            { status: 200 }
          )
        }
        return new Promise<Response>((resolve) => {
          releaseCheckFetch = resolve
        })
      }
    })
    await raceChecker.check({ manual: true })
    nowMs += 25 * 60 * 60 * 1000
    const bgCheck = raceChecker.check({ manual: false })
    const dlPromise = raceChecker.downloadUpdate()
    releaseCheckFetch(new Response(JSON.stringify({ tag_name: 'v2.7.0', assets: [] }), { status: 200 }))
    await bgCheck
    expect(raceChecker.getState().status).toBe('downloading')

    const percents: number[] = []
    raceChecker.onStateChange((s) => {
      if (s.status === 'downloading' && typeof s.downloadProgress === 'number') {
        percents.push(s.downloadProgress)
      }
    })
    emitProgress({ percent: 42, transferred: 420, total: 1000 })
    expect(percents).toContain(42)
    finishDownload()
    expect((await dlPromise).status).toBe('downloaded')

    // 5. Download 404 & oversize content-length cancel unconsumed response streams
    let cancelledStreams = 0
    let dlCase: '404' | 'oversize' = '404'
    const streamChecker = new UpdateChecker({
      filePath: path.join(makeTmpDir(), 'update-state.json'),
      currentVersion: '2.7.0',
      platform: 'darwin',
      arch: 'arm64',
      isPackaged: true,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.includes('api.github.com')) {
          return new Response(
            JSON.stringify({
              tag_name: 'v2.8.0',
              html_url: 'https://github.com/reedzhen/view-log/releases/tag/v2.8.0',
              assets: [
                {
                  name: 'ViewLog-2.8.0-mac-arm64.dmg',
                  browser_download_url:
                    'https://github.com/reedzhen/view-log/releases/download/v2.8.0/ViewLog-2.8.0-mac-arm64.dmg',
                  digest: `sha256:${validSha}`,
                  size: 1024
                }
              ]
            }),
            { status: 200 }
          )
        }
        const stream = new ReadableStream<Uint8Array>({
          cancel() {
            cancelledStreams++
          }
        })
        return dlCase === '404'
          ? new Response(stream, { status: 404 })
          : new Response(stream, {
              status: 200,
              headers: { 'content-length': String(600 * 1024 * 1024) }
            })
      }
    })
    await streamChecker.check({ manual: true })
    expect((await streamChecker.downloadUpdate()).status).toBe('error')
    dlCase = 'oversize'
    expect((await streamChecker.downloadUpdate()).status).toBe('error')
    expect(cancelledStreams).toBe(2)
  })

  it('detects case-foldable characters for fast fixed-string matching', () => {
    expect(hasCaseFoldableChars('设备不存在 1234 !@#')).toBe(false)
    expect(hasCaseFoldableChars('Error')).toBe(true)
    expect(hasCaseFoldableChars('привет')).toBe(true)
    expect(hasCaseFoldableChars('café')).toBe(true)
  })

  it('clamps floating dialog drag offsets within reachable viewport bounds', () => {
    const dialog = { width: 704, height: 624 }
    const viewport = { width: 1280, height: 800 }

    // Centered and normal in-bounds offsets stay untouched
    expect(clampFloatingDialogOffset({ x: 0, y: 0 }, dialog, viewport)).toEqual({ x: 0, y: 0 })
    expect(clampFloatingDialogOffset({ x: 180, y: 40 }, dialog, viewport)).toEqual({
      x: 180,
      y: 40
    })

    // Cannot drag top edge past topInset (8px) -> baseTop = 88, minY = -80
    expect(clampFloatingDialogOffset({ x: 0, y: -500 }, dialog, viewport)).toEqual({
      x: 0,
      y: -80
    })

    // Cannot drag bottom past keeping 48px drag header visible -> maxY = 800 - 48 - 88 = 664
    expect(clampFloatingDialogOffset({ x: 0, y: 2000 }, dialog, viewport)).toEqual({
      x: 0,
      y: 664
    })

    // Keeps at least 120px width reachable on both left and right edges
    expect(clampFloatingDialogOffset({ x: -2000, y: 0 }, dialog, viewport)).toEqual({
      x: -872,
      y: 0
    })
    expect(clampFloatingDialogOffset({ x: 2000, y: 0 }, dialog, viewport)).toEqual({
      x: 872,
      y: 0
    })

    // Zero-size viewport (window minimized) resets to center
    expect(clampFloatingDialogOffset({ x: 100, y: 100 }, dialog, { width: 0, height: 0 })).toEqual({
      x: 0,
      y: 0
    })
  })

  it('writes multi-chunk backpressure downloads cleanly without accumulating stream error listeners', async () => {
    const dir = makeTmpDir()
    const chunkCount = 40
    const chunkSize = 64 * 1024 // 2.5 MB total across 40 chunks triggers WriteStream backpressure
    const payload = Buffer.alloc(chunkCount * chunkSize, 0x61)
    const expectedSha = crypto.createHash('sha256').update(payload).digest('hex')

    const origCreateWriteStream = fs.createWriteStream
    let maxErrorListeners = 0
    const spy = vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
      const ws = origCreateWriteStream(...args)
      const origOn = ws.on.bind(ws)
      const origOnce = ws.once.bind(ws)
      ws.on = ((event: string | symbol, listener: (...a: unknown[]) => void) => {
        const ret = origOn(event, listener)
        if (event === 'error') {
          maxErrorListeners = Math.max(maxErrorListeners, ws.listenerCount('error'))
        }
        return ret
      }) as typeof ws.on
      ws.once = ((event: string | symbol, listener: (...a: unknown[]) => void) => {
        const ret = origOnce(event, listener)
        if (event === 'error') {
          maxErrorListeners = Math.max(maxErrorListeners, ws.listenerCount('error'))
        }
        return ret
      }) as typeof ws.once
      return ws
    })

    try {
      const checker = new UpdateChecker({
        filePath: path.join(dir, 'update-state.json'),
        currentVersion: '2.7.0',
        platform: 'darwin',
        arch: 'arm64',
        isPackaged: true,
        fetchImpl: async (input) => {
          const url = typeof input === 'string' ? input : input.toString()
          if (url.includes('api.github.com')) {
            return new Response(
              JSON.stringify({
                tag_name: 'v2.8.0',
                html_url: 'https://github.com/reedzhen/view-log/releases/tag/v2.8.0',
                assets: [
                  {
                    name: 'ViewLog-2.8.0-mac-arm64.dmg',
                    browser_download_url:
                      'https://github.com/reedzhen/view-log/releases/download/v2.8.0/ViewLog-2.8.0-mac-arm64.dmg',
                    digest: `sha256:${expectedSha}`,
                    size: payload.length
                  }
                ]
              }),
              { status: 200 }
            )
          }
          let sent = 0
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent >= chunkCount) {
                controller.close()
                return
              }
              const start = sent * chunkSize
              sent++
              controller.enqueue(payload.subarray(start, start + chunkSize))
            }
          })
          return new Response(stream, {
            status: 200,
            headers: { 'content-length': String(payload.length) }
          })
        }
      })

      await checker.check({ manual: true })
      const res = await checker.downloadUpdate()
      expect(res.status).toBe('downloaded')
      expect(maxErrorListeners).toBeLessThanOrEqual(1)
    } finally {
      spy.mockRestore()
    }
  })
})
