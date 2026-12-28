import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { pickLocaleText } from '../shared/locale'
import type { AppUpdateState, UpdateCheckStatus, UpdateInstallMode } from '../shared/types'
import { readJsonFileSync, writeJsonFileAtomicSync } from './jsonStore'

export const DEFAULT_GITHUB_REPO_PATH = 'reedzhen/view-log'
export const DEFAULT_GITHUB_RELEASE_API_URL = `https://api.github.com/repos/${DEFAULT_GITHUB_REPO_PATH}/releases/latest`
export const DEFAULT_GITHUB_RELEASE_PAGE_URL = `https://github.com/${DEFAULT_GITHUB_REPO_PATH}/releases/latest`

const AUTO_CHECK_DELAY_MS = 5_000
const AUTO_CHECK_COOLDOWN_MS = 24 * 60 * 60 * 1000
const REQUEST_TIMEOUT_MS = 5_000
const DOWNLOAD_IDLE_TIMEOUT_MS = 30_000
const PROGRESS_EMIT_INTERVAL_MS = 150
const MAX_RELEASE_NOTES_CHARS = 600
const MAX_DOWNLOAD_REDIRECTS = 5
const MAX_INSTALLER_BYTES = 512 * 1024 * 1024

const SAFE_DMG_FILENAME_RE = /^[A-Za-z0-9._-]+\.dmg$/i
const SHA256_DIGEST_RE = /^sha256:([0-9a-f]{64})$/i

interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: string[]
}

interface GitHubReleaseAssetPayload {
  name?: unknown
  browser_download_url?: unknown
  size?: unknown
  digest?: unknown
}

interface GitHubReleasePayload {
  tag_name?: unknown
  html_url?: unknown
  body?: unknown
  published_at?: unknown
  draft?: unknown
  prerelease?: unknown
  assets?: unknown
}

export interface InstallerAssetInfo {
  name: string
  url: string
  sha256: string
  size?: number
}

interface CachedReleaseInfo {
  version: string
  releaseUrl: string
  releaseNotes?: string
  hasAutoMetadata?: boolean
  installerAsset?: InstallerAssetInfo
}

interface StoredUpdateConfig {
  version: 1
  autoCheck: boolean
  dismissedVersion?: string
  lastCheckedAt?: string
  cachedLatest?: CachedReleaseInfo
}

export interface AutoUpdaterProgress {
  percent: number
  transferred: number
  total: number
}

export interface AutoUpdaterDriver {
  download(options: { onProgress: (info: AutoUpdaterProgress) => void }): {
    promise: Promise<void>
    cancel: () => void
  }
  quitAndInstall(): void
}

export interface UpdateCheckerOptions {
  filePath: string
  currentVersion: string
  platform?: NodeJS.Platform
  arch?: string
  isPackaged?: boolean
  env?: NodeJS.ProcessEnv
  apiUrl?: string
  fallbackReleasePageUrl?: string
  fetchImpl?: typeof fetch
  now?: () => number
  autoCheckDelayMs?: number
  cooldownMs?: number
  timeoutMs?: number
  openInstallerPath?: (filePath: string) => Promise<string>
  autoUpdaterDriver?: AutoUpdaterDriver
  onErrorLog?: (detail: string) => void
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

export function isTrustedRepoDownloadUrl(rawUrl: string | undefined): rawUrl is string {
  if (!rawUrl) return false
  try {
    const parsed = new URL(rawUrl)
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') {
      return false
    }
    const prefix = `/${DEFAULT_GITHUB_REPO_PATH.toLowerCase()}/releases/download/`
    return parsed.pathname.toLowerCase().startsWith(prefix)
  } catch {
    return false
  }
}

const REPO_RELEASE_REDIRECT_RE = new RegExp(
  `^/${DEFAULT_GITHUB_REPO_PATH}/releases(?:/tag/([^/]+))?$`,
  'i'
)

export type ParsedReleaseRedirect =
  | { kind: 'tag'; version: string; releaseUrl: string }
  | { kind: 'no-release' }
  | null

