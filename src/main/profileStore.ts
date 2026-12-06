import crypto from 'crypto'
import path from 'path'
import { pickLocaleText } from '../shared/locale'
import {
  MAX_LOG_DIRS,
  normalizeIdeType,
  normalizeLogDirsInput,
  type AuthType,
  type IdeType,
  type ProfileSaveInput,
  type ServerProfile
} from '../shared/types'
import { readJsonFileSync, writeJsonFileAtomicSync } from './jsonStore'

export interface SecretCipher {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(encrypted: Buffer): string
}

interface StoredJumpHostRecord {
  enabled: boolean
  host: string
  port: number
  username: string
  authType: AuthType
  privateKeyPath?: string
  encryptedPasswordBase64?: string
}

interface StoredProfileRecord {
  id: string
  name: string
  mode: 'ssh' | 'local'
  host: string
  port: number
  username: string
  authType?: AuthType
  privateKeyPath?: string
  jumpHost?: StoredJumpHostRecord
  /** Legacy single-directory field kept on disk for backward compatibility. */
  logDir?: string
  logDirs?: string[]
  localProjectDir?: string
  preferredIde?: IdeType
  customIdeUrl?: string
  rememberPassword: boolean
  encryptedPasswordBase64?: string
  createdAt: string
  updatedAt: string
  lastConnectedAt?: string
}

interface StoredFile {
  version: number
  profiles: StoredProfileRecord[]
}

function normalizeSshPort(raw: unknown): number {
  const num = Number(raw)
  if (!Number.isFinite(num)) return 22
  const port = Math.floor(num)
  if (port < 1 || port > 65535) return 22
  return port
}

function dedupeProfileLogDirs(rawDirs: readonly string[] | undefined, mode: 'ssh' | 'local'): string[] {
  const cleaned = normalizeLogDirsInput(rawDirs)
  const out: string[] = []
  const seen = new Set<string>()
  for (const dir of cleaned) {
    let canonical = dir
    if (mode === 'ssh') {
      if (dir.startsWith('/')) {
        const norm = path.posix.normalize(dir)
        canonical = norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm
      }
    } else {
      // Strip redundant trailing separators while preserving root ("/", "C:\\", "C:/")
      const stripped = dir.replace(/[/\\]+$/, '')
      canonical = stripped && !/^[A-Za-z]:$/.test(stripped) ? stripped : dir
    }
    const dedupeKey =
      mode === 'local' && process.platform === 'win32' ? canonical.toLowerCase() : canonical
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    out.push(canonical)
    if (out.length >= MAX_LOG_DIRS) break
  }
  return out
}

export class ProfileStore {
  private readonly filePath: string
  private readonly cipher: SecretCipher
  private cache: StoredFile | null = null

  constructor(filePath: string, cipher: SecretCipher) {
    this.filePath = filePath
    this.cipher = cipher
  }

  private readRaw(): StoredFile {
    if (this.cache) {
      return this.cache
    }
    const parsed = readJsonFileSync<Partial<StoredFile>>(this.filePath)
    this.cache = {
      version: 1,
      profiles: Array.isArray(parsed?.profiles) ? parsed.profiles : []
    }
    return this.cache
  }

  private writeRaw(data: StoredFile): void {
    writeJsonFileAtomicSync(this.filePath, data, { secure: true })
    this.cache = data
  }

  private encryptSecret(
    plain: string | undefined,
    existingEncrypted: string | undefined,
    remember: boolean,
    isJump: boolean
  ): string | undefined {
    if (!remember) return undefined
    if (!plain || plain.length === 0) return existingEncrypted
    if (!this.cipher.isEncryptionAvailable()) {
      throw new Error(
        pickLocaleText(
          isJump
            ? '当前环境不支持安全存储跳板机密码（safeStorage 不可用）'
            : '当前环境不支持安全存储密码（safeStorage 不可用），请取消勾选「记住密码」',
          isJump
            ? 'Secure credential storage (safeStorage) is unavailable for jump host password.'
            : 'Secure credential storage (safeStorage) is unavailable. Please uncheck "Remember credentials".'
        )
      )
    }
    return this.cipher.encryptString(plain).toString('base64')
  }

  private decryptSecret(encryptedBase64: string | undefined, isJump: boolean): string | undefined {
    if (!encryptedBase64) return undefined
    const zhTarget = isJump ? '跳板机密码' : '密码'
    const enTarget = isJump ? 'jump host password' : 'password'
    if (!this.cipher.isEncryptionAvailable()) {
      throw new Error(
        pickLocaleText(
          `系统安全加密（macOS 钥匙串 / Windows DPAPI / Linux 密钥环）当前不可用，请手动输入${zhTarget}`,
          `OS secure encryption (Keychain / Windows DPAPI / Linux Keyring) is unavailable. Please enter ${isJump ? 'the ' : 'your '}${enTarget} manually.`
        )
      )
    }
    try {
      return this.cipher.decryptString(Buffer.from(encryptedBase64, 'base64'))
    } catch {
      throw new Error(
        pickLocaleText(
          `已保存的${zhTarget}无法在当前设备/账户下解密（可能因跨设备迁移配置目录导致），请重新输入密码并保存`,
          `Saved ${enTarget} cannot be decrypted on this device/account (e.g. after moving portable data). Please re-enter and save it.`
        )
      )
    }
  }

