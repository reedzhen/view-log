export interface CardBounds {
  left: number
  top: number
  width: number
  height: number
}

export interface SnowCapSpan {
  inset: number
  left: number
  right: number
  width: number
}

export interface SnowCapState {
  bins: Float32Array
  initialBins: Float32Array
  capBins: Float32Array
}

export interface SnowCapProfile {
  topPoints: Array<{ x: number; y: number }>
  bottomPoints: Array<{ x: number; y: number }>
}

export interface CardSnowHitResult {
  hit: boolean
  depositU: number | null
}

export const CARD_RADIUS_PX = 16
export const SNOW_BIN_STEP_PX = 2.5
export const MAX_SNOW_HEIGHT_PX = 8.5
export const MAX_SLOPE_PER_BIN = 1.65
export const SNOW_CAP_OVERHANG_PX = Math.ceil(MAX_SNOW_HEIGHT_PX) + 2
export const SNOW_CAP_BELOW_RIM_PX = 5
const SNOW_SETTLE_RATE_PER_SEC = 0.012

/** Deterministic Mulberry32 PRNG so static frost and snow ridge never jump on resize. */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Single source of truth for horizontal snow-cap bounds along the card top edge. */
export function getSnowCapSpan(card: CardBounds): SnowCapSpan {
  const safeWidth = Math.max(0, card.width)
  const inset = Math.min(CARD_RADIUS_PX * 0.55, safeWidth * 0.06)
  const width = Math.max(0, safeWidth - inset * 2)
  const left = card.left + inset
  return { inset, left, right: left + width, width }
}

/** Exact vertical drop of a rounded rectangle's top-corner arc at horizontal offset `localX`. */
export function computeCardCornerDrop(
  localX: number,
  cardWidth: number,
  radius = CARD_RADIUS_PX
): number {
  const effectiveR = Math.min(radius, cardWidth / 2)
  if (effectiveR <= 0) return 0
  const edgeDist = Math.min(localX, cardWidth - localX)
  if (edgeDist >= effectiveR) return 0
  const dx = effectiveR - Math.max(0, edgeDist)
  return effectiveR - Math.sqrt(Math.max(0, effectiveR * effectiveR - dx * dx))
}

export function relaxSnowSlope(bins: Float32Array, passes = 2): void {
  const n = bins.length
  if (n < 2) return
  for (let p = 0; p < passes; p++) {
    for (let i = 1; i < n - 1; i++) {
      const diffL = bins[i] - bins[i - 1]
      if (diffL > MAX_SLOPE_PER_BIN) {
        const shift = (diffL - MAX_SLOPE_PER_BIN) * 0.45
        bins[i] -= shift
        bins[i - 1] += shift
      }
      const diffR = bins[i] - bins[i + 1]
      if (diffR > MAX_SLOPE_PER_BIN) {
        const shift = (diffR - MAX_SLOPE_PER_BIN) * 0.45
        bins[i] -= shift
        bins[i + 1] += shift
      }
    }
  }
  bins[0] = 0
  bins[n - 1] = 0
}

/**
 * Simulate realistic wind-settled snow mounds along a horizontal ledge:
 * thin valleys close to the rim alternating with crisp, irregular micro-drifts,
 * plus per-bin local ceilings so prolonged snowfall never flattens into a straight bar.
 */
export function buildInitialSnowState(spanWidth: number): SnowCapState {
  const safeSpan = Math.max(0, spanWidth)
  const count = Math.max(64, Math.round(safeSpan / SNOW_BIN_STEP_PX))
  const initialBins = new Float32Array(count)
  const capBins = new Float32Array(count)
  const rng = createSeededRng(20261204)

  // Very thin continuous frost base so valleys dip close to the ledge like real powder snow
  for (let i = 1; i < count - 1; i++) {
    const u = i / (count - 1)
    const taper = Math.min(1, u / 0.025) * Math.min(1, (1 - u) / 0.025)
    initialBins[i] = (0.55 + rng() * 0.45) * taper
  }

  // Drop many small, sharp-peaked drifts without hitting the ceiling so no flat plateaus form
  const driftCount = Math.round(count * 0.34)
  for (let d = 0; d < driftCount; d++) {
    const center = 3 + rng() * (count - 6)
    const halfWidth = 1.4 + rng() * 3.2
    const peak = 0.65 + Math.pow(rng(), 1.65) * 3.1
    const start = Math.max(1, Math.floor(center - halfWidth))
    const end = Math.min(count - 2, Math.ceil(center + halfWidth))
    for (let i = start; i <= end; i++) {
      const dist = Math.abs(i - center) / halfWidth
      if (dist >= 1) continue
      const shape = Math.pow(1 - dist, 1.35)
      const u = i / (count - 1)
      const edgeCap =
        (MAX_SNOW_HEIGHT_PX - 1.5) * Math.min(1, u / 0.04) * Math.min(1, (1 - u) / 0.04)
      initialBins[i] = Math.min(edgeCap, initialBins[i] + peak * shape)
    }
  }

  relaxSnowSlope(initialBins, 2)

  // Per-bin local ceilings preserve natural ridge relief under indefinite snowfall
  for (let i = 1; i < count - 1; i++) {
    const u = i / (count - 1)
    const edgeFactor = Math.min(1, u / 0.045) * Math.min(1, (1 - u) / 0.045)
    const maxAtEdge = MAX_SNOW_HEIGHT_PX * edgeFactor
    const growthRoom = (1.1 + rng() * 1.65) * edgeFactor
    capBins[i] = Math.min(maxAtEdge, initialBins[i] + growthRoom)
  }

  return {
    bins: new Float32Array(initialBins),
    initialBins,
    capBins
  }
}

