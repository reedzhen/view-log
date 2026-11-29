import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { detectSystemLocale, normalizeLocale, type Locale } from '../../../shared/locale'
import { enUS } from './en-US'
import { zhCN, type MessageKey } from './zh-CN'

export type { MessageKey }

const STORAGE_KEY = 'viewlog-locale'

const DICTIONARIES: Record<Locale, Record<MessageKey, string>> = {
  'zh-CN': zhCN,
  'en-US': enUS
}

export function translate(
  locale: Locale,
  key: MessageKey,
  params?: Record<string, string | number>
): string {
  const template = DICTIONARIES[locale][key] ?? zhCN[key] ?? key
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_m, k: string) =>
    params[k] !== undefined ? String(params[k]) : `{${k}}`
  )
}

interface I18nContextValue {
  locale: Locale
  setLocale: (next: Locale) => void
  t: (key: MessageKey, params?: Record<string, string | number>) => string
}

const I18nContext = createContext<I18nContextValue | null>(null)

export function I18nProvider({ children }: { children: ReactNode }): React.JSX.Element {
  const [locale, setLocaleState] = useState<Locale>(() => {
    const saved = localStorage.getItem(STORAGE_KEY)
    return saved ? normalizeLocale(saved) : detectSystemLocale()
  })

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, locale)
    document.documentElement.lang = locale
    void window.viewLog?.setLocale?.(locale)
  }, [locale])

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(normalizeLocale(next))
  }, [])

  const t = useCallback(
    (key: MessageKey, params?: Record<string, string | number>) => translate(locale, key, params),
    [locale]
  )

  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t])

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext)
  if (!ctx) {
    throw new Error('useI18n must be used within I18nProvider')
  }
  return ctx
}
