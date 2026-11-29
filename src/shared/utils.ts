export const CANCELLED_SUPERSEDED_MSG = 'Remote command superseded by newer request'
export const CANCELLED_CLOSED_MSG = 'Remote command cancelled because connection closed'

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
