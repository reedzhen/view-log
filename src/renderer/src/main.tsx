import React from 'react'
import ReactDOM from 'react-dom/client'
import { detectSystemLocale, normalizeLocale } from '../../shared/locale'
import App from './App'
import { I18nProvider, translate } from './i18n'
import './index.css'

interface ErrorBoundaryState {
  error: Error | null
}

class ErrorBoundary extends React.Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  render(): React.ReactNode {
    if (this.state.error) {
      const saved = localStorage.getItem('viewlog-locale')
      const locale = saved ? normalizeLocale(saved) : detectSystemLocale()
      return (
        <div className="flex h-screen w-screen flex-col items-center justify-center bg-[var(--vl-bg)] p-6 text-center text-[var(--vl-text)]">
          <div className="max-w-md space-y-3 rounded-xl border border-[var(--vl-border)] bg-[var(--vl-surface)] p-6">
            <h2 className="text-sm font-semibold">{translate(locale, 'error.title')}</h2>
            <p className="break-all font-mono text-xs text-[var(--vl-text-muted)]">
              {this.state.error.message}
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-md px-3 py-1.5 text-xs font-medium"
              style={{ backgroundColor: 'var(--vl-accent)', color: 'var(--vl-accent-fg)' }}
            >
              {translate(locale, 'error.reload')}
            </button>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <I18nProvider>
        <App />
      </I18nProvider>
    </ErrorBoundary>
  </React.StrictMode>
)
