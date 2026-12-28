import { useEffect, useRef, type RefObject } from 'react'
import {
  MAX_SNOW_HEIGHT_PX,
  SNOW_CAP_BELOW_RIM_PX,
  SNOW_CAP_OVERHANG_PX,
  buildInitialSnowState,
  computeSnowCapProfile,
  createSeededRng,
  depositSnow,
  getSnowCapSpan,
  isInsideCardBounds,
  resolveCardSnowHit,
  settleSnowBins,
  type CardBounds,
  type SnowCapState
} from './snowfallPhysics'

interface SnowfallBackdropProps {
  resolvedMode: 'light' | 'dark'
  cardRef: RefObject<HTMLElement | null>
  paused?: boolean
}

interface CardFrostOverlayProps {
  resolvedMode: 'light' | 'dark'
}

interface Snowflake {
  x: number
  y: number
  radius: number
  layer: 0 | 1 | 2
  vy: number
  vxBase: number
  swayAmp: number
  swaySpeed: number
  phase: number
  alpha: number
}

const FRAME_INTERVAL_MS = 32
const MAX_DPR = 2
const FROST_RESIZE_DEBOUNCE_MS = 90
const SNOW_SETTLE_INTERVAL_SEC = 0.5

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

function observeDprChange(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {}
  }
  let mql: MediaQueryList | null = null
  const handleChange = (): void => {
    onChange()
    bind()
  }
  const bind = (): void => {
    mql?.removeEventListener('change', handleChange)
    mql = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`)
    mql.addEventListener('change', handleChange)
  }
  bind()
  return () => {
    mql?.removeEventListener('change', handleChange)
    mql = null
  }
}

function targetSnowflakeCount(width: number, height: number): number {
  return Math.max(48, Math.min(92, Math.round((width * height) / 11800)))
}

function createSnowflake(
  width: number,
  height: number,
  spawnAtTop = false,
  cardBounds: CardBounds | null = null
): Snowflake {
  const roll = Math.random()
  const layer: 0 | 1 | 2 = roll < 0.48 ? 0 : roll < 0.84 ? 1 : 2
  // Crisp, clean circular snowflakes matching Antigravity's sharp sky dots
  const radius =
    layer === 0 ? rand(0.75, 1.2) : layer === 1 ? rand(1.2, 1.85) : rand(1.85, 2.55)
  const vy = layer === 0 ? rand(13, 22) : layer === 1 ? rand(22, 34) : rand(34, 46)
  const alpha =
    layer === 0 ? rand(0.24, 0.46) : layer === 1 ? rand(0.52, 0.78) : rand(0.78, 0.96)

  let x = Math.random() * width
  let y = spawnAtTop ? rand(-16, -2) : Math.random() * height
  if (!spawnAtTop && cardBounds) {
    let attempts = 0
    while (isInsideCardBounds(x, y, cardBounds) && attempts < 6) {
      x = Math.random() * width
      y = Math.random() * height
      attempts++
    }
    if (isInsideCardBounds(x, y, cardBounds)) {
      y = rand(-16, Math.max(0, cardBounds.top - MAX_SNOW_HEIGHT_PX - 2))
    }
  }

  return {
    x,
    y,
    radius,
    layer,
    vy,
    vxBase: rand(3, 9) * (layer === 0 ? 0.55 : layer === 1 ? 0.85 : 1.1),
    swayAmp: layer === 0 ? rand(3, 7) : layer === 1 ? rand(6, 13) : rand(10, 18),
    swaySpeed: rand(0.4, 1.05),
    phase: Math.random() * Math.PI * 2,
    alpha
  }
}

function buildSnowflakes(
  width: number,
  height: number,
  cardBounds: CardBounds | null
): Snowflake[] {
  const count = targetSnowflakeCount(width, height)
  const flakes: Snowflake[] = []
  for (let i = 0; i < count; i++) {
    flakes.push(createSnowflake(width, height, false, cardBounds))
  }
  return flakes
}

function syncSnowflakeCount(
  flakes: Snowflake[],
  width: number,
  height: number,
  cardBounds: CardBounds | null
): void {
  const target = targetSnowflakeCount(width, height)
  if (Math.abs(target - flakes.length) < 10) return
  if (flakes.length < target) {
    while (flakes.length < target) {
      flakes.push(createSnowflake(width, height, false, cardBounds))
    }
  } else {
    flakes.length = target
  }
}

function drawCardSnowCap(
  ctx: CanvasRenderingContext2D,
  card: CardBounds,
  bins: Float32Array
): void {
  const capW = Math.max(1, Math.round(card.width))
  const capH = SNOW_CAP_OVERHANG_PX + SNOW_CAP_BELOW_RIM_PX
  ctx.clearRect(0, 0, capW, capH)

  const { topPoints, bottomPoints } = computeSnowCapProfile(card, bins, SNOW_CAP_OVERHANG_PX)
  if (topPoints.length < 4) return

  ctx.save()
  ctx.beginPath()
  ctx.moveTo(topPoints[0].x, topPoints[0].y)
  for (let i = 1; i < topPoints.length; i++) {
    ctx.lineTo(topPoints[i].x, topPoints[i].y)
  }
  for (let i = bottomPoints.length - 1; i >= 0; i--) {
    ctx.lineTo(bottomPoints[i].x, bottomPoints[i].y)
  }
  ctx.closePath()

  // Crisp matte cool-white powder snow sitting cleanly over the card top border
  const grad = ctx.createLinearGradient(
    0,
    SNOW_CAP_OVERHANG_PX - MAX_SNOW_HEIGHT_PX,
    0,
    SNOW_CAP_OVERHANG_PX + 2
  )
  grad.addColorStop(0, '#eef5ff')
  grad.addColorStop(0.55, '#dce8f7')
  grad.addColorStop(1, '#c8d9ee')
  ctx.fillStyle = grad
  ctx.fill()
  ctx.restore()
}

const FLAKE_ALPHA_BANDS = [
  'rgba(232,241,252,0.22)',
  'rgba(232,241,252,0.34)',
  'rgba(232,241,252,0.46)',
  'rgba(232,241,252,0.60)',
  'rgba(232,241,252,0.74)'
] as const

export function SnowfallBackdrop({
  resolvedMode,
  cardRef,
  paused = false
}: SnowfallBackdropProps): React.JSX.Element | null {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const capCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const pausedRef = useRef(paused)
  pausedRef.current = paused
  const resumeTriggerRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    resumeTriggerRef.current?.()
  }, [paused])

  useEffect(() => {
    if (resolvedMode !== 'dark') return
    const canvas = canvasRef.current
    const capCanvas = capCanvasRef.current
    if (!canvas || !capCanvas) return
    const ctx = canvas.getContext('2d')
    const capCtx = capCanvas.getContext('2d')
    if (!ctx || !capCtx) return

    let width = 0
    let height = 0
    let dpr = 1
    let flakes: Snowflake[] = []
    let cardBounds: CardBounds | null = null
    let snowState: SnowCapState | null = null
    let snowSpanW = 0
    let capCanvasW = 0
    let capCanvasDpr = 0
    let capDirty = false

    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    let reducedMotion = reducedMotionQuery.matches
    let rafId: number | null = null
    let lastDrawTs = 0
    let elapsedSec = 0
    let settleAccumSec = 0

    const syncCapCanvasLayoutAndPaint = (): void => {
      if (!cardBounds || !snowState || cardBounds.width <= 24) {
        capCanvas.style.display = 'none'
        capDirty = false
        return
      }

      const nextCapW = Math.max(1, Math.round(cardBounds.width))
      const capH = SNOW_CAP_OVERHANG_PX + SNOW_CAP_BELOW_RIM_PX
      capCanvas.style.display = 'block'
      capCanvas.style.left = `${cardBounds.left}px`
      capCanvas.style.top = `${cardBounds.top - SNOW_CAP_OVERHANG_PX}px`
      capCanvas.style.width = `${nextCapW}px`
      capCanvas.style.height = `${capH}px`

      if (nextCapW !== capCanvasW || dpr !== capCanvasDpr) {
        capCanvasW = nextCapW
        capCanvasDpr = dpr
        capCanvas.width = Math.round(nextCapW * dpr)
        capCanvas.height = Math.round(capH * dpr)
        capCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
        capDirty = true
      }

      if (capDirty) {
        drawCardSnowCap(capCtx, cardBounds, snowState.bins)
        capDirty = false
      }
    }

    const measureCard = (): void => {
      const cardEl = cardRef.current
      if (!cardEl) {
        cardBounds = null
        syncCapCanvasLayoutAndPaint()
        return
      }
      const cRect = canvas.getBoundingClientRect()
      const elRect = cardEl.getBoundingClientRect()
      if (elRect.width <= 0 || elRect.height <= 0) {
        cardBounds = null
        syncCapCanvasLayoutAndPaint()
        return
      }
      cardBounds = {
        left: elRect.left - cRect.left,
        top: elRect.top - cRect.top,
        width: elRect.width,
        height: elRect.height
      }
      const span = getSnowCapSpan(cardBounds)
      if (!snowState || Math.abs(span.width - snowSpanW) > 40) {
        snowState = buildInitialSnowState(span.width)
        snowSpanW = span.width
        capDirty = true
      }
      syncCapCanvasLayoutAndPaint()
    }

    const respawnTop = (f: Snowflake): void => {
      f.x = rand(-16, width + 16)
      f.y = rand(-16, -2)
    }

    const resize = (): boolean => {
      const rect = canvas.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      const nextW = Math.max(1, Math.round(rect.width))
      const nextH = Math.max(1, Math.round(rect.height))
      const nextDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR)
      const sizeOrDprChanged = nextW !== width || nextH !== height || nextDpr !== dpr

      const prevW = width
      const prevH = height
      if (sizeOrDprChanged) {
        width = nextW
        height = nextH
        dpr = nextDpr
        canvas.width = Math.round(width * dpr)
        canvas.height = Math.round(height * dpr)
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      }

      measureCard()

      if (sizeOrDprChanged) {
        if (flakes.length > 0 && prevW > 0 && prevH > 0) {
          const sx = width / prevW
          const sy = height / prevH
          for (let i = 0; i < flakes.length; i++) {
            flakes[i].x *= sx
            flakes[i].y *= sy
          }
          syncSnowflakeCount(flakes, width, height, cardBounds)
        } else {
          flakes = buildSnowflakes(width, height, cardBounds)
        }
      }

      if (cardBounds && flakes.length > 0) {
        for (let i = 0; i < flakes.length; i++) {
          if (isInsideCardBounds(flakes[i].x, flakes[i].y, cardBounds)) {
            respawnTop(flakes[i])
          }
        }
      }

      return sizeOrDprChanged
    }

    const drawFrame = (dtSec: number, animate: boolean): void => {
      if (width <= 0 || height <= 0) return
      ctx.clearRect(0, 0, width, height)

      const buckets: Snowflake[][] = FLAKE_ALPHA_BANDS.map(() => [])

      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i]
        if (animate && dtSec > 0) {
          const prevY = f.y
          const swayVx = Math.cos(elapsedSec * f.swaySpeed + f.phase) * f.swayAmp
          f.x += (f.vxBase + swayVx) * dtSec
          f.y += f.vy * dtSec

          let hitCard = false
          if (cardBounds && snowState) {
            const hit = resolveCardSnowHit(prevY, f.x, f.y, cardBounds, snowState.bins)
            if (hit.hit) {
              if (hit.depositU !== null && depositSnow(snowState, hit.depositU, f.radius * 0.04)) {
                capDirty = true
              }
              respawnTop(f)
              hitCard = true
            }
          }

          if (!hitCard) {
            if (f.y > height + 6) {
              respawnTop(f)
            } else if (f.x > width + 10) {
              f.x = -6
            } else if (f.x < -10) {
              f.x = width + 6
            }
          }
        }

        // Skip flakes behind the launchpad card instead of running a full-canvas evenodd clip per frame
        if (cardBounds && isInsideCardBounds(f.x, f.y, cardBounds)) {
          continue
        }

        const bandIdx = Math.max(
          0,
          Math.min(FLAKE_ALPHA_BANDS.length - 1, Math.round(((f.alpha - 0.18) / 0.58) * (FLAKE_ALPHA_BANDS.length - 1)))
        )
        buckets[bandIdx].push(f)
      }

      for (let b = 0; b < buckets.length; b++) {
        const list = buckets[b]
        if (list.length === 0) continue
        ctx.fillStyle = FLAKE_ALPHA_BANDS[b]
        ctx.beginPath()
        for (let i = 0; i < list.length; i++) {
          const f = list[i]
          ctx.moveTo(f.x + f.radius, f.y)
          ctx.arc(f.x, f.y, f.radius, 0, Math.PI * 2)
        }
        ctx.fill()
      }

      if (animate && dtSec > 0 && snowState) {
        settleAccumSec += dtSec
        if (settleAccumSec >= SNOW_SETTLE_INTERVAL_SEC) {
          if (settleSnowBins(snowState, settleAccumSec)) {
            capDirty = true
          }
          settleAccumSec = 0
        }
      }

      if (capDirty) {
        syncCapCanvasLayoutAndPaint()
      }
    }

    const stopLoop = (): void => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    const isPaused = (): boolean => document.hidden || pausedRef.current || !document.hasFocus()

    const tick = (now: number): void => {
      rafId = null
      if (isPaused() || reducedMotion) return
      if (lastDrawTs === 0) lastDrawTs = now
      const deltaMs = now - lastDrawTs
      if (deltaMs >= FRAME_INTERVAL_MS) {
        const dtSec = Math.min(deltaMs, 100) / 1000
        lastDrawTs = now
        elapsedSec += dtSec
        drawFrame(dtSec, true)
      }
      rafId = window.requestAnimationFrame(tick)
    }

    const startOrDrawStatic = (): void => {
      stopLoop()
      if (document.hidden) return
      if (reducedMotion || pausedRef.current || !document.hasFocus()) {
        drawFrame(0, false)
        return
      }
      lastDrawTs = 0
      drawFrame(0, true)
      rafId = window.requestAnimationFrame(tick)
    }

    const handleVisibilityOrFocus = (): void => {
      if (isPaused()) stopLoop()
      else startOrDrawStatic()
    }
    resumeTriggerRef.current = handleVisibilityOrFocus

    const handleReducedMotionChange = (e: MediaQueryListEvent): void => {
      reducedMotion = e.matches
      startOrDrawStatic()
    }

    const handleResizeOrDpr = (): void => {
      const resized = resize()
      if ((resized || cardBounds) && !document.hidden) {
        drawFrame(0, !reducedMotion)
      }
    }

    const initRaf = window.requestAnimationFrame(() => {
      resize()
      startOrDrawStatic()
    })

    const ro = new ResizeObserver(handleResizeOrDpr)
    ro.observe(canvas)
    if (cardRef.current) ro.observe(cardRef.current)
    if (cardRef.current?.parentElement) ro.observe(cardRef.current.parentElement)

    const offDpr = observeDprChange(handleResizeOrDpr)
    document.addEventListener('visibilitychange', handleVisibilityOrFocus)
    window.addEventListener('blur', handleVisibilityOrFocus)
    window.addEventListener('focus', handleVisibilityOrFocus)
    reducedMotionQuery.addEventListener('change', handleReducedMotionChange)

    return () => {
      resumeTriggerRef.current = null
      window.cancelAnimationFrame(initRaf)
      stopLoop()
      ro.disconnect()
      offDpr()
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus)
      window.removeEventListener('blur', handleVisibilityOrFocus)
      window.removeEventListener('focus', handleVisibilityOrFocus)
      reducedMotionQuery.removeEventListener('change', handleReducedMotionChange)
      canvas.width = 0
      canvas.height = 0
      capCanvas.width = 0
      capCanvas.height = 0
    }
  }, [resolvedMode, cardRef])

  if (resolvedMode !== 'dark') return null

  return (
    <>
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        data-testid="home-snowfall-backdrop"
        className="pointer-events-none absolute inset-0 h-full w-full"
      />
      <canvas
        ref={capCanvasRef}
        aria-hidden="true"
        data-testid="home-card-snow-cap"
        className="pointer-events-none absolute z-[15]"
        style={{ display: 'none' }}
      />
    </>
  )
}

/**
 * Draw organic, irregular frost crystal filaments (not uniform fishbone trees):
 * slightly bent hairline main shaft with sparse, uneven short crystalline spurs.
 */
function drawFrostFilament(
  ctx: CanvasRenderingContext2D,
  startX: number,
  startY: number,
  angle: number,
  length: number,
  alpha: number,
  rng: () => number
): void {
  const segs = 3
  const segLen = length / segs
  let curX = startX
  let curY = startY
  let curAngle = angle

  for (let s = 0; s < segs; s++) {
    const t0 = s / segs
    const t1 = (s + 1) / segs
    curAngle += (rng() - 0.5) * 0.14
    const nextX = curX + Math.cos(curAngle) * segLen
    const nextY = curY + Math.sin(curAngle) * segLen

    const g = ctx.createLinearGradient(curX, curY, nextX, nextY)
    g.addColorStop(0, `rgba(232, 243, 255, ${(alpha * (1 - t0 * 0.78)).toFixed(3)})`)
    g.addColorStop(1, `rgba(214, 232, 252, ${(alpha * (1 - t1 * 0.88)).toFixed(3)})`)
    ctx.strokeStyle = g
    ctx.lineWidth = 0.62 - t0 * 0.2
    ctx.beginPath()
    ctx.moveTo(curX, curY)
    ctx.lineTo(nextX, nextY)
    ctx.stroke()

    // Sparse, irregular tiny spurs (only 1-2 per segment, asymmetric, varying lengths)
    const spurCount = rng() < 0.35 ? 1 : 2
    for (let k = 0; k < spurCount; k++) {
      if (rng() < 0.28) continue
      const u = 0.18 + rng() * 0.72
      const bx = curX + (nextX - curX) * u
      const by = curY + (nextY - curY) * u
      const side = rng() < 0.5 ? -1 : 1
      const spurAngle = curAngle + side * (0.62 + rng() * 0.68)
      const spurLen = (2.8 + rng() * 7.5) * (1 - t0 * 0.55)
      const spurAlpha = alpha * (1 - t0 * 0.7) * (0.45 + rng() * 0.42)
      ctx.strokeStyle = `rgba(226, 240, 255, ${spurAlpha.toFixed(3)})`
      ctx.lineWidth = 0.42
      ctx.beginPath()
      ctx.moveTo(bx, by)
      ctx.lineTo(bx + Math.cos(spurAngle) * spurLen, by + Math.sin(spurAngle) * spurLen)
      ctx.stroke()
    }

    curX = nextX
    curY = nextY
  }
}

function paintCardFrost(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  dpr: number
): void {
  canvas.width = Math.round(width * dpr)
  canvas.height = Math.round(height * dpr)
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, width, height)

  const rng = createSeededRng(17963659)

  // 1. Subtle glass rime mist concentrated along the right flank & bottom-left corner
  const mistZones: Array<{ cx: number; cy: number; rx: number; ry: number; alpha: number }> = [
    {
      cx: width,
      cy: 8,
      rx: Math.min(240, width * 0.36),
      ry: Math.min(160, height * 0.5),
      alpha: 0.14
    },
    {
      cx: width,
      cy: height - 6,
      rx: Math.min(195, width * 0.3),
      ry: Math.min(135, height * 0.42),
      alpha: 0.1
    },
    {
      cx: 6,
      cy: height - 6,
      rx: Math.min(110, width * 0.17),
      ry: Math.min(82, height * 0.28),
      alpha: 0.11
    }
  ]
  for (const z of mistZones) {
    ctx.save()
    ctx.translate(z.cx, z.cy)
    ctx.scale(1, z.ry / z.rx)
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, z.rx)
    g.addColorStop(0, `rgba(218, 232, 248, ${z.alpha.toFixed(3)})`)
    g.addColorStop(0.42, `rgba(202, 220, 242, ${(z.alpha * 0.45).toFixed(3)})`)
    g.addColorStop(1, 'rgba(190, 212, 238, 0)')
    ctx.fillStyle = g
    ctx.beginPath()
    ctx.arc(0, 0, z.rx, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  // 2. Ultra-fine salt-grain frost dust across right flank & bottom-left corner
  const rightSpreadX = Math.min(295, width * 0.44)
  for (let i = 0; i < 820; i++) {
    const dxNorm = Math.pow(rng(), 2.2)
    const x = width - dxNorm * rightSpreadX
    const yBias = rng()
    const y =
      yBias < 0.48
        ? Math.pow(rng(), 1.5) * height * 0.56
        : yBias < 0.78
          ? height - Math.pow(rng(), 1.6) * height * 0.48
          : rng() * height
    const edgeProximity = 1 - dxNorm
    const r = 0.3 + Math.pow(rng(), 1.8) * 0.65
    const alpha = edgeProximity * (0.12 + rng() * 0.44)
    ctx.fillStyle = `rgba(228, 240, 254, ${alpha.toFixed(3)})`
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fill()
  }

  // Bottom-left fine frost dust
  const blW = Math.min(115, width * 0.18)
  const blH = Math.min(88, height * 0.28)
  for (let i = 0; i < 210; i++) {
    const nx = Math.pow(rng(), 2.1)
    const ny = Math.pow(rng(), 2.1)
    const dist = Math.hypot(nx, ny)
    if (dist > 1.1) continue
    const x = nx * blW
    const y = height - ny * blH
    const r = 0.3 + Math.pow(rng(), 1.8) * 0.6
    const alpha = Math.max(0, 1 - dist / 1.1) * (0.14 + rng() * 0.42)
    ctx.fillStyle = `rgba(228, 240, 254, ${alpha.toFixed(3)})`
    ctx.beginPath()
    ctx.arc(x, y, r, 0, Math.PI * 2)
    ctx.fill()
  }

  // 3. Organic, irregularly spaced ice crystal filaments (no regular repeating row)
  ctx.lineCap = 'round'

  // 3a. Sparse irregular filaments descending from the right-side top rim
  const topFrostSpan = Math.min(220, width * 0.34)
  const topStartX = width - topFrostSpan
  let x = topStartX + 18 + rng() * 22
  while (x < width - 16) {
    const t = (x - topStartX) / topFrostSpan
    const len = (14 + rng() * 24) * (0.45 + 0.75 * Math.pow(t, 0.85))
    const angle = Math.PI * 0.5 + (rng() - 0.3) * 0.72
    const alpha = (0.14 + 0.32 * Math.pow(t, 0.85)) * (0.65 + rng() * 0.45)
    drawFrostFilament(ctx, x, 0, angle, len, alpha, rng)
    x += 22 + rng() * 30 * (1.15 - t * 0.55)
  }

  // 3b. Natural tangled crystal web nestled tightly inside the top-right corner
  for (let i = 0; i < 14; i++) {
    const onTop = i < 7
    const sx = onTop ? width - 4 - rng() * 44 : width
    const sy = onTop ? 0 : 4 + rng() * 44
    const angle = onTop
      ? Math.PI * 0.62 + (rng() - 0.45) * 0.75
      : Math.PI * 0.86 + (rng() - 0.5) * 0.75
    const len = 18 + rng() * 44
    drawFrostFilament(ctx, sx, sy, angle, len, 0.22 + rng() * 0.3, rng)
  }

  // 3c. Sparse right-edge & bottom-right corner filaments
  for (let i = 0; i < 10; i++) {
    const nearBottom = i >= 4
    const sy = nearBottom ? height - 4 - rng() * 52 : height * 0.28 + rng() * height * 0.42
    const angle = nearBottom
      ? -Math.PI * 0.78 + (rng() - 0.5) * 0.65
      : Math.PI + (rng() - 0.5) * 0.7
    const len = nearBottom ? 18 + rng() * 34 : 14 + rng() * 22
    const alpha = nearBottom ? 0.18 + rng() * 0.26 : 0.12 + rng() * 0.16
    drawFrostFilament(ctx, width, sy, angle, len, alpha, rng)
  }

  // 3d. Delicate compact crystal tangle tucked inside the bottom-left corner arc
  for (let i = 0; i < 9; i++) {
    const onLeft = i < 5
    const sx = onLeft ? 0 : 6 + rng() * 36
    const sy = onLeft ? height - 6 - rng() * 36 : height
    const angle = onLeft
      ? -0.28 + (rng() - 0.5) * 0.7
      : -Math.PI * 0.34 + (rng() - 0.5) * 0.7
    const len = 14 + rng() * 28
    drawFrostFilament(ctx, sx, sy, angle, len, 0.18 + rng() * 0.26, rng)
  }
}

/** Static 0-fps frosted glass & fern-ice crystal overlay rendered inside the dark-mode launchpad card. */
export function CardFrostOverlay({
  resolvedMode
}: CardFrostOverlayProps): React.JSX.Element | null {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    if (resolvedMode !== 'dark') return
    const canvas = canvasRef.current
    if (!canvas) return

    let prevW = 0
    let prevH = 0
    let prevDpr = 0
    let debounceTimer: number | null = null

    const sync = (): void => {
      const rect = canvas.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return
      const w = Math.max(1, Math.round(rect.width))
      const h = Math.max(1, Math.round(rect.height))
      const dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR)
      if (w === prevW && h === prevH && dpr === prevDpr) return
      prevW = w
      prevH = h
      prevDpr = dpr
      paintCardFrost(canvas, w, h, dpr)
    }

    const scheduleResizeSync = (): void => {
      // Paint immediately on first valid layout; debounce subsequent window drags
      if (prevW === 0) {
        sync()
        return
      }
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      debounceTimer = window.setTimeout(() => {
        debounceTimer = null
        sync()
      }, FROST_RESIZE_DEBOUNCE_MS)
    }

    const rafId = window.requestAnimationFrame(sync)
    const ro = new ResizeObserver(scheduleResizeSync)
    ro.observe(canvas)
    const offDpr = observeDprChange(sync)

    return () => {
      window.cancelAnimationFrame(rafId)
      if (debounceTimer !== null) window.clearTimeout(debounceTimer)
      ro.disconnect()
      offDpr()
      canvas.width = 0
      canvas.height = 0
    }
  }, [resolvedMode])

  if (resolvedMode !== 'dark') return null

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-testid="home-card-frost-overlay"
      className="pointer-events-none absolute inset-0 z-0 h-full w-full rounded-2xl"
    />
  )
}