export function parseReleaseTagFromRedirectUrl(
  location: string,
  baseUrl = DEFAULT_GITHUB_RELEASE_PAGE_URL
): ParsedReleaseRedirect {
  if (!location.trim()) return null
  try {
    const target = new URL(location, baseUrl)
    if (target.protocol !== 'https:' || target.hostname.toLowerCase() !== 'github.com') {
      return null
    }
    const targetPath = target.pathname.replace(/\/+$/, '')
    const match = REPO_RELEASE_REDIRECT_RE.exec(targetPath)
    if (!match) return null
    if (!match[1]) return { kind: 'no-release' }

    const version = normalizeVersionTag(decodeURIComponent(match[1]))
    if (!parseSemver(version)) return null
    return { kind: 'tag', version, releaseUrl: `${target.origin}${targetPath}` }
  } catch {
    return null
  }
}

function isAbortError(err: unknown): boolean {
  return err != null && typeof err === 'object' && (err as { name?: unknown }).name === 'AbortError'
}

export function parseSha256Digest(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const match = SHA256_DIGEST_RE.exec(raw.trim())
  return match ? match[1].toLowerCase() : undefined
}

function validateInstallerAsset(raw: {
  name?: unknown
  url?: unknown
  sha256?: unknown
  size?: unknown
}): InstallerAssetInfo | undefined {
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!name || path.basename(name) !== name || !SAFE_DMG_FILENAME_RE.test(name)) return undefined
  const url = typeof raw.url === 'string' ? raw.url.trim() : ''
  if (!isTrustedRepoDownloadUrl(url)) return undefined
  const sha256 =
    typeof raw.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(raw.sha256)
      ? raw.sha256.toLowerCase()
      : undefined
  if (!sha256) return undefined
  const size =
    typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size > 0
      ? raw.size
      : undefined
  return { name, url, sha256, size }
}

export function resolveBaseInstallMode(opts: {
  platform: NodeJS.Platform
  isPackaged: boolean
  env?: NodeJS.ProcessEnv
}): UpdateInstallMode {
  const env = opts.env ?? {}
  if (opts.platform === 'darwin') {
    return 'installer'
  }
  if (!opts.isPackaged) {
    return 'manual'
  }
  if (opts.platform === 'win32') {
    if (env['PORTABLE_EXECUTABLE_DIR']?.trim() || env['PORTABLE_EXECUTABLE_FILE']?.trim()) {
      return 'manual'
    }
    return 'auto'
  }
  if (opts.platform === 'linux') {
    return env['APPIMAGE']?.trim() ? 'auto' : 'manual'
  }
  return 'manual'
}

