import type { DateGroup } from './types'

export const CANCELLED_SUPERSEDED_MSG = 'Remote command superseded by newer request'
export const CANCELLED_CLOSED_MSG = 'Remote command cancelled because connection closed'
/** Directory filter value meaning "files directly under the log root". */
export const GLOBAL_SEARCH_ROOT_DIR = '__ROOT__'

export const MCP_TOOL_NAMES = [
  'viewlog_get_status',
  'viewlog_list_files',
  'viewlog_analyze_file',
  'viewlog_search',
  'viewlog_read_context',
  'viewlog_trace',
  'viewlog_resolve_code_location'
] as const

/**
 * Safely parse and clamp an integer within `[min, max]`, preserving explicit `0`
 * (unlike `Number(v) || fallback`) and falling back only when input is missing/non-finite.
 */
export function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined || value === null || value === '') {
    return Math.min(max, Math.max(min, Math.floor(fallback)))
  }
  const num = Number(value)
  if (!Number.isFinite(num)) {
    return Math.min(max, Math.max(min, Math.floor(fallback)))
  }
  return Math.min(max, Math.max(min, Math.floor(num)))
}

/**
 * Returns true when `text` contains any Unicode character with distinct upper/lower case forms.
 * Strings without case-foldable characters (e.g. pure CJK, digits, symbols) can safely use
 * exact byte/substring matching even when case-insensitivity is requested.
 */
export function hasCaseFoldableChars(text: string): boolean {
  return text.toLowerCase() !== text.toUpperCase()
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function formatLocalYmd(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function formatLocalHms(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

export function formatLocalDateTime(ms: number, includeMs = false): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return ''
  const base = `${formatLocalYmd(d)} ${formatLocalHms(d)}`
  return includeMs ? `${base}.${String(d.getMilliseconds()).padStart(3, '0')}` : base
}

function parseYmdToUtcMs(ymd: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd)
  if (!m) return null
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

/**
 * Filter date-sorted (newest-first) DateGroups to the latest `days` window.
 * Anchors at today (local calendar date), or falls back to `groups[0].date` when inspecting
 * historical archive folders whose newest log is already outside the `days` window.
 */
export function filterDateGroupsByDays(
  groups: readonly DateGroup[],
  days: number,
  now: Date = new Date()
): DateGroup[] {
  if (groups.length === 0) return []
  const safeDays = Math.max(1, Math.floor(days))
  const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const latestFileUtc = parseYmdToUtcMs(groups[0].date)
  const anchorUtc =
    latestFileUtc !== null && todayUtc - latestFileUtc >= safeDays * 86_400_000
      ? latestFileUtc
      : todayUtc
  const cutoffUtc = anchorUtc - (safeDays - 1) * 86_400_000

  return groups.filter((g) => {
    const ts = parseYmdToUtcMs(g.date)
    return ts !== null && ts >= cutoffUtc
  })
}

export function matchesGlobalSearchDir(fileDir: string, filter: string): boolean {
  return !filter || fileDir === (filter === GLOBAL_SEARCH_ROOT_DIR ? '' : filter)
}
