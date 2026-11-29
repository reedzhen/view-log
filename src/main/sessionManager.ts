import crypto from 'crypto'
import path from 'path'
import { pickLocaleText } from '../shared/locale'
import {
  DEFAULT_IDLE_POLICY,
  normalizeIdlePolicy,
  type AnalyzeFileRequest,
  type ChunkRequest,
  type ChunkResponse,
  type ConnectInput,
  type ConnectionStatus,
  type ContextRequest,
  type ContextResponse,
  type DateGroup,
  type FileIssueReport,
  type IdleDisconnectPolicy,
  type SearchRequest,
  type SearchResponse,
  type TailEvent,
  type TailStartRequest,
  type TestConnectionResult,
  type TraceSearchRequest,
  type TraceSearchResponse
} from '../shared/types'
import { LocalLogSource } from './logsource/localSource'
import type { LogSource, TailHandle } from './logsource/shared'
import { SSHLogSource } from './logsource/sshSource'
import type { ProfileStore } from './profileStore'
import { HostKeyMismatchError, KnownHostsStore } from './ssh/knownHosts'
import {
  RemoteExecCancelledError,
  SSHConnection,
  type SSHJumpHostOptions
} from './ssh/sshManager'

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

  getIdlePolicy(): IdleDisconnectPolicy {
    return { ...this.idlePolicy }
  }

  setIdlePolicy(next: Partial<IdleDisconnectPolicy>): IdleDisconnectPolicy {
    this.idlePolicy = normalizeIdlePolicy(next, this.idlePolicy)
    this.scheduleIdleTimer()
    return this.getIdlePolicy()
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
    try {
      this.source?.close()
    } catch {
      // ignore
    }
    this.status = {
      ...this.status,
      idleDisconnected: true,
      idleDisconnectedAt: Date.now()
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

  private createSource(input: ConnectInput): LogSource {
    if (input.mode === 'local') {
      if (!input.logDir.trim()) {
        throw new Error(
          pickLocaleText('请选择或输入本地日志目录', 'Please select or enter a local log directory')
        )
      }
      return new LocalLogSource(input.logDir.trim())
    }

    if (!input.host.trim()) {
      throw new Error(
        pickLocaleText('请输入服务器地址（Host / IP）', 'Please enter server host or IP')
      )
    }
    if (!input.username.trim()) {
      throw new Error(pickLocaleText('请输入 SSH 用户名', 'Please enter SSH username'))
    }
    if (!input.logDir.trim()) {
      throw new Error(
        pickLocaleText(
          '请输入远端日志目录，例如 /var/log/app',
          'Please enter remote log directory, e.g. /var/log/app'
        )
      )
    }

    const authType = input.authType ?? (input.privateKeyPath ? 'privateKey' : 'password')
    const secret = this.resolveSecret(
      input.password,
      input.useSavedPassword,
      input.profileId,
      (id) => this.profiles.getPassword(id)
    )

    if (authType === 'password' && !secret) {
      throw new Error(pickLocaleText('请输入 SSH 密码', 'Please enter SSH password'))
    }
    if (authType === 'privateKey' && !input.privateKeyPath?.trim()) {
      throw new Error(
        pickLocaleText(
          '请选择或输入 SSH 私钥路径，例如 ~/.ssh/id_ed25519',
          'Please select or enter SSH private key path, e.g. ~/.ssh/id_ed25519'
        )
      )
    }

    let jumpHostOpts: SSHJumpHostOptions | undefined
    if (input.jumpHost && input.jumpHost.enabled) {
      if (!input.jumpHost.host.trim()) {
        throw new Error(
          pickLocaleText('请输入跳板机地址（Host / IP）', 'Please enter jump host address')
        )
      }
      if (!input.jumpHost.username.trim()) {
        throw new Error(pickLocaleText('请输入跳板机用户名', 'Please enter jump host username'))
      }
      const jumpAuth =
        input.jumpHost.authType ?? (input.jumpHost.privateKeyPath ? 'privateKey' : 'password')
      const jumpSecret = this.resolveSecret(
        input.jumpHost.password,
        input.jumpHost.useSavedPassword,
        input.profileId,
        (id) => this.profiles.getJumpPassword(id)
      )
      if (jumpAuth === 'password' && !jumpSecret) {
        throw new Error(pickLocaleText('请输入跳板机密码', 'Please enter jump host password'))
      }
      if (jumpAuth === 'privateKey' && !input.jumpHost.privateKeyPath?.trim()) {
        throw new Error(
          pickLocaleText('请选择或输入跳板机私钥路径', 'Please select or enter jump host key path')
        )
      }
      jumpHostOpts = {
        host: input.jumpHost.host.trim(),
        port: Number(input.jumpHost.port) || 22,
        username: input.jumpHost.username.trim(),
        authType: jumpAuth,
        password: jumpAuth === 'password' ? jumpSecret : undefined,
        privateKeyPath: jumpAuth === 'privateKey' ? input.jumpHost.privateKeyPath?.trim() : undefined,
        passphrase: jumpAuth === 'privateKey' ? jumpSecret : undefined
      }
    }

    const conn = new SSHConnection(
      {
        host: input.host.trim(),
        port: Number(input.port) || 22,
        username: input.username.trim(),
        authType,
        password: authType === 'password' ? secret : undefined,
        privateKeyPath: authType === 'privateKey' ? input.privateKeyPath?.trim() : undefined,
        passphrase: authType === 'privateKey' ? secret : undefined,
        jumpHost: jumpHostOpts,
        trustHostFingerprint: input.trustHostFingerprint
      },
      this.knownHosts
    )
    return new SSHLogSource(conn, input.logDir.trim())
  }

  async testConnection(input: ConnectInput): Promise<TestConnectionResult> {
    let tempSource: LogSource | null = null
    try {
      tempSource = this.createSource(input)
      const res = await tempSource.testConnection()
      return {
        ok: true,
        message: pickLocaleText(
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
    const nextSource = this.createSource(input)
    try {
      const testRes = await nextSource.testConnection()
      if (seq !== this.connectSeq) {
        nextSource.close()
        throw new RemoteExecCancelledError('superseded')
      }
      this.disconnectInternal(false)
      this.source = nextSource
      const sessionId = crypto.randomUUID()
      const isTemporary = Boolean(input.temporary)
      const savedProfile =
        !isTemporary && input.profileId
          ? this.profiles.list().find((p) => p.id === input.profileId)
          : undefined
      const fallbackLocalLabel = isTemporary
        ? pickLocaleText(
            `临时 · ${path.basename(input.logDir.trim()) || input.logDir.trim()}`,
            `Temp · ${path.basename(input.logDir.trim()) || input.logDir.trim()}`
          )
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
        logDir: input.logDir.trim(),
        localProjectDir: input.localProjectDir?.trim() || savedProfile?.localProjectDir,
        preferredIde: input.preferredIde ?? savedProfile?.preferredIde,
        customIdeUrl: input.customIdeUrl?.trim() || savedProfile?.customIdeUrl,
        fingerprint: testRes.fingerprint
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
    try {
      const testRes = await this.source.testConnection()
      this.status = {
        ...this.status,
        idleDisconnected: false,
        idleDisconnectedAt: undefined,
        fingerprint: testRes.fingerprint ?? this.status.fingerprint
      }
      if (this.status.profileId) {
        this.profiles.touchLastConnected(this.status.profileId)
      }
      this.scheduleIdleTimer()
      this.emitStatusChange()
      return this.getStatus()
    } catch (err) {
      try {
        this.source.close()
      } catch {
        // ignore
      }
      throw err
    }
  }

  private disconnectInternal(bumpConnectSeq: boolean): void {
    if (bumpConnectSeq) {
      this.connectSeq++
    }
    this.clearIdleTimer()
    this.stopTail(true)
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

  async listFiles(): Promise<DateGroup[]> {
    const res = await this.requireSource().listFiles()
    this.touchActivity()
    return res
  }

  async readChunk(req: ChunkRequest): Promise<ChunkResponse> {
    const res = await this.requireSource().readChunk(req)
    this.touchActivity()
    return res
  }

  async readContext(req: ContextRequest): Promise<ContextResponse> {
    const res = await this.requireSource().readContext(req)
    this.touchActivity()
    return res
  }

  async search(req: SearchRequest): Promise<SearchResponse> {
    const res = await this.requireSource().search(req)
    this.touchActivity()
    return res
  }

  async traceSearch(req: TraceSearchRequest): Promise<TraceSearchResponse> {
    const res = await this.requireSource().traceSearch(req)
    this.touchActivity()
    return res
  }

  async analyzeFile(req: AnalyzeFileRequest): Promise<FileIssueReport> {
    const res = await this.requireSource().analyzeFile(req)
    this.touchActivity()
    return res
  }

  async startTail(
    req: TailStartRequest,
    emit: (event: TailEvent) => void
  ): Promise<{ tailId: string }> {
    const source = this.requireSource()
    this.stopTail(true)

    const seq = ++this.tailStartSeq
    const tailId = crypto.randomUUID()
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