  private toPublic(record: StoredProfileRecord): ServerProfile {
    const storedDirs = normalizeLogDirsInput(record.logDirs)
    const logDirs = storedDirs.length > 0 ? storedDirs : normalizeLogDirsInput(record.logDir)
    return {
      id: record.id,
      name: record.name,
      mode: record.mode ?? 'ssh',
      host: record.host,
      port: record.port,
      username: record.username,
      authType: record.authType ?? 'password',
      privateKeyPath: record.privateKeyPath,
      jumpHost: record.jumpHost
        ? {
            enabled: record.jumpHost.enabled,
            host: record.jumpHost.host,
            port: record.jumpHost.port,
            username: record.jumpHost.username,
            authType: record.jumpHost.authType ?? 'password',
            privateKeyPath: record.jumpHost.privateKeyPath,
            hasSavedPassword: Boolean(record.jumpHost.encryptedPasswordBase64)
          }
        : undefined,
      logDirs,
      localProjectDir: record.localProjectDir,
      preferredIde: normalizeIdeType(record.preferredIde),
      customIdeUrl: record.customIdeUrl,
      rememberPassword: record.rememberPassword,
      hasSavedPassword: Boolean(record.encryptedPasswordBase64),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastConnectedAt: record.lastConnectedAt
    }
  }

  list(): ServerProfile[] {
    const data = this.readRaw()
    return data.profiles
      .map((r) => this.toPublic(r))
      .sort((a, b) => {
        const keyA = a.lastConnectedAt ?? a.updatedAt
        const keyB = b.lastConnectedAt ?? b.updatedAt
        const cmp = keyB.localeCompare(keyA)
        return cmp !== 0 ? cmp : b.updatedAt.localeCompare(a.updatedAt)
      })
  }

  getPassword(profileId: string): string | undefined {
    const record = this.readRaw().profiles.find((p) => p.id === profileId)
    return this.decryptSecret(record?.encryptedPasswordBase64, false)
  }

  getJumpPassword(profileId: string): string | undefined {
    const record = this.readRaw().profiles.find((p) => p.id === profileId)
    return this.decryptSecret(record?.jumpHost?.encryptedPasswordBase64, true)
  }

  save(input: ProfileSaveInput): ServerProfile {
    const data = this.readRaw()
    const now = new Date().toISOString()
    const existingIdx = input.id ? data.profiles.findIndex((p) => p.id === input.id) : -1
    const existing = existingIdx >= 0 ? data.profiles[existingIdx] : undefined

    const authType: AuthType = input.authType ?? 'password'
    const sameMainAuth = (existing?.authType ?? 'password') === authType
    const encryptedPasswordBase64 =
      input.mode === 'local'
        ? undefined
        : this.encryptSecret(
            input.password,
            sameMainAuth ? existing?.encryptedPasswordBase64 : undefined,
            input.rememberPassword,
            false
          )

    let jumpHostRecord: StoredJumpHostRecord | undefined
    if (input.mode === 'ssh' && input.jumpHost && input.jumpHost.enabled) {
      const jumpAuth: AuthType = input.jumpHost.authType ?? 'password'
      const sameJumpAuth = (existing?.jumpHost?.authType ?? 'password') === jumpAuth
      const jumpEnc = this.encryptSecret(
        input.jumpHost.password,
        sameJumpAuth ? existing?.jumpHost?.encryptedPasswordBase64 : undefined,
        input.rememberPassword,
        true
      )
      jumpHostRecord = {
        enabled: true,
        host: input.jumpHost.host.trim(),
        port: normalizeSshPort(input.jumpHost.port),
        username: input.jumpHost.username.trim(),
        authType: jumpAuth,
        privateKeyPath: input.jumpHost.privateKeyPath?.trim() || undefined,
        encryptedPasswordBase64: jumpEnc
      }
    }
    const normalizedDirs = dedupeProfileLogDirs(input.logDirs, input.mode)
    const primaryLogDir = normalizedDirs[0] ?? ''
    const fallbackLocalName =
      path.basename(primaryLogDir) || pickLocaleText('本地日志', 'Local Logs')
    const record: StoredProfileRecord = {
      id: existing?.id ?? crypto.randomUUID(),
      name:
        input.name.trim() ||
        (input.mode === 'local'
          ? fallbackLocalName
          : `${input.username.trim()}@${input.host.trim()}`),
      mode: input.mode,
      host: input.host.trim(),
      port: normalizeSshPort(input.port),
      username: input.username.trim(),
      authType: input.mode === 'ssh' ? authType : 'password',
      privateKeyPath:
        input.mode === 'ssh' && authType === 'privateKey'
          ? input.privateKeyPath?.trim() || undefined
          : undefined,
      jumpHost: jumpHostRecord,
      logDir: primaryLogDir,
      logDirs: normalizedDirs,
      localProjectDir: input.localProjectDir?.trim() || undefined,
      preferredIde: normalizeIdeType(input.preferredIde),
      customIdeUrl: input.customIdeUrl?.trim() || undefined,
      rememberPassword: input.mode === 'ssh' ? Boolean(input.rememberPassword) : false,
      encryptedPasswordBase64,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      lastConnectedAt: existing?.lastConnectedAt
    }

    const nextProfiles = [...data.profiles]
    if (existingIdx >= 0) {
      nextProfiles[existingIdx] = record
    } else {
      nextProfiles.unshift(record)
    }

    this.writeRaw({ version: 1, profiles: nextProfiles })
    return this.toPublic(record)
  }

  touchLastConnected(profileId: string, at: string = new Date().toISOString()): boolean {
    const data = this.readRaw()
    const idx = data.profiles.findIndex((p) => p.id === profileId)
    if (idx === -1) return false
    const nextProfiles = [...data.profiles]
    nextProfiles[idx] = { ...nextProfiles[idx], lastConnectedAt: at }
    this.writeRaw({ version: 1, profiles: nextProfiles })
    return true
  }

  delete(profileId: string): boolean {
    const data = this.readRaw()
    const next = data.profiles.filter((p) => p.id !== profileId)
    if (next.length === data.profiles.length) return false
    this.writeRaw({ version: 1, profiles: next })
    return true
  }
}
