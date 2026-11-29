export type Locale = 'zh-CN' | 'en-US'

export function normalizeLocale(input?: string | null): Locale {
  if (!input) return 'zh-CN'
  const low = input.toLowerCase()
  return low.startsWith('zh') ? 'zh-CN' : 'en-US'
}

export function detectSystemLocale(): Locale {
  if (typeof navigator !== 'undefined' && navigator.language) {
    return normalizeLocale(navigator.language)
  }
  return 'zh-CN'
}

let activeLocale: Locale = 'zh-CN'

export function getActiveLocale(): Locale {
  return activeLocale
}

export function setActiveLocale(locale: Locale): void {
  activeLocale = normalizeLocale(locale)
}

export function pickLocaleText(zh: string, en: string, locale: Locale = activeLocale): string {
  return locale === 'en-US' ? en : zh
}
