import { execFileSync, spawnSync } from 'child_process'
import path from 'path'
import { fileURLToPath } from 'url'

export const DEFAULT_LOCAL_MAC_IDENTITY = 'ViewLog Local Dev'

const VALID_IDENTITY_RE = /^\s*\d+\)\s+[0-9A-F]{40}\s+"([^"]+)"/i
const APPLE_CERT_PREFIX_RE =
  /^(?:Developer ID Application|Developer ID Installer|Apple Distribution|Apple Development|Mac Developer|3rd Party Mac Developer Application|3rd Party Mac Developer Installer)\b/i

export function parseValidCodesignIdentities(securityOutput) {
  const seen = new Set()
  const identities = []
  for (const line of String(securityOutput ?? '').split(/\r?\n/)) {
    const match = VALID_IDENTITY_RE.exec(line)
    if (!match) continue
    const name = match[1].trim()
    if (name && !seen.has(name)) {
      seen.add(name)
      identities.push(name)
    }
  }
  return identities
}

export function listValidCodesignIdentities(platform = process.platform) {
  if (platform !== 'darwin') return []
  try {
    const output = execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return parseValidCodesignIdentities(output)
  } catch {
    return []
  }
}

export function resolveMacSignOptions({ env = process.env, validIdentities = [] } = {}) {
  const explicit = (env.VIEWLOG_MAC_IDENTITY ?? env.CSC_NAME ?? '').trim()
  if (explicit === '-') {
    return { identity: '-', source: 'env' }
  }
  if (explicit.length > 0) {
    const matchedValid = validIdentities.find((name) => name.includes(explicit))
    const isAppleCert =
      APPLE_CERT_PREFIX_RE.test(explicit) ||
      (matchedValid ? APPLE_CERT_PREFIX_RE.test(matchedValid) : false)
    return isAppleCert
      ? { identity: explicit, source: 'env' }
      : { identity: explicit, timestamp: 'none', source: 'env' }
  }

  if (env.CI !== 'true') {
    const targetLower = DEFAULT_LOCAL_MAC_IDENTITY.toLowerCase()
    const matched = validIdentities.find((name) => name.toLowerCase() === targetLower)
    if (matched) {
      return { identity: matched, timestamp: 'none', source: 'local-cert' }
    }
  }

  return { identity: '-', source: 'ad-hoc' }
}

export function buildElectronBuilderMacArgs(target, signOptions) {
  if (target !== 'dir' && target !== 'dmg') {
    throw new Error(`Unsupported macOS packaging target "${target}". Expected "dir" or "dmg".`)
  }
  const args = ['--mac', target, '--arm64', '--publish', 'never']
  if (signOptions.identity && signOptions.identity !== '-') {
    args.push(`-c.mac.identity=${signOptions.identity}`)
    if (signOptions.timestamp) {
      args.push(`-c.mac.timestamp=${signOptions.timestamp}`)
    }
  }
  return args
}

function runCli() {
  const target = process.argv[2] ?? 'dir'
  const validIdentities = listValidCodesignIdentities()
  const signOptions = resolveMacSignOptions({ env: process.env, validIdentities })
  const args = buildElectronBuilderMacArgs(target, signOptions)

  if (signOptions.identity !== '-') {
    const tsHint = signOptions.timestamp ? ` (timestamp=${signOptions.timestamp})` : ''
    console.log(`[package:mac] Signing with certificate "${signOptions.identity}"${tsHint}`)
  } else if (signOptions.source === 'env') {
    console.log('[package:mac] Using ad-hoc signing ("-") per environment override.')
  } else {
    console.log(
      `[package:mac] No local "${DEFAULT_LOCAL_MAC_IDENTITY}" certificate found; using ad-hoc signing ("-").`
    )
  }

  const binPath = path.resolve(process.cwd(), 'node_modules/.bin/electron-builder')
  const result = spawnSync(binPath, args, { stdio: 'inherit' })
  if (result.error) {
    throw result.error
  }
  process.exit(result.status ?? 1)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli()
}