export function selectMacInstallerAsset(
  assets: unknown,
  arch: string
): InstallerAssetInfo | undefined {
  if (!Array.isArray(assets)) return undefined
  const candidates: InstallerAssetInfo[] = []
  for (const item of assets) {
    const raw = item as GitHubReleaseAssetPayload
    const valid = validateInstallerAsset({
      name: raw?.name,
      url: raw?.browser_download_url,
      sha256: parseSha256Digest(raw?.digest),
      size: raw?.size
    })
    if (valid) candidates.push(valid)
  }
  const archSuffix = `-mac-${arch.toLowerCase()}.dmg`
  return (
    candidates.find((c) => c.name.toLowerCase().endsWith(archSuffix)) ??
    candidates.find((c) => c.name.toLowerCase().endsWith('-mac-universal.dmg'))
  )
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

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

class DownloadCancelledError extends Error {
  constructor() {
    super('Update download cancelled')
    this.name = 'DownloadCancelledError'
  }
}

function createElectronAutoUpdaterDriver(
  platform: NodeJS.Platform,
  onErrorLog?: (detail: string) => void
): AutoUpdaterDriver {
  let cachedModule: typeof import('electron-updater') | null = null

  const loadUpdater = async (): Promise<typeof import('electron-updater')> => {
    if (!cachedModule) {
      cachedModule = await import('electron-updater')
      const { autoUpdater } = cachedModule
      autoUpdater.autoDownload = false
      autoUpdater.autoInstallOnAppQuit = false
      autoUpdater.disableWebInstaller = true
      if (platform === 'win32') {
        autoUpdater.disableDifferentialDownload = true
      }
      autoUpdater.logger = {
        info() {},
        warn() {},
        error(message?: unknown) {
          onErrorLog?.(String(message ?? ''))
        }
      }
      autoUpdater.on('error', (err) => {
        onErrorLog?.(err instanceof Error ? err.stack || err.message : String(err))
      })
    }
    return cachedModule
  }

  return {
    download({ onProgress }) {
      let cancelled = false
      let activeToken: { cancel: () => void; cancelled: boolean } | null = null

      const promise = (async () => {
        const { autoUpdater, CancellationToken } = await loadUpdater()
        if (cancelled) throw new DownloadCancelledError()

        const checkResult = await autoUpdater.checkForUpdates()
        if (cancelled) throw new DownloadCancelledError()
        if (!checkResult?.isUpdateAvailable) {
          throw new Error('No auto-update package available')
        }

        const token = new CancellationToken()
        activeToken = token
        if (cancelled) {
          token.cancel()
          throw new DownloadCancelledError()
        }

        const handleProgress = (info: { percent: number; transferred: number; total: number }): void => {
          onProgress({
            percent: info.percent,
            transferred: info.transferred,
            total: info.total
          })
        }

        autoUpdater.on('download-progress', handleProgress)
        try {
          await autoUpdater.downloadUpdate(token)
        } catch (err) {
          if (cancelled || token.cancelled) {
            throw new DownloadCancelledError()
          }
          throw err
        } finally {
          autoUpdater.off('download-progress', handleProgress)
        }
      })()

      return {
        promise,
        cancel: () => {
          cancelled = true
          activeToken?.cancel()
        }
      }
    },
    quitAndInstall() {
      cachedModule?.autoUpdater.quitAndInstall(false, true)
    }
  }
}

export class UpdateChecker {
  private readonly filePath: string
  private readonly currentVersion: string
  private readonly platform: NodeJS.Platform
  private readonly arch: string
  private readonly baseInstallMode: UpdateInstallMode
  private readonly downloadsDir: string
  private readonly apiUrl: string
  private readonly fallbackReleasePageUrl: string
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly autoCheckDelayMs: number
  private readonly cooldownMs: number
  private readonly timeoutMs: number
  private readonly openInstallerPath?: (filePath: string) => Promise<string>
  private readonly autoUpdaterDriver: AutoUpdaterDriver
  private readonly onErrorLog?: (detail: string) => void

  private config: StoredUpdateConfig
  private status: UpdateCheckStatus = 'idle'
  private error?: string
  private downloadProgress?: number
  private downloadedBytes?: number
  private totalBytes?: number
  private downloadedVersion?: string
  private downloadedInstallerPath?: string
  private installingUpdate = false
  private inflight: Promise<AppUpdateState> | null = null
  private downloadInflight: Promise<AppUpdateState> | null = null
  private cancelActiveDownload: (() => void) | null = null
  private downloadSeq = 0
  private lastProgressEmitMs = 0
  private autoTimer: NodeJS.Timeout | null = null
  private readonly listeners = new Set<(state: AppUpdateState) => void>()

  constructor(options: UpdateCheckerOptions) {
    this.filePath = options.filePath
    this.currentVersion = normalizeVersionTag(options.currentVersion)
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.baseInstallMode = resolveBaseInstallMode({
      platform: this.platform,
      isPackaged: Boolean(options.isPackaged),
      env: options.env ?? process.env
    })
    this.downloadsDir = path.join(path.dirname(this.filePath), 'updates')
    this.apiUrl = options.apiUrl ?? DEFAULT_GITHUB_RELEASE_API_URL
    this.fallbackReleasePageUrl = options.fallbackReleasePageUrl ?? DEFAULT_GITHUB_RELEASE_PAGE_URL
    this.fetchImpl = options.fetchImpl ?? fetch
    this.now = options.now ?? (() => Date.now())
    this.autoCheckDelayMs = options.autoCheckDelayMs ?? AUTO_CHECK_DELAY_MS
    this.cooldownMs = options.cooldownMs ?? AUTO_CHECK_COOLDOWN_MS
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
    this.openInstallerPath = options.openInstallerPath
    this.onErrorLog = options.onErrorLog
    this.autoUpdaterDriver =
      options.autoUpdaterDriver ?? createElectronAutoUpdaterDriver(this.platform, options.onErrorLog)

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
        this.cleanupStaleDownloads()
        this.persistConfig()
      }
    }
  }

  private loadConfig(): StoredUpdateConfig {
    const raw = readJsonFileSync<Partial<StoredUpdateConfig>>(this.filePath)
    const cached = raw?.cachedLatest
    let validCached: CachedReleaseInfo | undefined
    if (cached && typeof cached.version === 'string' && isTrustedReleaseUrl(cached.releaseUrl)) {
      validCached = {
        version: normalizeVersionTag(cached.version),
        releaseUrl: cached.releaseUrl,
        releaseNotes: typeof cached.releaseNotes === 'string' ? cached.releaseNotes : undefined,
        hasAutoMetadata: typeof cached.hasAutoMetadata === 'boolean' ? cached.hasAutoMetadata : undefined,
        installerAsset: cached.installerAsset ? validateInstallerAsset(cached.installerAsset) : undefined
      }
    }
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

  private resolveEffectiveInstallMode(): UpdateInstallMode {
    const cached = this.config.cachedLatest
    if (!cached) return this.baseInstallMode
    if (this.baseInstallMode === 'auto') {
      return cached.hasAutoMetadata ? 'auto' : 'manual'
    }
    if (this.baseInstallMode === 'installer') {
      return cached.installerAsset ? 'installer' : 'manual'
    }
    return 'manual'
  }

  private clearDownloadProgress(): void {
    this.downloadProgress = undefined
    this.downloadedBytes = undefined
    this.totalBytes = undefined
    this.lastProgressEmitMs = 0
  }

  private clearDownloadedArtifacts(): void {
    this.downloadedVersion = undefined
    this.downloadedInstallerPath = undefined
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

  isInstallingUpdate(): boolean {
    return this.installingUpdate
  }

  getState(): AppUpdateState {
    const state: AppUpdateState = {
      currentVersion: this.currentVersion,
      autoCheck: this.config.autoCheck,
      installMode: this.resolveEffectiveInstallMode(),
      status: this.status
    }
    const cached = this.config.cachedLatest
    if (cached) {
      state.latestVersion = cached.version
      if (cached.releaseNotes) state.releaseNotes = cached.releaseNotes
    }
    if (this.config.dismissedVersion) state.dismissedVersion = this.config.dismissedVersion
    if (this.status === 'downloading') {
      if (typeof this.downloadProgress === 'number') state.downloadProgress = this.downloadProgress
      if (typeof this.downloadedBytes === 'number') state.downloadedBytes = this.downloadedBytes
      if (typeof this.totalBytes === 'number') state.totalBytes = this.totalBytes
    }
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
    if (!this.installingUpdate && this.cancelActiveDownload) {
      this.downloadSeq++
      const cancel = this.cancelActiveDownload
      this.cancelActiveDownload = null
      cancel()
    }
    this.listeners.clear()
  }

  async check(options: { manual?: boolean } = {}): Promise<AppUpdateState> {
    if (this.status === 'downloading') {
      return this.getState()
    }

    const manual = Boolean(options.manual)
    if (!manual) {
      if (!this.config.autoCheck) return this.getState()
      const needsLegacyCacheRefresh =
        this.baseInstallMode !== 'manual' &&
        Boolean(this.config.cachedLatest) &&
        typeof this.config.cachedLatest?.hasAutoMetadata !== 'boolean'
      if (!needsLegacyCacheRefresh && this.config.lastCheckedAt) {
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

  private async withRequestTimeout<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    timer.unref?.()
    try {
      return await run(controller.signal)
    } finally {
      clearTimeout(timer)
    }
  }

  private async fetchFallbackRelease(): Promise<CachedReleaseInfo | null> {
    const response = await this.withRequestTimeout((signal) =>
      this.fetchImpl(this.fallbackReleasePageUrl, {
        method: 'GET',
        headers: { 'User-Agent': `ViewLog/${this.currentVersion}` },
        redirect: 'manual',
        signal
      })
    )
    void response.body?.cancel().catch(() => {})

    if (response.status === 404) return null
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      const parsed = location
        ? parseReleaseTagFromRedirectUrl(location, this.fallbackReleasePageUrl)
        : null
      if (!parsed) throw new Error(`Fallback redirect rejected (HTTP ${response.status})`)
      if (parsed.kind === 'no-release' || !isNewerVersion(parsed.version, this.currentVersion)) {
        return null
      }
      const sameCached =
        this.config.cachedLatest?.version === parsed.version ? this.config.cachedLatest : undefined
      return {
        version: parsed.version,
        releaseUrl: parsed.releaseUrl,
        releaseNotes: sameCached?.releaseNotes,
        hasAutoMetadata: Boolean(sameCached?.hasAutoMetadata),
        installerAsset:
          this.baseInstallMode === 'installer' ? sameCached?.installerAsset : undefined
      }
    }
    throw new Error(`Fallback HTTP ${response.status}`)
  }

  private applyCheckResult(
    prevStatus: UpdateCheckStatus,
    resolved: CachedReleaseInfo | null
  ): AppUpdateState {
    if (this.status === 'downloading' || this.downloadInflight) {
      return this.getState()
    }
    this.config.lastCheckedAt = new Date(this.now()).toISOString()
    if (resolved && isNewerVersion(resolved.version, this.currentVersion)) {
      this.config.cachedLatest = resolved
      if (
        this.config.dismissedVersion &&
        compareSemver(resolved.version, this.config.dismissedVersion) > 0
      ) {
        this.config.dismissedVersion = undefined
      }
      const wasDownloaded = prevStatus === 'downloaded' || this.status === 'downloaded'
      if (
        this.downloadedVersion === resolved.version &&
        wasDownloaded &&
        this.resolveEffectiveInstallMode() !== 'manual'
      ) {
        this.status = 'downloaded'
      } else {
        this.clearDownloadedArtifacts()
        this.status = 'available'
      }
    } else {
      this.config.cachedLatest = undefined
      this.clearDownloadedArtifacts()
      this.status = 'up-to-date'
    }
    this.error = undefined
    this.persistConfig()
    this.emit()
    return this.getState()
  }

  private async performCheck(manual: boolean): Promise<AppUpdateState> {
    const prevStatus = this.status
    if (manual) {
      this.status = 'checking'
      this.error = undefined
      this.emit()
    }

    let fallbackPrimaryDetail: string | null = null
    let isExplicitRateLimit = false

    try {
      const primary = await this.withRequestTimeout(async (signal) => {
        const response = await this.fetchImpl(this.apiUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/vnd.github+json',
            'User-Agent': `ViewLog/${this.currentVersion}`
          },
          signal
        })

        if (response.status === 404) {
          void response.body?.cancel().catch(() => {})
          return { kind: 'no-release' as const }
        }
        if (response.status === 403 || response.status === 429) {
          const remaining = response.headers.get('x-ratelimit-remaining')
          isExplicitRateLimit =
            response.status === 429 || remaining === '0' || response.headers.has('retry-after')
          fallbackPrimaryDetail =
            remaining !== null
              ? `api HTTP ${response.status} (ratelimit-remaining=${remaining})`
              : `api HTTP ${response.status}`
          void response.body?.cancel().catch(() => {})
          return { kind: 'fallback' as const }
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {})
          throw new Error(`HTTP ${response.status}`)
        }
        return { kind: 'ok' as const, payload: (await response.json()) as GitHubReleasePayload }
      })

      if (primary.kind === 'no-release') return this.applyCheckResult(prevStatus, null)
      if (primary.kind === 'fallback') {
        return this.applyCheckResult(prevStatus, await this.fetchFallbackRelease())
      }

      const { payload } = primary
      const tag = typeof payload.tag_name === 'string' ? normalizeVersionTag(payload.tag_name) : ''
      const isDraftOrPre = payload.draft === true || payload.prerelease === true
      if (isDraftOrPre || !tag || !isNewerVersion(tag, this.currentVersion)) {
        return this.applyCheckResult(prevStatus, null)
      }

      const releaseUrl =
        typeof payload.html_url === 'string' && isTrustedReleaseUrl(payload.html_url)
          ? payload.html_url
          : this.fallbackReleasePageUrl
      const expectedMeta =
        this.platform === 'win32'
          ? 'latest.yml'
          : this.platform === 'linux'
            ? this.arch === 'arm64'
              ? 'latest-linux-arm64.yml'
              : 'latest-linux.yml'
            : null
      const hasAutoMetadata =
        expectedMeta !== null &&
        Array.isArray(payload.assets) &&
        payload.assets.some((item) => (item as GitHubReleaseAssetPayload)?.name === expectedMeta)

      return this.applyCheckResult(prevStatus, {
        version: tag,
        releaseUrl,
        releaseNotes: summarizeReleaseNotes(payload.body),
        hasAutoMetadata,
        installerAsset:
          this.baseInstallMode === 'installer'
            ? selectMacInstallerAsset(payload.assets, this.arch)
            : undefined
      })
    } catch (err) {
      if (this.status === 'downloading' || this.downloadInflight) {
        return this.getState()
      }
      if (!manual) {
        // Silent failure for background auto-check (offline / intranet / rate-limited)
        this.status = this.config.cachedLatest
          ? prevStatus === 'downloaded' || this.status === 'downloaded'
            ? 'downloaded'
            : 'available'
          : prevStatus === 'checking'
            ? 'idle'
            : prevStatus
        return this.getState()
      }

      const reason = err instanceof Error ? err.message : String(err)
      this.onErrorLog?.(
        fallbackPrimaryDetail
          ? `check-update failed: ${fallbackPrimaryDetail}; ${reason}`
          : `check-update failed: ${reason}`
      )

      this.status = 'error'
      this.error = isAbortError(err)
        ? pickLocaleText(
            '检查更新超时，请检查网络或稍后重试',
            'Update check timed out. Check your network and try again.'
          )
        : isExplicitRateLimit
          ? pickLocaleText(
              'GitHub API 请求频率受限，请稍后重试或前往官网查看',
              'GitHub API rate limit reached. Please try again later or check the release page.'
            )
          : pickLocaleText(
              '暂时无法连接 GitHub Releases，请稍后重试',
              'Could not reach GitHub Releases. Please try again later.'
            )
      this.emit()
      return this.getState()
    }
  }

  async downloadUpdate(): Promise<AppUpdateState> {
    if (this.downloadInflight) return this.downloadInflight
    const cached = this.config.cachedLatest
    const mode = this.resolveEffectiveInstallMode()
    if (!cached || mode === 'manual') {
      return this.getState()
    }
    if (this.status === 'downloaded' && this.downloadedVersion === cached.version) {
      return this.getState()
    }

    const seq = ++this.downloadSeq
    this.status = 'downloading'
    this.error = undefined
    this.downloadProgress = 0
    this.downloadedBytes = 0
    this.totalBytes = mode === 'installer' ? cached.installerAsset?.size : undefined
    this.lastProgressEmitMs = 0
    this.emit()

    const run = (
      mode === 'auto'
        ? this.runAutoUpdaterDownload(seq, cached.version)
        : this.runInstallerDownload(seq, cached.version, cached.installerAsset!)
    ).finally(() => {
      if (this.downloadSeq === seq) {
        this.downloadInflight = null
        this.cancelActiveDownload = null
      }
    })
    this.downloadInflight = run
    return run
  }

  cancelDownload(): AppUpdateState {
    if (this.status !== 'downloading') {
      return this.getState()
    }
    this.downloadSeq++
    const cancel = this.cancelActiveDownload
    this.cancelActiveDownload = null
    this.downloadInflight = null
    this.clearDownloadProgress()
    this.error = undefined
    this.status = this.config.cachedLatest ? 'available' : 'idle'
    cancel?.()
    this.emit()
    return this.getState()
  }

  async installUpdate(): Promise<{ ok: boolean }> {
    if (this.status !== 'downloaded') {
      return { ok: false }
    }
    const mode = this.resolveEffectiveInstallMode()
    if (mode === 'auto') {
      this.installingUpdate = true
      this.autoUpdaterDriver.quitAndInstall()
      return { ok: true }
    }
    if (mode === 'installer') {
      const targetPath = this.downloadedInstallerPath
      if (!targetPath || !fs.existsSync(targetPath)) {
        this.clearDownloadedArtifacts()
        this.status = this.config.cachedLatest ? 'available' : 'idle'
        this.emit()
        throw new Error(
          pickLocaleText(
            '已下载的安装包不存在，请重新下载',
            'Downloaded installer was removed. Please download it again.'
          )
        )
      }
      await this.openLocalInstaller(targetPath)
      return { ok: true }
    }
    return { ok: false }
  }

  private reportProgress(seq: number, percent: number, transferred: number, total?: number): void {
    if (this.downloadSeq !== seq || this.status !== 'downloading') return
    const clamped = Math.max(0, Math.min(100, Math.round(percent)))
    const nowMs = this.now()
    const changedPercent = clamped !== this.downloadProgress
    if (!changedPercent && nowMs - this.lastProgressEmitMs < PROGRESS_EMIT_INTERVAL_MS) {
      return
    }
    this.downloadProgress = clamped
    this.downloadedBytes = transferred
    if (typeof total === 'number' && total > 0) {
      this.totalBytes = total
    }
    this.lastProgressEmitMs = nowMs
    this.emit()
  }

  private async runAutoUpdaterDownload(seq: number, version: string): Promise<AppUpdateState> {
    const { promise, cancel } = this.autoUpdaterDriver.download({
      onProgress: (info) => {
        this.reportProgress(seq, info.percent, info.transferred, info.total)
      }
    })
    this.cancelActiveDownload = cancel

    try {
      await promise
      if (this.downloadSeq !== seq) return this.getState()
      this.clearDownloadProgress()
      this.downloadedVersion = version
      this.status = 'downloaded'
      this.error = undefined
      this.emit()
      return this.getState()
    } catch (err) {
      if (this.downloadSeq !== seq || err instanceof DownloadCancelledError) {
        return this.getState()
      }
      this.onErrorLog?.(err instanceof Error ? err.message : String(err))
      this.clearDownloadProgress()
      this.status = 'error'
      this.error = pickLocaleText(
        '下载更新失败，请重试或前往 GitHub 手动下载',
        'Failed to download update. Retry or download manually from GitHub.'
      )
      this.emit()
      return this.getState()
    }
  }

  private async fetchTrustedDownloadStream(
    initialUrl: string,
    signal: AbortSignal
  ): Promise<Response> {
    let currentUrl = initialUrl
    for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop++) {
      if (hop === 0) {
        if (!isTrustedRepoDownloadUrl(currentUrl)) {
          throw new Error('Untrusted release download URL')
        }
      } else if (!isTrustedReleaseUrl(currentUrl)) {
        throw new Error('Untrusted redirect URL')
      }

      const response = await this.fetchImpl(currentUrl, {
        method: 'GET',
        headers: {
          'User-Agent': `ViewLog/${this.currentVersion}`
        },
        redirect: 'manual',
        signal
      })

      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {})
        const location = response.headers.get('location')
        if (!location) {
          throw new Error(`HTTP ${response.status}`)
        }
        currentUrl = new URL(location, currentUrl).toString()
        continue
      }

      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => {})
        throw new Error(`HTTP ${response.status}`)
      }
      return response
    }
    throw new Error('Too many redirects')
  }

  private cleanupStaleDownloads(keepFileName?: string): void {
    try {
      if (!fs.existsSync(this.downloadsDir)) return
      for (const entry of fs.readdirSync(this.downloadsDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue
        if (keepFileName && entry.name === keepFileName) continue
        if (/\.dmg(?:\.\d+)?\.part$|\.dmg$/i.test(entry.name)) {
          fs.rmSync(path.join(this.downloadsDir, entry.name), { force: true })
        }
      }
    } catch {
      // best-effort cleanup
    }
  }

  private async openLocalInstaller(filePath: string): Promise<void> {
    if (!this.openInstallerPath) return
    const openError = await this.openInstallerPath(filePath)
    if (openError) {
      throw new Error(
        pickLocaleText(
          `无法自动打开安装包：${openError}`,
          `Could not open installer: ${openError}`
        )
      )
    }
  }

  private async finishInstallerDownload(
    version: string,
    finalPath: string
  ): Promise<AppUpdateState> {
    this.clearDownloadProgress()
    this.downloadedVersion = version
    this.downloadedInstallerPath = finalPath
    this.status = 'downloaded'
    this.error = undefined
    this.emit()

    try {
      await this.openLocalInstaller(finalPath)
    } catch (openErr) {
      this.error = openErr instanceof Error ? openErr.message : String(openErr)
      this.emit()
    }
    return this.getState()
  }

  private async runInstallerDownload(
    seq: number,
    version: string,
    asset: InstallerAssetInfo
  ): Promise<AppUpdateState> {
    const controller = new AbortController()
    let idleTimedOut = false
    let idleTimer: NodeJS.Timeout | null = null
    const resetIdleTimer = (): void => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        idleTimedOut = true
        controller.abort()
      }, DOWNLOAD_IDLE_TIMEOUT_MS)
      idleTimer.unref?.()
    }

    this.cancelActiveDownload = () => controller.abort()

    const finalPath = path.join(this.downloadsDir, asset.name)
    const partPath = `${finalPath}.${seq}.part`

    try {
      fs.mkdirSync(this.downloadsDir, { recursive: true })
      // Reuse already-downloaded DMG if SHA256 matches
      if (fs.existsSync(finalPath)) {
        const existingHash = await computeFileSha256(finalPath)
        if (this.downloadSeq !== seq) return this.getState()
        if (existingHash === asset.sha256) {
          return this.finishInstallerDownload(version, finalPath)
        }
        fs.rmSync(finalPath, { force: true })
      }

      resetIdleTimer()
      const response = await this.fetchTrustedDownloadStream(asset.url, controller.signal)
      const headerLen = Number(response.headers.get('content-length') ?? 0)
      const expectedTotal =
        Number.isFinite(headerLen) && headerLen > 0 ? headerLen : asset.size
      if (expectedTotal && expectedTotal > MAX_INSTALLER_BYTES) {
        void response.body?.cancel().catch(() => {})
        throw new Error('Installer exceeds maximum allowed size')
      }

      const hash = crypto.createHash('sha256')
      const out = fs.createWriteStream(partPath)
      let writeError: Error | null = null
      let rejectPendingWrite: ((err: Error) => void) | null = null
      const onOutError = (err: Error): void => {
        writeError = err
        const rejectPending = rejectPendingWrite
        rejectPendingWrite = null
        rejectPending?.(err)
      }
      out.on('error', onOutError)
      const reader = response.body!.getReader()
      let downloaded = 0

      try {
        while (true) {
          if (writeError) throw writeError
          const { done, value } = await reader.read()
          if (done) break
          resetIdleTimer()
          if (!value || value.byteLength === 0) continue

          downloaded += value.byteLength
          if (downloaded > MAX_INSTALLER_BYTES) {
            throw new Error('Installer exceeds maximum allowed size')
          }

          hash.update(value)
          if (writeError) throw writeError
          if (!out.write(value)) {
            await new Promise<void>((resolve, reject) => {
              if (writeError) {
                reject(writeError)
                return
              }
              const onDrain = (): void => {
                rejectPendingWrite = null
                resolve()
              }
              rejectPendingWrite = (err: Error): void => {
                out.off('drain', onDrain)
                reject(err)
              }
              out.once('drain', onDrain)
            })
          }

          const percent = expectedTotal ? (downloaded / expectedTotal) * 100 : 0
          this.reportProgress(seq, percent, downloaded, expectedTotal)
        }

        await new Promise<void>((resolve, reject) => {
          if (writeError) {
            reject(writeError)
            return
          }
          const onClose = (): void => {
            rejectPendingWrite = null
            resolve()
          }
          rejectPendingWrite = (err: Error): void => {
            out.off('close', onClose)
            reject(err)
          }
          out.once('close', onClose)
          out.end()
        })
      } catch (streamErr) {
        rejectPendingWrite = null
        out.destroy()
        try {
          await reader.cancel()
        } catch {
          // ignore
        }
        throw streamErr
      } finally {
        out.off('error', onOutError)
      }

      if (this.downloadSeq !== seq) {
        fs.rmSync(partPath, { force: true })
        return this.getState()
      }

      const actualSha256 = hash.digest('hex').toLowerCase()
      if (actualSha256 !== asset.sha256) {
        fs.rmSync(partPath, { force: true })
        this.clearDownloadProgress()
        this.status = 'error'
        this.error = pickLocaleText(
          '安装包 SHA256 校验失败，已删除损坏文件，请重试或前往 GitHub 下载',
          'Installer SHA256 verification failed. Retry or download manually from GitHub.'
        )
        this.emit()
        return this.getState()
      }

      fs.rmSync(finalPath, { force: true })
      fs.renameSync(partPath, finalPath)
      this.cleanupStaleDownloads(asset.name)

      return this.finishInstallerDownload(version, finalPath)
    } catch (err) {
      fs.rmSync(partPath, { force: true })
      if (this.downloadSeq !== seq) {
        return this.getState()
      }
      this.clearDownloadProgress()
      this.status = 'error'
      this.error = idleTimedOut
        ? pickLocaleText(
            '下载安装包超时，请检查网络后重试',
            'Installer download timed out. Check your network and try again.'
          )
        : pickLocaleText(
            '下载安装包失败，请重试或前往 GitHub 手动下载',
            'Failed to download installer. Retry or download manually from GitHub.'
          )
      this.emit()
      return this.getState()
    } finally {
      if (idleTimer) clearTimeout(idleTimer)
    }
  }
}
