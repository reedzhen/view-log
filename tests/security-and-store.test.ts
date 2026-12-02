import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { HostKeyMismatchError, KnownHostsStore } from '../src/main/ssh/knownHosts'
import {
  buildMountedRoots,
  normalizeRemoteBaseDir,
  resolveMountedLocalPath,
  resolveMountedRemotePath,
  resolveSafeLocalPath,
  resolveSafeRemotePath,
  shellQuote
} from '../src/main/ssh/shell'
import { ProfileStore, type SecretCipher } from '../src/main/profileStore'
import { EMPTY_FORM, validateConnectionForm } from '../src/renderer/src/components/connection/formHelpers'
import { formatLogDirsSummary, MAX_LOG_DIRS } from '../src/shared/types'

const tmpDirs: string[] = []

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'viewlog-test-'))
  tmpDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('shell safety and path traversal protection', () => {
  it('safely quotes shell injection payloads and Chinese strings', () => {
    expect(shellQuote(`'; rm -rf / #`)).toBe(`''\\''; rm -rf / #'`)
    expect(shellQuote('$(whoami) `id` 上传令牌无效')).toBe(`'$(whoami) \`id\` 上传令牌无效'`)
    expect(() => shellQuote('bad\0null')).toThrow()
  })

  it('blocks remote directory traversal and invalid base dirs', () => {
    expect(normalizeRemoteBaseDir('/var/log/myapp/service/')).toBe('/var/log/myapp/service')
    expect(() => normalizeRemoteBaseDir('relative/path')).toThrow()

    expect(resolveSafeRemotePath('/var/log/myapp/service', '2026-11-26.log')).toBe(
      '/var/log/myapp/service/2026-11-26.log'
    )
    expect(resolveSafeRemotePath('/var/log/myapp/service', 'sub/error-20261126.log')).toBe(
      '/var/log/myapp/service/sub/error-20261126.log'
    )
    expect(() => resolveSafeRemotePath('/var/log/myapp/service', '../etc/passwd')).toThrow()
    expect(() => resolveSafeRemotePath('/var/log/myapp/service', '/etc/passwd')).toThrow()
    expect(() => resolveSafeRemotePath('/var/log/myapp/service', 'a/../../secret.log')).toThrow()
  })

  it('blocks local directory traversal and symlink escapes', () => {
    const base = makeTmpDir()
    const outsideDir = makeTmpDir()
    const outsideSecret = path.join(outsideDir, 'secret.log')
    fs.writeFileSync(outsideSecret, 'top-secret\n', 'utf8')

    expect(resolveSafeLocalPath(base, '2026-11-26.log')).toBe(path.join(base, '2026-11-26.log'))
    expect(() => resolveSafeLocalPath(base, '../outside.log')).toThrow()
    expect(() => resolveSafeLocalPath(base, '/etc/passwd')).toThrow()

    if (process.platform !== 'win32') {
      fs.symlinkSync(outsideSecret, path.join(base, 'linked-secret.log'))
      fs.symlinkSync(outsideDir, path.join(base, 'linked-dir'))
      expect(() => resolveSafeLocalPath(base, 'linked-secret.log')).toThrow(/软链|symlink/i)
      expect(() => resolveSafeLocalPath(base, 'linked-dir/secret.log')).toThrow(/软链|symlink/i)
    }
  })
})

