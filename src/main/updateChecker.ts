import { pickLocaleText } from '../shared/locale'
import type { AppUpdateState, UpdateCheckStatus } from '../shared/types'
import { readJsonFileSync, writeJsonFileAtomicSync } from './jsonStore'

export const DEFAULT_GITHUB_RELEASE_API_URL =
  'https://api.github.com/repos/reedzhen/view-log/releases/latest'
export const DEFAULT_GITHUB_RELEASE_PAGE_URL =
  'https://github.com/reedzhen/view-log/releases/latest'

const AUTO_CHECK_DELAY_MS = 5_000
const AUTO_CHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 5_000
const MAX_RELEASE_NOTES_CHARS = 600

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

interface GitHubReleasePayload {
  tag_name?: unknown
  html_url?: unknown
  body?: unknown
  published_at?: unknown
  draft?: unknown
  prerelease?: unknown
}

interface CachedReleaseInfo {
  version: string
  releaseUrl: string
  releaseNotes?: string
  publishedAt?: string
}

interface StoredUpdateConfig {
  version: 1
  autoCheck: boolean
  dismissedVersion?: string
  lastCheckedAt?: string
  cachedLatest?: CachedReleaseInfo
}

export interface UpdateCheckerOptions {
  filePath: string
  currentVersion: string
  apiUrl?: string
  fallbackReleasePageUrl?: string
  fetchImpl?: typeof fetch
  now?: () => number
  autoCheckDelayMs?: number
  cooldownMs?: number
  timeoutMs?: number
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseSemver(raw: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : []
  }
}

export function normalizeVersionTag(raw: string): string {
  return raw.trim().replace(/^v/i, '')
}

export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw)
  const b = parseSemver(bRaw)
  if (!a || !b) return 0
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1

  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1

  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i++) {
    const segA = a.prerelease[i]
    const segB = b.prerelease[i]
    if (segA === undefined) return -1
    if (segB === undefined) return 1
    if (segA === segB) continue
    const numA = /^\d+$/.test(segA) ? Number(segA) : null
    const numB = /^\d+$/.test(segB) ? Number(segB) : null
    if (numA !== null && numB !== null) return numA > numB ? 1 : -1
    if (numA !== null) return -1
    if (numB !== null) return 1
    return segA > segB ? 1 : -1
  }
  return 0
}

export function isNewerVersion(remote: string, current: string): boolean {
  if (!parseSemver(remote) || !parseSemver(current)) return false
  return compareSemver(remote, current) > 0
}

export function isTrustedReleaseUrl(rawUrl: string | undefined): rawUrl is string {
  if (!rawUrl) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:') return false
    const host = parsed.hostname.toLowerCase()
    return (
      host === 'github.com' ||
      host === 'objects.githubusercontent.com' ||
      host === 'release-assets.githubusercontent.com'
    )
  } catch {
    return false
  }
}

export function summarizeReleaseNotes(
  rawBody: unknown,
  maxChars = MAX_RELEASE_NOTES_CHARS
): string | undefined {
  if (typeof rawBody !== 'string') return undefined
  const normalized = rawBody
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!normalized) return undefined
  if (normalized.length <= maxChars) return normalized
  const slice = normalized.slice(0, maxChars)
  const lastBreak = slice.lastIndexOf('\n')
  const cut = lastBreak >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastBreak) : slice
  return `${cut.trimEnd()}\n...`
}

export class UpdateChecker {
  private readonly filePath: string
  private readonly currentVersion: string
  private readonly apiUrl: string
  private readonly fallbackReleasePageUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly autoCheckDelayMs: number
  private readonly cooldownMs: number
  private readonly timeoutMs: number

  private config: StoredUpdateConfig
  private status: UpdateCheckStatus = 'idle'
  private error?: string
  private inflight: Promise<AppUpdateState> | null = null
  private autoTimer: NodeJS.Timeout | null = null
  private readonly listeners = new Set<(state: AppUpdateState) => void>()

