import type { IdeType, LogLevel } from '../../../shared/types'

interface LevelChipSpec {
  level: LogLevel
  label: string
  colorVar: string
  bgVar: string
}

export const LEVEL_CHIPS: readonly LevelChipSpec[] = [
  { level: 'ERRO', label: 'ERRO', colorVar: 'var(--vl-erro)', bgVar: 'var(--vl-erro-bg)' },
  { level: 'WARN', label: 'WARN', colorVar: 'var(--vl-warn)', bgVar: 'var(--vl-warn-bg)' },
  { level: 'INFO', label: 'INFO', colorVar: 'var(--vl-info)', bgVar: 'var(--vl-info-bg)' },
  { level: 'DEBU', label: 'DEBU', colorVar: 'var(--vl-debu)', bgVar: 'var(--vl-debu-bg)' }
]

export const SENTINEL_WATCH_LEVELS: readonly LevelChipSpec[] = LEVEL_CHIPS.slice(0, 3)

interface IdeDescriptor {
  value: IdeType
  shortLabel?: string
  displayLabel?: string
}

export const IDE_DESCRIPTORS: readonly IdeDescriptor[] = [
  { value: 'cursor', shortLabel: 'Cursor', displayLabel: 'Cursor' },
  { value: 'vscode', shortLabel: 'VS Code', displayLabel: 'VS Code' },
  { value: 'goland', shortLabel: 'GoLand', displayLabel: 'GoLand' },
  { value: 'idea', shortLabel: 'IDEA', displayLabel: 'IntelliJ IDEA' },
  { value: 'pycharm', shortLabel: 'PyCharm', displayLabel: 'PyCharm' },
  { value: 'phpstorm', shortLabel: 'PhpStorm', displayLabel: 'PhpStorm' },
  { value: 'zed', shortLabel: 'Zed', displayLabel: 'Zed' },
  { value: 'system' },
  { value: 'custom' }
]

export function getIdeDisplayLabel(
  ide: IdeType,
  localized: { system: string; custom: string }
): string {
  if (ide === 'system') return localized.system
  if (ide === 'custom') return localized.custom
  return IDE_DESCRIPTORS.find((item) => item.value === ide)?.displayLabel ?? 'IDE'
}
