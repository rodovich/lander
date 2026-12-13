// One directory per contract run for the raw CLI output the harness records
// (output.ts), handed to every test file through provide/inject.

import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { TestProject } from 'vitest/node'

declare module 'vitest' {
  export interface ProvidedContext {
    contractRunDir: string
  }
}

const RUNS_DIR = path.resolve(import.meta.dirname, 'runs')

export default function setup(project: TestProject): void {
  const dir = path.join(RUNS_DIR, new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(dir, { recursive: true })
  project.provide('contractRunDir', dir)
  console.log(`Raw CLI output for this run: ${dir}`)
}
