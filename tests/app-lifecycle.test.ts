import { spawnSync } from 'child_process'
import fs from 'fs'
import net from 'net'
import os from 'os'
import path from 'path'
import { pathToFileURL } from 'url'
import { afterEach, describe, expect, it } from 'vitest'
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
import { getThemeOption, normalizeThemeMode } from '../src/renderer/src/utils/themes'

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
      logDir: '/var/log',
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

    // Existing older v1.0.0 installers
    fs.writeFileSync(path.join(macDir, 'ViewLog-1.0.0-mac-arm64.dmg'), 'old-dmg')
    fs.writeFileSync(path.join(winDir, 'ViewLog-1.0.0-win-x64-setup.exe'), 'old-setup')
    fs.writeFileSync(path.join(winDir, 'ViewLog-1.0.0-win-x64-portable.exe'), 'old-portable')

    // Newly emitted v1.0.1 installers at release/ root
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-mac-arm64.dmg'), 'new-dmg')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-mac-arm64.dmg.blockmap'), 'map')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-win-x64-setup.exe'), 'new-setup')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-win-x64-portable.exe'), 'new-portable')

    organizeRelease(releaseDir, 'all')

    expect(fs.readdirSync(macDir).sort()).toEqual(['ViewLog-1.0.1-mac-arm64.dmg', 'ViewLog.app'])
    expect(fs.readdirSync(winDir).sort()).toEqual([
      'ViewLog-1.0.1-win-x64-portable.exe',
      'ViewLog-1.0.1-win-x64-setup.exe'
    ])
    expect(fs.existsSync(path.join(releaseDir, 'ViewLog-1.0.1-mac-arm64.dmg.blockmap'))).toBe(false)

    // Re-running with no new top-level installers must be idempotent and keep current artifacts
    organizeRelease(releaseDir, 'all')
    expect(fs.readdirSync(macDir).sort()).toEqual(['ViewLog-1.0.1-mac-arm64.dmg', 'ViewLog.app'])
    expect(fs.readdirSync(winDir).sort()).toEqual([
      'ViewLog-1.0.1-win-x64-portable.exe',
      'ViewLog-1.0.1-win-x64-setup.exe'
    ])

    // Linux mode replaces stale deb/AppImage, cleans linux-unpacked & blockmaps, and preserves mac/win
    const linuxDir = path.join(releaseDir, 'linux-x64')
    fs.mkdirSync(linuxDir, { recursive: true })
    fs.writeFileSync(path.join(linuxDir, 'ViewLog-1.0.0-linux-amd64.deb'), 'old-deb')
    fs.writeFileSync(path.join(linuxDir, 'ViewLog-1.0.0-linux-x86_64.AppImage'), 'old-appimage')
    fs.mkdirSync(path.join(releaseDir, 'linux-unpacked'), { recursive: true })
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-amd64.deb'), 'new-deb')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-x86_64.AppImage'), 'new-appimage')
    fs.writeFileSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-x86_64.AppImage.blockmap'), 'map')

    organizeRelease(releaseDir, 'linux')
    expect(fs.readdirSync(linuxDir).sort()).toEqual([
      'ViewLog-1.0.1-linux-amd64.deb',
      'ViewLog-1.0.1-linux-x86_64.AppImage'
    ])
    expect(fs.existsSync(path.join(releaseDir, 'linux-unpacked'))).toBe(false)
    expect(fs.existsSync(path.join(releaseDir, 'ViewLog-1.0.1-linux-x86_64.AppImage.blockmap'))).toBe(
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
  })

  it('defaults to Linear theme in dark mode while preserving explicit and legacy choices', () => {
    expect(getThemeOption(null).id).toBe('linear')
    expect(getThemeOption('non-existent').id).toBe('linear')
    expect(getThemeOption('absolutely').id).toBe('absolutely')
    expect(getThemeOption('one-dark').id).toBe('linear')
    expect(normalizeThemeMode(null)).toBe('dark')
    expect(normalizeThemeMode('invalid')).toBe('dark')
    expect(normalizeThemeMode('system')).toBe('system')
    expect(normalizeThemeMode('light')).toBe('light')
  })
})
