import crypto from 'crypto'
import {
  DEFAULT_MCP_MAX_OUTPUT_CHARS,
  DEFAULT_MCP_PORT,
  normalizeMcpPort,
  type McpConfig,
  type McpConfigPatch
} from '../../shared/types'
import { clampInt } from '../../shared/utils'
import { readJsonFileSync, writeJsonFileAtomicSync } from '../jsonStore'

function generateMcpToken(): string {
  return `vl_mcp_${crypto.randomBytes(24).toString('hex')}`
}

function clampMaxOutputChars(val: unknown, fallback = DEFAULT_MCP_MAX_OUTPUT_CHARS): number {
  return clampInt(val, fallback, 4000, 64000)
}

export class McpConfigStore {
  private readonly filePath: string
  private cache: McpConfig | null = null

  constructor(filePath: string) {
    this.filePath = filePath
  }

  private createDefaults(): McpConfig {
    return {
      enabled: false,
      port: DEFAULT_MCP_PORT,
      token: generateMcpToken(),
      maskSensitive: true,
      allowWakeIdleSession: false,
      rateLimitEnabled: true,
      maxOutputChars: DEFAULT_MCP_MAX_OUTPUT_CHARS
    }
  }

  private persist(config: McpConfig): void {
    writeJsonFileAtomicSync(this.filePath, config, { secure: true })
    this.cache = { ...config }
  }

  get(): McpConfig {
    if (this.cache) return { ...this.cache }

    const raw = readJsonFileSync<Partial<McpConfig>>(this.filePath)
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const hasValidToken = typeof raw.token === 'string' && raw.token.trim().length >= 16
      const loaded: McpConfig = {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : false,
        port: normalizeMcpPort(raw.port, DEFAULT_MCP_PORT),
        token: hasValidToken ? raw.token!.trim() : generateMcpToken(),
        maskSensitive: typeof raw.maskSensitive === 'boolean' ? raw.maskSensitive : true,
        allowWakeIdleSession:
          typeof raw.allowWakeIdleSession === 'boolean' ? raw.allowWakeIdleSession : false,
        rateLimitEnabled:
          typeof raw.rateLimitEnabled === 'boolean' ? raw.rateLimitEnabled : true,
        maxOutputChars: clampMaxOutputChars(raw.maxOutputChars, DEFAULT_MCP_MAX_OUTPUT_CHARS)
      }
      this.cache = loaded
      if (!hasValidToken) {
        this.persist(loaded)
      }
      return { ...loaded }
    }

    const defaults = this.createDefaults()
    this.persist(defaults)
    return { ...defaults }
  }

  update(patch: McpConfigPatch): McpConfig {
    const current = this.get()
    const next: McpConfig = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
      port: patch.port !== undefined ? normalizeMcpPort(patch.port, current.port) : current.port,
      token: current.token,
      maskSensitive:
        typeof patch.maskSensitive === 'boolean' ? patch.maskSensitive : current.maskSensitive,
      allowWakeIdleSession:
        typeof patch.allowWakeIdleSession === 'boolean'
          ? patch.allowWakeIdleSession
          : current.allowWakeIdleSession,
      rateLimitEnabled:
        typeof patch.rateLimitEnabled === 'boolean'
          ? patch.rateLimitEnabled
          : current.rateLimitEnabled,
      maxOutputChars:
        patch.maxOutputChars !== undefined
          ? clampMaxOutputChars(patch.maxOutputChars, current.maxOutputChars)
          : current.maxOutputChars
    }
    this.persist(next)
    return { ...next }
  }

  regenerateToken(): McpConfig {
    const current = this.get()
    const next: McpConfig = {
      ...current,
      token: generateMcpToken()
    }
    this.persist(next)
    return { ...next }
  }
}