  constructor(options: UpdateCheckerOptions) {
    this.filePath = options.filePath
    this.currentVersion = normalizeVersionTag(options.currentVersion)
    this.apiUrl = options.apiUrl ?? DEFAULT_GITHUB_RELEASE_API_URL
    this.fallbackReleasePageUrl = options.fallbackReleasePageUrl ?? DEFAULT_GITHUB_RELEASE_PAGE_URL
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => Date.now())
    this.autoCheckDelayMs = options.autoCheckDelayMs ?? AUTO_CHECK_DELAY_MS
    this.cooldownMs = options.cooldownMs ?? AUTO_CHECK_COOLDOWN_MS
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS

    this.config = this.loadConfig()
    if (this.config.cachedLatest) {
      if (isNewerVersion(this.config.cachedLatest.version, this.currentVersion)) {
        this.status = 'available'
      } else {
        this.config.cachedLatest = undefined
        if (
          this.config.dismissedVersion &&
          !isNewerVersion(this.config.dismissedVersion, this.currentVersion)
        ) {
          this.config.dismissedVersion = undefined
        }
        this.persistConfig()
      }
    }
  }

  private loadConfig(): StoredUpdateConfig {
    const raw = readJsonFileSync<Partial<StoredUpdateConfig>>(this.filePath)
    const cached = raw?.cachedLatest
    const validCached =
      cached &&
      typeof cached.version === 'string' &&
      isTrustedReleaseUrl(cached.releaseUrl)
        ? {
            version: normalizeVersionTag(cached.version),
            releaseUrl: cached.releaseUrl,
            releaseNotes:
              typeof cached.releaseNotes === 'string' ? cached.releaseNotes : undefined,
            publishedAt: typeof cached.publishedAt === 'string' ? cached.publishedAt : undefined
          }
        : undefined
    return {
      version: 1,
      autoCheck: typeof raw?.autoCheck === 'boolean' ? raw.autoCheck : true,
      dismissedVersion:
        typeof raw?.dismissedVersion === 'string' && raw.dismissedVersion.trim()
          ? normalizeVersionTag(raw.dismissedVersion)
          : undefined,
      lastCheckedAt:
        typeof raw?.lastCheckedAt === 'string' && raw.lastCheckedAt.trim()
          ? raw.lastCheckedAt
          : undefined,
      cachedLatest: validCached
    }
  }

  private persistConfig(): void {
    try {
      writeJsonFileAtomicSync(this.filePath, this.config)
    } catch {
      // Never block app flow if update cache file is read-only
    }
  }

  private emit(): void {
    const snapshot = this.getState()
    for (const listener of this.listeners) {
      listener(snapshot)
    }
  }

  onStateChange(listener: (state: AppUpdateState) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getState(): AppUpdateState {
    const state: AppUpdateState = {
      currentVersion: this.currentVersion,
      autoCheck: this.config.autoCheck,
      status: this.status
    }
    const cached = this.config.cachedLatest
    if (cached) {
      state.latestVersion = cached.version
      state.releaseUrl = cached.releaseUrl
      if (cached.releaseNotes) state.releaseNotes = cached.releaseNotes
      if (cached.publishedAt) state.publishedAt = cached.publishedAt
    }
    if (this.config.dismissedVersion) state.dismissedVersion = this.config.dismissedVersion
    if (this.config.lastCheckedAt) state.lastCheckedAt = this.config.lastCheckedAt
    if (this.error) state.error = this.error
    return state
  }

  getDownloadTargetUrl(): string {
    const cached = this.config.cachedLatest
    if (cached && isTrustedReleaseUrl(cached.releaseUrl)) {
      return cached.releaseUrl
    }
    return this.fallbackReleasePageUrl
  }

  setAutoCheck(enabled: boolean): AppUpdateState {
    const next = Boolean(enabled)
    if (this.config.autoCheck !== next) {
      this.config.autoCheck = next
      if (!next && this.autoTimer) {
        clearTimeout(this.autoTimer)
        this.autoTimer = null
      }
      this.persistConfig()
      this.emit()
    }
    return this.getState()
  }

  dismissVersion(version?: string): AppUpdateState {
    const target = normalizeVersionTag(version ?? this.config.cachedLatest?.version ?? '')
    if (target) {
      this.config.dismissedVersion = target
      this.persistConfig()
      this.emit()
    }
    return this.getState()
  }

  scheduleAutoCheck(): void {
    if (!this.config.autoCheck || this.autoTimer) return
    this.autoTimer = setTimeout(() => {
      this.autoTimer = null
      void this.check({ manual: false })
    }, this.autoCheckDelayMs)
    this.autoTimer.unref?.()
  }

  dispose(): void {
    if (this.autoTimer) {
      clearTimeout(this.autoTimer)
      this.autoTimer = null
    }
    this.listeners.clear()
  }

  async check(options: { manual?: boolean } = {}): Promise<AppUpdateState> {
    const manual = Boolean(options.manual)
    if (!manual) {
      if (!this.config.autoCheck) return this.getState()
      if (this.config.lastCheckedAt) {
        const lastMs = Date.parse(this.config.lastCheckedAt)
        if (Number.isFinite(lastMs) && this.now() - lastMs < this.cooldownMs) {
          return this.getState()
        }
      }
    }

    if (this.inflight) return this.inflight

    const run = this.performCheck(manual).finally(() => {
      this.inflight = null
    })
    this.inflight = run
    return run
  }

  private async performCheck(manual: boolean): Promise<AppUpdateState> {
    const prevStatus = this.status
    if (manual) {
      this.status = 'checking'
      this.error = undefined
      this.emit()
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    timer.unref?.()

    try {
      const response = await this.fetchImpl(this.apiUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'User-Agent': `ViewLog/${this.currentVersion}`
        },
        signal: controller.signal
      })

      if (!response.ok) {
        if (response.status === 404) {
          this.config.cachedLatest = undefined
          this.config.lastCheckedAt = new Date(this.now()).toISOString()
          this.status = 'up-to-date'
          this.error = undefined
          this.persistConfig()
          this.emit()
          return this.getState()
        }
        throw new Error(`HTTP ${response.status}`)
      }

      const payload = (await response.json()) as GitHubReleasePayload
      const checkedAt = new Date(this.now()).toISOString()
      this.config.lastCheckedAt = checkedAt

      const tag = typeof payload.tag_name === 'string' ? normalizeVersionTag(payload.tag_name) : ''
      const isDraftOrPre = payload.draft === true || payload.prerelease === true

      if (!isDraftOrPre && tag && isNewerVersion(tag, this.currentVersion)) {
        const releaseUrl =
          typeof payload.html_url === 'string' && isTrustedReleaseUrl(payload.html_url)
            ? payload.html_url
            : this.fallbackReleasePageUrl
        const releaseNotes = summarizeReleaseNotes(payload.body)
        const publishedAt =
          typeof payload.published_at === 'string' && payload.published_at.trim()
            ? payload.published_at
            : undefined

        this.config.cachedLatest = {
          version: tag,
          releaseUrl,
          releaseNotes,
          publishedAt
        }
        if (
          this.config.dismissedVersion &&
          compareSemver(tag, this.config.dismissedVersion) > 0
        ) {
          this.config.dismissedVersion = undefined
        }
        this.status = 'available'
        this.error = undefined
      } else {
        this.config.cachedLatest = undefined
        this.status = 'up-to-date'
        this.error = undefined
      }

      this.persistConfig()
      this.emit()
      return this.getState()
    } catch (err) {
      if (!manual) {
        // Silent failure for background auto-check (offline / intranet / rate-limited)
        this.status = this.config.cachedLatest ? 'available' : prevStatus === 'checking' ? 'idle' : prevStatus
        return this.getState()
      }
      const isAbort = err instanceof Error && err.name === 'AbortError'
      this.status = 'error'
      this.error = isAbort
        ? pickLocaleText(
            '检查更新超时，请检查网络或稍后重试',
            'Update check timed out. Check your network and try again.'
          )
        : pickLocaleText(
            '暂时无法连接 GitHub Releases，请稍后重试',
            'Could not reach GitHub Releases. Please try again later.'
          )
      this.emit()
      return this.getState()
    } finally {
      clearTimeout(timer)
    }
  }
}
