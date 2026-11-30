export const DEFAULT_SIDEBAR_WIDTH = 264
export const MIN_SIDEBAR_WIDTH = 240
export const MAX_SIDEBAR_WIDTH = 480
const MIN_MAIN_CONTENT_WIDTH = 420
const SIDEBAR_WIDTH_STORAGE_KEY = 'viewlog-sidebar-width'

export function getEffectiveMaxSidebarWidth(windowWidth: number): number {
  if (!Number.isFinite(windowWidth) || windowWidth <= 0) {
    return MAX_SIDEBAR_WIDTH
  }
  return Math.max(
    MIN_SIDEBAR_WIDTH,
    Math.min(MAX_SIDEBAR_WIDTH, Math.floor(windowWidth - MIN_MAIN_CONTENT_WIDTH))
  )
}

export function clampSidebarWidth(width: number, windowWidth?: number): number {
  const safe = Number.isFinite(width) ? Math.round(width) : DEFAULT_SIDEBAR_WIDTH
  const max =
    windowWidth !== undefined ? getEffectiveMaxSidebarWidth(windowWidth) : MAX_SIDEBAR_WIDTH
  return Math.min(max, Math.max(MIN_SIDEBAR_WIDTH, safe))
}

interface SimpleStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export function loadSavedSidebarWidth(): number {
  try {
    const storage = (globalThis as { localStorage?: SimpleStorage }).localStorage
    const raw = storage?.getItem(SIDEBAR_WIDTH_STORAGE_KEY)
    if (!raw) return DEFAULT_SIDEBAR_WIDTH
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? clampSidebarWidth(parsed) : DEFAULT_SIDEBAR_WIDTH
  } catch {
    return DEFAULT_SIDEBAR_WIDTH
  }
}

export function saveSidebarWidth(width: number): void {
  try {
    const storage = (globalThis as { localStorage?: SimpleStorage }).localStorage
    storage?.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampSidebarWidth(width)))
  } catch {
    // ignore storage failures
  }
}

export interface DialogOffset {
  x: number
  y: number
}

/**
 * Clamp a centered floating dialog's (x, y) translation offset so its top drag handle
 * always stays reachable inside the viewport.
 */
export function clampFloatingDialogOffset(
  offset: DialogOffset,
  dialogSize: { width: number; height: number },
  viewportSize: { width: number; height: number },
  topInset = 8
): DialogOffset {
  const { width: dw, height: dh } = dialogSize
  const { width: vw, height: vh } = viewportSize
  if (dw <= 0 || dh <= 0 || vw <= 0 || vh <= 0) {
    return { x: 0, y: 0 }
  }

  const baseLeft = (vw - dw) / 2
  const baseTop = (vh - dh) / 2
  const minVisibleX = Math.min(120, dw, vw)
  const minVisibleHeader = Math.min(48, dh, vh)

  const minX = minVisibleX - baseLeft - dw
  const maxX = vw - minVisibleX - baseLeft
  const clampedX = minX <= maxX ? Math.min(maxX, Math.max(minX, offset.x)) : 0

  const effectiveTopInset = Math.max(0, Math.min(topInset, Math.max(0, vh - minVisibleHeader)))
  const minY = effectiveTopInset - baseTop
  const maxY = Math.max(minY, vh - minVisibleHeader - baseTop)
  const clampedY = Math.min(maxY, Math.max(minY, offset.y))

  return {
    x: Math.round(clampedX),
    y: Math.round(clampedY)
  }
}
