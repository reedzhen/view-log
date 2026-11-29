import { pickLocaleText, type Locale } from './locale'
import { formatLocalDateTime } from './utils'

export interface QuickDecodeResult {
  kind: 'jwt' | 'timestamp' | 'url' | 'base64'
  badge: string
  preview: string
  copyValue: string
}

const JWT_RE = /^([A-Za-z0-9_-]{8,})\.([A-Za-z0-9_-]{8,})(?:\.([A-Za-z0-9_-]*))?$/
const UNIX_SEC_RE = /^1\d{9}$/
const UNIX_MS_RE = /^1\d{12}$/
const URL_PCT_RE = /%[0-9A-Fa-f]{2}/
const BASE64_RE = /^[A-Za-z0-9+/_-]+={0,2}$/

function decodeBase64ToUtf8(input: string, urlSafe: boolean): string | null {
  let normalized = urlSafe ? input.replace(/-/g, '+').replace(/_/g, '/') : input
  const mod = normalized.length % 4
  if (mod === 1) return null
  if (mod > 0) {
    normalized += '='.repeat(4 - mod)
  }
  try {
    const binary = atob(normalized)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i)
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function isMostlyPrintableText(text: string): boolean {
  if (!text || text.length === 0) return false
  let printable = 0
  let nonSpace = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0xfffd) return false
    if (code === 9 || code === 10 || code === 13 || code === 32) {
      printable++
      continue
    }
    if ((code >= 0x21 && code <= 0x7e) || code >= 0xa0) {
      printable++
      nonSpace++
    }
  }
  return nonSpace > 0 && printable / text.length >= 0.95
}

function formatRelativeDuration(diffMs: number, locale?: Locale): string {
  const future = diffMs > 0
  const absSec = Math.floor(Math.abs(diffMs) / 1000)
  if (absSec < 60) {
    return future
      ? pickLocaleText(`${absSec} 秒后`, `in ${absSec}s`, locale)
      : pickLocaleText(`${absSec} 秒前`, `${absSec}s ago`, locale)
  }
  const absMin = Math.floor(absSec / 60)
  if (absMin < 60) {
    return future
      ? pickLocaleText(`${absMin} 分钟后`, `in ${absMin}m`, locale)
      : pickLocaleText(`${absMin} 分钟前`, `${absMin}m ago`, locale)
  }
  const absHours = Math.floor(absMin / 60)
  if (absHours < 48) {
    return future
      ? pickLocaleText(`${absHours} 小时后`, `in ${absHours}h`, locale)
      : pickLocaleText(`${absHours} 小时前`, `${absHours}h ago`, locale)
  }
  const absDays = Math.floor(absHours / 24)
  return future
    ? pickLocaleText(`${absDays} 天后`, `in ${absDays}d`, locale)
    : pickLocaleText(`${absDays} 天前`, `${absDays}d ago`, locale)
}

function tryDecodeJwt(raw: string, nowMs: number, locale?: Locale): QuickDecodeResult | null {
  const m = JWT_RE.exec(raw)
  if (!m) return null
  const headerStr = decodeBase64ToUtf8(m[1], true)
  const payloadStr = decodeBase64ToUtf8(m[2], true)
  if (!headerStr || !payloadStr) return null

  let header: Record<string, unknown>
  let payload: Record<string, unknown>
  try {
    const h = JSON.parse(headerStr) as unknown
    const p = JSON.parse(payloadStr) as unknown
    if (!h || typeof h !== 'object' || Array.isArray(h)) return null
    if (!p || typeof p !== 'object' || Array.isArray(p)) return null
    header = h as Record<string, unknown>
    payload = p as Record<string, unknown>
  } catch {
    return null
  }
  if (!('alg' in header) && !('typ' in header)) return null

  const parts: string[] = []
  const subject = payload.sub ?? payload.uid ?? payload.userId ?? payload.user_id ?? payload.iss
  if (typeof subject === 'string' || typeof subject === 'number') {
    parts.push(`sub=${String(subject)}`)
  }
  if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
    const expMs = payload.exp > 1e12 ? payload.exp : payload.exp * 1000
    const diff = expMs - nowMs
    const rel = formatRelativeDuration(diff, locale)
    parts.push(
      diff < 0
        ? pickLocaleText(`exp 已过期 (${rel})`, `exp expired (${rel})`, locale)
        : pickLocaleText(`exp 有效 (${rel})`, `exp valid (${rel})`, locale)
    )
  }

  const prettyPayload = JSON.stringify(payload, null, 2)
  const preview =
    parts.length > 0 ? parts.join(' · ') : JSON.stringify(payload).slice(0, 96)

  return {
    kind: 'jwt',
    badge: 'JWT',
    preview,
    copyValue: prettyPayload
  }
}

