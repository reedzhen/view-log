const IDLE_AUDIO_CLOSE_MS = 10_000

let sharedCtx: AudioContext | null = null
let idleCloseTimer: number | null = null

function acquireAudioContext(): AudioContext | null {
  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!AudioCtx) return null
  if (!sharedCtx || sharedCtx.state === 'closed') {
    sharedCtx = new AudioCtx()
  }
  if (sharedCtx.state === 'suspended') {
    void sharedCtx.resume().catch(() => {})
  }
  if (idleCloseTimer !== null) {
    window.clearTimeout(idleCloseTimer)
  }
  idleCloseTimer = window.setTimeout(closeAudioContext, IDLE_AUDIO_CLOSE_MS)
  return sharedCtx
}

function scheduleOscillatorTone(
  ctx: AudioContext,
  now: number,
  opts: {
    type: OscillatorType
    freq: number
    offset: number
    attack: number
    duration: number
    peakGain: number
    tailPad: number
  }
): void {
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  const start = now + opts.offset
  osc.type = opts.type
  osc.frequency.setValueAtTime(opts.freq, start)
  gain.gain.setValueAtTime(0.0001, start)
  gain.gain.exponentialRampToValueAtTime(opts.peakGain, start + opts.attack)
  gain.gain.exponentialRampToValueAtTime(0.0001, start + opts.duration)
  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(start)
  osc.stop(start + opts.duration + opts.tailPad)
}

/**
 * Play a subtle dual-tone bell chime via the shared singleton AudioContext.
 */
export function playSentinelChime(): void {
  try {
    const ctx = acquireAudioContext()
    if (!ctx) return
    const now = ctx.currentTime

    scheduleOscillatorTone(ctx, now, {
      type: 'sine',
      freq: 880,
      offset: 0,
      attack: 0.015,
      duration: 0.16,
      peakGain: 0.09,
      tailPad: 0.02
    })
    scheduleOscillatorTone(ctx, now, {
      type: 'sine',
      freq: 1318.5,
      offset: 0.08,
      attack: 0.015,
      duration: 0.22,
      peakGain: 0.07,
      tailPad: 0.02
    })
  } catch {
    // ignore audio errors in headless/muted environments
  }
}

export function closeAudioContext(): void {
  if (idleCloseTimer !== null) {
    window.clearTimeout(idleCloseTimer)
    idleCloseTimer = null
  }
  if (sharedCtx) {
    const ctx = sharedCtx
    sharedCtx = null
    void ctx.close().catch(() => {})
  }
}
