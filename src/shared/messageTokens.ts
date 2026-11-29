export type MessageTokenKind = 'plain' | 'key' | 'val' | 'num' | 'dim' | 'erro'

export interface MessageToken {
  kind: MessageTokenKind
  text: string
}

export interface HighlightedMessageRun {
  kind: MessageTokenKind
  text: string
  highlighted: boolean
}

const MAX_SYNTAX_LEN = 4000
const FAST_SKIP_RE = /[=:./-]|true|false/i
const KV_KEY_RE = /^(?:[A-Za-z_][A-Za-z0-9_.-]{0,31}|[\u4e00-\u9fa5]{1,12})=(?!=)/
const URL_RE = /^https?:\/\/[^\s,)，。；;)\]]+/i
const IPV4_RE = /^(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![A-Za-z0-9_.])/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f-])/i
const POSIX_PATH_RE = /^\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/
const NUM_OR_BOOL_RE =
  /^(?:true|false|-?(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)*)(?:ms|us|µs|ns|s|kb|mb|gb|b|%)?|\d+x\d+(?:x\d+)?)$/i
const DIM_VAL_RE = /^(?:-|n\/a|none|null)$/i
const ERR_KEY_RE = /^(?:err|error)$/i
const SAFE_ERR_VAL_RE = /^(?:-|n\/a|none|null|0|ok|false|""|'')$/i

function isBoundaryBefore(text: string, idx: number): boolean {
  if (idx <= 0) return true
  const ch = text[idx - 1]
  return /[\s([{,;，。；、：（]/.test(ch)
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
  const tokens: MessageToken[] = []
  let plainStart = 0
  let i = 0

  const flushPlain = (end: number): void => {
    if (end > plainStart) {
      pushToken(tokens, 'plain', text.slice(plainStart, end))
    }
  }

  while (i < limit) {
    const ch = text[i]

    // 1. Inline JSON object: `{"...` or `{}`
    if (ch === '{' && i + 1 < limit && (text[i + 1] === '"' || text[i + 1] === '}')) {
      flushPlain(i)
      const jsonEnd = scanInlineJson(text, i, limit, tokens)
      if (jsonEnd !== -1) {
        i = jsonEnd
        plainStart = i
        continue
      }
      plainStart = i
      i++
      continue
    }

    // 2. Standalone URL (check before key=value so `?a=1&b=2` stays part of URL)
    if ((ch === 'h' || ch === 'H') && isBoundaryBefore(text, i)) {
      const urlMatch = URL_RE.exec(text.slice(i, limit))
      if (urlMatch) {
        flushPlain(i)
        pushToken(tokens, 'val', urlMatch[0])
        i += urlMatch[0].length
        plainStart = i
        continue
      }
    }

    // 3. Key=value pair (ASCII or CJK key)
    if (isBoundaryBefore(text, i)) {
      const rest = text.slice(i, limit)
      const kvMatch = KV_KEY_RE.exec(rest)
      if (kvMatch) {
        const key = kvMatch[0].slice(0, -1)
        flushPlain(i)
        pushToken(tokens, 'key', key)
        pushToken(tokens, 'dim', '=')
        i += kvMatch[0].length

        if (i < limit) {
          const vc = text[i]
          if (vc === '{' && i + 1 < limit && (text[i + 1] === '"' || text[i + 1] === '}')) {
            const jsonEnd = scanInlineJson(text, i, limit, tokens)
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
              if (text[end] === '\\') {
                end += 2
                continue
              }
              if (text[end] === vc) {
                end++
                closed = true
                break
              }
              end++
            }
            if (closed) {
              const rawVal = text.slice(i, end)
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
            const c = text[end]
            if (c === '(') {
              const closeIdx = text.indexOf(')', end + 1)
              if (closeIdx !== -1 && closeIdx < limit && !/\s/.test(text.slice(end, closeIdx))) {
                end = closeIdx + 1
                continue
              }
              break
            }
            if (isValueStopChar(c)) break
            end++
          }
          if (end > i) {
            const val = text.slice(i, end)
            pushToken(tokens, classifyKvValue(key, val), val)
            i = end
          }
        }
        plainStart = i
        continue
      }
    }

    // 4. Standalone IPv4 / UUID / POSIX path
    if (ch >= '0' && ch <= '9' && isBoundaryBefore(text, i)) {
      const slice = text.slice(i, Math.min(limit, i + 40))
      const uuidMatch = UUID_RE.exec(slice)
      if (uuidMatch) {
        flushPlain(i)
        pushToken(tokens, 'val', uuidMatch[0])
        i += uuidMatch[0].length
        plainStart = i
        continue
      }
      const ipMatch = IPV4_RE.exec(slice)
      if (ipMatch) {
        flushPlain(i)
        pushToken(tokens, 'val', ipMatch[0])
        i += ipMatch[0].length
        plainStart = i
        continue
      }
    } else if (
      ((ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')) &&
      isBoundaryBefore(text, i)
    ) {
      const uuidMatch = UUID_RE.exec(text.slice(i, Math.min(limit, i + 40)))
      if (uuidMatch) {
        flushPlain(i)
        pushToken(tokens, 'val', uuidMatch[0])
        i += uuidMatch[0].length
        plainStart = i
        continue
      }
    } else if (ch === '/' && isBoundaryBefore(text, i)) {
      const pathMatch = POSIX_PATH_RE.exec(text.slice(i, limit))
      if (pathMatch) {
        flushPlain(i)
        pushToken(tokens, 'val', pathMatch[0])
        i += pathMatch[0].length
        plainStart = i
        continue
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
 * Overlay search-query highlight spans onto semantic tokens via a linear two-pointer merge,
 * preserving full-match `<mark>` highlights even when a query spans across token boundaries (e.g. `track=185`).
 */
export function buildHighlightedMessageRuns(
  text: string,
  regex: RegExp | null
): HighlightedMessageRun[] {
  if (!text) return []
  const tokens = tokenizeLogMessage(text)
  if (!regex) {
    return tokens.map((t) => ({ kind: t.kind, text: t.text, highlighted: false }))
  }

  regex.lastIndex = 0
  const ranges: Array<[number, number]> = []
  let match: RegExpExecArray | null
  let guard = 0
  while ((match = regex.exec(text)) !== null && guard < 200) {
    guard++
    if (match[0].length === 0) {
      regex.lastIndex++
      continue
    }
    ranges.push([match.index, match.index + match[0].length])
  }

  if (ranges.length === 0) {
    return tokens.map((t) => ({ kind: t.kind, text: t.text, highlighted: false }))
  }

  const runs: HighlightedMessageRun[] = []
  let tokIdx = 0
  let tokOffset = 0
  let rangeIdx = 0

  while (tokIdx < tokens.length) {
    const tok = tokens[tokIdx]
    const tokStart = tokOffset
    const tokEnd = tokStart + tok.text.length
    let cursor = tokStart

    while (rangeIdx < ranges.length && ranges[rangeIdx][1] <= cursor) {
      rangeIdx++
    }

    while (cursor < tokEnd) {
      if (rangeIdx >= ranges.length || ranges[rangeIdx][0] >= tokEnd) {
        runs.push({
          kind: tok.kind,
          text: text.slice(cursor, tokEnd),
          highlighted: false
        })
        cursor = tokEnd
        break
      }

      const [rStart, rEnd] = ranges[rangeIdx]
      if (cursor < rStart) {
        const segEnd = Math.min(rStart, tokEnd)
        runs.push({
          kind: tok.kind,
          text: text.slice(cursor, segEnd),
          highlighted: false
        })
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
    tokIdx++
  }

  return runs
}
