import fs from 'fs'
import { StringDecoder } from 'string_decoder'
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { pickLocaleText } from '../../shared/locale'
import type { AuthType } from '../../shared/types'
import { CANCELLED_CLOSED_MSG, CANCELLED_SUPERSEDED_MSG } from '../../shared/utils'
import { HostKeyMismatchError, KnownHostsStore } from './knownHosts'
import { expandTilde } from './sshConfigParser'

const DEFAULT_MAX_EXEC_OUTPUT_BYTES = 16 * 1024 * 1024

export interface SSHJumpHostOptions {
  host: string
  port: number
  username: string
  authType?: AuthType
  password?: string
  privateKeyPath?: string
  passphrase?: string
  trustHostFingerprint?: string
}

interface SSHConnectionOptions {
  host: string
  port: number
  username: string
  authType?: AuthType
  password?: string
  privateKeyPath?: string
  passphrase?: string
  jumpHost?: SSHJumpHostOptions
  trustHostFingerprint?: string
  readyTimeoutMs?: number
}

interface ExecResult {
  stdout: string
  stdoutBuffer?: Buffer
  stderr: string
  exitCode: number
  truncated?: boolean
}

interface StreamHandle {
  stop: () => void
}

type RemoteCancelReason = 'superseded' | 'closed'

export class RemoteExecCancelledError extends Error {
  public readonly reason: RemoteCancelReason

  constructor(reason: RemoteCancelReason = 'superseded') {
    super(reason === 'closed' ? CANCELLED_CLOSED_MSG : CANCELLED_SUPERSEDED_MSG)
    this.name = 'RemoteExecCancelledError'
    this.reason = reason
  }
}

function readPrivateKeyBuffer(keyPath: string, isJump = false): Buffer {
  const label = isJump ? pickLocaleText('跳板机', 'Jump host') : 'SSH'
  const resolved = expandTilde(keyPath)
  if (!resolved) {
    throw new Error(
      pickLocaleText(`请指定 ${label} 私钥文件路径`, `Please specify the ${label} private key path`)
    )
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(
      pickLocaleText(`${label} 私钥文件不存在：${resolved}`, `${label} private key not found: ${resolved}`)
    )
  }
  try {
    return fs.readFileSync(resolved)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(
      pickLocaleText(`无法读取 ${label} 私钥文件：${reason}`, `Unable to read ${label} private key: ${reason}`)
    )
  }
}

function formatSshConnectError(err: Error, host: string, port: number, isJump = false): Error {
  const msg = err.message || pickLocaleText('SSH 连接失败', 'SSH connection failed')
  const p = isJump ? pickLocaleText('跳板机连接失败：', 'Jump host connection failed: ') : ''
  if (msg.includes('All configured authentication methods failed')) {
    return new Error(
      `${p}${pickLocaleText('SSH 认证失败，请检查用户名、密码或私钥是否正确', 'SSH authentication failed. Check username, password, or private key.')}`
    )
  }
  if (msg.includes('Cannot parse privateKey') || msg.includes('bad decrypt')) {
    return new Error(
      `${p}${pickLocaleText('私钥解析失败，请检查私钥格式或口令（Passphrase）是否正确', 'Failed to parse private key. Check key format or passphrase.')}`
    )
  }
  if (msg.includes('ECONNREFUSED')) {
    return new Error(
      `${p}${pickLocaleText(`无法连接到 ${host}:${port}（连接被拒绝）`, `Unable to connect to ${host}:${port} (connection refused)`)}`
    )
  }
  if (msg.includes('ENOTFOUND')) {
    return new Error(
      `${p}${pickLocaleText(`无法解析主机地址：${host}`, `Unable to resolve host: ${host}`)}`
    )
  }
  if (msg.includes('Timed out')) {
    return new Error(
      `${p}${pickLocaleText(`连接 ${host}:${port} 超时，请检查网络与端口`, `Connection to ${host}:${port} timed out. Check network and port.`)}`
    )
  }
  return p ? new Error(`${p}${msg}`) : err
}

