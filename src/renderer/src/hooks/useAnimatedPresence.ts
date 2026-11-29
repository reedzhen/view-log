import { useEffect, useState } from 'react'

/**
 * Keeps overlay content mounted long enough for CSS exit transitions to complete smoothly,
 * and triggers enter transitions on the next animation frame so GPU transitions never skip.
 */
export function useAnimatedPresence(open: boolean, durationMs = 220): {
  mounted: boolean
  visible: boolean
} {
  const [mounted, setMounted] = useState(open)
  const [visible, setVisible] = useState(false)

  useEffect(() => {
    let raf1 = 0
    let raf2 = 0
    let timer: ReturnType<typeof setTimeout> | null = null

    if (open) {
      setMounted(true)
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          setVisible(true)
        })
      })
    } else {
      setVisible(false)
      timer = setTimeout(() => {
        setMounted(false)
      }, durationMs)
    }

    return () => {
      if (raf1) cancelAnimationFrame(raf1)
      if (raf2) cancelAnimationFrame(raf2)
      if (timer) clearTimeout(timer)
    }
  }, [open, durationMs])

  return { mounted, visible }
}
