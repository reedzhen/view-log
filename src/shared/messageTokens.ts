export type MessageTokenKind = 'plain' | 'key' | 'val' | 'num' | 'dim' | 'erro'

interface MessageToken {
  kind: MessageTokenKind
  text: string
}

export interface HighlightedMessageRun {
  kind: MessageTokenKind
  text: string
  highlighted?: boolean
}

const MAX_SYNTAX_LEN = 4000
const FAST_SKIP_RE = /[=:./-]|true|false/i
const KV_KEY_RE = /(?:[A-Za-z_][A-Za-z0-9_.-]{0,31}|[\u4e00-\u9fa5]{1,12})=(?!=)/y
const URL_RE = /https?:\/\/[^\s,)，。；;)\]]+/iy
const IPV4_RE = /(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![A-Za-z0-9_.])/y
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f-])/iy
const POSIX_PATH_RE = /\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/y
const NUM_OR_BOOL_RE =
  /^(?:true|false|-?(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)*)(?:ms|us|µs|ns|s|kb|mb|gb|b|%)?|\d+x\d+(?:x\d+)?)$/i
const DIM_VAL_RE = /^(?:-|n\/a|none|null)$/i
const ERR_KEY_RE = /^(?:err|error)$/i
const SAFE_ERR_VAL_RE = /^(?:-|n\/a|none|null|0|ok|false|""|'')$/i

function matchSticky(re: RegExp, text: string, idx: number): string | null {
  re.lastIndex = idx
  const m = re.exec(text)
  return m ? m[0] : null
}

