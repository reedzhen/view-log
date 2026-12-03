/// <reference types="vite/client" />
import type { ViewLogApi } from '../../preload/index'

declare global {
  const __VIEWLOG_TEST_BUILD__: boolean
  interface Window {
    viewLog: ViewLogApi
  }
}

export {}