describe('TOFU KnownHostsStore', () => {
  it('records first key, accepts matching key, rejects changed key unless explicitly trusted', () => {
    const dir = makeTmpDir()
    const store = new KnownHostsStore(path.join(dir, 'known_hosts.json'))
    const keyA = Buffer.from('server-host-key-A')
    const keyB = Buffer.from('server-host-key-B')

    const first = store.verifyOrRecord('10.0.0.1', 22, keyA)
    expect(first.isNew).toBe(true)
    expect(first.fingerprint.startsWith('SHA256:')).toBe(true)

    const second = store.verifyOrRecord('10.0.0.1', 22, keyA)
    expect(second.isNew).toBe(false)
    expect(second.fingerprint).toBe(first.fingerprint)

    let mismatch: HostKeyMismatchError | null = null
    try {
      store.verifyOrRecord('10.0.0.1', 22, keyB)
    } catch (err) {
      mismatch = err as HostKeyMismatchError
    }
    expect(mismatch).toBeInstanceOf(HostKeyMismatchError)
    expect(mismatch!.expectedFingerprint).toBe(first.fingerprint)

    const rotated = store.verifyOrRecord('10.0.0.1', 22, keyB, mismatch!.actualFingerprint)
    expect(rotated.fingerprint).toBe(mismatch!.actualFingerprint)
  })
})

