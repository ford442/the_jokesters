import type { Page } from 'playwright'

export interface StartupTransfer {
  measurement: string
  bytes: number
  maxBytes: number
  passed: boolean
  requests: Array<{ url: string; bytes: number; complete: boolean; error?: string }>
}

export function startStartupTransfer(page: Page, maxBytes: number): Promise<() => Promise<StartupTransfer>>
