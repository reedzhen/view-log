import { collectRegexMatchRanges } from './logEntry'

export type MessageTokenKind = 'plain' | 'key' | 'val' | 'path' | 'dim' | 'erro' | 'base64'

export interface Base64Meta {
  bytes: number
  mediaLabel?: string
}

interface MessageToken {
  kind: MessageTokenKind
  text: string
  base64?: Base64Meta
}

interface HighlightedMessageRun {
  kind: MessageTokenKind
  text: string
  highlighted?: boolean
  base64?: Base64Meta
  /** Relative match ranges within `text` when search hits inside a folded Base64 payload. */
  matchRanges?: ReadonlyArray<readonly [number, number]>
}

interface Base64Span {
  start: number
  end: number
  meta: Base64Meta
}

const MIN_BASE64_SCAN_LEN = 76
const B64_OPEN = '\uE000'
const B64_CLOSE = '\uE001'
const B64_SENTINEL_RE = /\uE000(\d+)\uE001/
const BASE64_CANDIDATE_RE =
  /(?:^|(?<=[\s"'=:,({[|<>?&;，。；、：（]))(?:data:([a-z0-9.+-]+(?:\\?\/)[a-z0-9.+_-]+)?(?:;[a-z0-9=_.-]+)*;base64,((?:[A-Za-z0-9+/_-]|\\\/){62,}={0,2})|((?:[A-Za-z0-9+/_-]|\\\/){118,}={0,2}))(?![A-Za-z0-9+/_=-]|\.[A-Za-z0-9_-]|\\\/)/gi

const MIME_MEDIA_LABELS: Readonly<Record<string, string>> = {
  'image/jpeg': 'JPEG',
  'image/jpg': 'JPEG',
  'image/png': 'PNG',
  'image/gif': 'GIF',
  'image/webp': 'WebP',
  'image/svg+xml': 'SVG',
  'image/bmp': 'BMP',
  'image/tiff': 'TIFF',
  'image/x-icon': 'ICO',
  'image/avif': 'AVIF',
  'application/pdf': 'PDF',
  'application/zip': 'ZIP',
  'application/gzip': 'GZIP',
  'application/x-gzip': 'GZIP',
  'audio/mpeg': 'MP3',
  'audio/wav': 'WAV',
  'video/mp4': 'MP4'
}

const BASE64_MAGIC_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['/9j/', 'JPEG'],
  ['iVBORw0KGgo', 'PNG'],
  ['R0lGODlh', 'GIF'],
  ['R0lGODdh', 'GIF'],
  ['UklGR', 'WebP'],
  ['JVBERi0', 'PDF'],
  ['UEsDB', 'ZIP'],
  ['H4sI', 'GZIP'],
  ['SUkqAA', 'TIFF'],
  ['TU0AKg', 'TIFF']
]

function detectMagicMediaLabel(cleanPayload: string): string | undefined {
  for (const [magic, label] of BASE64_MAGIC_PREFIXES) {
    if (cleanPayload.startsWith(magic)) return label
  }
  return undefined
}

function isLikelyRawBase64(clean: string, hasUrl: boolean, pad: number): boolean {
  if (clean.length < 120 || !/[^0-9a-fA-F]/.test(clean)) return false
  const validLen = (hasUrl ? clean.length % 4 !== 1 : clean.length % 4 === 0) || clean.length >= 200
  if (!validLen) return false
  if (clean.startsWith('/') && !clean.includes('+') && pad === 0 && /^\/[a-z]{2,16}\//.test(clean)) {
    return false
  }
  const sample = clean.slice(0, 256)
  if (hasUrl && (sample.match(/[-_]/g)?.length ?? 0) * 8 > sample.length) return false
  if (
    (sample.match(/[A-Z]/g)?.length ?? 0) < 3 ||
    (sample.match(/[a-z]/g)?.length ?? 0) < 3 ||
    (sample.match(/[0-9]/g)?.length ?? 0) < 3
  ) {
    return false
  }
  return new Set(sample.slice(0, 128)).size >= 12
}

function findBase64Spans(text: string): Base64Span[] {
  if (text.length < MIN_BASE64_SCAN_LEN) return []
  BASE64_CANDIDATE_RE.lastIndex = 0
  const spans: Base64Span[] = []
  let m: RegExpExecArray | null

  while ((m = BASE64_CANDIDATE_RE.exec(text)) !== null) {
    const isDataUri = m[2] !== undefined
    const rawPayload = isDataUri ? m[2] : m[3]
    const clean = rawPayload.includes('\\') ? rawPayload.replace(/\\\//g, '/') : rawPayload
    const hasStd = /[+/]/.test(clean)
    const hasUrl = /[-_]/.test(clean)
    if (hasStd && hasUrl) continue

    const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
    const rawMime = m[1]?.replace(/\\\//g, '/').toLowerCase()
    const mediaLabel =
      (rawMime ? MIME_MEDIA_LABELS[rawMime] : undefined) ?? detectMagicMediaLabel(clean)

    if (isDataUri ? clean.length < 64 : !mediaLabel && !isLikelyRawBase64(clean, hasUrl, pad)) {
      continue
    }

    const bytes = Math.max(0, Math.floor((clean.length * 3) / 4) - pad)
    const meta: Base64Meta = mediaLabel ? { bytes, mediaLabel } : { bytes }
    spans.push({ start: m.index, end: m.index + m[0].length, meta })
  }

  return spans
}

/**
 * Split text into plain and foldable Base64 tokens without running full syntax highlighting.
 */
export function splitBase64Tokens(text: string): MessageToken[] {
  if (!text) return []
  const spans = findBase64Spans(text)
  if (spans.length === 0) return [{ kind: 'plain', text }]

  const tokens: MessageToken[] = []
  let cursor = 0
  for (const span of spans) {
    if (span.start > cursor) {
      tokens.push({ kind: 'plain', text: text.slice(cursor, span.start) })
    }
    tokens.push({ kind: 'base64', text: text.slice(span.start, span.end), base64: span.meta })
    cursor = span.end
  }
  if (cursor < text.length) {
    tokens.push({ kind: 'plain', text: text.slice(cursor) })
  }
  return tokens
}

const MAX_SYNTAX_LEN = 4000
const FAST_SKIP_RE = /[=:./-]|true|false/i
const KV_KEY_RE = /(?:[A-Za-z_][A-Za-z0-9_.-]{0,31}|[\u4e00-\u9fa5]{1,12})=(?!=)/y
const URL_RE = /https?:\/\/[^\s,)，。；;)\]]+/iy
const FULL_URL_RE = /^https?:\/\/[^\s,)，。；;)\]]+$/i
const IPV4_RE = /(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?![A-Za-z0-9_.])/y
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f-])/iy
const POSIX_PATH_RE = /\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+/y
const FULL_POSIX_PATH_RE = /^\/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+$/
const NUM_OR_BOOL_RE =
  /^(?:true|false|-?(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:\/\d+(?:\.\d+)?)*)(?:ms|us|µs|ns|s|kb|mb|gb|b|%)?|\d+x\d+(?:x\d+)?)$/i
