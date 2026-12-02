import type { LogLevel } from './types'

interface ParsedSearchQuery {
  query: string
  /** Deduplicated literal AND terms (max `MAX_POSITIVE_TERMS`); empty in regex mode. */
  positiveTerms: string[]
  excludeTerms: string[]
  /** Structured `level:ERRO,WARN` OR filter levels; empty in regex mode. */
  levels: LogLevel[]
}

const MAX_POSITIVE_TERMS = 6
const MAX_EXCLUDE_TERMS = 8

const CANONICAL_LEVEL_ORDER: readonly LogLevel[] = ['ERRO', 'WARN', 'INFO', 'DEBU', 'HTTP']
const LEVEL_ALIAS_MAP: Record<string, LogLevel> = {
  erro: 'ERRO',
  err: 'ERRO',
  error: 'ERRO',
  warn: 'WARN',
  warning: 'WARN',
  wrn: 'WARN',
  info: 'INFO',
  inf: 'INFO',
  debu: 'DEBU',
  debug: 'DEBU',
  dbg: 'DEBU',
  http: 'HTTP'
}

/** Parse a `level:ERRO,WARN` token into canonical levels; returns null for unknown values so literal searches still work. */
function parseLevelToken(token: string): LogLevel[] | null {
  if (!/^level:/i.test(token)) return null
  const body = token.slice(6).trim()
  if (!body) return null
  const parts = body.split(',').map((s) => s.trim()).filter(Boolean)
  if (parts.length === 0) return null
  const parsed: LogLevel[] = []
  for (const part of parts) {
    const mapped = LEVEL_ALIAS_MAP[part.toLowerCase()]
    if (!mapped) return null
    if (!parsed.includes(mapped)) parsed.push(mapped)
  }
  return parsed.length > 0 ? parsed : null
}

function orderLevels(levels: readonly LogLevel[]): LogLevel[] {
  const unique = new Set(levels)
  return CANONICAL_LEVEL_ORDER.filter((lvl) => unique.has(lvl))
}

/**
 * Parse a user search input into structured `level:` OR filters + literal AND terms + `-exclude` terms.
 * - Regex mode keeps the raw input untouched (`positiveTerms: []`, `levels: []`).
 * - Quoted `"-foo"`, `"level:ERRO"`, or `"foo bar"` stays a single literal positive term.
 * - Unquoted `level:ERRO,WARN` or repeated `level:ERRO level:WARN` merges into `levels` (OR semantics).
 * - Unquoted `-health` or `-"health check"` becomes an exclude term.
 */
export function parseSearchQuery(rawInput: string, isRegex: boolean): ParsedSearchQuery {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    return { query: '', positiveTerms: [], excludeTerms: [], levels: [] }
  }
  if (isRegex) {
    return { query: trimmed, positiveTerms: [], excludeTerms: [], levels: [] }
  }

  const positiveTokens: string[] = []
  const seenPositives = new Set<string>()
  const excludeTerms: string[] = []
  const seenExcludes = new Set<string>()
  const collectedLevels: LogLevel[] = []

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

    // Case 2: Quoted positive phrase `"..."` (supports literal `"-flag"`, `"level:ERRO"`, and `"foo bar"`)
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

    const tokenLevels = parseLevelToken(token)
    if (tokenLevels) {
      for (const lvl of tokenLevels) collectedLevels.push(lvl)
      continue
    }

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
    excludeTerms,
    levels: orderLevels(collectedLevels)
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

/** Parse raw user input into remote IPC `query` / `extraTerms` / `excludeTerms` / `levels` + highlight targets. */
export function buildRemoteSearchTerms(rawInput: string, isRegex: boolean) {
  const parsed = parseSearchQuery(rawInput, isRegex)
  const { primary, extra } = isRegex
    ? { primary: parsed.query, extra: [] }
    : pickPrimarySearchTerm(parsed.positiveTerms)
  return {
    parsed,
    query: primary,
    extraTerms: extra.length > 0 ? extra : undefined,
    excludeTerms: parsed.excludeTerms.length > 0 ? parsed.excludeTerms : undefined,
    levels: parsed.levels
  }
}

export type FieldPickMode = 'replace' | 'exclude' | 'append'

export function pickModeFromClick(e: { altKey: boolean; shiftKey: boolean }): FieldPickMode {
  return e.altKey ? 'exclude' : e.shiftKey ? 'append' : 'replace'
}

/** Quote a literal positive term when whitespace, a leading `-`, or a `level:` prefix would otherwise alter tokenization. */
export function formatPositiveQuery(term: string): string {
  const clean = term.trim()
  if (!clean) return ''
  if (clean.includes('"')) {
    return clean.startsWith('-') || parseLevelToken(clean) ? `"${clean.replace(/"/g, '')}"` : clean
  }
  return /\s/.test(clean) || clean.startsWith('-') || Boolean(parseLevelToken(clean))
    ? `"${clean}"`
    : clean
}

/** Replace or clear the `level:...` filter token inside a query while keeping positive and `-exclude` terms intact. */
export function setLevelsInQuery(
  rawInput: string,
  isRegex: boolean,
  levels: readonly LogLevel[]
): string {
  const ordered = orderLevels(levels)
  const levelToken = ordered.length > 0 ? `level:${ordered.join(',')}` : ''
  if (isRegex) return levelToken
  const parsed = parseSearchQuery(rawInput, false)
  const parts: string[] = []
  if (levelToken) parts.push(levelToken)
  for (const pos of parsed.positiveTerms) {
    const formatted = formatPositiveQuery(pos)
    if (formatted) parts.push(formatted)
  }
  for (const ex of parsed.excludeTerms) {
    const formatted = formatExcludeToken(ex)
    if (formatted) parts.push(formatted)
  }
  return parts.join(' ')
}

/** Toggle a single `LogLevel` inside the query's `level:...` OR list. */
export function toggleLevelInQuery(
  rawInput: string,
  isRegex: boolean,
  level: LogLevel
): string {
  const current = isRegex ? [] : parseSearchQuery(rawInput, false).levels
  const next = current.includes(level)
    ? current.filter((l) => l !== level)
    : [...current, level]
  return setLevelsInQuery(rawInput, isRegex, next)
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

export const MAX_RECENT_SEARCHES = 12

export interface SearchCondition {
  query: string
  isRegex: boolean
  caseSensitive: boolean
}

function isSameSearchCondition(a: SearchCondition, b: SearchCondition): boolean {
  return a.query === b.query && a.isRegex === b.isRegex && a.caseSensitive === b.caseSensitive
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
