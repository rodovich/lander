// The contract harness: lander's real flows, runtime and server fold, driven
// against the real agent CLIs.
//
// driveLive is the regression harness (daemon/flows/testCtx.ts driveFlow) with
// one seam swapped: the child is a real process instead of a replayed golden.
// Everything lander does on either side of the CLI — argv, prompt assembly,
// stream reduction, the flow's state writes, the server's fold — is the
// production code, so an assertion on the folded task checks the integration,
// not a hand-copied flag list. runJsonl covers the CLI facts that no lander code
// path exercises yet.

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TestRunner, describe, expect, inject, it, onTestFinished, type TestContext } from 'vitest'
import type { MaterializedFiles } from '../daemon/attachments'
import { createCtxRuntime, type Ctx, type TurnResult } from '../daemon/flows/ctx'
import { applyEvents } from '../daemon/flows/testTask'
import type { HostEvent } from '../daemon/host-protocol'
import type { AttachmentRef, StartRunMessage } from '../server/protocol'
import type { Item, Ride, ToolItem } from '../server/tasks'
import { cliVersion } from '../flow/cli-version'
import { readLastGreen } from './versions'
import { parseJsonl, recordedEvents, recordingSpawn, saveChildOutput, saveOutput } from './output'
import { streamKinds } from './stream-events'

const ROOT = path.resolve(import.meta.dirname, '..')

// The production task prompt, so probe turns carry what real turns carry.
export const TASK_PROMPT = readFileSync(path.join(ROOT, 'server', 'task-prompt.md'), 'utf8').trim()

// A fresh directory under the OS temp root; `git: true` makes it a repo, which
// both CLIs treat as a trusted workspace. realpath'd so paths the CLIs report
// (macOS resolves /var to /private/var) compare equal.
export function scratchDir({ git }: { git: boolean }): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'lander-contract-')))
  if (git) spawnSync('git', ['init', '-q'], { cwd: dir })
  return dir
}

// A test that the model's choices can fail as well as a change in the CLI: it
// may skip a step, pick another tool, or word a reply differently. The test
// gets one retry, and the end-of-run summary lists a pass on the retry as
// flaky. A retry repeats the test and its beforeEach and afterEach hooks but
// not beforeAll, so it helps only a test that drives its own turns.
export function modelIt(name: string, fn: (ctx: TestContext) => unknown): void {
  it(name, { retry: 1 }, fn)
}

// A suite for one CLI, titled with the version it runs against. It skips when
// the CLI is not installed or, under vitest.contract-changed.config.ts, is
// still at its last green version. Its meta names the CLI and version for the
// end-of-run summary.
export async function describeCli(cli: string, title: string, fn: () => void): Promise<void> {
  const version = await cliVersion(cli)
  const unchanged =
    inject('contractChangedOnly') && version !== undefined && readLastGreen()[cli]?.version === version
  describe.skipIf(!version || unchanged)(
    `${title} (${version ?? 'not installed'})`,
    { meta: { cli, cliVersion: version } },
    () => {
      fn()
      // Last, so it covers the output of every test above.
      it('streams no event that lander neither reads nor skips on purpose', () => {
        const { seen, unknown } = streamKinds(cli, recordedEvents(cli))
        expect(seen.size, 'no recorded events to check').toBeGreaterThan(0)
        expect(Object.fromEntries(unknown)).toEqual({})
      })
    },
  )
}

export type StubCall = {
  argv: string[]
  stdin: string
  cwd: string
  env: Record<string, string>
}

