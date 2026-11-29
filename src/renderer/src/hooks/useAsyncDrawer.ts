import { useCallback, useRef, useState } from 'react'
import { isCancelledIpcError } from '../../../shared/types'
import { cleanIpcError } from '../utils/format'

export interface AsyncDrawerState<T> {
  open: boolean
  loading: boolean
  data: T | null
  error: string | null
  run: (task: () => Promise<T>, options?: { preserveData?: boolean }) => Promise<void>
  close: () => void
  clearData: () => void
  reset: () => void
}

/**
 * Shared async state controller for slide-over drawers (Trace, Context, Issue Summary).
 * Automatically guards against out-of-order responses and ignores superseded/cancelled IPC errors.
 */
export function useAsyncDrawer<T>(): AsyncDrawerState<T> {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reqSeqRef = useRef(0)

  const run = useCallback(async (task: () => Promise<T>, options?: { preserveData?: boolean }) => {
    const reqSeq = ++reqSeqRef.current
    setOpen(true)
    setLoading(true)
    setError(null)
    if (!options?.preserveData) {
      setData(null)
    }
    try {
      const res = await task()
      if (reqSeq !== reqSeqRef.current) return
      setData(res)
    } catch (err) {
      if (reqSeq !== reqSeqRef.current) return
      if (isCancelledIpcError(err)) return
      setError(cleanIpcError(err))
    } finally {
      if (reqSeq === reqSeqRef.current) {
        setLoading(false)
      }
    }
  }, [])

  const close = useCallback(() => {
    reqSeqRef.current++
    setOpen(false)
    setLoading(false)
  }, [])

  const clearData = useCallback(() => {
    setData(null)
    setError(null)
  }, [])

  const reset = useCallback(() => {
    reqSeqRef.current++
    setOpen(false)
    setLoading(false)
    setData(null)
    setError(null)
  }, [])

  return { open, loading, data, error, run, close, clearData, reset }
}
