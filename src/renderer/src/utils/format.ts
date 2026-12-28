import { formatLocalYmd } from '../../../shared/utils'

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export function getTodayYesterdayYmd(now: Date = new Date()): {
  today: string
  yesterday: string
} {
  const today = formatLocalYmd(now)
  const yesterdayDate = new Date(now)
  yesterdayDate.setDate(now.getDate() - 1)
  return { today, yesterday: formatLocalYmd(yesterdayDate) }
}

export function formatFriendlyDate(
  dateStr: string,
  labels: { today: string; yesterday: string } = { today: '今天', yesterday: '昨天' },
  refDates?: { today: string; yesterday: string }
): { label: string; tag?: string } {
  const { today, yesterday } = refDates ?? getTodayYesterdayYmd()

  if (dateStr === today) return { label: dateStr, tag: labels.today }
  if (dateStr === yesterday) return { label: dateStr, tag: labels.yesterday }
  return { label: dateStr }
}

export function cleanIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').trim()
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fallback below when document focus or permissions reject async clipboard API
  }
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    textarea.style.pointerEvents = 'none'
    document.body.appendChild(textarea)
    textarea.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(textarea)
    return ok
  } catch {
    return false
  }
}
