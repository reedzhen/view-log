interface ParsedSearchQuery {
  query: string
  excludeTerms: string[]
}

const MAX_EXCLUDE_TERMS = 8

/**
 * Parse a user search input into positive query + `-exclude` noise-reduction terms.
 * - Regex mode keeps the raw input untouched.
 * - Quoted `"-foo"` stays a literal positive search term; unquoted `-health` or `-"health check"` becomes an exclude term.
 */
export function parseSearchQuery(rawInput: string, isRegex: boolean): ParsedSearchQuery {
  const trimmed = rawInput.trim()
  if (!trimmed) {
    return { query: '', excludeTerms: [] }
  }
  if (isRegex) {
    return { query: trimmed, excludeTerms: [] }
  }

  const positiveTokens: string[] = []
  const excludeTerms: string[] = []
  const seenExcludes = new Set<string>()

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

    // Case 2: Quoted positive phrase `"..."` (supports literal `"-flag"`)
    if (trimmed[i] === '"') {
      const endQuote = trimmed.indexOf('"', i + 1)
      if (endQuote !== -1) {
        const phrase = trimmed.slice(i + 1, endQuote)
        if (phrase) positiveTokens.push(phrase)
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
      positiveTokens.push(token)
    }
  }

  return {
    query: positiveTokens.join(' ').trim(),
    excludeTerms
  }
}

function formatExcludeToken(term: string): string {
  const clean = term.trim()
  if (!clean) return ''
  return /\s/.test(clean) ? `-"${clean.replace(/"/g, '')}"` : `-${clean}`
}

export function appendExcludeTermToQuery(rawInput: string, term: string): string {
  const clean = term.trim()
  if (!clean) return rawInput
  const parsed = parseSearchQuery(rawInput, false)
  if (parsed.excludeTerms.some((t) => t.toLowerCase() === clean.toLowerCase())) {
    return rawInput
  }
  const token = formatExcludeToken(clean)
  return rawInput.trim() ? `${rawInput.trim()} ${token}` : token
}

export function removeExcludeTermFromQuery(rawInput: string, termToRemove: string): string {
  const parsed = parseSearchQuery(rawInput, false)
  const targetLow = termToRemove.toLowerCase()
  const remainingExcludes = parsed.excludeTerms.filter((t) => t.toLowerCase() !== targetLow)
  const parts: string[] = []
  if (parsed.query) {
    // Re-quote literal positive query if it starts with `-`
    parts.push(parsed.query.startsWith('-') ? `"${parsed.query}"` : parsed.query)
  }
  for (const ex of remainingExcludes) {
    parts.push(formatExcludeToken(ex))
  }
  return parts.join(' ')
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
