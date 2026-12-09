import { getEntryRawText } from './logEntry'
import type { LogEntry, LogLevel } from './types'

export interface SentinelConfig {
  enabled: boolean
  keyword: string
  isRegex: boolean
  levels: LogLevel[]
  sound: boolean
}

export interface SentinelHit {
  id: string
  entryId: string
  time: string
  level: LogLevel
  summary: string
}

export const DEFAULT_SENTINEL_CONFIG: SentinelConfig = {
  enabled: false,
  keyword: '',
  isRegex: false,
  levels: ['ERRO'],
  sound: true
}

/**
 * Reset active watch rules when leaving Live Tail while keeping the user's sound preference.
 */
export function resetSentinelConfig(prev: SentinelConfig): SentinelConfig {
  return {
    ...DEFAULT_SENTINEL_CONFIG,
    levels: [...DEFAULT_SENTINEL_CONFIG.levels],
    sound: prev.sound
  }
}

/**
 * Pure predicate returning log entries that trigger the Tail Sentinel rule.
 */
export function matchSentinelEntries(entries: LogEntry[], config: SentinelConfig): LogEntry[] {
  if (!config.enabled || entries.length === 0) return []
  const kw = config.keyword.trim()
  const levels = config.levels

  if (levels.length === 0 && !kw) return []

  let regex: RegExp | null = null
  if (kw && config.isRegex) {
    try {
      regex = new RegExp(kw, 'i')
    } catch {
      return []
    }
  }
  const lowerKw = kw.toLowerCase()

  return entries.filter((entry) => {
    if (levels.length > 0 && !levels.includes(entry.level)) {
      return false
    }
    if (!kw) return true
    const fullText = getEntryRawText(entry)
    if (regex) return regex.test(fullText)
    return fullText.toLowerCase().includes(lowerKw)
  })
}

export function formatSentinelSummary(entry: LogEntry): string {
  if (entry.http) {
    const parts = [entry.http.method, entry.http.path, entry.http.bizMessage].filter(Boolean)
    return parts.join(' ').slice(0, 120)
  }
  return (entry.message || entry.rawHeader || '').trim().slice(0, 120)
}
