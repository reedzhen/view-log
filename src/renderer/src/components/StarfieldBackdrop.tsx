import { useEffect, useRef } from 'react'
import type { ThemeId } from '../../../shared/types'

interface StarfieldBackdropProps {
  theme: ThemeId
  resolvedMode: 'light' | 'dark'
}

type Rgb = [number, number, number]

interface Star {
  x: number
  y: number
  radius: number
  layer: 0 | 1 | 2
  minAlpha: number
  maxAlpha: number
  twinkleSpeed: number
  twinkleSharpness: number
  phase: number
  color: Rgb
  crossFlare: boolean
}

interface Meteor {
  x: number
  y: number
  vx: number
  vy: number
  length: number
  age: number
  life: number
  width: number
  headColor: Rgb
  tailColor: Rgb
}

interface Palette {
  accent: Rgb
  accentText: Rgb
  trace: Rgb
  info: Rgb
}

const FRAME_INTERVAL_MS = 32
const MAX_DPR = 2
const MAX_METEORS = 2
const WHITE_STAR: Rgb = [238, 243, 255]
const WARM_STAR: Rgb = [255, 244, 224]
const COOL_STAR: Rgb = [208, 226, 255]

function parseCssColor(raw: string, fallback: Rgb): Rgb {
  const s = raw.trim()
  if (!s) return fallback
  if (s.startsWith('#')) {
    const hex = s.slice(1)
    if (hex.length === 3) {
      const r = parseInt(hex[0] + hex[0], 16)
      const g = parseInt(hex[1] + hex[1], 16)
      const b = parseInt(hex[2] + hex[2], 16)
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b]
    } else if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16)
      const g = parseInt(hex.slice(2, 4), 16)
      const b = parseInt(hex.slice(4, 6), 16)
      if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) return [r, g, b]
    }
  }
  const rgbMatch = /rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(s)
  if (rgbMatch) {
    return [
      Math.round(Number(rgbMatch[1])),
      Math.round(Number(rgbMatch[2])),
      Math.round(Number(rgbMatch[3]))
    ]
  }
  return fallback
}

function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t)
  ]
}