// A `lander` stand-in for the hooks and commands a flow points at lander. The
// stub does none of the real binary's work; it prints `output`, exits 0, and logs
// each call so a test can assert the agent CLI invoked it as lander expects.
// It reads stdin, to its end, only for the record-cwd hook: a command an agent
// runs may inherit a stdin that never closes.
export function landerStub({ output = '' }: { output?: string } = {}): {
  bin: string
  calls(): StubCall[]
} {
  const root = scratchDir({ git: false })
  const log = path.join(root, 'calls.jsonl')
  const dir = path.join(root, 'bin')
  mkdirSync(dir)
  const bin = path.join(dir, 'lander')
  writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs')
const record = (stdin) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith('LANDER_')))
  const call = { argv: process.argv.slice(2), stdin, cwd: process.cwd(), env }
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + '\\n')
  process.stdout.write(${JSON.stringify(output)}, () => process.exit(0))
}
if (process.argv[2] === 'record-cwd') {
  const chunks = []
  process.stdin.on('data', (c) => chunks.push(c))
  process.stdin.on('end', () => record(Buffer.concat(chunks).toString()))
} else record('')
`)
  chmodSync(bin, 0o755)
  return {
    bin,
    calls: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as StubCall)
        : [],
  }
}

// The run env a daemon would hand the flow, pointed at nothing: a flow that
// tried to orchestrate over the task API would fail fast rather than reach a
// live server.
export const INERT_ENV = {
  LANDER_API: 'http://127.0.0.1:9',
  LANDER_TOKEN: 'contract',
  LANDER_TASK: 'contract-task',
  LANDER_PROJECT: 'contract',
}

export type LiveTurn = {
  // The task as the server would store it after this turn.
  task: Record<string, unknown> & { rides?: Ride[]; flowState?: Record<string, unknown> }
  ride: Ride
  events: HostEvent[]
  result: TurnResult
}

let runSeq = 0

// Run one turn of `flow` for real in `root`. Pass the previous turn's folded
// task as `prior` to resume: its session and flow state ride in on start-run,
// exactly as the server sends them.
export async function driveLive(
  flow: { onTurn(ctx: Ctx): Promise<TurnResult> },
  opts: {
    root: string
    prompt: string
    prior?: LiveTurn['task']
    // Task-scope grants, as the server sends them from the task's allow list.
    allow?: string[]
    env?: Record<string, string>
    // This turn's attachments, and materializeAttachments' result for them.
    attachments?: AttachmentRef[]
    materialized?: MaterializedFiles
  },
): Promise<LiveTurn> {
  const { prior, materialized } = opts
  const start = {
    type: 'start-run',
    runId: `contract-run-${++runSeq}`,
    taskId: 'contract-task',
    flow: 'contract',
    project: 'contract',
    prompt: opts.prompt,
    task: {
      ...(opts.allow ? { allow: opts.allow } : {}),
    },
    env: { ...opts.env, ...INERT_ENV },
    ...(opts.attachments ? { attachments: opts.attachments } : {}),
    ...(prior?.sessionId ? { sessionId: prior.sessionId } : {}),
    ...(prior?.turnContext ? { turnContext: prior.turnContext } : {}),
    ...(prior?.flowState ? { flowState: prior.flowState } : {}),
    ...(prior?.flowStateRev !== undefined ? { flowStateRev: prior.flowStateRev } : {}),
  } as StartRunMessage
  const events: HostEvent[] = []
  const runtime = createCtxRuntime(
    {
      start,
      root: opts.root,
      cwd: opts.root,
      ...(materialized ? { filesDir: materialized.filesDir, materialized } : {}),
    },
    { emit: (e) => events.push(e), spawn: recordingSpawn, onStderr: () => {} },
  )
  // A test that times out leaves its turn running; stop it before a retry or
  // the next test starts.
  if (TestRunner.getCurrentTest()) onTestFinished(() => runtime.killChildren())
  await runtime.runTurn({
    onTurn: (ctx) => flow.onTurn({ ...ctx, view: async () => ({ status: 'riding' }) }),
  })
  const done = events.find((e) => e.kind === 'done') as
    | Extract<HostEvent, { kind: 'done' }>
    | undefined
  const task = applyEvents(start, events) as LiveTurn['task']
  saveOutput('task.json', task)
  return {
    task,
    ride: task.rides!.at(-1)!,
    events,
    result: {
      exitCode: done?.exitCode ?? null,
      stderr: done?.stderr ?? '',
      ...(done?.error ? { error: done.error } : {}),
      ...(done?.cause ? { cause: done.cause } : {}),
    } as TurnResult,
  }
}

// The reply text a turn produced (the fold carries it on the last flow message).
export function replyText(turn: LiveTurn): string {
  const items = (turn.task.items ?? []) as { kind: string; role?: string; text?: string }[]
  return items
    .filter((it) => it.kind === 'message' && it.role !== 'user')
    .map((it) => it.text ?? '')
    .join('\n')
}

export function toolRows(turn: LiveTurn): ToolItem[] {
  return ((turn.task.items ?? []) as Item[]).filter((it) => it.kind === 'tool')
}

export type JsonlRun = { lines: Record<string, any>[]; exit: number | null; stderr: string }

export function runJsonl(cmd: string, args: string[], opts: { cwd: string; input?: string }): JsonlRun {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    input: opts.input,
    maxBuffer: 64 * 1024 * 1024,
    timeout: 170_000,
  })
  saveChildOutput(cmd, args, { stdout: r.stdout ?? '', stderr: r.stderr ?? '', stdin: opts.input })
  return { lines: parseJsonl(r.stdout ?? ''), exit: r.status, stderr: r.stderr ?? '' }
}