export function depositSnow(state: SnowCapState, u: number, amount: number): boolean {
  const { bins, capBins } = state
  const n = bins.length
  if (n < 6 || !Number.isFinite(u) || !Number.isFinite(amount) || amount <= 0) return false

  const clampedU = Math.max(0, Math.min(1, u))
  const center = Math.round(clampedU * (n - 1))
  let changed = false

  for (let offset = -3; offset <= 3; offset++) {
    const idx = center + offset
    if (idx <= 2 || idx >= n - 3) continue
    const cap = capBins[idx]
    if (cap <= 0 || bins[idx] >= cap - 1e-4) continue
    const dist = Math.abs(offset) / 3.5
    const falloff = Math.pow(Math.cos((dist * Math.PI) / 2), 1.6)
    const headroom = Math.max(0, 1 - bins[idx] / cap)
    const delta = amount * falloff * headroom
    if (delta > 1e-4) {
      bins[idx] = Math.min(cap, bins[idx] + delta)
      changed = true
    }
  }

  if (!changed) return false
  relaxSnowSlope(bins, 1)
  for (let i = 1; i < n - 1; i++) {
    if (bins[i] > capBins[i]) bins[i] = capBins[i]
  }
  return true
}

/** Gentle compaction back toward initial drifts so snow stays lively over long sessions. */
export function settleSnowBins(state: SnowCapState, dtSec: number): boolean {
  if (!Number.isFinite(dtSec) || dtSec <= 0) return false
  const { bins, initialBins } = state
  const step = SNOW_SETTLE_RATE_PER_SEC * dtSec
  let changed = false
  for (let i = 1; i < bins.length - 1; i++) {
    const excess = bins[i] - initialBins[i]
    if (excess > 0.01) {
      bins[i] = initialBins[i] + Math.max(0, excess - step)
      changed = true
    }
  }
  return changed
}

/**
 * Compute non-self-intersecting top ridge & corner-hugging bottom lip coordinates
 * in local cap-canvas space (`x` relative to `card.left`, `y` relative to `card.top - overhang`).
 */
export function computeSnowCapProfile(
  card: CardBounds,
  bins: Float32Array,
  rimOffsetY = SNOW_CAP_OVERHANG_PX
): SnowCapProfile {
  const span = getSnowCapSpan(card)
  const n = bins.length
  if (span.width <= 24 || n < 4) {
    return { topPoints: [], bottomPoints: [] }
  }

  const topPoints: Array<{ x: number; y: number }> = new Array(n)
  const bottomPoints: Array<{ x: number; y: number }> = new Array(n)

  for (let i = 0; i < n; i++) {
    const u = i / (n - 1)
    const localX = span.inset + u * span.width
    const rimY = rimOffsetY + computeCardCornerDrop(localX, card.width)
    const lipTaper = Math.min(1, u / 0.04) * Math.min(1, (1 - u) / 0.04)
    const snowHeight = Math.max(0, bins[i])
    topPoints[i] = { x: localX, y: rimY - snowHeight }
    bottomPoints[i] = { x: localX, y: rimY + 1.25 * lipTaper }
  }

  return { topPoints, bottomPoints }
}

/** Whether a point lies inside the card rectangle (plus optional top snow-cap headroom). */
export function isInsideCardBounds(
  x: number,
  y: number,
  card: CardBounds | null,
  padTop = MAX_SNOW_HEIGHT_PX
): boolean {
  if (!card || card.width <= 0 || card.height <= 0) return false
  return (
    x >= card.left &&
    x <= card.left + card.width &&
    y >= card.top - padTop &&
    y <= card.top + card.height
  )
}

/**
 * Determine whether a falling snowflake hits the card's top rim or accumulated snow cap.
 * Covers the full card width (including rounded top-corner shoulders) and compares `prevY`
 * against the corner-adjusted card rim rather than a single bin's `surfaceY` so horizontal
 * wind drift from a valley into an adjacent taller drift never tunnels through the snow cap.
 */
export function resolveCardSnowHit(
  prevY: number,
  x: number,
  y: number,
  card: CardBounds,
  bins: Float32Array
): CardSnowHitResult {
  if (
    card.width <= 0 ||
    card.height <= 0 ||
    !Number.isFinite(prevY) ||
    !Number.isFinite(x) ||
    !Number.isFinite(y)
  ) {
    return { hit: false, depositU: null }
  }
  if (x < card.left || x > card.left + card.width) {
    return { hit: false, depositU: null }
  }

  const localX = x - card.left
  const rimY = card.top + computeCardCornerDrop(localX, card.width)
  const span = getSnowCapSpan(card)

  let surfaceY = rimY
  let depositU: number | null = null
  if (span.width > 24 && bins.length >= 2 && x >= span.left && x <= span.right) {
    const u = (x - span.left) / span.width
    const binIdx = Math.max(0, Math.min(bins.length - 1, Math.round(u * (bins.length - 1))))
    surfaceY = rimY - Math.max(0, bins[binIdx])
    depositU = u
  }

  if (prevY <= rimY + 4 && y >= surfaceY - 1) {
    return { hit: true, depositU }
  }
  return { hit: false, depositU: null }
}
