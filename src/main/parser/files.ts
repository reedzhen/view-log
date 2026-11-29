import { isErrorFileName } from '../../shared/logEntry'
import type { DateGroup, FileCategory, LogFileItem } from '../../shared/types'
import { formatLocalYmd } from '../../shared/utils'

export interface RawFileEntry {
  relativePath: string
  size: number
  mtimeMs: number
}

const DATE_SEP_REGEX = /(?:^|[^0-9])(20\d{2})[-_](0[1-9]|1[0-2])[-_](0[1-9]|[12]\d|3[01])(?:[^0-9]|$)/
const DATE_COMPACT_REGEX = /(?:^|[^0-9])(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:[^0-9]|$)/

function formatLocalDate(mtimeMs: number): string {
  const d = new Date(mtimeMs)
  if (Number.isNaN(d.getTime())) {
    return '1970-01-01'
  }
  return formatLocalYmd(d)
}

export function extractDateFromFilename(
  name: string,
  mtimeMs: number
): { date: string; dateSource: 'filename' | 'mtime' } {
  const sepMatch = DATE_SEP_REGEX.exec(name)
  if (sepMatch) {
    return {
      date: `${sepMatch[1]}-${sepMatch[2]}-${sepMatch[3]}`,
      dateSource: 'filename'
    }
  }
  const compactMatch = DATE_COMPACT_REGEX.exec(name)
  if (compactMatch) {
    return {
      date: `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`,
      dateSource: 'filename'
    }
  }
  return {
    date: formatLocalDate(mtimeMs),
    dateSource: 'mtime'
  }
}

export function isSupportedLogName(fileName: string): boolean {
  const low = fileName.toLowerCase()
  if (low.endsWith('.tar.gz') || low.endsWith('.tgz')) {
    return false
  }
  return (
    low.endsWith('.log') ||
    low.includes('.log.') ||
    low.endsWith('.txt') ||
    low.endsWith('.gz')
  )
}

function detectFileCategory(name: string): FileCategory {
  if (isErrorFileName(name)) {
    return 'error'
  }
  const lower = name.toLowerCase()
  if (/(^|[-_./])(access|nginx|http)/.test(lower)) {
    return 'access'
  }
  if (/\.log(\.\d+)?(\.gz)?$/.test(lower) || lower.endsWith('.gz')) {
    return 'service'
  }
  return 'other'
}

function categoryWeight(category: FileCategory): number {
  switch (category) {
    case 'error':
      return 0
    case 'service':
      return 1
    case 'access':
      return 2
    default:
      return 3
  }
}

function directoryWeight(dir: string): number {
  const lower = dir.toLowerCase()
  if (lower === '' || lower === 'service') return 0
  if (lower === 'api' || lower === 'server') return 1
  return 2
}

export function groupFilesByDate(rawFiles: RawFileEntry[]): DateGroup[] {
  const groupMap = new Map<string, LogFileItem[]>()

  for (const raw of rawFiles) {
    const cleanRel = raw.relativePath.replace(/\\/g, '/').replace(/^\/+/, '')
    if (!cleanRel) continue
    const segments = cleanRel.split('/')
    const name = segments[segments.length - 1]
    const directory = segments.length > 1 ? segments.slice(0, -1).join('/') : ''
    const { date, dateSource } = extractDateFromFilename(cleanRel, raw.mtimeMs)
    const item: LogFileItem = {
      relativePath: cleanRel,
      directory,
      name,
      date,
      dateSource,
      category: detectFileCategory(name),
      size: Math.max(0, raw.size),
      mtimeMs: raw.mtimeMs,
      isGzip: name.toLowerCase().endsWith('.gz')
    }
    const list = groupMap.get(date) ?? []
    list.push(item)
    groupMap.set(date, list)
  }

  const groups: DateGroup[] = []
  for (const [date, files] of groupMap.entries()) {
    files.sort((a, b) => {
      const dirWeightDiff = directoryWeight(a.directory) - directoryWeight(b.directory)
      if (dirWeightDiff !== 0) return dirWeightDiff
      if (a.directory !== b.directory) return a.directory.localeCompare(b.directory)
      const catDiff = categoryWeight(a.category) - categoryWeight(b.category)
      if (catDiff !== 0) return catDiff
      return a.relativePath.localeCompare(b.relativePath)
    })
    const totalSize = files.reduce((acc, f) => acc + f.size, 0)
    groups.push({ date, totalSize, files })
  }

  groups.sort((a, b) => b.date.localeCompare(a.date))
  return groups
}
