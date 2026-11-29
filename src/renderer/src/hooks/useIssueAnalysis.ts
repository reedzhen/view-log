import { useCallback, useMemo, useRef, useState } from 'react'
import {
  computeIssueBaselineDiff,
  findYesterdayCounterpart,
  type IssueBaselineDiff
} from '../../../shared/issueDiff'
import type { Locale } from '../../../shared/locale'
import {
  isCancelledIpcError,
  type AnalyzeSampleMode,
  type DateGroup,
  type FileIssueReport,
  type LogFileItem
} from '../../../shared/types'
import { cleanIpcError } from '../utils/format'
import { useAsyncDrawer } from './useAsyncDrawer'

interface UseIssueAnalysisOptions {
  selectedFile: LogFileItem | null
  dateGroups: DateGroup[]
  locale: Locale
  closeOtherDrawers: () => void
  showToast: (kind: 'info' | 'error', text: string) => void
}

export function useIssueAnalysis({
  selectedFile,
  dateGroups,
  locale,
  closeOtherDrawers,
  showToast
}: UseIssueAnalysisOptions) {
  const drawer = useAsyncDrawer<FileIssueReport>()
  const [sampleMode, setSampleMode] = useState<AnalyzeSampleMode>('head')
  const [baselineDiff, setBaselineDiff] = useState<IssueBaselineDiff | null>(null)
  const [comparingYesterday, setComparingYesterday] = useState(false)
  const compareReqSeqRef = useRef(0)

  const clearBaselineDiff = useCallback(() => {
    compareReqSeqRef.current++
    setComparingYesterday(false)
    setBaselineDiff(null)
  }, [])

  const reset = useCallback(() => {
    drawer.reset()
    clearBaselineDiff()
  }, [drawer.reset, clearBaselineDiff])

  const handleAfterClose = useCallback(() => {
    drawer.clearData()
    clearBaselineDiff()
  }, [drawer.clearData, clearBaselineDiff])

  const runAnalysis = useCallback(
    async (sampleFrom: AnalyzeSampleMode, preserveHeader: boolean): Promise<void> => {
      if (!selectedFile) return
      closeOtherDrawers()
      clearBaselineDiff()
      setSampleMode(sampleFrom)
      const filePath = selectedFile.relativePath
      await drawer.run(
        () =>
          window.viewLog.analyzeFile({
            file: filePath,
            maxEntries: 1000,
            sampleFrom,
            locale
          }),
        { preserveData: preserveHeader }
      )
    },
    [selectedFile, locale, closeOtherDrawers, clearBaselineDiff, drawer.run]
  )

  const yesterdayCandidate = useMemo(
    () => (selectedFile ? findYesterdayCounterpart(selectedFile, dateGroups) : null),
    [selectedFile, dateGroups]
  )

  const handleCompareYesterday = useCallback(async (): Promise<void> => {
    if (!drawer.data || !yesterdayCandidate || comparingYesterday) return
    const reqSeq = ++compareReqSeqRef.current
    setComparingYesterday(true)
    try {
      const baselineReport = await window.viewLog.analyzeFile({
        file: yesterdayCandidate.relativePath,
        maxEntries: 1000,
        sampleFrom: sampleMode,
        locale
      })
      if (reqSeq !== compareReqSeqRef.current) return
      const diff = computeIssueBaselineDiff(drawer.data, baselineReport, yesterdayCandidate.date)
      setBaselineDiff(diff)
    } catch (err) {
      if (reqSeq !== compareReqSeqRef.current || isCancelledIpcError(err)) return
      showToast('error', cleanIpcError(err))
    } finally {
      if (reqSeq === compareReqSeqRef.current) {
        setComparingYesterday(false)
      }
    }
  }, [drawer.data, yesterdayCandidate, comparingYesterday, sampleMode, locale, showToast])

  const handleOpenSummary = useCallback(async (): Promise<void> => {
    await runAnalysis('head', false)
  }, [runAnalysis])

  const handleChangeSampleMode = useCallback(
    (mode: AnalyzeSampleMode): void => {
      void runAnalysis(mode, true)
    },
    [runAnalysis]
  )

  return {
    drawer,
    sampleMode,
    yesterdayCandidate,
    baselineDiff,
    comparingYesterday,
    reset,
    handleAfterClose,
    handleOpenSummary,
    handleChangeSampleMode,
    handleCompareYesterday
  }
}
