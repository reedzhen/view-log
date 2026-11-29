/// <reference types="vite/client" />
import type { ViewLogApi } from '../../preload/index'

declare global {
  interface Window {
    viewLog: ViewLogApi
  }
}

export {}