function tryDecodeTimestamp(raw: string, nowMs: number, locale?: Locale): QuickDecodeResult | null {
  let ms: number | null = null
  let includeMs = false
  if (UNIX_SEC_RE.test(raw)) {
    ms = Number(raw) * 1000
  } else if (UNIX_MS_RE.test(raw)) {
    ms = Number(raw)
    includeMs = true
  }
  if (ms === null) return null
  const formatted = formatLocalDateTime(ms, includeMs)
  if (!formatted) return null

  const rel = formatRelativeDuration(ms - nowMs, locale)
  return {
    kind: 'timestamp',
    badge: includeMs ? 'Epoch ms' : 'Epoch s',
    preview: `${formatted} (${rel})`,
    copyValue: formatted
  }
}

function tryDecodeUrl(raw: string): QuickDecodeResult | null {
  if (!URL_PCT_RE.test(raw)) return null
  try {
    const decoded = decodeURIComponent(raw)
    if (decoded === raw || !isMostlyPrintableText(decoded)) return null
    return {
      kind: 'url',
      badge: 'URL',
      preview: decoded.length > 100 ? `${decoded.slice(0, 97)}...` : decoded,
      copyValue: decoded
    }
  } catch {
    return null
  }
}

function tryDecodeBase64(raw: string): QuickDecodeResult | null {
  if (raw.length < 8 || raw.length > 1024) return null
  if (!BASE64_RE.test(raw)) return null
  if (raw.length % 4 !== 0 && !raw.includes('=')) return null

  // Require at least 2 character classes so ordinary English identifiers (e.g. `Database`, `Password`) don't false-positive
  let classes = 0
  if (/[A-Z]/.test(raw)) classes++
  if (/[a-z]/.test(raw)) classes++
  if (/[0-9]/.test(raw)) classes++
  if (/[+/_=-]/.test(raw)) classes++
  if (classes < 2) return null

  // Avoid matching plain hex IDs / hashes (e.g. 32-char traceIds)
  if (/^[0-9a-fA-F]+$/.test(raw)) return null

  const decoded = decodeBase64ToUtf8(raw, raw.includes('-') || raw.includes('_'))
  if (!decoded || decoded === raw || !isMostlyPrintableText(decoded)) return null

  const singleLine = decoded.replace(/\s+/g, ' ').trim()
  return {
    kind: 'base64',
    badge: 'Base64',
    preview: singleLine.length > 100 ? `${singleLine.slice(0, 97)}...` : singleLine,
    copyValue: decoded
  }
}

/**
 * Attempt local-only, zero-dependency inline decoding on a user-selected log substring.
 * Priority: JWT -> Unix Timestamp (10/13 digits) -> URL encoding -> Base64.
 */
export function tryQuickDecode(
  selectedText: string,
  options?: { nowMs?: number; locale?: Locale }
): QuickDecodeResult | null {
  const raw = selectedText.trim().replace(/^["'`]+|["'`,;]+$/g, '')
  if (raw.length < 4 || raw.length > 2048 || /\s/.test(raw)) return null
  const nowMs = options?.nowMs ?? Date.now()
  const locale = options?.locale

  return (
    tryDecodeJwt(raw, nowMs, locale) ??
    tryDecodeTimestamp(raw, nowMs, locale) ??
    tryDecodeUrl(raw) ??
    tryDecodeBase64(raw)
  )
}
