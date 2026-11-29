import type { ThemeId, ThemeMode } from '../../../shared/types'

export interface ThemeOption {
  id: ThemeId
  name: string
  darkBg: string
  darkAccent: string
  lightBg: string
  lightAccent: string
}

export const THEME_OPTIONS: ThemeOption[] = [
  {
    id: 'absolutely',
    name: 'Absolutely',
    darkBg: '#2D2D2B',
    darkAccent: '#CC7D5E',
    lightBg: '#F7F5F0',
    lightAccent: '#C06A4B'
  },
  {
    id: 'ayu',
    name: 'Ayu',
    darkBg: '#0D1017',
    darkAccent: '#E6B450',
    lightBg: '#F8F7F4',
    lightAccent: '#E09122'
  },
  {
    id: 'dracula',
    name: 'Dracula',
    darkBg: '#282A36',
    darkAccent: '#BD93F9',
    lightBg: '#F5F4F9',
    lightAccent: '#7C4DFF'
  },
  {
    id: 'github',
    name: 'Github',
    darkBg: '#0D1117',
    darkAccent: '#58A6FF',
    lightBg: '#F6F8FA',
    lightAccent: '#0969DA'
  },
  {
    id: 'linear',
    name: 'Linear',
    darkBg: '#121317',
    darkAccent: '#6E7BF2',
    lightBg: '#F6F7FA',
    lightAccent: '#5E6AD2'
  },
  {
    id: 'lobster',
    name: 'Lobster',
    darkBg: '#1B1515',
    darkAccent: '#F06A4E',
    lightBg: '#FBF5F3',
    lightAccent: '#D94E34'
  },
  {
    id: 'material',
    name: 'Material',
    darkBg: '#1E242B',
    darkAccent: '#80CBC4',
    lightBg: '#F3F6F6',
    lightAccent: '#00897B'
  },
  {
    id: 'notion',
    name: 'Notion',
    darkBg: '#191919',
    darkAccent: '#D4D4D4',
    lightBg: '#F9F8F6',
    lightAccent: '#37352F'
  },
  {
    id: 'oscurange',
    name: 'Oscurange',
    darkBg: '#181614',
    darkAccent: '#FF8A3D',
    lightBg: '#FAF5F0',
    lightAccent: '#DF6519'
  },
  {
    id: 'raycast',
    name: 'Raycast',
    darkBg: '#161618',
    darkAccent: '#FF6363',
    lightBg: '#F8F6F6',
    lightAccent: '#E5484D'
  },
  {
    id: 'vercel',
    name: 'Vercel',
    darkBg: '#0B0B0C',
    darkAccent: '#EDEDED',
    lightBg: '#F7F7F8',
    lightAccent: '#171717'
  },
  {
    id: 'xcode',
    name: 'Xcode',
    darkBg: '#1F1F24',
    darkAccent: '#4DA3FF',
    lightBg: '#F5F5F7',
    lightAccent: '#007AFF'
  }
]

const LEGACY_THEME_MAP: Record<string, ThemeId> = {
  'one-dark': 'linear',
  'tokyo-night': 'ayu',
  'catppuccin-latte': 'dracula',
  'everforest-light': 'absolutely',
  'chatgpt-light': 'notion',
  obsidian: 'vercel',
  nordic: 'material',
  paper: 'absolutely',
  sage: 'material'
}

export const DEFAULT_THEME_ID: ThemeId = 'linear'
export const DEFAULT_THEME_MODE: ThemeMode = 'dark'

export function getThemeOption(id: string | null): ThemeOption {
  const mapped = id && LEGACY_THEME_MAP[id] ? LEGACY_THEME_MAP[id] : id
  return (
    THEME_OPTIONS.find((t) => t.id === mapped) ??
    THEME_OPTIONS.find((t) => t.id === DEFAULT_THEME_ID) ??
    THEME_OPTIONS[0]
  )
}

export function normalizeThemeMode(val: string | null): ThemeMode {
  if (val === 'light' || val === 'dark' || val === 'system') return val
  return DEFAULT_THEME_MODE
}
