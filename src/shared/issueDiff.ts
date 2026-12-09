import type { DateGroup, FileIssueReport, IssueCluster, LogFileItem } from './types'

export const ISSUE_TEMPLATE_WILDCARD = '<*>'
export const DRAIN_SIMILARITY_THRESHOLD = 0.65

export interface IssueBaselineDiff {
  baselineFile: string
  baselineDate: string
  newClusterIds: string[]
  countDeltaById: Record<string, number>
  resolvedCount: number
}

const DATE_TOKEN_RE = /20\d{2}[-_]?(?:0[1-9]|1[0-2])[-_]?(?:0[1-9]|[12]\d|3[01])/g

/**
 * Tokenize a normalized message for Drain-lite template matching across both ASCII and CJK logs.
 */
export function tokenizeIssueTemplate(normalized: string): string[] {
  if (!normalized) return []
  return normalized.split(/\s+/).filter(Boolean)
}

export function isTemplateWildcardToken(tok: string): boolean {
  return (
    tok === ISSUE_TEMPLATE_WILDCARD ||
    tok === `"${ISSUE_TEMPLATE_WILDCARD}"` ||
    tok === `'${ISSUE_TEMPLATE_WILDCARD}'` ||
    tok === `\`${ISSUE_TEMPLATE_WILDCARD}\``
  )
}

const CAUSE_MARKER_TOKEN_RE = /(?:^|[._-])(?:error|err|reason|cause|exception):$/i
const PATH_TOKEN_RE = /^['"`]?\/[^\s/]+\/[^\s]*/

/**
 * Drain-lite token template similarity:
 * - For >= 4 tokens: requires >= 3 concrete token matches, >= 65% similarity, and anchored start or end.
 * - For 3-token CJK-rich phrases (e.g. `同步门店 万达广场店 离线设备配置失败`): requires both start
 *   and end anchored with >= 10 fixed characters so short ASCII triples like `connect mysql failed`
 *   vs `connect redis failed` are never over-merged.
 * - Guards against over-merging distinct semantic error codes (surviving numeric tokens), distinct
 *   normalized paths, distinct cause values after `error:`/`reason:`, and multi-word differing phrases.
 */
export function computeTemplateSimilarity(template: string[], candidate: string[]): number {
  if (template.length !== candidate.length || template.length < 3) return 0

  let matchedConcrete = 0
  let matchedTotal = 0
  let matchedConcreteChars = 0
  let hasCjk = false
  let prevConcreteMismatch = false
  for (let i = 0; i < template.length; i++) {
    const a = template[i]
    const b = candidate[i]
    if (a === b) {
      prevConcreteMismatch = false
      matchedTotal++
      if (!isTemplateWildcardToken(a)) {
        matchedConcrete++
        matchedConcreteChars += a.length
        if (/[\p{Script=Han}]/u.test(a)) hasCjk = true
      }
    } else if (isTemplateWildcardToken(a) || isTemplateWildcardToken(b)) {
      prevConcreteMismatch = false
      matchedTotal += 0.5
    } else {
      // Never wildcard preserved semantic error codes, distinct normalized paths,
      // explicit error/cause values, or consecutive multi-word error phrases.
      if (/\d/.test(a) || /\d/.test(b)) return 0
      if (PATH_TOKEN_RE.test(a) || PATH_TOKEN_RE.test(b)) return 0
      if (i > 0 && template[i - 1] === candidate[i - 1] && CAUSE_MARKER_TOKEN_RE.test(template[i - 1])) {
        return 0
      }
      if (prevConcreteMismatch) return 0
      prevConcreteMismatch = true
    }
  }

  const firstMatch = template[0] === candidate[0] && !isTemplateWildcardToken(template[0])
  const lastMatch =
    template[template.length - 1] === candidate[candidate.length - 1] &&
    !isTemplateWildcardToken(template[template.length - 1])

  if (template.length === 3) {
    if (!(hasCjk && firstMatch && lastMatch && matchedConcreteChars >= 10)) return 0
    return matchedTotal / template.length
  }

  if (matchedConcrete < 3) return 0
  if (!firstMatch && !lastMatch) return 0

  return matchedTotal / template.length
}

export function mergeTemplateTokens(template: string[], candidate: string[]): string[] {
  return template.map((tok, i) => (tok === candidate[i] ? tok : ISSUE_TEMPLATE_WILDCARD))
}

function splitClusterId(id: string): { scopeKey: string; tokens: string[] } | null {
  let pos = -1
  for (let i = 0; i < 4; i++) {
    pos = id.indexOf('|', pos + 1)
    if (pos === -1) return null
  }
  const tokens = tokenizeIssueTemplate(id.slice(pos + 1))
  if (tokens.length < 3) return null
  return { scopeKey: id.slice(0, pos), tokens }
}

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
 * Diff today's clustered issue report against a historical baseline report.
 * Uses exact cluster ID matching first, then Drain-lite template matching within the same
 * structural scope so 1-vs-N occurrence wildcard drift never causes false NEW/resolved alerts.
 */
export function computeIssueBaselineDiff(
  current: FileIssueReport,
  baseline: FileIssueReport,
  baselineDate: string
): IssueBaselineDiff {
  const baselineCounts = new Map<string, number>()
  for (const c of baseline.clusters) {
    baselineCounts.set(c.id, (baselineCounts.get(c.id) ?? 0) + c.count)
  }

  const matchedBaselineIds = new Set<string>()
  const unmatchedCurrent: IssueCluster[] = []
  const countDeltaById: Record<string, number> = {}

  for (const c of current.clusters) {
    const prevCount = baselineCounts.get(c.id)
    if (prevCount !== undefined) {
      matchedBaselineIds.add(c.id)
      countDeltaById[c.id] = c.count - prevCount
    } else {
      unmatchedCurrent.push(c)
    }
  }

  // Pass 2: match remaining clusters via template similarity within identical scope & token length
  const newClusterIds: string[] = []
  if (unmatchedCurrent.length > 0) {
    const baselineBuckets = new Map<string, Array<{ id: string; count: number; tokens: string[] }>>()
    for (const [id, count] of baselineCounts.entries()) {
      if (matchedBaselineIds.has(id)) continue
      const parsed = splitClusterId(id)
      if (!parsed) continue
      const bucketKey = `${parsed.scopeKey}#${parsed.tokens.length}`
      const bucket = baselineBuckets.get(bucketKey)
      if (bucket) bucket.push({ id, count, tokens: parsed.tokens })
      else baselineBuckets.set(bucketKey, [{ id, count, tokens: parsed.tokens }])
    }

    for (const c of unmatchedCurrent) {
      const parsed = splitClusterId(c.id)
      let bestMatch: { id: string; count: number } | undefined
      if (parsed) {
        const bucket = baselineBuckets.get(`${parsed.scopeKey}#${parsed.tokens.length}`)
        if (bucket) {
          let bestScore = 0
          for (const item of bucket) {
            if (matchedBaselineIds.has(item.id)) continue
            const score = computeTemplateSimilarity(item.tokens, parsed.tokens)
            if (score >= DRAIN_SIMILARITY_THRESHOLD && score > bestScore) {
              bestScore = score
              bestMatch = item
            }
          }
        }
      }

      if (bestMatch) {
        matchedBaselineIds.add(bestMatch.id)
        countDeltaById[c.id] = c.count - bestMatch.count
      } else {
        newClusterIds.push(c.id)
      }
    }
  }

  let resolvedCount = 0
  for (const id of baselineCounts.keys()) {
    if (!matchedBaselineIds.has(id)) {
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
