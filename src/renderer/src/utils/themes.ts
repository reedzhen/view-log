import type { ThemeId, ThemeMode } from '../../../shared/types'

interface ThemeOption {
  id: ThemeId
  name: string
  darkBg: string
  darkAccent: string
  lightBg: string
  lightAccent: string
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: 'slate',
    name: 'Slate',
    darkBg: '#252930',
    darkAccent: '#7DB2F2',
    lightBg: '#F7F4EE',
    lightAccent: '#2A62C8'
  },
  {
    id: 'absolutely',
    name: 'Absolutely',
    darkBg: '#2D2D2B',
    darkAccent: '#CC7D5E',
    lightBg: '#F7F5F0',
    lightAccent: '#C06A4B'
  },
  {
    id: 'linear',
    name: 'Linear',
    darkBg: '#121317',
    darkAccent: '#6E7BF2',
    lightBg: '#F6F7FA',
    lightAccent: '#5E6AD2'
  }
]

const LEGACY_THEME_MAP: Record<string, ThemeId> = {
  lobster: 'absolutely',
  oscurange: 'absolutely',
  'everforest-light': 'absolutely',
  paper: 'absolutely',
  'one-dark': 'linear',
  ayu: 'linear',
  dracula: 'linear',
  raycast: 'linear',
  vercel: 'linear',
  obsidian: 'linear',
  'tokyo-night': 'linear',
  'catppuccin-latte': 'linear'
}

const DEFAULT_THEME_ID: ThemeId = 'slate'
const DEFAULT_THEME_MODE: ThemeMode = 'dark'

export function getThemeOption(id: string | null): ThemeOption {
  const mapped = id && LEGACY_THEME_MAP[id] ? LEGACY_THEME_MAP[id] : id
  return (
    THEME_OPTIONS.find((t) => t.id === mapped) ??
    THEME_OPTIONS.find((t) => t.id === DEFAULT_THEME_ID) ??
    THEME_OPTIONS[0]
  )
}

/**
 * Resolve persisted theme across the v2 default-theme migration (Linear -> Slate):
 * explicit v2 picks always win; legacy auto-written `'linear'` upgrades to Slate while
 * any other legacy choice (e.g. `absolutely`, `dracula`, `one-dark`) maps to its surviving theme.
 */
export function resolveSavedThemeId(savedV2: string | null, legacy: string | null): ThemeId {
  if (savedV2) return getThemeOption(savedV2).id
  if (legacy && legacy !== 'linear') return getThemeOption(legacy).id
  return DEFAULT_THEME_ID
}

export function normalizeThemeMode(val: string | null): ThemeMode {
  if (val === 'light' || val === 'dark' || val === 'system') return val
  return DEFAULT_THEME_MODE
}