export class SSHConnection {
  private client: Client | null = null
  private jumpClient: Client | null = null
  private connected = false
  private fingerprint = ''
  private readonly options: SSHConnectionOptions
  private readonly knownHosts: KnownHostsStore
  private readonly activeStreams = new Set<ClientChannel>()
  private readonly slotCancels = new Map<string, (reason?: RemoteCancelReason) => void>()
  private readonly activeExecCancels = new Set<(reason?: RemoteCancelReason) => void>()
  private readonly pendingConnectCancels = new Set<() => void>()
  private closeGeneration = 0
  private connectingPromise: Promise<void> | null = null

  constructor(options: SSHConnectionOptions, knownHosts: KnownHostsStore) {
    this.options = options
    this.knownHosts = knownHosts
  }

  getFingerprint(): string {
    return this.fingerprint
  }

  private buildConnectConfig(
    opts: {
      host: string
      port: number
      username: string
      authType?: AuthType
      password?: string
      privateKeyPath?: string
      passphrase?: string
      trustHostFingerprint?: string
    },
    isJump: boolean,
    onHostKeyError: (err: HostKeyMismatchError) => void,
    onFingerprint?: (fp: string) => void
  ): ConnectConfig {
    const authType: AuthType = opts.authType ?? (opts.privateKeyPath ? 'privateKey' : 'password')
    const cfg: ConnectConfig = {
      host: opts.host,
      port: opts.port,
      username: opts.username,
      readyTimeout: this.options.readyTimeoutMs ?? 15000,
      keepaliveInterval: 25000,
      keepaliveCountMax: 3,
      hostVerifier: (key: Buffer | string) => {
        try {
          const buf = Buffer.isBuffer(key) ? key : Buffer.from(key, 'hex')
          const res = this.knownHosts.verifyOrRecord(
            opts.host,
            opts.port,
            buf,
            opts.trustHostFingerprint
          )
          onFingerprint?.(res.fingerprint)
          return true
        } catch (err) {
          if (err instanceof HostKeyMismatchError) {
            onHostKeyError(err)
          }
          return false
        }
      }
    }

    if (authType === 'privateKey') {
      cfg.privateKey = readPrivateKeyBuffer(opts.privateKeyPath || '', isJump)
      if (opts.passphrase) {
        cfg.passphrase = opts.passphrase
      }
    } else {
      cfg.password = opts.password ?? ''
      cfg.tryKeyboard = true
    }

    return cfg
  }

