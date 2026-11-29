import { useCallback, useEffect, useRef, useState } from 'react'
import { copyToClipboard } from '../utils/format'

export function useCopyFeedback<K extends string = string>(durationMs = 1500) {
  const [copiedKey, setCopiedKey] = useState<K | null>(null)
  const timerRef = useRef<number | null>(null)

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setCopiedKey(null)
  }, [])

  useEffect(() => clear, [clear])

  const markCopied = useCallback(
    (key: K) => {
      setCopiedKey(key)
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        setCopiedKey((prev) => (prev === key ? null : prev))
      }, durationMs)
    },
    [durationMs]
  )

  const copy = useCallback(
    async (key: K, text: string): Promise<boolean> => {
      const ok = await copyToClipboard(text)
      if (ok) markCopied(key)
      return ok
    },
    [markCopied]
  )

  return { copiedKey, copy, markCopied, clear }
}
