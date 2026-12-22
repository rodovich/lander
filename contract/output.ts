// Raw output the contract suite records: what each CLI was asked and what it
// said, kept per test under the run directory global-setup.ts creates.

import { spawn } from 'node:child_process'
import { appendFileSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { TestRunner, expect, inject } from 'vitest'

export function testFileOutputDir(): string {
  return path.join(inject('contractRunDir'), path.basename(expect.getState().testPath!))
}

// Output recorded while no test is running, as in a beforeAll or afterAll,
// goes under `hooks`.
function testOutputDir(): string {
  const name = TestRunner.getCurrentTest()?.name ?? 'hooks'
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 100)
  const dir = path.join(testFileOutputDir(), slug)
  mkdirSync(dir, { recursive: true })
  return dir
}

let outputSeq = 0

// A new path in the current test's output directory, under a sequence prefix so
// files sort in the order the test produced them.
function outputPath(name: string): string {
  return path.join(testOutputDir(), `${String(++outputSeq).padStart(3, '0')}-${name}`)
}

export function saveOutput(name: string, content: unknown): void {
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? null, null, 2)
  writeFileSync(outputPath(name), text)
}

export function saveChildOutput(
  cmd: string,
  args: readonly string[],
  output: { stdout?: string; stderr?: string; stdin?: string },
): string {
  const base = outputPath(path.basename(cmd))
  writeFileSync(`${base}.argv.json`, JSON.stringify([cmd, ...args], null, 2))
  for (const [stream, text] of Object.entries(output))
    if (text !== undefined) writeFileSync(`${base}.${stream}`, text)
  return base
}

// `spawn`, saving each child's argv and streaming its stdout and stderr to
// files as they arrive, so a hung child's output is on disk before it is killed.
export const recordingSpawn = ((cmd: string, args: readonly string[], opts: object) => {
  const base = saveChildOutput(cmd, args, {})
  const child = spawn(cmd, args, opts)
  child.stdout?.on('data', (d: Buffer) => appendFileSync(`${base}.stdout`, d))
  child.stderr?.on('data', (d: Buffer) => appendFileSync(`${base}.stderr`, d))
  return child
}) as typeof spawn

export function parseJsonl(text: string): Record<string, any>[] {
  return text.split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

// The events of every `cli` child so far in this test file. A child streams
// JSONL only when its arguments ask for it.
export function recordedEvents(cli: string): Record<string, any>[] {
  return globSync(path.join(testFileOutputDir(), '*', `*-${cli}.stdout`))
    .filter((file) => /"(--json|stream-json)"/.test(readFileSync(file.replace(/stdout$/, 'argv.json'), 'utf8')))
    .flatMap((file) => parseJsonl(readFileSync(file, 'utf8')))
}
