import { useEffect, useRef, useState, type RefObject } from 'react'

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

/**
 * Closes an open popover on outside pointerdown (capture phase, before any child can preventDefault
 * or stopPropagation), window blur, or Escape (captured before global window shortcuts).
 */
export function usePopoverDismiss(
  open: boolean,
  refs: ReadonlyArray<RefObject<HTMLElement | null>>,
  onDismiss: () => void
): void {
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  const refsRef = useRef(refs)
  refsRef.current = refs

  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null
      if (target && refsRef.current.some((r) => r.current?.contains(target))) return
      onDismissRef.current()
    }
    const onWindowBlur = (): void => {
      onDismissRef.current()
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        onDismissRef.current()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onWindowBlur)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onWindowBlur)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open])
}
