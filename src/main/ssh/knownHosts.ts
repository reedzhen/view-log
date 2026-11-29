import crypto from 'crypto'
import { pickLocaleText } from '../../shared/locale'
import { readJsonFileSync, writeJsonFileAtomicSync } from '../jsonStore'

interface KnownHostsData {
  hosts: Record<string, { fingerprint: string; firstSeenAt: string; updatedAt: string }>
}

export class HostKeyMismatchError extends Error {
  public readonly hostKey: string
  public readonly expectedFingerprint: string
  public readonly actualFingerprint: string

  constructor(hostKey: string, expectedFingerprint: string, actualFingerprint: string) {
    super(
      pickLocaleText(
        `服务器主机指纹发生变化（${hostKey}）。已记录指纹：${expectedFingerprint}，当前指纹：${actualFingerprint}`,
        `Server host key fingerprint changed (${hostKey}). Recorded: ${expectedFingerprint}, Actual: ${actualFingerprint}`
      )
    )
    this.name = 'HostKeyMismatchError'
    this.hostKey = hostKey
    this.expectedFingerprint = expectedFingerprint
    this.actualFingerprint = actualFingerprint
  }
}

function computeHostKeyFingerprint(keyBuffer: Buffer): string {
  const hash = crypto.createHash('sha256').update(keyBuffer).digest('base64').replace(/=+$/, '')
  return `SHA256:${hash}`
}

export class KnownHostsStore {
  private readonly filePath: string

  constructor(filePath: string) {
    this.filePath = filePath
  }

  private read(): KnownHostsData {
    const parsed = readJsonFileSync<Partial<KnownHostsData>>(this.filePath)
    return { hosts: parsed?.hosts && typeof parsed.hosts === 'object' ? parsed.hosts : {} }
  }

  private write(data: KnownHostsData): void {
    writeJsonFileAtomicSync(this.filePath, data, { secure: true })
  }

  /**
   * TOFU (Trust On First Use) verification.
   * Returns { fingerprint, isNew } if accepted or first time.
   * Throws HostKeyMismatchError if host key changed and doesn't match trustHostFingerprint.
   */
  verifyOrRecord(
    host: string,
    port: number,
    keyBuffer: Buffer,
    trustHostFingerprint?: string
  ): { fingerprint: string; isNew: boolean } {
    const hostKey = `[${host}]:${port}`
    const actualFingerprint = computeHostKeyFingerprint(keyBuffer)
    const data = this.read()
    const existing = data.hosts[hostKey]
    const now = new Date().toISOString()

    if (!existing) {
      data.hosts[hostKey] = {
        fingerprint: actualFingerprint,
        firstSeenAt: now,
        updatedAt: now
      }
      this.write(data)
      return { fingerprint: actualFingerprint, isNew: true }
    }

    if (existing.fingerprint === actualFingerprint) {
      return { fingerprint: actualFingerprint, isNew: false }
    }

    if (trustHostFingerprint && trustHostFingerprint === actualFingerprint) {
      data.hosts[hostKey] = {
        fingerprint: actualFingerprint,
        firstSeenAt: existing.firstSeenAt,
        updatedAt: now
      }
      this.write(data)
      return { fingerprint: actualFingerprint, isNew: false }
    }

    throw new HostKeyMismatchError(hostKey, existing.fingerprint, actualFingerprint)
  }
}
