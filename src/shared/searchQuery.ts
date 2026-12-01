interface ParsedSearchQuery {
  query: string
  /** Deduplicated literal AND terms (max `MAX_POSITIVE_TERMS`); empty in regex mode. */
  positiveTerms: string[]
  excludeTerms: string[]
}

const MAX_POSITIVE_TERMS = 6
const MAX_EXCLUDE_TERMS = 8

/**
 * Parse a user search input into positive literal AND terms + `-exclude` noise-reduction terms.
 * - Regex mode keeps the raw input untouched (`positiveTerms: []`).
 * - Quoted `"-foo"` or `"foo bar"` stays a single literal positive term; unquoted whitespace-separated words become AND terms; unquoted `-health` or `-"health check"` becomes an exclude term.
 */
export function parseSearchQuery(rawInput: string, isRegex: boolean): ParsedSearchQuery {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    return { query: '', positiveTerms: [], excludeTerms: [] }
  }
  if (isRegex) {
    return { query: trimmed, positiveTerms: [], excludeTerms: [] }
  }

  const positiveTokens: string[] = []
  const seenPositives = new Set<string>()
  const excludeTerms: string[] = []
  const seenExcludes = new Set<string>()

  const pushPositive = (raw: string): void => {
    const val = raw.trim()
    if (!val) return
    const key = val.toLowerCase()
    if (!seenPositives.has(key) && positiveTokens.length < MAX_POSITIVE_TERMS) {
      seenPositives.add(key)
      positiveTokens.push(val)
    }
  }

  let i = 0
  const len = trimmed.length

  while (i < len) {
    while (i < len && /\s/.test(trimmed[i])) i++
    if (i >= len) break

    // Case 1: Exclude quoted phrase `-"..."`
    if (trimmed[i] === '-' && i + 1 < len && trimmed[i + 1] === '"') {
      const endQuote = trimmed.indexOf('"', i + 2)
      if (endQuote !== -1) {
        const phrase = trimmed.slice(i + 2, endQuote).trim()
        if (phrase) {
          const key = phrase.toLowerCase()
          if (!seenExcludes.has(key) && excludeTerms.length < MAX_EXCLUDE_TERMS) {
            seenExcludes.add(key)
            excludeTerms.push(phrase)
          }
        }
        i = endQuote + 1
        continue
      }
    }

    // Case 2: Quoted positive phrase `"..."` (supports literal `"-flag"` and `"foo bar"`)
    if (trimmed[i] === '"') {
      const endQuote = trimmed.indexOf('"', i + 1)
      if (endQuote !== -1) {
        pushPositive(trimmed.slice(i + 1, endQuote))
        i = endQuote + 1
        continue
      }
    }

    // Case 3: Unquoted token
    const start = i
    while (i < len && !/\s/.test(trimmed[i])) i++
    const token = trimmed.slice(start, i)

    if (token.startsWith('-') && token.length >= 2) {
      const excluded = token.slice(1)
      const key = excluded.toLowerCase()
      if (!seenExcludes.has(key) && excludeTerms.length < MAX_EXCLUDE_TERMS) {
        seenExcludes.add(key)
        excludeTerms.push(excluded)
      }
    } else {
      pushPositive(token)
    }
  }

  return {
    query: positiveTokens.join(' ').trim(),
    positiveTerms: positiveTokens,
    excludeTerms
  }
}

/**
 * Pick the most selective literal term as the primary remote `-F` scan pattern so SSH/local
 * first-pass scanning narrows candidates aggressively without extra server work.
 */
export function pickPrimarySearchTerm(terms: readonly string[]): {
  primary: string
  extra: string[]
} {
  const clean = terms.map((t) => t.trim()).filter(Boolean)
  if (clean.length <= 1) {
    return { primary: clean[0] ?? '', extra: [] }
  }
  const score = (t: string): number => (/^\d+$/.test(t) ? t.length * 0.5 : t.length)
  let bestIdx = 0
  let bestScore = score(clean[0])
  for (let i = 1; i < clean.length; i++) {
    const sc = score(clean[i])
    if (sc > bestScore) {
      bestScore = sc
      bestIdx = i
    }
  }
  return {
    primary: clean[bestIdx],
    extra: clean.filter((_, idx) => idx !== bestIdx)
  }
}

function formatExcludeToken(term: string): string {
  const clean = term.trim()
  if (!clean) return ''
  return /\s/.test(clean) ? `-"${clean.replace(/"/g, '')}"` : `-${clean}`
}

export const MAX_SEARCHABLE_TEXT_LEN = 160

/** Whether a picked selection or JSON scalar can safely be fed into single-line literal search/exclude. */
export function isSearchableText(text: string): boolean {
  return (
    text.length > 0 &&
    text.length <= MAX_SEARCHABLE_TEXT_LEN &&
    !text.includes('\n') &&
    !text.includes('"')
  )
}

/** Parse raw user input into remote IPC `query` / `extraTerms` / `excludeTerms` + highlight targets. */
export function buildRemoteSearchTerms(rawInput: string, isRegex: boolean) {
  const parsed = parseSearchQuery(rawInput, isRegex)
  const { primary, extra } = isRegex
    ? { primary: parsed.query, extra: [] }
    : pickPrimarySearchTerm(parsed.positiveTerms)
  return {
    parsed,
    query: primary,
    extraTerms: extra.length > 0 ? extra : undefined,
    excludeTerms: parsed.excludeTerms.length > 0 ? parsed.excludeTerms : undefined
  }
}

export type FieldPickMode = 'replace' | 'exclude' | 'append'

export function pickModeFromClick(e: { altKey: boolean; shiftKey: boolean }): FieldPickMode {
  return e.altKey ? 'exclude' : e.shiftKey ? 'append' : 'replace'
}

