import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it } from 'vitest'
import { HostKeyMismatchError, KnownHostsStore } from '../src/main/ssh/knownHosts'
import {
  normalizeRemoteBaseDir,
  resolveSafeLocalPath,
  resolveSafeRemotePath,
  shellQuote
} from '../src/main/ssh/shell'
import { ProfileStore, type SecretCipher } from '../src/main/profileStore'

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
      logDir: '/var/log/myapp/service',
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
      logDir: '/var/log/myapp/service',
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
      logDir: '/var/log/myapp/service',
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
      logDir: '/var/log/myapp/service',
      rememberPassword: true
    })
    const cleared = store.save({
      id: saved.id,
      name: 'Production API NoSave',
      mode: 'ssh',
      host: '10.1.2.3',
      port: 22,
      username: 'ops',
      logDir: '/var/log/myapp/service',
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
      logDir: '/tmp/alpha',
      rememberPassword: false
    })
    const second = store.save({
      name: 'Beta',
      mode: 'local',
      host: '',
      port: 22,
      username: '',
      logDir: '/tmp/beta',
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
      logDir: '/tmp/alpha',
      rememberPassword: false
    })
    expect(edited.lastConnectedAt).toBe('2026-11-26T12:00:00.000Z')

    // Deleting removes the profile cleanly
    expect(store.delete(first.id)).toBe(true)
    expect(store.list().map((p) => p.id)).toEqual([second.id])
  })
})