  private connectClient(
    opts: {
      host: string
      port: number
      username: string
      authType?: AuthType
      password?: string
      privateKeyPath?: string
      passphrase?: string
      trustHostFingerprint?: string
    },
    isJump: boolean,
    sock?: ClientChannel,
    onFingerprint?: (fp: string) => void
  ): Promise<Client> {
    return new Promise<Client>((resolve, reject) => {
      let hostKeyError: HostKeyMismatchError | null = null
      let connectConfig: ConnectConfig
      try {
        connectConfig = this.buildConnectConfig(
          opts,
          isJump,
          (err) => {
            hostKeyError = err
          },
          onFingerprint
        )
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }

      if (sock) {
        connectConfig.sock = sock
      }

      const client = new Client()
      let settled = false

      const forceDestroyClient = (): void => {
        try {
          client.end()
        } catch {
          // ignore
        }
        try {
          client.destroy()
        } catch {
          // ignore
        }
      }

      const finishReject = (err: Error): void => {
        if (settled) return
        settled = true
        this.pendingConnectCancels.delete(abortPending)
        forceDestroyClient()
        reject(err)
      }

      const abortPending = (): void => {
        finishReject(new RemoteExecCancelledError('closed'))
      }
      this.pendingConnectCancels.add(abortPending)

      client.on('ready', () => {
        if (settled) return
        settled = true
        this.pendingConnectCancels.delete(abortPending)
        resolve(client)
      })

      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        const responses = prompts.map(() => opts.password ?? '')
        finish(responses)
      })

      client.on('error', (err) => {
        if (hostKeyError) {
          finishReject(hostKeyError)
          return
        }
        if (!settled) {
          finishReject(formatSshConnectError(err, opts.host, opts.port, isJump))
        }
      })

      client.on('close', () => {
        if (!settled) {
          finishReject(new RemoteExecCancelledError('closed'))
        }
      })

      client.connect(connectConfig)
    })
  }

  private openJumpTunnel(jumpClient: Client): Promise<ClientChannel> {
    return new Promise<ClientChannel>((resolve, reject) => {
      jumpClient.forwardOut('127.0.0.1', 0, this.options.host, this.options.port, (err, stream) => {
        if (err) {
          reject(
            new Error(
              pickLocaleText(
                `跳板机转发至 ${this.options.host}:${this.options.port} 失败：${err.message}`,
                `Jump host forwarding to ${this.options.host}:${this.options.port} failed: ${err.message}`
              )
            )
          )
          return
        }
        resolve(stream)
      })
    })
  }

  async connect(): Promise<void> {
    if (this.connected && this.client) return
    if (this.connectingPromise) return this.connectingPromise

    const gen = this.closeGeneration
    this.connectingPromise = (async () => {
      let createdJump: Client | null = null
      let targetClient: Client | null = null
      try {
        let tunnelStream: ClientChannel | undefined
        if (this.options.jumpHost) {
          createdJump = await this.connectClient(this.options.jumpHost, true)
          if (gen !== this.closeGeneration) {
            throw new RemoteExecCancelledError('closed')
          }
          tunnelStream = await this.openJumpTunnel(createdJump)
          if (gen !== this.closeGeneration) {
            throw new RemoteExecCancelledError('closed')
          }
        }

        targetClient = await this.connectClient(
          this.options,
          false,
          tunnelStream,
          (fp) => {
            this.fingerprint = fp
          }
        )
        if (gen !== this.closeGeneration) {
          throw new RemoteExecCancelledError('closed')
        }

        const connectedClient = targetClient
        connectedClient.on('error', () => {
          this.connected = false
        })
        connectedClient.on('end', () => {
          this.connected = false
        })
        connectedClient.on('close', () => {
          this.connected = false
          if (this.client === connectedClient) {
            this.client = null
          }
          if (createdJump && this.jumpClient === createdJump) {
            try {
              createdJump.end()
              createdJump.destroy()
            } catch {
              // ignore
            }
            this.jumpClient = null
          }
        })

        if (createdJump) {
          createdJump.on('error', () => {
            this.connected = false
          })
          createdJump.on('close', () => {
            if (this.jumpClient === createdJump) {
              this.jumpClient = null
            }
          })
        }

        this.jumpClient = createdJump
        this.client = connectedClient
        this.connected = true
      } catch (err) {
        this.connected = false
        if (targetClient) {
          try {
            targetClient.end()
            targetClient.destroy()
          } catch {
            // ignore
          }
        }
        if (createdJump) {
          try {
            createdJump.end()
            createdJump.destroy()
          } catch {
            // ignore
          }
        }
        throw err
      }
    })().finally(() => {
      this.connectingPromise = null
    })

    return this.connectingPromise
  }

  private async ensureConnected(): Promise<Client> {
    if (!this.connected || !this.client) {
      await this.connect()
    }
    if (!this.client) {
      throw new Error(pickLocaleText('SSH 连接不可用', 'SSH connection unavailable'))
    }
    return this.client
  }

  cancelSlot(slot: string, reason: RemoteCancelReason = 'superseded'): void {
    const cancel = this.slotCancels.get(slot)
    if (cancel) {
      this.slotCancels.delete(slot)
      cancel(reason)
    }
  }

  async exec(
    command: string,
    timeoutMs = 30000,
    maxOutputBytes = DEFAULT_MAX_EXEC_OUTPUT_BYTES,
    options?: { slot?: string; keepStdoutBuffer?: boolean }
  ): Promise<ExecResult> {
    const slot = options?.slot
    const keepStdoutBuffer = Boolean(options?.keepStdoutBuffer)
    let cancelledBeforeExec = false
    let earlyCancelReason: RemoteCancelReason = 'superseded'
    const earlyCancel = (reason: RemoteCancelReason = 'superseded'): void => {
      cancelledBeforeExec = true
      earlyCancelReason = reason
    }
    if (slot) {
      this.cancelSlot(slot, 'superseded')
      this.slotCancels.set(slot, earlyCancel)
    }

    let client: Client
    try {
      client = await this.ensureConnected()
    } catch (err) {
      if (slot && this.slotCancels.get(slot) === earlyCancel) {
        this.slotCancels.delete(slot)
      }
      throw err
    }

    if (cancelledBeforeExec) {
      if (slot && this.slotCancels.get(slot) === earlyCancel) {
        this.slotCancels.delete(slot)
      }
      throw new RemoteExecCancelledError(earlyCancelReason)
    }

    return new Promise<ExecResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null
      let finished = false
      let activeStream: ClientChannel | null = null

      const terminateStream = (): void => {
        if (!activeStream) return
        try {
          activeStream.signal?.('TERM')
          activeStream.close()
          activeStream.destroy()
        } catch {
          // ignore
        }
      }

      const cancelExec = (reason: RemoteCancelReason = 'superseded'): void => {
        if (finished) return
        finished = true
        this.activeExecCancels.delete(cancelExec)
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (activeStream) {
          this.activeStreams.delete(activeStream)
          terminateStream()
        }
        if (slot && this.slotCancels.get(slot) === cancelExec) {
          this.slotCancels.delete(slot)
        }
        reject(new RemoteExecCancelledError(reason))
      }

      this.activeExecCancels.add(cancelExec)
      if (slot) {
        if (this.slotCancels.get(slot) !== earlyCancel) {
          cancelExec('superseded')
          return
        }
        this.slotCancels.set(slot, cancelExec)
      }

      const cleanup = (): void => {
        this.activeExecCancels.delete(cancelExec)
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
        if (activeStream) {
          this.activeStreams.delete(activeStream)
        }
        if (slot && this.slotCancels.get(slot) === cancelExec) {
          this.slotCancels.delete(slot)
        }
      }

      client.exec(command, (err, stream) => {
        if (err) {
          if (!finished) {
            finished = true
            cleanup()
            reject(err)
          }
          return
        }

        if (finished) {
          try {
            stream.signal?.('TERM')
            stream.close()
            stream.destroy()
          } catch {
            // ignore
          }
          return
        }

        activeStream = stream
        this.activeStreams.add(stream)
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let truncatedByLimit = false
        const maxStderrBytes = 256 * 1024

        const buildResult = (exitCode: number, truncated: boolean): ExecResult => {
          const outBuf = Buffer.concat(stdoutChunks, stdoutBytes)
          return {
            stdout: keepStdoutBuffer ? '' : outBuf.toString('utf8'),
            stdoutBuffer: keepStdoutBuffer ? outBuf : undefined,
            stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
            exitCode,
            truncated
          }
        }

        timer = setTimeout(() => {
          if (finished) return
          finished = true
          cleanup()
          terminateStream()
          const sec = Math.round(timeoutMs / 1000)
          reject(
            new Error(
              pickLocaleText(`远端命令执行超时（${sec}s）`, `Remote command timed out (${sec}s)`)
            )
          )
        }, timeoutMs)
        timer.unref?.()

        stream.on('data', (chunk: Buffer) => {
          if (truncatedByLimit || finished) return
          if (stdoutBytes + chunk.length > maxOutputBytes) {
            const remain = Math.max(0, maxOutputBytes - stdoutBytes)
            if (remain > 0) {
              stdoutChunks.push(chunk.subarray(0, remain))
              stdoutBytes += remain
            }
            truncatedByLimit = true
            finished = true
            cleanup()
            terminateStream()
            resolve(buildResult(0, true))
            return
          }
          stdoutChunks.push(chunk)
          stdoutBytes += chunk.length
        })

        stream.stderr.on('data', (chunk: Buffer) => {
          if (stderrBytes >= maxStderrBytes) return
          const remain = maxStderrBytes - stderrBytes
          const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk
          stderrChunks.push(slice)
          stderrBytes += slice.length
        })

        stream.on('close', (code: number | null) => {
          if (finished) return
          finished = true
          cleanup()
          resolve(buildResult(typeof code === 'number' ? code : 0, false))
        })

        stream.on('error', (streamErr: Error) => {
          if (finished) return
          finished = true
          cleanup()
          reject(streamErr)
        })
      })
    })
  }

  async execStream(
    command: string,
    handlers: {
      onData: (chunk: string) => void
      onError?: (err: Error) => void
      onClose?: () => void
    }
  ): Promise<StreamHandle> {
    const client = await this.ensureConnected()
    return new Promise<StreamHandle>((resolve, reject) => {
      client.exec(command, (err, stream) => {
        if (err) {
          reject(err)
          return
        }
        this.activeStreams.add(stream)
        let closed = false
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')

        const stop = (): void => {
          if (closed) return
          closed = true
          this.activeStreams.delete(stream)
          try {
            stream.signal?.('TERM')
          } catch {
            // ignore
          }
          try {
            stream.end()
            stream.close()
          } catch {
            // ignore
          }
        }

        stream.on('data', (chunk: Buffer) => {
          if (!closed) {
            const decoded = stdoutDecoder.write(chunk)
            if (decoded) {
              handlers.onData(decoded)
            }
          }
        })

        stream.stderr.on('data', (chunk: Buffer) => {
          if (!closed) {
            const msg = stderrDecoder.write(chunk).trim()
            if (msg && !msg.includes('file truncated')) {
              handlers.onError?.(new Error(msg))
            }
          }
        })

        stream.on('error', (streamErr: Error) => {
          if (!closed) {
            handlers.onError?.(streamErr)
          }
        })

        stream.on('close', () => {
          const wasClosed = closed
          closed = true
          this.activeStreams.delete(stream)
          if (!wasClosed) {
            const trailing = stdoutDecoder.end()
            if (trailing) {
              handlers.onData(trailing)
            }
            const trailingErr = stderrDecoder.end().trim()
            if (trailingErr && !trailingErr.includes('file truncated')) {
              handlers.onError?.(new Error(trailingErr))
            }
            handlers.onClose?.()
          }
        })

        resolve({ stop })
      })
    })
  }

  close(): void {
    this.closeGeneration++
    for (const abortConnect of Array.from(this.pendingConnectCancels)) {
      try {
        abortConnect()
      } catch {
        // ignore
      }
    }
    this.pendingConnectCancels.clear()
    for (const cancel of Array.from(this.slotCancels.values())) {
      try {
        cancel('closed')
      } catch {
        // ignore
      }
    }
    this.slotCancels.clear()
    for (const cancel of Array.from(this.activeExecCancels)) {
      try {
        cancel('closed')
      } catch {
        // ignore
      }
    }
    this.activeExecCancels.clear()
    for (const stream of this.activeStreams) {
      try {
        stream.signal?.('TERM')
        stream.close()
        stream.destroy()
      } catch {
        // ignore
      }
    }
    this.activeStreams.clear()
    this.connected = false
    if (this.client) {
      try {
        this.client.end()
        this.client.destroy()
      } catch {
        // ignore
      }
      this.client = null
    }
    if (this.jumpClient) {
      try {
        this.jumpClient.end()
        this.jumpClient.destroy()
      } catch {
        // ignore
      }
      this.jumpClient = null
    }
  }
}
