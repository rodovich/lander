// One directory per contract run for the raw CLI output the harness records
// (output.ts), handed to every test file through provide/inject. At the end of
// the run, a summary of each CLI's result against its last green version.

import { mkdirSync } from 'node:fs'
import path from 'node:path'
import type { TestProject } from 'vitest/node'
import { RUNS_DIR, readLastGreen, writeLastGreen } from './versions'

declare module 'vitest' {
  export interface ProvidedContext {
    contractRunDir: string
    // Set by vitest.contract-changed.config.ts.
    contractChangedOnly?: boolean
  }
}

export default function setup(project: TestProject): () => Promise<void> {
  const dir = path.join(RUNS_DIR, new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(dir, { recursive: true })
  project.provide('contractRunDir', dir)
  console.log(`Raw CLI output for this run: ${dir}`)
  return async () => console.log(await summarize(project))
}

type CliResult = { versions: Set<string>; passed: number; skipped: number; failed: boolean; unfinished: boolean }

async function summarize(project: TestProject): Promise<string> {
  const vitest = project.vitest
  const modules = vitest.state.getTestModules()
  const results = new Map<string, CliResult>()
  const flaky: string[] = []
  let unattributedFailure = false
  for (const module of modules) {
    let attributed = false
    for (const suite of module.children.suites()) {
      const { cli, cliVersion } = suite.meta()
      if (!cli) continue
      const result = results.get(cli) ?? { versions: new Set(), passed: 0, skipped: 0, failed: false, unfinished: false }
      result.versions.add(cliVersion ?? '')
      const state = suite.state()
      if (state === 'passed') result.passed++
      else if (state === 'skipped') result.skipped++
      else if (state === 'failed') result.failed = attributed = true
      else result.unfinished = true
      results.set(cli, result)
    }
    for (const test of module.children.allTests())
      if (test.diagnostic()?.flaky) flaky.push(test.fullName)
    for (const test of module.children.tests())
      if (test.result().state === 'failed') unattributedFailure = true
    if (module.state() === 'failed' && !attributed) unattributedFailure = true
  }

  // A version is green only if a run of every file and test passed all of its
  // CLI's suites.
  const { testFiles } = await project.globTestFiles()
  const ranFiles = new Set(modules.map((m) => m.moduleId))
  const whole =
    !unattributedFailure &&
    !vitest.getGlobalTestNamePattern() &&
    vitest.state.getUnhandledErrors().length === 0 &&
    testFiles.every((f) => ranFiles.has(f))

  const lastGreen = readLastGreen()
  const changedOnly = Boolean(project.getProvidedContext().contractChangedOnly)
  const at = new Date().toISOString()
  let recorded = false
  const lines = ['Contract results by CLI:']
  for (const [cli, result] of results) {
    const versions = [...result.versions]
    const version = versions.join(' / ')
    const prior = lastGreen[cli]
    const since = prior ? `last green ${prior.version} on ${prior.at.slice(0, 10)}` : 'never green'
    let outcome: string
    if (version === '') outcome = 'not installed, skipped'
    else if (result.failed) outcome = `failed (${since})`
    else if (result.passed === 0 && changedOnly && prior?.version === version)
      outcome = 'skipped, unchanged since it last passed'
    else if (result.passed === 0) outcome = 'skipped'
    else if (!whole || result.skipped || result.unfinished || versions.length > 1)
      outcome = `passed what ran, but not a whole run on one version, so the record is unchanged (${since})`
    else {
      outcome = prior?.version === version ? 'passed' : `passed (previously ${since})`
      if (prior?.version !== version) {
        lastGreen[cli] = { version, at }
        recorded = true
      }
    }
    lines.push(`  ${cli}${version ? ` ${version}` : ''}: ${outcome}`)
  }
  if (recorded) writeLastGreen(lastGreen)
  if (flaky.length) lines.push(`Passed only on retry (flaky), ${flaky.length}:`, ...flaky.map((t) => `  ${t}`))
  return lines.join('\n')
}
