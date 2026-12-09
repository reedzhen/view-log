import crypto from 'crypto'
import path from 'path'
import { pickLocaleText } from '../shared/locale'
import {
  DEFAULT_IDLE_POLICY,
  normalizeIdlePolicy,
  normalizeLogDirsInput,
  type AnalyzeFileRequest,
  type ChunkRequest,
  type ChunkResponse,
  type ConnectInput,
  type ConnectionStatus,
  type ContextRequest,
  type ContextResponse,
  type DateGroup,
  type FileIssueReport,
  type GlobalSearchProgress,
  type GlobalSearchRequest,
  type GlobalSearchResponse,
  type IdleDisconnectPolicy,
  type SearchRequest,
  type SearchResponse,
  type TailEvent,
  type TailStartRequest,
  type TestConnectionResult,
  type TimeJumpRequest,
  type TimeJumpResponse,
  type TraceSearchRequest,
  type TraceSearchResponse
} from '../shared/types'
import { LocalLogSource } from './logsource/localSource'
import type { LogSource, TailHandle } from './logsource/shared'
import { SSHLogSource } from './logsource/sshSource'
import type { ProfileStore } from './profileStore'
import { HostKeyMismatchError, KnownHostsStore } from './ssh/knownHosts'
import { buildMountedRoots } from './ssh/shell'
import {
  RemoteExecCancelledError,
  SSHConnection,
  type SSHJumpHostOptions
} from './ssh/sshManager'

// Global search reuses the last file list for up to a minute before listing again
const FILE_LIST_REUSE_MS = 60_000

export interface SessionManagerOptions {
  /** Milliseconds per policy minute; defaults to 60_000 (overridable in tests). */
  idleUnitMs?: number
}

export class SessionManager {
  private source: LogSource | null = null
  private status: ConnectionStatus = { connected: false }
  private activeTail: {
    tailId: string
    file: string
    handle: TailHandle
    emit: (event: TailEvent) => void
  } | null = null
  private readonly knownHosts: KnownHostsStore
  private readonly profiles: ProfileStore
  private readonly idleUnitMs: number
  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>()
  private idlePolicy: IdleDisconnectPolicy = { ...DEFAULT_IDLE_POLICY }
  private idleTimer: NodeJS.Timeout | null = null
  private connectSeq = 0
  private tailStartSeq = 0
  private activeGlobalSearch: { superseded: boolean; userCancelled: boolean } | null = null
  private reconnectingPromise: Promise<ConnectionStatus> | null = null
  private fileListCache: { groups: DateGroup[]; at: number; prefetched: boolean } | null = null

  constructor(
    knownHosts: KnownHostsStore,
    profiles: ProfileStore,
    options?: SessionManagerOptions
  ) {
    this.knownHosts = knownHosts
    this.profiles = profiles
    this.idleUnitMs = options?.idleUnitMs ?? 60_000
  }