describe('ProfileStore with encrypted secret storage', () => {
  it('encrypts password via cipher and never writes plaintext password to profiles.json', () => {
    const dir = makeTmpDir()
    const filePath = path.join(dir, 'profiles.json')
    const mockCipher: SecretCipher = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`ENC::${plain.split('').reverse().join('')}`, 'utf8'),
      decryptString: (buf) => buf.toString('utf8').replace(/^ENC::/, '').split('').reverse().join('')
    }

    const store = new ProfileStore(filePath, mockCipher)
    const saved = store.save({
      name: 'Production API',
      mode: 'ssh',
      host: '10.1.2.3',
      port: 22,
      username: 'ops',
      password: 'SuperSecretPassword!99',
      logDirs: ['/var/log/myapp/service'],
      rememberPassword: true
    })

    expect(saved.hasSavedPassword).toBe(true)
    const rawDisk = fs.readFileSync(filePath, 'utf8')
    expect(rawDisk).not.toContain('SuperSecretPassword!99')
    expect(store.getPassword(saved.id)).toBe('SuperSecretPassword!99')

    // Updating without password preserves saved password
    const updated = store.save({
      id: saved.id,
      name: 'Production API Updated',
      mode: 'ssh',
      host: '10.1.2.3',
      port: 22,
      username: 'ops',
      logDirs: ['/var/log/myapp/service'],
      rememberPassword: true
    })
    expect(updated.hasSavedPassword).toBe(true)
    expect(store.getPassword(updated.id)).toBe('SuperSecretPassword!99')

    // Switching authType from password to privateKey without a passphrase must NOT reuse old login password
    const switchedToKey = store.save({
      id: saved.id,
      name: 'Production API KeyAuth',
      mode: 'ssh',
      host: '10.1.2.3',
      port: 22,
      username: 'ops',
      authType: 'privateKey',
      privateKeyPath: '~/.ssh/id_ed25519',
      logDirs: ['/var/log/myapp/service'],
      rememberPassword: true
    })
    expect(switchedToKey.hasSavedPassword).toBe(false)
    expect(store.getPassword(switchedToKey.id)).toBeUndefined()

    // Re-save password and verify disabling rememberPassword clears stored secret
    store.save({
      id: saved.id,
      name: 'Production API ReSave',
      mode: 'ssh',
      host: '10.1.2.3',
      port: 22,
      username: 'ops',
      authType: 'password',
      password: 'SuperSecretPassword!99',
      logDirs: ['/var/log/myapp/service'],
      rememberPassword: true
    })
    const cleared = store.save({
      id: saved.id,
      name: 'Production API NoSave',
      mode: 'ssh',
      host: '10.1.2.3',
      port: 22,
      username: 'ops',
      logDirs: ['/var/log/myapp/service'],
      rememberPassword: false
    })
    expect(cleared.hasSavedPassword).toBe(false)
    expect(store.getPassword(cleared.id)).toBeUndefined()
  })

  it('orders profiles by lastConnectedAt descending and preserves lastConnectedAt on metadata edits', () => {
    const dir = makeTmpDir()
    const filePath = path.join(dir, 'profiles.json')
    const mockCipher: SecretCipher = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, 'utf8'),
      decryptString: (buf) => buf.toString('utf8')
    }

    const store = new ProfileStore(filePath, mockCipher)
    const first = store.save({
      name: 'Alpha',
      mode: 'local',
      host: '',
      port: 22,
      username: '',
      logDirs: ['/tmp/alpha'],
      rememberPassword: false
    })
    const second = store.save({
      name: 'Beta',
      mode: 'local',
      host: '',
      port: 22,
      username: '',
      logDirs: ['/tmp/beta'],
      rememberPassword: false
    })

    // Touching first with a newer lastConnectedAt puts it at the top
    expect(store.touchLastConnected(first.id, '2026-11-26T12:00:00.000Z')).toBe(true)
    expect(store.touchLastConnected(second.id, '2026-11-26T11:00:00.000Z')).toBe(true)
    expect(store.touchLastConnected('non-existent')).toBe(false)

    const ordered = store.list()
    expect(ordered.map((p) => p.id)).toEqual([first.id, second.id])
    expect(ordered[0].lastConnectedAt).toBe('2026-11-26T12:00:00.000Z')

    // Editing metadata does not wipe lastConnectedAt
    const edited = store.save({
      id: first.id,
      name: 'Alpha Renamed',
      mode: 'local',
      host: '',
      port: 22,
      username: '',
      logDirs: ['/tmp/alpha'],
      rememberPassword: false
    })
    expect(edited.lastConnectedAt).toBe('2026-11-26T12:00:00.000Z')

    // Deleting removes the profile cleanly
    expect(store.delete(first.id)).toBe(true)
    expect(store.list().map((p) => p.id)).toEqual([second.id])
  })

  it('migrates legacy single logDir JSON on read and persists multi-directory logDirs cleanly', () => {
    const dir = makeTmpDir()
    const filePath = path.join(dir, 'profiles.json')
    const mockCipher: SecretCipher = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(plain, 'utf8'),
      decryptString: (buf) => buf.toString('utf8')
    }

    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        profiles: [
          {
            id: 'legacy-1',
            name: 'Legacy Server',
            mode: 'ssh',
            host: '10.0.0.2',
            port: 22,
            username: 'ops',
            logDir: '/var/log/legacy',
            rememberPassword: false,
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z'
          },
          {
            id: 'legacy-empty-arr',
            name: 'Legacy Empty Array',
            mode: 'ssh',
            host: '10.0.0.4',
            port: 22,
            username: 'ops',
            logDir: '/var/log/fallback',
            logDirs: [],
            rememberPassword: false,
            createdAt: '2026-11-01T00:00:00.000Z',
            updatedAt: '2026-11-01T00:00:00.000Z'
          }
        ]
      }),
      'utf8'
    )

    const store = new ProfileStore(filePath, mockCipher)
    const loaded = store.list()
    expect(loaded).toHaveLength(2)
    expect(loaded.find((p) => p.id === 'legacy-1')?.logDirs).toEqual(['/var/log/legacy'])
    expect(loaded.find((p) => p.id === 'legacy-empty-arr')?.logDirs).toEqual(['/var/log/fallback'])

    const savedMulti = store.save({
      name: 'Multi Dir Server',
      mode: 'ssh',
      host: '10.0.0.3',
      port: 22,
      username: 'ops',
      logDirs: [' /home/order/logs/ ', '/var/log//nginx/', '/home/order/logs', ''],
      rememberPassword: false
    })
    expect(savedMulti.logDirs).toEqual(['/home/order/logs', '/var/log/nginx'])

    const rawOnDisk = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    const diskEntry = rawOnDisk.profiles.find((p: { id: string }) => p.id === savedMulti.id)
    expect(diskEntry.logDir).toBe('/home/order/logs')
    expect(diskEntry.logDirs).toEqual(['/home/order/logs', '/var/log/nginx'])

    // Equivalent duplicates must be collapsed BEFORE enforcing MAX_LOG_DIRS
    const tenUniquePlusDup = [
      '/var/log/svc-0/',
      '/var/log/svc-0',
      ...Array.from({ length: MAX_LOG_DIRS - 1 }, (_, i) => `/var/log/svc-${i + 1}`)
    ]
    const savedCap = store.save({
      name: 'Cap After Dedupe',
      mode: 'ssh',
      host: '10.0.0.5',
      port: 22,
      username: 'ops',
      logDirs: tenUniquePlusDup,
      rememberPassword: false
    })
    expect(savedCap.logDirs).toHaveLength(MAX_LOG_DIRS)
    expect(savedCap.logDirs[MAX_LOG_DIRS - 1]).toBe(`/var/log/svc-${MAX_LOG_DIRS - 1}`)
  })
})