const DIM_VAL_RE = /^(?:-|n\/a|none|null)$/i
const ERR_KEY_RE = /^(?:err|error)$/i
const PROSE_KEY_RE = /^(?:msg|message)$/i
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
      pushToken(local, 'plain', text.slice(i, end))
      i = end
      continue
    }
    if (text.startsWith('true', i)) {
      pushToken(local, 'plain', 'true')
      i += 4
      continue
    }
    if (text.startsWith('false', i)) {
      pushToken(local, 'plain', 'false')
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

function classifyKvValue(key: string, value: string, quoted = false): MessageTokenKind {
  const inner = quoted ? value.slice(1, -1) : value
  if (!quoted && (!inner || DIM_VAL_RE.test(inner))) return 'dim'
  if (ERR_KEY_RE.test(key) && !SAFE_ERR_VAL_RE.test(value)) return 'erro'
  if (PROSE_KEY_RE.test(key)) return 'plain'
  if (FULL_URL_RE.test(inner) || FULL_POSIX_PATH_RE.test(inner)) return 'path'
  if (!quoted && NUM_OR_BOOL_RE.test(inner)) return 'plain'
  return 'val'
}

function tokenizeCore(text: string): MessageToken[] {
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
          pushToken(tokens, 'path', urlHit)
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
              pushToken(tokens, classifyKvValue(key, rawVal, true), rawVal)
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
          pushToken(tokens, 'path', pathHit)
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
 * Lightweight single-pass O(N) semantic tokenizer for log messages.
 * Highlights `key=value` pairs, inline JSON objects, URLs, IPv4s, UUIDs and POSIX paths,
 * and marks long Base64 payloads for compact inline folding without truncating surrounding JSON highlighting.
 */
const MAX_TOKEN_CACHE = 1000
const MAX_TOKEN_CACHE_STR_LEN = 4096
const tokenCache = new Map<string, MessageToken[]>()

function tokenizeLogMessageUncached(text: string): MessageToken[] {
  const spans = findBase64Spans(text)
  if (spans.length === 0) return tokenizeCore(text)
  if (text.includes(B64_OPEN) || text.includes(B64_CLOSE)) return splitBase64Tokens(text)

  const parts: string[] = []
  let cursor = 0
  spans.forEach((span, idx) => {
    if (span.start > cursor) parts.push(text.slice(cursor, span.start))
    parts.push(`${B64_OPEN}${idx}${B64_CLOSE}`)
    cursor = span.end
  })
  if (cursor < text.length) parts.push(text.slice(cursor))

  const compacted = parts.join('')
  let rawTokens: MessageToken[]
  if (compacted.length > MAX_SYNTAX_LEN) {
    const lastOpen = compacted.lastIndexOf(B64_OPEN, MAX_SYNTAX_LEN - 1)
    const cut =
      lastOpen !== -1 && compacted.indexOf(B64_CLOSE, lastOpen) >= MAX_SYNTAX_LEN
        ? lastOpen
        : MAX_SYNTAX_LEN
    rawTokens = tokenizeCore(compacted.slice(0, cut))
    pushToken(rawTokens, 'plain', compacted.slice(cut))
  } else {
    rawTokens = tokenizeCore(compacted)
  }

  const expanded: MessageToken[] = []
  for (const tok of rawTokens) {
    if (!tok.text.includes(B64_OPEN)) {
      expanded.push(tok)
      continue
    }
    const segs = tok.text.split(B64_SENTINEL_RE)
    for (let s = 0; s < segs.length; s++) {
      if (!segs[s]) continue
      if (s % 2 === 1) {
        const span = spans[Number(segs[s])]
        expanded.push({ kind: 'base64', text: text.slice(span.start, span.end), base64: span.meta })
      } else {
        pushToken(expanded, tok.kind, segs[s])
      }
    }
  }
  return expanded
}

export function tokenizeLogMessage(text: string): MessageToken[] {
  if (!text) return []
  if (text.length > MAX_TOKEN_CACHE_STR_LEN) {
    return tokenizeLogMessageUncached(text)
  }
  const hit = tokenCache.get(text)
  if (hit) {
    tokenCache.delete(text)
    tokenCache.set(text, hit)
    return hit
  }
  const tokens = tokenizeLogMessageUncached(text)
  if (tokenCache.size >= MAX_TOKEN_CACHE) {
    const oldest = tokenCache.keys().next().value
    if (oldest !== undefined) tokenCache.delete(oldest)
  }
  tokenCache.set(text, tokens)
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

  const ranges = collectRegexMatchRanges(text, regex)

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

    if (tok.kind === 'base64') {
      const matchRanges: Array<readonly [number, number]> = []
      let r = rangeIdx
      while (r < ranges.length && ranges[r][0] < tokEnd) {
        const overlapStart = Math.max(ranges[r][0], tokOffset) - tokOffset
        const overlapEnd = Math.min(ranges[r][1], tokEnd) - tokOffset
        if (overlapEnd > overlapStart) {
          matchRanges.push([overlapStart, overlapEnd])
        }
        if (ranges[r][1] <= tokEnd) {
          r++
        } else {
          break
        }
      }
      rangeIdx = r
      runs.push(
        matchRanges.length > 0
          ? { kind: 'base64', text: tok.text, base64: tok.base64, matchRanges }
          : tok
      )
      tokOffset = tokEnd
      continue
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
