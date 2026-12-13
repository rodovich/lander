// The CLI version each suite runs against, and per CLI the version that last
// passed all of its suites in a whole contract run, kept in
// contract/runs/last-green.json. Shared by the suites (live.ts describeCli)
// and the end-of-run summary (global-setup.ts).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const RUNS_DIR = path.resolve(import.meta.dirname, 'runs')
const LAST_GREEN_FILE = path.join(RUNS_DIR, 'last-green.json')

type LastGreen = Record<string, { version: string; at: string }>

declare module 'vitest' {
  interface TaskMeta {
    // Set on a CLI's suite by describeCli, with no cliVersion when the CLI is
    // not installed.
    cli?: string
    cliVersion?: string
  }
}

export function readLastGreen(): LastGreen {
  return existsSync(LAST_GREEN_FILE) ? JSON.parse(readFileSync(LAST_GREEN_FILE, 'utf8')) : {}
}

export function writeLastGreen(lastGreen: LastGreen): void {
  mkdirSync(RUNS_DIR, { recursive: true })
  writeFileSync(LAST_GREEN_FILE, JSON.stringify(lastGreen, null, 2) + '\n')
}
