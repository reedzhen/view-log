import type { DateGroup, FileIssueReport, LogFileItem } from './types'

export interface IssueBaselineDiff {
  baselineFile: string
  baselineDate: string
  newClusterIds: string[]
  countDeltaById: Record<string, number>
  resolvedCount: number
}

const DATE_TOKEN_RE = /20\d{2}[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01])/g

/**
 * Strip date stamps, `.gz`, and numeric rotation suffixes (`.1`, `.2`) from a file path
 * to match yesterday's counterpart file across daily rollovers.
 */
export function normalizeFileSkeleton(relativePath: string): string {
  return relativePath
    .toLowerCase()
    .replace(/\.gz$/, '')
    .replace(/\.\d+$/, '')
    .replace(DATE_TOKEN_RE, '<date>')
}

/**
 * Locate the closest earlier-date counterpart file for "Compare with Yesterday" issue diffing.
 * Prefers same directory + same filename skeleton; falls back to same directory + same category.
 */
export function findYesterdayCounterpart(
  currentFile: LogFileItem,
  dateGroups: DateGroup[]
): LogFileItem | null {
  if (!currentFile.date || dateGroups.length < 2) return null
  const currentSkeleton = normalizeFileSkeleton(currentFile.relativePath)

  const earlierGroups = dateGroups
    .filter((g) => g.date < currentFile.date)
    .sort((a, b) => b.date.localeCompare(a.date))

  let categoryFallback: LogFileItem | null = null

  for (const group of earlierGroups) {
    const exactMatch = group.files.find(
      (f) =>
        f.directory === currentFile.directory &&
        normalizeFileSkeleton(f.relativePath) === currentSkeleton
    )
    if (exactMatch) {
      return exactMatch
    }
    if (!categoryFallback) {
      const catMatch = group.files.find(
        (f) => f.directory === currentFile.directory && f.category === currentFile.category
      )
      if (catMatch) categoryFallback = catMatch
    }
  }

  return categoryFallback
}

/**
 * Diff today's clustered issue report against a historical baseline report using stable IssueCluster.id keys.
 */
export function computeIssueBaselineDiff(
  current: FileIssueReport,
  baseline: FileIssueReport,
  baselineDate: string
): IssueBaselineDiff {
  const baselineCounts = new Map<string, number>()
  for (const c of baseline.clusters) {
    baselineCounts.set(c.id, c.count)
  }

  const currentIds = new Set<string>()
  const newClusterIds: string[] = []
  const countDeltaById: Record<string, number> = {}

  for (const c of current.clusters) {
    currentIds.add(c.id)
    const prevCount = baselineCounts.get(c.id)
    if (prevCount === undefined) {
      newClusterIds.push(c.id)
    } else {
      countDeltaById[c.id] = c.count - prevCount
    }
  }

  let resolvedCount = 0
  for (const id of baselineCounts.keys()) {
    if (!currentIds.has(id)) {
      resolvedCount++
    }
  }

  return {
    baselineFile: baseline.file,
    baselineDate,
    newClusterIds,
    countDeltaById,
    resolvedCount
  }
}