const BOUNDARY_CHAR_RE = /[\s([{,;，。；、：（]/

function isBoundaryBefore(text: string, idx: number): boolean {
  if (idx <= 0) return true
  const ch = text[idx - 1]
  if (ch === ' ' || ch === '\t') return true
  if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9')) return false
  return BOUNDARY_CHAR_RE.test(ch)
}

function isValueStopChar(ch: string): boolean {
  return /[\s,;)[\]}，。；、）（]/.test(ch)
}

function pushToken(tokens: MessageToken[], kind: MessageTokenKind, text: string): void {
  if (!text) return
  const last = tokens[tokens.length - 1]
  if (last && last.kind === kind) {
    last.text += text
  } else {
    tokens.push({ kind, text })
  }
}

/**
 * Scan an inline JSON object starting at `{` where the next non-space char is `"` or `}`.
 * Returns the index after the matching `}`, or -1 if malformed.
 */
function scanInlineJson(text: string, start: number, limit: number, out: MessageToken[]): number {
  let i = start
  let depth = 0
  const local: MessageToken[] = []

  while (i < limit) {
    const ch = text[i]
    if (ch === '{' || ch === '[') {
      depth++
      pushToken(local, 'dim', ch)
      i++
      continue
    }
    if (ch === '}' || ch === ']') {
      depth--
      pushToken(local, 'dim', ch)
      i++
      if (depth <= 0) {
        for (const t of local) pushToken(out, t.kind, t.text)
        return i
      }
      continue
    }
    if (ch === ',' || ch === ':') {
      pushToken(local, 'dim', ch)
      i++
      continue
    }
    if (ch === ' ' || ch === '\t') {
      let end = i + 1
      while (end < limit && (text[end] === ' ' || text[end] === '\t')) end++
      pushToken(local, 'plain', text.slice(i, end))
      i = end
      continue
    }
    if (ch === '"') {
      let end = i + 1
      let closed = false
      while (end < limit) {
        const c = text[end]
        if (c === '\\') {
          end += 2
          continue
        }
        if (c === '"') {
          end++
          closed = true
          break
        }
        end++
      }
      if (!closed) return -1
      let look = end
      while (look < limit && (text[look] === ' ' || text[look] === '\t')) look++
      const isKey = look < limit && text[look] === ':'
      pushToken(local, isKey ? 'key' : 'val', text.slice(i, end))
      i = end
      continue
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      let end = i + 1
      while (end < limit && /[0-9.eE+-]/.test(text[end])) end++
      pushToken(local, 'num', text.slice(i, end))
      i = end
      continue
    }
    if (text.startsWith('true', i)) {
      pushToken(local, 'num', 'true')
      i += 4
      continue
    }
    if (text.startsWith('false', i)) {
      pushToken(local, 'num', 'false')
      i += 5
      continue
    }
    if (text.startsWith('null', i)) {
      pushToken(local, 'dim', 'null')
      i += 4
      continue
    }
    return -1
  }

  return -1
}

function classifyKvValue(key: string, value: string): MessageTokenKind {
  if (!value || DIM_VAL_RE.test(value)) return 'dim'
  if (ERR_KEY_RE.test(key) && !SAFE_ERR_VAL_RE.test(value)) return 'erro'
  if (NUM_OR_BOOL_RE.test(value)) return 'num'
  return 'val'
}

/**
 * Lightweight single-pass O(N) semantic tokenizer for log messages.
 * Highlights `key=value` pairs, inline JSON objects, URLs, IPv4s, UUIDs, POSIX paths, numbers, and booleans
 * while keeping narrative prose clean and readable.
 */
export function tokenizeLogMessage(text: string): MessageToken[] {
  if (!text) return []
  if (!FAST_SKIP_RE.test(text)) {
    return [{ kind: 'plain', text }]
  }

  const limit = Math.min(text.length, MAX_SYNTAX_LEN)
  const work = limit < text.length ? text.slice(0, limit) : text
  const tokens: MessageToken[] = []
  let plainStart = 0
  let i = 0

  const flushPlain = (end: number): void => {
    if (end > plainStart) {
      pushToken(tokens, 'plain', work.slice(plainStart, end))
    }
  }

  while (i < limit) {
    const ch = work[i]

    // 1. Inline JSON object: `{"...` or `{}`
    if (ch === '{' && i + 1 < limit && (work[i + 1] === '"' || work[i + 1] === '}')) {
      flushPlain(i)
      const jsonEnd = scanInlineJson(work, i, limit, tokens)
      if (jsonEnd !== -1) {
        i = jsonEnd
        plainStart = i
        continue
      }
      plainStart = i
      i++
      continue
    }

    if (isBoundaryBefore(work, i)) {
      // 2. Standalone URL (check before key=value so `?a=1&b=2` stays part of URL)
      if (ch === 'h' || ch === 'H') {
        const urlHit = matchSticky(URL_RE, work, i)
        if (urlHit) {
          flushPlain(i)
          pushToken(tokens, 'val', urlHit)
          i += urlHit.length
          plainStart = i
          continue
        }
      }

      // 3. Key=value pair (ASCII or CJK key)
      const kvHit = matchSticky(KV_KEY_RE, work, i)
      if (kvHit) {
        const key = kvHit.slice(0, -1)
        flushPlain(i)
        pushToken(tokens, 'key', key)
        pushToken(tokens, 'dim', '=')
        i += kvHit.length

        if (i < limit) {
          const vc = work[i]
          if (vc === '{' && i + 1 < limit && (work[i + 1] === '"' || work[i + 1] === '}')) {
            const jsonEnd = scanInlineJson(work, i, limit, tokens)
            if (jsonEnd !== -1) {
              i = jsonEnd
              plainStart = i
              continue
            }
          }
          if (vc === '"' || vc === "'") {
            let end = i + 1
            let closed = false
            while (end < limit) {
              if (work[end] === '\\') {
                end += 2
                continue
              }
              if (work[end] === vc) {
                end++
                closed = true
                break
              }
              end++
            }
            if (closed) {
              const rawVal = work.slice(i, end)
              const kind =
                ERR_KEY_RE.test(key) && !SAFE_ERR_VAL_RE.test(rawVal) ? 'erro' : 'val'
              pushToken(tokens, kind, rawVal)
              i = end
              plainStart = i
              continue
            }
          }

          let end = i
          while (end < limit) {
            const c = work[end]
            if (c === '(') {
              const closeIdx = work.indexOf(')', end + 1)
              if (closeIdx !== -1 && closeIdx < limit && !/\s/.test(work.slice(end, closeIdx))) {
                end = closeIdx + 1
                continue
              }
              break
            }
            if (isValueStopChar(c)) break
            end++
          }
          if (end > i) {
            const val = work.slice(i, end)
            pushToken(tokens, classifyKvValue(key, val), val)
            i = end
          }
        }
        plainStart = i
        continue
      }

      // 4. Standalone IPv4 / UUID / POSIX path
      if (ch >= '0' && ch <= '9') {
        const hit = matchSticky(UUID_RE, work, i) ?? matchSticky(IPV4_RE, work, i)
        if (hit) {
          flushPlain(i)
          pushToken(tokens, 'val', hit)
          i += hit.length
          plainStart = i
          continue
        }
      } else if ((ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')) {
        const uuidHit = matchSticky(UUID_RE, work, i)
        if (uuidHit) {
          flushPlain(i)
          pushToken(tokens, 'val', uuidHit)
          i += uuidHit.length
          plainStart = i
          continue
        }
      } else if (ch === '/') {
        const pathHit = matchSticky(POSIX_PATH_RE, work, i)
        if (pathHit) {
          flushPlain(i)
          pushToken(tokens, 'val', pathHit)
          i += pathHit.length
          plainStart = i
          continue
        }
      }
    }

    i++
  }

  flushPlain(limit)
  if (limit < text.length) {
    pushToken(tokens, 'plain', text.slice(limit))
  }

  return tokens
}

/**
 * Overlay search-query highlight spans onto pre-tokenized runs via a linear two-pointer merge,
 * returning `tokens` with zero allocations when `regex` is null or finds no matches.
 */
export function overlayMessageHighlights(
  tokens: readonly MessageToken[],
  text: string,
  regex: RegExp | null
): readonly HighlightedMessageRun[] {
  if (!text || tokens.length === 0) return []
  if (!regex) return tokens

  const gRegex = regex.global ? regex : new RegExp(regex.source, `${regex.flags}g`)
  gRegex.lastIndex = 0
  const ranges: Array<[number, number]> = []
  let match: RegExpExecArray | null
  let guard = 0
  while ((match = gRegex.exec(text)) !== null && guard < 200) {
    guard++
    if (match[0].length === 0) {
      gRegex.lastIndex++
      continue
    }
    ranges.push([match.index, match.index + match[0].length])
  }

  if (ranges.length === 0) return tokens

  const runs: HighlightedMessageRun[] = []
  let tokOffset = 0
  let rangeIdx = 0

  for (let tokIdx = 0; tokIdx < tokens.length; tokIdx++) {
    const tok = tokens[tokIdx]
    const tokEnd = tokOffset + tok.text.length
    let cursor = tokOffset

    while (rangeIdx < ranges.length && ranges[rangeIdx][1] <= cursor) {
      rangeIdx++
    }

    while (cursor < tokEnd) {
      if (rangeIdx >= ranges.length || ranges[rangeIdx][0] >= tokEnd) {
        runs.push({
          kind: tok.kind,
          text: cursor === tokOffset ? tok.text : text.slice(cursor, tokEnd)
        })
        cursor = tokEnd
        break
      }

      const [rStart, rEnd] = ranges[rangeIdx]
      if (cursor < rStart) {
        const segEnd = Math.min(rStart, tokEnd)
        runs.push({ kind: tok.kind, text: text.slice(cursor, segEnd) })
        cursor = segEnd
      } else {
        const segEnd = Math.min(rEnd, tokEnd)
        const prev = runs[runs.length - 1]
        const segText = text.slice(cursor, segEnd)
        if (prev && prev.highlighted) {
          prev.text += segText
        } else {
          runs.push({ kind: tok.kind, text: segText, highlighted: true })
        }
        cursor = segEnd
        if (cursor >= rEnd) {
          rangeIdx++
        }
      }
    }

    tokOffset = tokEnd
  }

  return runs
}

export function buildHighlightedMessageRuns(
  text: string,
  regex: RegExp | null
): readonly HighlightedMessageRun[] {
  if (!text) return []
  return overlayMessageHighlights(tokenizeLogMessage(text), text, regex)
}
