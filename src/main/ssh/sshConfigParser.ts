import fs from 'fs'
import os from 'os'
import path from 'path'
import type { SshConfigHostEntry } from '../../shared/types'

interface RawHostBlock {
  patterns: string[]
  hostName?: string
  port?: number
  user?: string
  identityFile?: string
  proxyJump?: string
}

function getDefaultSshUser(): string {
  try {
    return os.userInfo().username || 'root'
  } catch {
    return 'root'
  }
}

export function expandTilde(inputPath: string, homeDir = os.homedir()): string {
  const trimmed = inputPath.trim().replace(/^["']|["']$/g, '')
  if (trimmed === '~') return homeDir
  const m = /^(?:~|%USERPROFILE%)[/\\](.*)$/i.exec(trimmed)
  if (m) {
    const segs = m[1].replace(/\\/g, '/').split('/')
    return /^[A-Za-z]:\\/.test(homeDir)
      ? path.win32.join(homeDir, ...segs)
      : path.join(homeDir, ...segs)
  }
  return trimmed
}

function parseProxyJumpSpec(
  spec: string,
  aliasMap: Map<string, SshConfigHostEntry>,
  defaultUser: string
): SshConfigHostEntry['resolvedJumpHost'] | undefined {
  // Support single or first hop in comma-separated ProxyJump (e.g. "bastion" or "ops@1.2.3.4:2222")
  const firstHop = spec.split(',')[0]?.trim()
  if (!firstHop || firstHop.toLowerCase() === 'none') return undefined

  const aliased = aliasMap.get(firstHop)
  if (aliased) {
    return {
      host: aliased.host,
      port: aliased.port,
      username: aliased.username,
      identityFile: aliased.identityFile
    }
  }

  // Parse [user@]host[:port] (including bracketed IPv6 like `[::1]:2222`)
  let user = ''
  let rest = firstHop
  const atIdx = rest.indexOf('@')
  if (atIdx !== -1) {
    user = rest.slice(0, atIdx).trim()
    rest = rest.slice(atIdx + 1).trim()
  }

  let host = rest
  let port = 22
  let explicitPort = false
  const ipv6Bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest)
  if (ipv6Bracket) {
    host = ipv6Bracket[1]
    if (ipv6Bracket[2]) {
      const p = Number(ipv6Bracket[2])
      if (Number.isInteger(p) && p > 0 && p <= 65535) {
        port = p
        explicitPort = true
      }
    }
  } else {
    const firstColon = rest.indexOf(':')
    const lastColon = rest.lastIndexOf(':')
    if (firstColon !== -1 && firstColon === lastColon) {
      const maybePort = Number(rest.slice(lastColon + 1))
      if (Number.isInteger(maybePort) && maybePort > 0 && maybePort <= 65535) {
        host = rest.slice(0, lastColon)
        port = maybePort
        explicitPort = true
      }
    }
  }

  if (!host) return undefined
  const hostAliased = aliasMap.get(host)
  if (hostAliased) {
    return {
      host: hostAliased.host,
      port: explicitPort ? port : hostAliased.port,
      username: user || hostAliased.username,
      identityFile: hostAliased.identityFile
    }
  }

  return {
    host,
    port,
    username: user || defaultUser
  }
}

/**
 * Parse OpenSSH config text into concrete (non-wildcard) Host entries,
 * expanding `~` paths and resolving ProxyJump aliases when defined in the same config.
 */
export function parseSshConfigText(
  text: string,
  homeDir = os.homedir(),
  defaultUser = getDefaultSshUser()
): SshConfigHostEntry[] {
  const blocks: RawHostBlock[] = []
  let current: RawHostBlock | null = null
  let globalDefaults: Omit<RawHostBlock, 'patterns'> = {}

  for (const rawLine of text.split(/\r?\n/)) {
    const noComment = rawLine.replace(/(?:^|\s)#.*$/, '').trim()
    if (!noComment) continue

    const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/.exec(noComment)
    if (!match) continue

    const directive = match[1].toLowerCase()
    const value = match[2].trim()

    if (directive === 'host') {
      const patterns = value.split(/\s+/).filter(Boolean)
      current = { patterns }
      blocks.push(current)
      continue
    }

    if (directive === 'match') {
      // Stop applying subsequent directives to previous Host block
      current = null
      continue
    }

    const target = current ?? globalDefaults
    switch (directive) {
      case 'hostname':
        if (!target.hostName) target.hostName = value.replace(/^["']|["']$/g, '')
        break
      case 'port': {
        const parsed = Number(value)
        if (!target.port && Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
          target.port = parsed
        }
        break
      }
      case 'user':
        if (!target.user) target.user = value.replace(/^["']|["']$/g, '')
        break
      case 'identityfile':
        if (!target.identityFile) target.identityFile = expandTilde(value, homeDir)
        break
      case 'proxyjump':
        if (!target.proxyJump) target.proxyJump = value.replace(/^["']|["']$/g, '')
        break
      default:
        break
    }
  }

  // Merge wildcard `*` block defaults into globalDefaults
  for (const block of blocks) {
    if (block.patterns.includes('*')) {
      globalDefaults = {
        user: globalDefaults.user ?? block.user,
        port: globalDefaults.port ?? block.port,
        identityFile: globalDefaults.identityFile ?? block.identityFile,
        proxyJump: globalDefaults.proxyJump ?? block.proxyJump
      }
    }
  }

  const entries: SshConfigHostEntry[] = []
  const seenAliases = new Set<string>()

  for (const block of blocks) {
    for (const alias of block.patterns) {
      if (alias.includes('*') || alias.includes('?') || alias.startsWith('!')) continue
      if (seenAliases.has(alias)) continue
      seenAliases.add(alias)

      const host = block.hostName || alias
      const port = block.port ?? globalDefaults.port ?? 22
      const username = block.user ?? globalDefaults.user ?? defaultUser
      const identityFile = block.identityFile ?? globalDefaults.identityFile
      const proxyJump = block.proxyJump ?? globalDefaults.proxyJump

      entries.push({
        alias,
        host,
        port,
        username,
        identityFile,
        proxyJump: proxyJump && proxyJump.toLowerCase() !== 'none' ? proxyJump : undefined
      })
    }
  }

  const aliasMap = new Map<string, SshConfigHostEntry>()
  for (const entry of entries) {
    aliasMap.set(entry.alias, entry)
  }

  for (const entry of entries) {
    if (entry.proxyJump) {
      entry.resolvedJumpHost = parseProxyJumpSpec(entry.proxyJump, aliasMap, defaultUser)
    }
  }

  return entries
}

/**
 * Read and parse user's ~/.ssh/config safely (returns [] if missing or unreadable).
 */
export function loadLocalSshConfig(configPath?: string): SshConfigHostEntry[] {
  const homeDir = os.homedir()
  const target = configPath ?? path.join(homeDir, '.ssh', 'config')
  try {
    if (!fs.existsSync(target)) return []
    const text = fs.readFileSync(target, 'utf8')
    return parseSshConfigText(text, homeDir)
  } catch {
    return []
  }
}
