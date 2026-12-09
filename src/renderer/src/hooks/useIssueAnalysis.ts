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
  const [pendingSampleMode, setPendingSampleMode] = useState<AnalyzeSampleMode | null>(null)
  const [baselineDiff, setBaselineDiff] = useState<IssueBaselineDiff | null>(null)
  const [comparingYesterday, setComparingYesterday] = useState(false)
  const analysisSeqRef = useRef(0)
  const compareReqSeqRef = useRef(0)

  const sampleMode: AnalyzeSampleMode = pendingSampleMode ?? drawer.data?.sampleFrom ?? 'tail'

  const clearBaselineDiff = useCallback(() => {
    compareReqSeqRef.current++
    setComparingYesterday(false)
    setBaselineDiff(null)
  }, [])

  const close = useCallback(() => {
    analysisSeqRef.current++
    compareReqSeqRef.current++
    setPendingSampleMode(null)
    setComparingYesterday(false)
    drawer.close()
  }, [drawer.close])

  const reset = useCallback(() => {
    analysisSeqRef.current++
    setPendingSampleMode(null)
    drawer.reset()
    clearBaselineDiff()
  }, [drawer.reset, clearBaselineDiff])

  const handleAfterClose = useCallback(() => {
    analysisSeqRef.current++
    setPendingSampleMode(null)
    drawer.clearData()
    clearBaselineDiff()
  }, [drawer.clearData, clearBaselineDiff])

  const yesterdayCandidate = useMemo(
    () => (selectedFile ? findYesterdayCounterpart(selectedFile, dateGroups) : null),
    [selectedFile, dateGroups]
  )

  const runAnalysis = useCallback(
    async (
      sampleFrom: AnalyzeSampleMode,
      options: { preserveHeader: boolean; keepCompare: boolean }
    ): Promise<void> => {
      if (!selectedFile) return
      closeOtherDrawers()
      const analysisSeq = ++analysisSeqRef.current
      setPendingSampleMode(sampleFrom)
      const filePath = selectedFile.relativePath
      const shouldRecompare = options.keepCompare && Boolean(yesterdayCandidate)

      if (!shouldRecompare) {
        clearBaselineDiff()
        try {
          await drawer.run(
            () =>
              window.viewLog.analyzeFile({
                file: filePath,
                maxEntries: 1000,
                sampleFrom,
                locale
              }),
            { preserveData: options.preserveHeader }
          )
        } finally {
          if (analysisSeq === analysisSeqRef.current) {
            setPendingSampleMode(null)
          }
        }
        return
      }

      // Run today and yesterday serially: SSH analyzeFile uses an exclusive 'analyze' slot
      // so parallel calls would cancel each other and also double-load the remote host.
      const candidate = yesterdayCandidate!
      const reqSeq = ++compareReqSeqRef.current
      setComparingYesterday(true)

      try {
        await drawer.run(
          async () => {
            const todayReport = await window.viewLog.analyzeFile({
              file: filePath,
              maxEntries: 1000,
              sampleFrom,
              locale
            })
            if (reqSeq !== compareReqSeqRef.current) return todayReport

            try {
              const baselineReport = await window.viewLog.analyzeFile({
                file: candidate.relativePath,
                maxEntries: 1000,
                sampleFrom,
                locale
              })
              if (reqSeq === compareReqSeqRef.current) {
                setBaselineDiff(
                  computeIssueBaselineDiff(todayReport, baselineReport, candidate.date)
                )
              }
            } catch (err) {
              if (reqSeq === compareReqSeqRef.current) {
                setBaselineDiff(null)
                if (!isCancelledIpcError(err)) {
                  showToast('error', cleanIpcError(err))
                }
              }
            }
            return todayReport
          },
          { preserveData: options.preserveHeader }
        )
      } finally {
        if (analysisSeq === analysisSeqRef.current) {
          setPendingSampleMode(null)
        }
        if (reqSeq === compareReqSeqRef.current) {
          setComparingYesterday(false)
        }
      }
    },
    [selectedFile, yesterdayCandidate, locale, closeOtherDrawers, clearBaselineDiff, drawer.run, showToast]
  )

  const handleCompareYesterday = useCallback(async (): Promise<void> => {
    if (!drawer.data || !yesterdayCandidate || comparingYesterday) return
    const targetReport = drawer.data
    const reqSeq = ++compareReqSeqRef.current
    setComparingYesterday(true)
    try {
      const baselineReport = await window.viewLog.analyzeFile({
        file: yesterdayCandidate.relativePath,
        maxEntries: 1000,
        sampleFrom: targetReport.sampleFrom,
        locale
      })
      if (reqSeq !== compareReqSeqRef.current) return
      const diff = computeIssueBaselineDiff(targetReport, baselineReport, yesterdayCandidate.date)
      setBaselineDiff(diff)
    } catch (err) {
      if (reqSeq !== compareReqSeqRef.current || isCancelledIpcError(err)) return
      showToast('error', cleanIpcError(err))
    } finally {
      if (reqSeq === compareReqSeqRef.current) {
        setComparingYesterday(false)
      }
    }
  }, [drawer.data, yesterdayCandidate, comparingYesterday, locale, showToast])

  const handleOpenSummary = useCallback(async (): Promise<void> => {
    await runAnalysis('tail', { preserveHeader: false, keepCompare: false })
  }, [runAnalysis])

  const handleChangeSampleMode = useCallback(
    (mode: AnalyzeSampleMode): void => {
      void runAnalysis(mode, {
        preserveHeader: true,
        keepCompare: Boolean(baselineDiff || comparingYesterday)
      })
    },
    [runAnalysis, baselineDiff, comparingYesterday]
  )

  return {
    drawer,
    sampleMode,
    yesterdayCandidate,
    baselineDiff,
    comparingYesterday,
    close,
    reset,
    handleAfterClose,
    handleOpenSummary,
    handleChangeSampleMode,
    handleCompareYesterday
  }
}
