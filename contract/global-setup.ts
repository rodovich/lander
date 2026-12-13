// One directory per contract run for the raw CLI output the harness records
// (output.ts), handed to every test file through provide/inject.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    contractRunDir: string
  }
}

const RUNS_DIR = path.resolve(import.meta.dirname, 'runs')

// Where live.ts modelIt logs a test that passed only on its retry.
export const FLAKY_LOG = 'flaky.txt'

export default function setup(project: TestProject): () => void {
  const dir = path.join(RUNS_DIR, new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(dir, { recursive: true })
  project.provide('contractRunDir', dir)
  console.log(`Raw CLI output for this run: ${dir}`)
  return () => {
    const log = path.join(dir, FLAKY_LOG)
    if (!existsSync(log)) return
    const flaky = readFileSync(log, 'utf8').trim().split('\n')
    console.log(`Passed only on retry (flaky), ${flaky.length}:\n  ${flaky.join('\n  ')}`)
  }
}