/** Quote a literal positive term when whitespace or a leading `-` would otherwise alter tokenization. */
export function formatPositiveQuery(term: string): string {
  const clean = term.trim()
  if (!clean) return ''
  if (clean.includes('"')) {
    return clean.startsWith('-') ? `"${clean.replace(/"/g, '')}"` : clean
  }
  return /\s/.test(clean) || clean.startsWith('-') ? `"${clean}"` : clean
}

export function removeExcludeTermFromQuery(rawInput: string, termToRemove: string): string {
  const parsed = parseSearchQuery(rawInput, false)
  const targetLow = termToRemove.toLowerCase()
  const remainingExcludes = parsed.excludeTerms.filter((t) => t.toLowerCase() !== targetLow)
  const parts: string[] = parsed.positiveTerms.map(formatPositiveQuery).filter(Boolean)
  for (const ex of remainingExcludes) {
    parts.push(formatExcludeToken(ex))
  }
  return parts.join(' ')
}

export function matchesAllTerms(
  text: string,
  terms: readonly string[] | undefined,
  caseSensitive = false
): boolean {
  if (!terms || terms.length === 0) return true
  if (caseSensitive) {
    return terms.every((term) => term.length === 0 || text.includes(term))
  }
  const lower = text.toLowerCase()
  return terms.every((term) => term.length === 0 || lower.includes(term.toLowerCase()))
}

export function matchesExcludeTerms(
  text: string,
  excludeTerms: readonly string[] | undefined,
  caseSensitive = false
): boolean {
  if (!excludeTerms || excludeTerms.length === 0) return false
  if (caseSensitive) {
    return excludeTerms.some((term) => term.length > 0 && text.includes(term))
  }
  const lower = text.toLowerCase()
  return excludeTerms.some((term) => term.length > 0 && lower.includes(term.toLowerCase()))
}

const PATH_PLACEHOLDER_SEG_RE = /^:(?:id|uuid|hex)$/

/**
 * Literal search term for a value picked from the field distribution panel.
 * A normalized path such as `/orders/:id` is cut before its first placeholder so it still matches raw lines.
 */
export function fieldSearchTerm(value: string): string {
  const segments = value.split('/')
  const placeholderIdx = segments.findIndex((seg) => PATH_PLACEHOLDER_SEG_RE.test(seg))
  if (placeholderIdx === -1) return value
  const prefix = segments.slice(0, placeholderIdx).join('/')
  return prefix ? `${prefix}/` : ''
}

/** Append a literal positive AND term (deduplicated); drops regex input because regex mode has no AND tokens. */
export function appendPositiveTerm(rawInput: string, isRegex: boolean, term: string): string {
  const token = formatPositiveQuery(term)
  const base = isRegex ? '' : rawInput.trim()
  if (!token) return base
  if (base) {
    const targetLow = term.trim().toLowerCase()
    if (parseSearchQuery(base, false).positiveTerms.some((t) => t.toLowerCase() === targetLow)) {
      return base
    }
  }
  return [base, token].filter(Boolean).join(' ')
}

/** Append a `-exclude` term (deduplicated); a regex input is dropped because regex mode has no excludes. */
export function appendExcludeTerm(rawInput: string, isRegex: boolean, term: string): string {
  const token = formatExcludeToken(term)
  const base = isRegex ? '' : rawInput.trim()
  if (!token) return base
  if (base) {
    const targetLow = term.trim().replace(/"/g, '').toLowerCase()
    if (parseSearchQuery(base, false).excludeTerms.some((t) => t.toLowerCase() === targetLow)) {
      return base
    }
  }
  return [base, token].filter(Boolean).join(' ')
}

export interface SavedSearch {
  id: string
  name: string
  query: string
  isRegex: boolean
  caseSensitive: boolean
}

export const MAX_SAVED_SEARCHES = 30
export const MAX_RECENT_SEARCHES = 12

export type SearchCondition = Pick<SavedSearch, 'query' | 'isRegex' | 'caseSensitive'>

function isSameSearchCondition(a: SearchCondition, b: SearchCondition): boolean {
  return a.query === b.query && a.isRegex === b.isRegex && a.caseSensitive === b.caseSensitive
}

export function findSavedSearch(
  list: readonly SavedSearch[],
  cond: SearchCondition
): SavedSearch | undefined {
  const normalized: SearchCondition = { ...cond, query: cond.query.trim() }
  return list.find((s) => isSameSearchCondition(s, normalized))
}

/** Newest first; saving the same condition again replaces the old entry. */
export function upsertSavedSearch(list: readonly SavedSearch[], item: SavedSearch): SavedSearch[] {
  const query = item.query.trim()
  if (!query) return [...list]
  const normalized: SavedSearch = {
    ...item,
    query,
    name: item.name.trim() || query
  }
  const existing = findSavedSearch(list, normalized)
  return [normalized, ...list.filter((s) => s !== existing)].slice(0, MAX_SAVED_SEARCHES)
}

/** Newest first; deduplicates identical query + flags and caps at `MAX_RECENT_SEARCHES`. */
export function pushRecentSearch(
  list: SearchCondition[],
  cond: SearchCondition
): SearchCondition[] {
  const query = cond.query.trim()
  if (!query) return list
  const normalized: SearchCondition = {
    query,
    isRegex: cond.isRegex,
    caseSensitive: cond.caseSensitive
  }
  if (list.length > 0 && isSameSearchCondition(list[0], normalized)) return list
  return [normalized, ...list.filter((s) => !isSameSearchCondition(s, normalized))].slice(
    0,
    MAX_RECENT_SEARCHES
  )
}