function rgba([r, g, b]: Rgb, alpha: number): string {
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, alpha)).toFixed(3)})`
}

function readThemePalette(): Palette {
  const cs = getComputedStyle(document.documentElement)
  const accent = parseCssColor(cs.getPropertyValue('--vl-accent'), [110, 123, 242])
  const accentText = parseCssColor(
    cs.getPropertyValue('--vl-accent-text'),
    mixRgb(accent, WHITE_STAR, 0.35)
  )
  const trace = parseCssColor(cs.getPropertyValue('--vl-trace'), [192, 132, 252])
  const info = parseCssColor(cs.getPropertyValue('--vl-info'), [96, 165, 250])
  return { accent, accentText, trace, info }
}

function rand(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

function buildStars(width: number, height: number, palette: Palette): Star[] {
  const count = Math.max(36, Math.min(72, Math.round((width * height) / 16500)))
  const tintedAccent = mixRgb(WHITE_STAR, palette.accentText, 0.38)
  const stars: Star[] = []

  for (let i = 0; i < count; i++) {
    const roll = Math.random()
    let layer: 0 | 1 | 2
    if (roll < 0.56) layer = 0
    else if (roll < 0.9) layer = 1
    else layer = 2

    const colorRoll = Math.random()
    const color: Rgb =
      layer === 0
        ? colorRoll < 0.7
          ? WHITE_STAR
          : COOL_STAR
        : colorRoll < 0.5
          ? WHITE_STAR
          : colorRoll < 0.75
            ? tintedAccent
            : colorRoll < 0.9
              ? COOL_STAR
              : WARM_STAR

    const radius =
      layer === 0 ? rand(0.45, 0.8) : layer === 1 ? rand(0.75, 1.18) : rand(1.15, 1.65)
    const minAlpha =
      layer === 0 ? rand(0.05, 0.11) : layer === 1 ? rand(0.08, 0.16) : rand(0.14, 0.24)
    const maxAlpha =
      layer === 0 ? rand(0.28, 0.44) : layer === 1 ? rand(0.54, 0.76) : rand(0.72, 0.88)
    const twinkleSpeed =
      layer === 0 ? rand(1.2, 2.5) : layer === 1 ? rand(1.6, 3.5) : rand(1.8, 3.6)
    const twinkleSharpness = layer === 0 ? rand(1.2, 1.8) : rand(1.5, 2.4)

    stars.push({
      x: Math.random() * width,
      y: Math.random() * height,
      radius,
      layer,
      minAlpha,
      maxAlpha,
      twinkleSpeed,
      twinkleSharpness,
      phase: Math.random() * Math.PI * 2,
      color,
      crossFlare: layer === 2 && Math.random() < 0.35
    })
  }
  return stars
}

function renderNebulaCache(
  width: number,
  height: number,
  palette: Palette,
  existing?: HTMLCanvasElement | null
): HTMLCanvasElement {
  const off = existing ?? document.createElement('canvas')
  off.width = Math.max(1, Math.round(width))
  off.height = Math.max(1, Math.round(height))
  const ctx = off.getContext('2d')
  if (!ctx) return off
  ctx.clearRect(0, 0, off.width, off.height)

  const blobs: Array<{
    cx: number
    cy: number
    rx: number
    ry: number
    rot: number
    color: Rgb
    alpha: number
  }> = [
    {
      cx: width * 0.17,
      cy: height * 0.22,
      rx: Math.max(width * 0.38, 280),
      ry: Math.max(height * 0.34, 200),
      rot: -0.32,
      color: palette.accent,
      alpha: 0.115
    },
    {
      cx: width * 0.83,
      cy: height * 0.78,
      rx: Math.max(width * 0.36, 260),
      ry: Math.max(height * 0.32, 190),
      rot: 0.28,
      color: mixRgb(palette.trace, palette.accent, 0.45),
      alpha: 0.1
    },
    {
      cx: width * 0.78,
      cy: height * 0.16,
      rx: Math.max(width * 0.28, 220),
      ry: Math.max(height * 0.22, 150),
      rot: -0.18,
      color: mixRgb(palette.info, palette.accentText, 0.5),
      alpha: 0.075
    }
  ]

  for (const b of blobs) {
    ctx.save()
    ctx.translate(b.cx, b.cy)
    ctx.rotate(b.rot)
    ctx.scale(1, b.ry / b.rx)
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, b.rx)
    grad.addColorStop(0, rgba(b.color, b.alpha))
    grad.addColorStop(0.52, rgba(b.color, b.alpha * 0.34))
    grad.addColorStop(1, rgba(b.color, 0))
    ctx.fillStyle = grad
    ctx.beginPath()
    ctx.arc(0, 0, b.rx, 0, Math.PI * 2)
    ctx.fill()
    ctx.restore()
  }

  return off
}

function spawnMeteor(width: number, height: number, palette: Palette): Meteor {
  const angle = rand(146, 158) * (Math.PI / 180)
  const speed = rand(540, 800)
  // Bias start positions toward the upper/outer sky so trails clear the central launchpad card
  const upperSky = Math.random() < 0.72
  return {
    x: upperSky ? rand(width * 0.32, width * 0.98) : rand(width * 0.78, width * 1.04),
    y: upperSky ? rand(-height * 0.02, height * 0.16) : rand(height * 0.16, height * 0.45),
    vx: Math.cos(angle) * speed,
    vy: Math.sin(angle) * speed,
    length: rand(140, 230),
    age: 0,
    life: rand(0.75, 1.2),
    width: rand(1.4, 2.2),
    headColor: mixRgb(WHITE_STAR, palette.accentText, 0.3),
    tailColor: palette.accent
  }
}

export function StarfieldBackdrop({
  theme,
  resolvedMode
}: StarfieldBackdropProps): React.JSX.Element | null {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    if (resolvedMode !== 'dark') return
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let width = 0
    let height = 0
    let dpr = 1
    let palette: Palette | null = null
    let stars: Star[] = []
    let nebulaCache: HTMLCanvasElement | null = null
    let meteors: Meteor[] = []
    let nextMeteorIn = rand(0.75, 1.45)

    const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
    let reducedMotion = reducedMotionQuery.matches
    let rafId: number | null = null
    let lastDrawTs = 0
    let elapsedSec = 0

    const resize = (): boolean => {
      const rect = canvas.getBoundingClientRect()
      const nextW = Math.max(1, Math.round(rect.width))
      const nextH = Math.max(1, Math.round(rect.height))
      const nextDpr = Math.min(window.devicePixelRatio || 1, MAX_DPR)
      if (nextW === width && nextH === height && nextDpr === dpr && nebulaCache) return false

      const prevW = width
      const prevH = height
      width = nextW
      height = nextH
      dpr = nextDpr
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

      if (!palette) {
        palette = readThemePalette()
      }
      if (stars.length > 0 && prevW > 0 && prevH > 0) {
        const sx = width / prevW
        const sy = height / prevH
        for (let i = 0; i < stars.length; i++) {
          stars[i].x *= sx
          stars[i].y *= sy
        }
        for (let i = 0; i < meteors.length; i++) {
          meteors[i].x *= sx
          meteors[i].y *= sy
        }
      } else {
        stars = buildStars(width, height, palette)
      }
      nebulaCache = renderNebulaCache(width, height, palette, nebulaCache)
      return true
    }

    const drawFrame = (dtSec: number, animate: boolean): void => {
      if (width <= 0 || height <= 0) return
      ctx.clearRect(0, 0, width, height)

      if (nebulaCache) {
        ctx.drawImage(nebulaCache, 0, 0, width, height)
      }

      // Three-layer parallax starfield
      for (let i = 0; i < stars.length; i++) {
        const s = stars[i]
        if (animate) {
          const drift = s.layer === 0 ? 1.1 : s.layer === 1 ? 2.2 : 3.6
          s.x -= drift * dtSec
          s.y += drift * 0.35 * dtSec
          if (s.x < -4) s.x = width + 4
          if (s.y > height + 4) s.y = -4
        }

        const rawWave = animate
          ? 0.5 + 0.5 * Math.sin(elapsedSec * s.twinkleSpeed + s.phase)
          : 0.55
        const pulse = animate ? Math.pow(rawWave, s.twinkleSharpness) : 0.55
        const alpha = s.minAlpha + (s.maxAlpha - s.minAlpha) * pulse
        const drawR = s.radius * (0.78 + 0.34 * pulse)

        if (s.layer === 2 || (s.layer === 1 && pulse > 0.56)) {
          const glowScale = s.layer === 2 ? 2.4 + 2.0 * pulse : 2.0 + 1.0 * pulse
          const glowR = drawR * glowScale
          const glowAlpha = s.layer === 2 ? alpha * (0.22 + 0.26 * pulse) : alpha * 0.18 * pulse
          const glow = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, glowR)
          glow.addColorStop(0, rgba(s.color, glowAlpha))
          glow.addColorStop(1, rgba(s.color, 0))
          ctx.fillStyle = glow
          ctx.beginPath()
          ctx.arc(s.x, s.y, glowR, 0, Math.PI * 2)
          ctx.fill()

          if (s.crossFlare && pulse > 0.28) {
            const flareLen = drawR * (1.8 + 2.8 * pulse)
            ctx.strokeStyle = rgba(s.color, alpha * (0.1 + 0.34 * pulse))
            ctx.lineWidth = 0.75
            ctx.beginPath()
            ctx.moveTo(s.x - flareLen, s.y)
            ctx.lineTo(s.x + flareLen, s.y)
            ctx.moveTo(s.x, s.y - flareLen)
            ctx.lineTo(s.x, s.y + flareLen)
            ctx.stroke()
          }
        }

        ctx.fillStyle = rgba(s.color, alpha)
        ctx.beginPath()
        ctx.arc(s.x, s.y, drawR, 0, Math.PI * 2)
        ctx.fill()
      }

      if (!animate) return

      // Brand-colored shooting stars
      if (dtSec > 0 && palette) {
        nextMeteorIn -= dtSec
        if (nextMeteorIn <= 0 && meteors.length < MAX_METEORS) {
          meteors.push(spawnMeteor(width, height, palette))
          nextMeteorIn = rand(2.4, 5.2)
        }
      }

      for (let i = meteors.length - 1; i >= 0; i--) {
        const m = meteors[i]
        if (dtSec > 0) {
          m.age += dtSec
          if (m.age >= m.life) {
            meteors.splice(i, 1)
            continue
          }
          m.x += m.vx * dtSec
          m.y += m.vy * dtSec
        }

        const progress = m.age / m.life
        const env = Math.pow(Math.sin(progress * Math.PI), 0.72)
        const speed = Math.hypot(m.vx, m.vy)
        const ux = m.vx / speed
        const uy = m.vy / speed
        const tailLen = m.length * (0.65 + 0.35 * env)
        const tailX = m.x - ux * tailLen
        const tailY = m.y - uy * tailLen

        const grad = ctx.createLinearGradient(m.x, m.y, tailX, tailY)
        grad.addColorStop(0, rgba(WHITE_STAR, 0.96 * env))
        grad.addColorStop(0.22, rgba(m.headColor, 0.85 * env))
        grad.addColorStop(0.58, rgba(m.tailColor, 0.38 * env))
        grad.addColorStop(1, rgba(m.tailColor, 0))

        ctx.strokeStyle = grad
        ctx.lineWidth = m.width
        ctx.lineCap = 'round'
        ctx.beginPath()
        ctx.moveTo(m.x, m.y)
        ctx.lineTo(tailX, tailY)
        ctx.stroke()

        const haloR = m.width * 5.8
        const halo = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, haloR)
        halo.addColorStop(0, rgba(WHITE_STAR, 0.92 * env))
        halo.addColorStop(0.38, rgba(m.headColor, 0.52 * env))
        halo.addColorStop(1, rgba(m.tailColor, 0))
        ctx.fillStyle = halo
        ctx.beginPath()
        ctx.arc(m.x, m.y, haloR, 0, Math.PI * 2)
        ctx.fill()
      }
    }

    const stopLoop = (): void => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    const tick = (now: number): void => {
      rafId = null
      if (document.hidden || reducedMotion) return
      if (lastDrawTs === 0) {
        lastDrawTs = now
      }
      const deltaMs = now - lastDrawTs
      if (deltaMs >= FRAME_INTERVAL_MS) {
        // Clamp dt so tab-resume / stall never causes jumps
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
      if (reducedMotion) {
        meteors = []
        drawFrame(0, false)
        return
      }
      lastDrawTs = 0
      drawFrame(0, true)
      rafId = window.requestAnimationFrame(tick)
    }

    const handleVisibilityChange = (): void => {
      if (document.hidden) {
        stopLoop()
      } else {
        startOrDrawStatic()
      }
    }

    const handleReducedMotionChange = (e: MediaQueryListEvent): void => {
      reducedMotion = e.matches
      startOrDrawStatic()
    }

    // Read computed theme tokens on next frame so html[data-theme] attribute update is flushed
    const initRaf = window.requestAnimationFrame(() => {
      resize()
      startOrDrawStatic()
    })

    const ro = new ResizeObserver(() => {
      if (resize() && !document.hidden) {
        drawFrame(0, !reducedMotion)
      }
    })
    ro.observe(canvas)
    document.addEventListener('visibilitychange', handleVisibilityChange)
    reducedMotionQuery.addEventListener('change', handleReducedMotionChange)

    return () => {
      window.cancelAnimationFrame(initRaf)
      stopLoop()
      ro.disconnect()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      reducedMotionQuery.removeEventListener('change', handleReducedMotionChange)
      if (nebulaCache) {
        nebulaCache.width = 0
        nebulaCache.height = 0
        nebulaCache = null
      }
    }
  }, [theme, resolvedMode])

  if (resolvedMode !== 'dark') return null

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      data-testid="home-starfield-backdrop"
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  )
}