describe('multi-directory mounted roots and path safety', () => {
  it('assigns empty label for single dir, disambiguates colliding basenames, and enforces caps', () => {
    expect(buildMountedRoots('/var/log/app/', 'remote')).toEqual([
      { label: '', baseDir: '/var/log/app' }
    ])
    expect(buildMountedRoots(['/var/log/app', '/var/log/app/'], 'remote')).toEqual([
      { label: '', baseDir: '/var/log/app' }
    ])

    const roots = buildMountedRoots(
      ['/home/order/logs', '/home/payment/logs', '/var/log/nginx'],
      'remote'
    )
    expect(roots).toEqual([
      { label: 'order·logs', baseDir: '/home/order/logs' },
      { label: 'payment·logs', baseDir: '/home/payment/logs' },
      { label: 'nginx', baseDir: '/var/log/nginx' }
    ])

    expect(formatLogDirsSummary(['/var/log/app'])).toBe('/var/log/app')
    expect(formatLogDirsSummary(['/home/order/logs', '/home/payment/logs', '/var/log/nginx'])).toBe(
      '/home/order/logs +2'
    )

    const tooMany = Array.from({ length: MAX_LOG_DIRS + 1 }, (_, i) => `/var/log/svc-${i}`)
    expect(() => buildMountedRoots(tooMany, 'remote')).toThrow(/10/)
    expect(() => buildMountedRoots([], 'remote')).toThrow()
    expect(() => buildMountedRoots(['relative/path'], 'remote')).toThrow()
  })

  it('routes valid mounted remote & local paths and blocks cross-root traversal or symlink escape', () => {
    const remoteRoots = buildMountedRoots(
      ['/home/order/logs', '/home/payment/logs', '/var/log/nginx'],
      'remote'
    )
    expect(resolveMountedRemotePath(remoteRoots, 'order·logs/service/2026-12-02.log')).toEqual({
      baseDir: '/home/order/logs',
      remotePath: '/home/order/logs/service/2026-12-02.log'
    })
    expect(resolveMountedRemotePath(remoteRoots, 'nginx/access.log')).toEqual({
      baseDir: '/var/log/nginx',
      remotePath: '/var/log/nginx/access.log'
    })
    expect(() => resolveMountedRemotePath(remoteRoots, 'unknown/a.log')).toThrow()
    expect(() => resolveMountedRemotePath(remoteRoots, 'nginx/../../etc/passwd')).toThrow()
    expect(() => resolveMountedRemotePath(remoteRoots, '../etc/passwd')).toThrow()
    expect(() => resolveMountedRemotePath(remoteRoots, 'nginx//etc/passwd')).toThrow()

    const sandbox = makeTmpDir()
    const rootA = path.join(sandbox, 'order', 'logs')
    const rootB = path.join(sandbox, 'payment', 'logs')
    fs.mkdirSync(rootA, { recursive: true })
    fs.mkdirSync(rootB, { recursive: true })
    fs.writeFileSync(path.join(rootA, 'a.log'), 'hello-a\n', 'utf8')
    fs.writeFileSync(path.join(rootB, 'b.log'), 'hello-b\n', 'utf8')
    // Symlink inside rootA pointing to rootB must still be blocked against rootA's boundary
    fs.symlinkSync(path.join(rootB, 'b.log'), path.join(rootA, 'escape-to-b.log'))

    const localRoots = buildMountedRoots([rootA, rootB], 'local')
    expect(resolveMountedLocalPath(localRoots, 'order·logs/a.log').localPath).toBe(
      path.join(rootA, 'a.log')
    )
    expect(() => resolveMountedLocalPath(localRoots, 'order·logs/escape-to-b.log')).toThrow(
      /软链|Symlink/i
    )
    expect(() => resolveMountedLocalPath(localRoots, 'order·logs/../../payment/logs/b.log')).toThrow()
  })

  it('sanitizes tilde, leading-space, and root mount labels so mounted files stay readable', () => {
    const specialRemote = buildMountedRoots(
      ['/var/log/~backup', '/tmp/ svc/logs', '/tmp/other/logs', '/'],
      'remote'
    )
    expect(specialRemote.map((r) => r.label)).toEqual(['_backup', 'svc·logs', 'other·logs', 'root'])
    expect(resolveMountedRemotePath(specialRemote, '_backup/app.log').remotePath).toBe(
      '/var/log/~backup/app.log'
    )
    expect(resolveMountedRemotePath(specialRemote, 'svc·logs/app.log').remotePath).toBe(
      '/tmp/ svc/logs/app.log'
    )
    expect(resolveMountedRemotePath(specialRemote, 'root/var/log/syslog.log').remotePath).toBe(
      '/var/log/syslog.log'
    )

    const sandbox = makeTmpDir()
    const tildeDir = path.join(sandbox, '~backup')
    const spaceDir = path.join(sandbox, ' spaced')
    fs.mkdirSync(tildeDir, { recursive: true })
    fs.mkdirSync(spaceDir, { recursive: true })
    fs.writeFileSync(path.join(tildeDir, 'a.log'), 'tilde\n', 'utf8')
    fs.writeFileSync(path.join(spaceDir, 'b.log'), 'space\n', 'utf8')
    const localSpecial = buildMountedRoots([tildeDir, spaceDir], 'local')
    expect(resolveMountedLocalPath(localSpecial, `${localSpecial[0].label}/a.log`).localPath).toBe(
      path.join(tildeDir, 'a.log')
    )
    expect(resolveMountedLocalPath(localSpecial, `${localSpecial[1].label}/b.log`).localPath).toBe(
      path.join(spaceDir, 'b.log')
    )
  })

  it('validates multi-directory connection form rows and tracks invalid row indices', () => {
    const t = (key: string): string => key
    const sshMultiInvalid = validateConnectionForm(
      {
        ...EMPTY_FORM,
        mode: 'ssh',
        name: 'prod',
        host: '10.0.0.1',
        username: 'ops',
        password: 'pw',
        logDirs: ['/var/log/ok', 'relative/one', '', 'relative/two']
      },
      'connect',
      t
    )
    expect(sshMultiInvalid.valid).toBe(false)
    expect(sshMultiInvalid.invalidLogDirIndices).toEqual([1, 3])
    expect(sshMultiInvalid.firstError).toBe('conn.logDirAbsoluteSsh')

    const sshEmpty = validateConnectionForm(
      {
        ...EMPTY_FORM,
        mode: 'ssh',
        name: 'prod',
        host: '10.0.0.1',
        username: 'ops',
        password: 'pw',
        logDirs: ['', '   ']
      },
      'save',
      t
    )
    expect(sshEmpty.valid).toBe(false)
    expect(sshEmpty.invalidLogDirIndices).toEqual([0])
    expect(sshEmpty.firstError).toBe('conn.logDirRequiredSsh')

    const localValid = validateConnectionForm(
      { ...EMPTY_FORM, mode: 'local', name: 'local-multi', logDirs: ['', '/tmp/logs'] },
      'connect',
      t
    )
    expect(localValid.valid).toBe(true)
    expect(localValid.invalidLogDirIndices).toEqual([])
  })
})