  onStatusChange(listener: (status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  private emitStatusChange(): void {
    const snapshot = this.getStatus()
    for (const listener of this.statusListeners) {
      try {
        listener(snapshot)
      } catch {
        // ignore listener errors
      }
    }
  }

  setIdlePolicy(next: Partial<IdleDisconnectPolicy>): IdleDisconnectPolicy {
    this.idlePolicy = normalizeIdlePolicy(next, this.idlePolicy)
    this.scheduleIdleTimer()
    return { ...this.idlePolicy }
  }

  touchActivity(): void {
    if (!this.status.connected || this.status.idleDisconnected || this.status.mode !== 'ssh') {
      return
    }
    this.scheduleIdleTimer()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer()
    if (
      !this.status.connected ||
      this.status.idleDisconnected ||
      this.status.mode !== 'ssh' ||
      this.idlePolicy.timeoutMinutes <= 0
    ) {
      return
    }
    if (this.activeTail && !this.idlePolicy.disconnectDuringTail) {
      return
    }
    const delayMs = this.idlePolicy.timeoutMinutes * this.idleUnitMs
    const timer = setTimeout(() => {
      this.idleTimer = null
      this.triggerIdleDisconnect()
    }, delayMs)
    timer.unref?.()
    this.idleTimer = timer
  }

  private triggerIdleDisconnect(): void {
    if (!this.status.connected || this.status.idleDisconnected || this.status.mode !== 'ssh') {
      return
    }
    if (this.activeTail && !this.idlePolicy.disconnectDuringTail) {
      return
    }
    this.stopTail(true)
    this.abortGlobalSearch()
    this.fileListCache = null
    try {
      this.source?.close()
    } catch {
      // ignore
    }
    this.status = {
      ...this.status,
      idleDisconnected: true
    }
    this.emitStatusChange()
  }

  getStatus(): ConnectionStatus {
    return { ...this.status }
  }

  /**
   * Sync non-transport metadata (name, localProjectDir, preferredIde, customIdeUrl)
   * into the active session immediately when the user saves profile edits without reconnecting.
   */
  syncProfileMetadata(profile: {
    id: string
    name: string
    localProjectDir?: string
    preferredIde?: ConnectionStatus['preferredIde']
    customIdeUrl?: string
  }): void {
    if (!this.status.connected || this.status.profileId !== profile.id) return
    this.status = {
      ...this.status,
      label: profile.name || this.status.label,
      localProjectDir: profile.localProjectDir,
      preferredIde: profile.preferredIde,
      customIdeUrl: profile.customIdeUrl
    }
    this.emitStatusChange()
  }

  private resolveSecret(
    explicit: string | undefined,
    useSaved: boolean | undefined,
    profileId: string | undefined,
    getter: (id: string) => string | undefined
  ): string | undefined {
    if (explicit && explicit.length > 0) {
      return explicit
    }
    if (useSaved && profileId) {
      return getter(profileId)
    }
    return undefined
  }

  private buildSshEndpointOptions(
    endpoint: {
      host: string
      port: number
      username: string
      authType?: ConnectInput['authType']
      privateKeyPath?: string
      password?: string
      useSavedPassword?: boolean
    },
    profileId: string | undefined,
    secretGetter: (id: string) => string | undefined,
    trustHostFingerprint: string | undefined,
    isJump: boolean
  ): SSHJumpHostOptions {
    if (!endpoint.host.trim()) {
      throw new Error(
        isJump
          ? pickLocaleText('请输入跳板机地址（Host / IP）', 'Please enter jump host address')
          : pickLocaleText('请输入服务器地址（Host / IP）', 'Please enter server host or IP')
      )
    }
    if (!endpoint.username.trim()) {
      throw new Error(
        isJump
          ? pickLocaleText('请输入跳板机用户名', 'Please enter jump host username')
          : pickLocaleText('请输入 SSH 用户名', 'Please enter SSH username')
      )
    }
    const authType = endpoint.authType ?? (endpoint.privateKeyPath ? 'privateKey' : 'password')
    const secret = this.resolveSecret(
      endpoint.password,
      endpoint.useSavedPassword,
      profileId,
      secretGetter
    )
    if (authType === 'password' && !secret) {
      throw new Error(
        isJump
          ? pickLocaleText('请输入跳板机密码', 'Please enter jump host password')
          : pickLocaleText('请输入 SSH 密码', 'Please enter SSH password')
      )
    }
    if (authType === 'privateKey' && !endpoint.privateKeyPath?.trim()) {
      throw new Error(
        isJump
          ? pickLocaleText('请选择或输入跳板机私钥路径', 'Please select or enter jump host key path')
          : pickLocaleText(
              '请选择或输入 SSH 私钥路径，例如 ~/.ssh/id_ed25519',
              'Please select or enter SSH private key path, e.g. ~/.ssh/id_ed25519'
            )
      )
    }
    return {
      host: endpoint.host.trim(),
      port: Number(endpoint.port) || 22,
      username: endpoint.username.trim(),
      authType,
      password: authType === 'password' ? secret : undefined,
      privateKeyPath: authType === 'privateKey' ? endpoint.privateKeyPath?.trim() : undefined,
      passphrase: authType === 'privateKey' ? secret : undefined,
      trustHostFingerprint
    }
  }

  private createSource(input: ConnectInput): { source: LogSource; logDirs: string[] } {
    const dirs = normalizeLogDirsInput(input.logDirs)
    if (input.mode === 'local') {
      if (dirs.length === 0) {
        throw new Error(
          pickLocaleText('请选择或输入本地日志目录', 'Please select or enter a local log directory')
        )
      }
      const mountedDirs = buildMountedRoots(dirs, 'local').map((r) => r.baseDir)
      return { source: new LocalLogSource(mountedDirs), logDirs: mountedDirs }
    }

    const targetOpts = this.buildSshEndpointOptions(
      input,
      input.profileId,
      (id) => this.profiles.getPassword(id),
      input.trustHostFingerprint,
      false
    )
    if (dirs.length === 0) {
      throw new Error(
        pickLocaleText(
          '请输入远端日志目录，例如 /var/log/app',
          'Please enter remote log directory, e.g. /var/log/app'
        )
      )
    }

    const jumpHostOpts = input.jumpHost?.enabled
      ? this.buildSshEndpointOptions(
          input.jumpHost,
          input.profileId,
          (id) => this.profiles.getJumpPassword(id),
          input.trustHostFingerprint,
          true
        )
      : undefined

    const mountedDirs = buildMountedRoots(dirs, 'remote').map((r) => r.baseDir)
    const conn = new SSHConnection({ ...targetOpts, jumpHost: jumpHostOpts }, this.knownHosts)
    return { source: new SSHLogSource(conn, mountedDirs), logDirs: mountedDirs }
  }

  async testConnection(input: ConnectInput): Promise<TestConnectionResult> {
    let tempSource: LogSource | null = null
    try {
      const created = this.createSource(input)
      tempSource = created.source
      const res = await tempSource.testConnection()
      const dirCount = created.logDirs.length
      return {
        ok: true,
        message:
          dirCount > 1
            ? pickLocaleText(
                `连接成功，${dirCount} 个目录均可读，共发现 ${res.fileCount} 个日志文件`,
                `Connected. All ${dirCount} directories readable -- found ${res.fileCount} log file(s)`
              )
            : pickLocaleText(
                `连接成功，目录可读，共发现 ${res.fileCount} 个日志文件`,
                `Connected. Directory readable -- found ${res.fileCount} log file(s)`
              ),
        fileCount: res.fileCount,
        fingerprint: res.fingerprint
      }
    } catch (err) {
      if (err instanceof HostKeyMismatchError) {
        return {
          ok: false,
          message: err.message,
          hostKeyMismatch: {
            hostKey: err.hostKey,
            expectedFingerprint: err.expectedFingerprint,
            actualFingerprint: err.actualFingerprint
          }
        }
      }
      return {
        ok: false,
        message: err instanceof Error ? err.message : String(err)
      }
    } finally {
      tempSource?.close()
    }
  }

  async connect(input: ConnectInput): Promise<ConnectionStatus> {
    const seq = ++this.connectSeq
    const { source: nextSource, logDirs: mountedDirs } = this.createSource(input)
    try {
      const testRes = await nextSource.testConnection()
      if (seq !== this.connectSeq) {
        nextSource.close()
        throw new RemoteExecCancelledError('superseded')
      }
      this.disconnectInternal(false)
      this.source = nextSource
      this.rememberFiles(testRes.groups, true)
      const sessionId = crypto.randomUUID()
      const isTemporary = Boolean(input.temporary)
      const savedProfile =
        !isTemporary && input.profileId
          ? this.profiles.list().find((p) => p.id === input.profileId)
          : undefined
      const firstDir = mountedDirs[0] ?? ''
      const firstBase = path.basename(firstDir) || firstDir
      const fallbackLocalLabel = isTemporary
        ? mountedDirs.length > 1
          ? pickLocaleText(
              `临时 · ${firstBase} 等 ${mountedDirs.length} 个目录`,
              `Temp · ${firstBase} (+${mountedDirs.length - 1})`
            )
          : pickLocaleText(`临时 · ${firstBase}`, `Temp · ${firstBase}`)
        : pickLocaleText('本地目录', 'Local Directory')
      const label =
        input.profileName?.trim() ||
        savedProfile?.name ||
        (input.mode === 'local'
          ? fallbackLocalLabel
          : `${input.username.trim()}@${input.host.trim()}:${Number(input.port) || 22}`)

      this.status = {
        connected: true,
        idleDisconnected: false,
        sessionId,
        mode: input.mode,
        temporary: isTemporary || undefined,
        profileId: isTemporary ? undefined : input.profileId,
        label,
        host: input.mode === 'ssh' ? input.host.trim() : undefined,
        port: input.mode === 'ssh' ? Number(input.port) || 22 : undefined,
        username: input.mode === 'ssh' ? input.username.trim() : undefined,
        logDirs: mountedDirs,
        localProjectDir: input.localProjectDir?.trim() || savedProfile?.localProjectDir,
        preferredIde: input.preferredIde ?? savedProfile?.preferredIde,
        customIdeUrl: input.customIdeUrl?.trim() || savedProfile?.customIdeUrl
      }
      if (!isTemporary && input.profileId) {
        this.profiles.touchLastConnected(input.profileId)
      }
      this.scheduleIdleTimer()
      this.emitStatusChange()
      return this.getStatus()
    } catch (err) {
      nextSource.close()
      throw err
    }
  }

  async reconnect(): Promise<ConnectionStatus> {
    if (!this.source || !this.status.connected) {
      throw new Error(
        pickLocaleText(
          '当前没有可恢复的会话，请重新选择连接',
          'No session to reconnect. Please choose a connection.'
        )
      )
    }
    if (!this.status.idleDisconnected) {
      this.touchActivity()
      return this.getStatus()
    }
    if (this.reconnectingPromise) {
      return this.reconnectingPromise
    }

    const seq = this.connectSeq
    const targetSource = this.source
    this.reconnectingPromise = (async () => {
      try {
        const testRes = await targetSource.testConnection()
        if (seq !== this.connectSeq || this.source !== targetSource) {
          throw new RemoteExecCancelledError('superseded')
        }
        this.rememberFiles(testRes.groups, true)
        this.status = {
          ...this.status,
          idleDisconnected: false
        }
        if (this.status.profileId) {
          this.profiles.touchLastConnected(this.status.profileId)
        }
        this.scheduleIdleTimer()
        this.emitStatusChange()
        return this.getStatus()
      } catch (err) {
        const isSuperseded =
          err instanceof RemoteExecCancelledError && err.reason === 'superseded'
        if (this.source === targetSource && !isSuperseded) {
          try {
            targetSource.close()
          } catch {
            // ignore
          }
        }
        throw err
      } finally {
        this.reconnectingPromise = null
      }
    })()

    return this.reconnectingPromise
  }

  private disconnectInternal(bumpConnectSeq: boolean): void {
    if (bumpConnectSeq) {
      this.connectSeq++
    }
    this.clearIdleTimer()
    this.stopTail(true)
    this.abortGlobalSearch()
    this.fileListCache = null
    this.reconnectingPromise = null
    if (this.source) {
      this.source.close()
      this.source = null
    }
    const wasConnected = this.status.connected
    this.status = { connected: false }
    if (wasConnected) {
      this.emitStatusChange()
    }
  }

  disconnect(): void {
    this.disconnectInternal(true)
  }

  private requireSource(): LogSource {
    if (!this.source) {
      throw new Error(
        pickLocaleText(
          '当前未连接到任何服务器或目录，请先建立连接',
          'Not connected to any server or directory. Please connect first.'
        )
      )
    }
    if (this.status.idleDisconnected) {
      throw new Error(
        pickLocaleText(
          'SSH 已空闲断开，请点击顶部「重新连接」恢复',
          'SSH disconnected due to inactivity. Click "Reconnect" in the top bar.'
        )
      )
    }
    return this.source
  }

  private async withSource<T>(fn: (source: LogSource) => Promise<T>): Promise<T> {
    const res = await fn(this.requireSource())
    this.touchActivity()
    return res
  }

  async listFiles(options?: { reuseCache?: boolean }): Promise<DateGroup[]> {
    const source = this.requireSource()
    const cached = this.fileListCache
    if (options?.reuseCache && cached && Date.now() - cached.at < FILE_LIST_REUSE_MS) {
      cached.prefetched = false
      this.touchActivity()
      return cached.groups
    }
    if (cached?.prefetched) {
      cached.prefetched = false
      if (Date.now() - cached.at < 3000) {
        this.touchActivity()
        return cached.groups
      }
    }
    const res = await source.listFiles()
    if (this.source === source && !this.status.idleDisconnected) {
      this.rememberFiles(res, false)
      this.touchActivity()
    }
    return res
  }

  readChunk(req: ChunkRequest): Promise<ChunkResponse> {
    return this.withSource((s) => s.readChunk(req))
  }

  jumpToTime(req: TimeJumpRequest): Promise<TimeJumpResponse> {
    return this.withSource((s) => s.jumpToTime(req))
  }

  readContext(req: ContextRequest): Promise<ContextResponse> {
    return this.withSource((s) => s.readContext(req))
  }

  search(req: SearchRequest): Promise<SearchResponse> {
    return this.withSource((s) => s.search(req))
  }

  private rememberFiles(groups: DateGroup[] | undefined, prefetched: boolean): void {
    this.fileListCache = groups ? { groups, at: Date.now(), prefetched } : null
  }

  private abortGlobalSearch(): void {
    if (this.activeGlobalSearch) this.activeGlobalSearch.superseded = true
    this.activeGlobalSearch = null
  }

  async globalSearch(
    req: GlobalSearchRequest,
    onProgress?: (progress: GlobalSearchProgress) => void
  ): Promise<GlobalSearchResponse> {
    const source = this.requireSource()
    this.abortGlobalSearch()
    source.cancelGlobalSearch?.()
    const token = { superseded: false, userCancelled: false }
    this.activeGlobalSearch = token
    try {
      // File sizes decide tail sampling and scan budgets, so refresh a stale list
      const groups = await this.listFiles({ reuseCache: true })
      if (token.superseded) {
        throw new RemoteExecCancelledError(this.status.idleDisconnected ? 'closed' : 'superseded')
      }
      const res = await source.globalSearch(req, groups, {
        onProgress,
        shouldAbort: () => token.superseded,
        isUserCancelled: () => token.userCancelled
      })
      if (!token.superseded) this.touchActivity()
      return res
    } finally {
      if (this.activeGlobalSearch === token) this.activeGlobalSearch = null
    }
  }

  cancelGlobalSearch(): void {
    if (!this.activeGlobalSearch) return
    this.activeGlobalSearch.userCancelled = true
    this.source?.cancelGlobalSearch?.()
  }

  traceSearch(req: TraceSearchRequest): Promise<TraceSearchResponse> {
    return this.withSource((s) => s.traceSearch(req))
  }

  analyzeFile(req: AnalyzeFileRequest): Promise<FileIssueReport> {
    return this.withSource((s) => s.analyzeFile(req))
  }

  async startTail(
    req: TailStartRequest,
    emit: (event: TailEvent) => void
  ): Promise<{ tailId: string }> {
    const source = this.requireSource()
    this.stopTail(true)

    const seq = ++this.tailStartSeq
    const tailId = req.tailId?.trim() || crypto.randomUUID()
    const isStillActive = (): boolean =>
      seq === this.tailStartSeq &&
      this.source === source &&
      this.status.connected &&
      !this.status.idleDisconnected

    const handle = await source.startTail(req.file, req.initialLines ?? 100, {
      onEntries: (entries) => {
        if (isStillActive()) {
          emit({ type: 'entries', tailId, file: req.file, entries })
        }
      },
      onError: (err) => {
        if (isStillActive()) {
          emit({ type: 'error', tailId, file: req.file, error: err.message })
        }
      },
      onClose: () => {
        if (this.activeTail?.tailId === tailId) {
          this.activeTail = null
          this.scheduleIdleTimer()
        }
        if (seq === this.tailStartSeq) {
          emit({ type: 'status', tailId, file: req.file, status: 'stopped' })
        }
      }
    })

    if (!isStillActive()) {
      try {
        handle.stop()
      } catch {
        // ignore
      }
      throw new RemoteExecCancelledError(this.source === source ? 'superseded' : 'closed')
    }

    this.activeTail = { tailId, file: req.file, handle, emit }
    this.scheduleIdleTimer()
    emit({ type: 'status', tailId, file: req.file, status: 'started' })
    return { tailId }
  }

  stopTail(skipReschedule = false): void {
    this.tailStartSeq++
    if (this.activeTail) {
      const current = this.activeTail
      this.activeTail = null
      current.handle.stop()
      current.emit({ type: 'status', tailId: current.tailId, file: current.file, status: 'stopped' })
      if (!skipReschedule) {
        this.scheduleIdleTimer()
      }
    }
  }

  dispose(): void {
    this.disconnect()
  }
}
