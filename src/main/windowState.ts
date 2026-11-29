import {
  readJsonFileSync,
  writeJsonFileAtomicAsync,
  writeJsonFileAtomicSync
} from './jsonStore'

export const DEFAULT_WINDOW_WIDTH = 1360
export const DEFAULT_WINDOW_HEIGHT = 860
export const MIN_WINDOW_WIDTH = 680
export const MIN_WINDOW_HEIGHT = 480

export interface WindowRect {
  x: number
  y: number
  width: number
  height: number
}

export interface SavedWindowState {
  width: number
  height: number
  x?: number
  y?: number
  isMaximized?: boolean
}

export interface ResolvedWindowBounds {
  width: number
  height: number
  x?: number
  y?: number
  isMaximized: boolean
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min
  return Math.min(max, Math.max(min, value))
}

function overlapArea(a: WindowRect, b: WindowRect): { width: number; height: number } {
  const left = Math.max(a.x, b.x)
  const right = Math.min(a.x + a.width, b.x + b.width)
  const top = Math.max(a.y, b.y)
  const bottom = Math.min(a.y + a.height, b.y + b.height)
  return {
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top)
  }
}

export function resolveInitialWindowBounds(
  saved: SavedWindowState | null | undefined,
  displayWorkAreas: WindowRect[],
  primaryWorkArea: WindowRect
): ResolvedWindowBounds {
  const safePrimary: WindowRect = {
    x: Number.isFinite(primaryWorkArea.x) ? Math.round(primaryWorkArea.x) : 0,
    y: Number.isFinite(primaryWorkArea.y) ? Math.round(primaryWorkArea.y) : 0,
    width: Math.max(320, Math.round(primaryWorkArea.width || DEFAULT_WINDOW_WIDTH)),
    height: Math.max(240, Math.round(primaryWorkArea.height || DEFAULT_WINDOW_HEIGHT))
  }

  const areas = displayWorkAreas.length > 0 ? displayWorkAreas : [safePrimary]

  if (
    !saved ||
    !Number.isFinite(saved.width) ||
    !Number.isFinite(saved.height) ||
    saved.width <= 0 ||
    saved.height <= 0
  ) {
    return {
      width: Math.min(DEFAULT_WINDOW_WIDTH, safePrimary.width),
      height: Math.min(DEFAULT_WINDOW_HEIGHT, safePrimary.height),
      isMaximized: false
    }
  }

  const isMaximized = Boolean(saved.isMaximized)
  const hasPosition = Number.isFinite(saved.x) && Number.isFinite(saved.y)

  if (hasPosition) {
    const candidate: WindowRect = {
      x: Math.round(saved.x!),
      y: Math.round(saved.y!),
      width: Math.round(saved.width),
      height: Math.round(saved.height)
    }

    // Find the display with the largest visible overlap so unplugged monitors never strand windows off-screen
    let bestArea: WindowRect | null = null
    let bestOverlapScore = 0
    for (const area of areas) {
      const ov = overlapArea(candidate, area)
      if (ov.width >= 120 && ov.height >= 80) {
        const score = ov.width * ov.height
        if (score > bestOverlapScore) {
          bestOverlapScore = score
          bestArea = area
        }
      }
    }

    if (bestArea) {
      const minW = Math.min(MIN_WINDOW_WIDTH, bestArea.width)
      const minH = Math.min(MIN_WINDOW_HEIGHT, bestArea.height)
      const width = clamp(candidate.width, minW, bestArea.width)
      const height = clamp(candidate.height, minH, bestArea.height)
      const x = clamp(candidate.x, bestArea.x, bestArea.x + bestArea.width - width)
      const y = clamp(candidate.y, bestArea.y, bestArea.y + bestArea.height - height)
      return { width, height, x, y, isMaximized }
    }
  }

  // Fallback to primary display centered (omit x/y so Electron centers cleanly)
  const minW = Math.min(MIN_WINDOW_WIDTH, safePrimary.width)
  const minH = Math.min(MIN_WINDOW_HEIGHT, safePrimary.height)
  return {
    width: clamp(Math.round(saved.width), minW, safePrimary.width),
    height: clamp(Math.round(saved.height), minH, safePrimary.height),
    isMaximized
  }
}

export function loadWindowState(filePath: string): SavedWindowState | null {
  const parsed = readJsonFileSync<Partial<SavedWindowState>>(filePath)
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof parsed.width !== 'number' ||
    typeof parsed.height !== 'number'
  ) {
    return null
  }
  return {
    width: parsed.width,
    height: parsed.height,
    x: typeof parsed.x === 'number' ? parsed.x : undefined,
    y: typeof parsed.y === 'number' ? parsed.y : undefined,
    isMaximized: Boolean(parsed.isMaximized)
  }
}

export function saveWindowState(filePath: string, state: SavedWindowState): void {
  try {
    writeJsonFileAtomicSync(filePath, state)
  } catch {
    // ignore persistence failures
  }
}

export async function saveWindowStateAsync(
  filePath: string,
  state: SavedWindowState
): Promise<void> {
  try {
    await writeJsonFileAtomicAsync(filePath, state)
  } catch {
    // ignore persistence failures
  }
}
