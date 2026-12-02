interface ParsedCodeLocation {
  rawPath: string
  line: number
  column?: number
}

interface StackLocationSpan {
  display: string
  loc: string
  index: number
}

export const CODE_EXT_LANG_MAP: Record<string, string> = {
  '.go': 'go',
  '.ts': 'ts',
  '.tsx': 'tsx',
  '.js': 'js',
  '.jsx': 'jsx',
  '.mjs': 'js',
  '.cjs': 'js',
  '.py': 'python',
  '.java': 'java',
  '.kt': 'kotlin',
  '.kts': 'kotlin',
  '.scala': 'scala',
  '.rs': 'rust',
  '.rb': 'ruby',
  '.php': 'php',
  '.c': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.h': 'c',
  '.hpp': 'cpp',
  '.swift': 'swift',
  '.cs': 'csharp',
  '.dart': 'dart',
  '.ex': 'elixir',
  '.exs': 'elixir',
  '.lua': 'lua',
  '.sh': 'bash',
  '.vue': 'vue',
  '.svelte': 'svelte',
  '.m': 'objc',
  '.mm': 'objc'
}

const SUPPORTED_CODE_EXTS = Object.keys(CODE_EXT_LANG_MAP)
  .map((ext) => ext.slice(1))
  .join('|')

const COLON_LOC_RE = new RegExp(
  `((?:[A-Za-z]:)?[A-Za-z0-9_./\\\\-]+\\.(?:${SUPPORTED_CODE_EXTS})):(\\d+)(?::(\\d+))?`
)
const PYTHON_LOC_RE = new RegExp(
  `File\\s+["']([^"']+\\.(?:${SUPPORTED_CODE_EXTS}))["']\\s*,\\s*line\\s+(\\d+)`,
  'i'
)
const PAREN_OR_ON_LINE_RE = new RegExp(
  `((?:[A-Za-z]:)?[A-Za-z0-9_./\\\\-]+\\.(?:${SUPPORTED_CODE_EXTS}))(?:\\((\\d+)\\)|\\s+on\\s+line\\s+(\\d+))`,
  'i'
)

const MIDDLEWARE_FRAME_RE =
  /\/middleware\/|\/vendor\/|ghttp\.\(\*Server\)|net\/http|node_modules\/|site-packages\//i
const BUSINESS_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_.-])((?:internal|app|cmd|pkg|src|service|services|logic|controller|controllers|handler|handlers|api|core|lib|modules)\\/[^\\s:()"]+\\.(?:${SUPPORTED_CODE_EXTS}):\\d+)|([A-Za-z0-9_.-]+\\.(?:${SUPPORTED_CODE_EXTS}):\\d+)`
)

/**
 * Parse a code location string (e.g. `src/app.ts:42:10`, `File "/app/main.py", line 42`,
 * `/var/www/app.php(42)`, `/var/www/app.php on line 42`) into normalized POSIX path and line.
 */
export function parseCodeLocation(input: string): ParsedCodeLocation | null {
  const trimmed = input.trim()

  const pyMatch = PYTHON_LOC_RE.exec(trimmed)
  if (pyMatch) {
    const line = Number(pyMatch[2])
    if (line > 0) return { rawPath: pyMatch[1].replace(/\\/g, '/'), line }
  }

  const colonMatch = COLON_LOC_RE.exec(trimmed)
  if (colonMatch) {
    const line = Number(colonMatch[2])
    const column = colonMatch[3] ? Number(colonMatch[3]) : undefined
    if (line > 0) return { rawPath: colonMatch[1].replace(/\\/g, '/'), line, column }
  }

  const altMatch = PAREN_OR_ON_LINE_RE.exec(trimmed)
  if (altMatch) {
    const line = Number(altMatch[2] || altMatch[3])
    if (line > 0) return { rawPath: altMatch[1].replace(/\\/g, '/'), line }
  }

  return null
}

/**
 * Locate the clickable file:line span inside a stack trace line for UI rendering.
 */
export function findStackLocationSpan(line: string): StackLocationSpan | null {
  const py = PYTHON_LOC_RE.exec(line)
  if (py) {
    return { display: py[0], loc: `${py[1]}:${py[2]}`, index: py.index }
  }
  const colon = COLON_LOC_RE.exec(line)
  if (colon) {
    return { display: colon[0], loc: colon[0], index: colon.index }
  }
  const alt = PAREN_OR_ON_LINE_RE.exec(line)
  if (alt) {
    return { display: alt[0], loc: alt[0], index: alt.index }
  }
  return null
}

/**
 * Extract up to `maxCount` deduplicated business code `file:line` locations from stack traces,
 * prioritizing business frames while skipping framework & middleware boilerplate when possible.
 */
export function extractBusinessCodeLocations(stackLines: string[], maxCount = 3): string[] {
  const limit = Math.max(1, Math.floor(maxCount))
  const business: string[] = []
  const fallbacks: string[] = []
  const seen = new Set<string>()

  for (const raw of stackLines) {
    const line = raw.trim()
    if (!line) continue
    let loc: string | undefined

    const pyMatch = PYTHON_LOC_RE.exec(line)
    if (pyMatch) {
      loc = `${pyMatch[1]}:${pyMatch[2]}`
    } else {
      const match = BUSINESS_PATH_RE.exec(line)
      if (match) {
        loc = match[1] ?? match[2]
      } else {
        const alt = PAREN_OR_ON_LINE_RE.exec(line)
        if (alt) {
          const candidate = `${alt[1]}:${alt[2] || alt[3]}`
          const biz = BUSINESS_PATH_RE.exec(candidate)
          loc = biz ? (biz[1] ?? biz[2]) : candidate
        }
      }
    }
    if (!loc || seen.has(loc)) continue
    seen.add(loc)

    if (MIDDLEWARE_FRAME_RE.test(line)) {
      fallbacks.push(loc)
    } else {
      business.push(loc)
      if (business.length >= limit) break
    }
  }

  if (business.length > 0) {
    return business.slice(0, limit)
  }
  return fallbacks.slice(0, limit)
}

/**
 * Extract the most relevant business code `file:line` from stack traces,
 * skipping framework & common middleware boilerplate frames when a business frame exists.
 */
export function extractPrimaryCodeLocation(stackLines: string[]): string | undefined {
  return extractBusinessCodeLocations(stackLines, 1)[0]
}
