import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, vi } from 'vitest'
import { normalizeProjectPath, projectSlug } from './projects'
import { setAnnouncedFlows } from './flows'
import { observeWrites } from './store'
import type { FlowAnnouncement } from './protocol'

// Naming an untitled task would otherwise spawn the real `claude` CLI. A
// failed naming leaves the task as created: "…", flagged for a retry.
vi.mock('./title', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./title')>()),
  generateTitle: vi.fn(async () => null),
}))

export const TEST_FLOWS: FlowAnnouncement[] = [
  {
    scope: 'bundled',
    meta: {
      api: 1,
      name: 'claude',
      description: 'Drive a task as a Claude Code conversation',
      driver: true,
      capabilities: {
        grants: {
          task: true,
          project: true,
          placeholder: 'e.g. Bash(git:*)',
        },
        usageSnapshot: true,
        rateLimitRetry: true,
        reportsCost: true,
      },
    },
  },
  {
    scope: 'bundled',
    meta: {
      api: 1,
      name: 'codex',
      description: 'Drive a task as a Codex conversation',
      driver: true,
      capabilities: {
        grants: { task: false, project: false },
        usageSnapshot: false,
        rateLimitRetry: false,
        reportsCost: false,
      },
      projectGrantsUnsupportedReason:
        'Project permission grants are not supported for Codex tasks yet.',
    },
  },
]

export const UI_TOKEN = 'test-ui-token'
export const AT = '2026-01-01T00:00:00.000Z'

export let app: (typeof import('./index'))['app']
export let releaseCheckoutIfAtRest: (typeof import('./index'))['releaseCheckoutIfAtRest']
export let projectDir: string
let secondProjectDir: string
let dataDirRoot: string
export let dataRoot: string
let secondDataRoot: string
export let tasksDir: string
export let secondTasksDir: string
export let slug: string
export let secondSlug: string
let originalEnv: NodeJS.ProcessEnv

export async function post(pathname: string, body: unknown): Promise<Response> {
  return app.request(pathname, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lander-ui-token': UI_TOKEN,
    },
    body: JSON.stringify(body),
  })
}

export type Raw = Record<string, unknown>

export async function readRaw(id: string, dir = tasksDir): Promise<Raw> {
  return JSON.parse(await readFile(path.join(dir, `${id}.json`), 'utf8'))
}

export async function readTaskField(
  id: string,
  field: string,
  taskDirectory = tasksDir,
): Promise<unknown> {
  return (await readRaw(id, taskDirectory))[field]
}

export const itemsOf = (raw: Raw, kind: string): Raw[] =>
  ((raw.items as Raw[]) ?? []).filter((i) => i.kind === kind)

export const asksOf = (raw: Raw): Raw[] => itemsOf(raw, 'ask')

export async function seedTask(
  id: string,
  fields: Raw = {},
  dir = tasksDir,
): Promise<void> {
  await writeFile(
    path.join(dir, `${id}.json`),
    JSON.stringify({
      id,
      title: 'Seeded task',
      status: 'riding',
      createdAt: AT,
      updatedAt: AT,
      token: `token-${id}`,
      shape: 2,
      rides: [],
      items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
      ...fields,
    }),
  )
}

export async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < ms) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('waitFor timed out')
}

// Poll the persisted task file until `pred` holds (real timers only).
export async function waitForRaw(
  id: string,
  pred: (raw: Raw) => boolean,
  ms = 3000,
): Promise<Raw> {
  const start = Date.now()
  let last: Raw | undefined
  while (Date.now() - start < ms) {
    last = await readRaw(id)
    if (pred(last)) return last
    await new Promise((r) => setTimeout(r, 10))
  }
  // Say what the task actually looked like: "timed out" alone can't distinguish
  // "the state never arrived" from "it arrived in a shape the predicate didn't
  // match", and those want opposite fixes.
  throw new Error(
    `waitForRaw timed out after ${ms}ms; last saw ` +
      `status=${String(last?.status)} runId=${String(last?.runId)} ` +
      `retry=${JSON.stringify(last?.retry)}`,
  )
}

// The headers a task's own `lander` CLI calls back with.
export const taskAuth = (id: string, token = `token-${id}`) => ({
  'x-lander-task': id,
  'x-lander-project': slug,
  'x-lander-token': token,
})

// A task's record once it has stopped moving: posting a message drives a turn
// that settles asynchronously (there is no daemon in this suite, so it settles
// by failing), and each stage of that rewrites the file. Two identical reads in
// a row is the settle; the content is returned so a caller can amend it without
// re-reading.
export async function settled(
  id: string,
  ms = 2000,
  taskDirectory = tasksDir,
): Promise<string> {
  const file = path.join(taskDirectory, `${id}.json`)
  const start = Date.now()
  let last = ''
  while (Date.now() - start < ms) {
    const now = await readFile(file, 'utf8')
    if (now === last) return now
    last = now
    await new Promise((r) => setTimeout(r, 10))
  }
  return last
}

// A task's record once the queue drain has TAKEN its turn, returned for the same
// reason `settled` returns one: so a caller can amend it without re-reading. The
// drain empties `queued`, stamps `deliveredIn` on the user items it took, and
// deletes the one-shot `revived` marker — all under one lock, so that stamp is a
// happens-after edge for the delete and a field hand-written past it survives.
// `settled` is no such edge: two identical reads say only that the record is not
// moving *now*, which is equally true in the few milliseconds between the POST's
// write and the drain's, and a `revived` hand-written in that window is deleted
// a moment later. Past the drain nothing writes the record again until the turn
// returns, and with no daemon in this suite the turn parks waiting for one.
export async function drained(id: string, ms = 2000): Promise<string> {
  const file = path.join(tasksDir, `${id}.json`)
  const start = Date.now()
  while (Date.now() - start < ms) {
    const now = await readFile(file, 'utf8')
    const task = JSON.parse(now) as {
      queued?: string[]
      items?: { deliveredIn?: string }[]
    }
    if (!task.queued?.length && task.items?.some((i) => i.deliveredIn))
      return now
    await new Promise((r) => setTimeout(r, 10))
  }
  // Throw rather than hand back an undrained record: returning the last read is
  // what let the race this replaced read as a flake instead of a failure.
  throw new Error(`task ${id} never drained its queue within ${ms}ms`)
}

// Every version of a task's record committed while a request ran, oldest first,
// taken from the store's write observer instead of read back once the response
// lands. A route that queues a prompt starts the drain that takes it in the same
// breath (`driveClaimedTask`), and the drain deletes `queued` as it launches the
// run — so reading the file afterwards races that drain for a field whose whole
// life is the moment in between, and the read loses often enough to flake.
//
// Every version, not just the route's own: a turn that is still finishing writes
// the same record, so which write is the route's is not something the caller can
// count off. Assert over the sequence (`toContainEqual`) — that a value was
// committed at all is the claim, and only this request could have committed it.
export async function writesDuring<T = Response>(
  id: string,
  action: () => Promise<T>,
): Promise<{ res: T; writes: Record<string, unknown>[] }> {
  const file = path.join(tasksDir, `${id}.json`)
  const writes: Record<string, unknown>[] = []
  const stop = observeWrites((written, value) => {
    if (written === file) writes.push(structuredClone(value as Record<string, unknown>))
  })
  try {
    const res = await action()
    if (!writes.length) throw new Error(`nothing wrote ${id} while the request ran`)
    return { res, writes }
  } finally {
    stop()
  }
}

export async function createTask(
  title: string,
  projectSlug = slug,
): Promise<{ id: string; flow: string; agent?: string }> {
  const res = await post(`/api/${projectSlug}/tasks`, { title, flow: 'codex' })
  expect(res.status).toBe(201)
  return (await res.json()) as { id: string; flow: string; agent?: string }
}

beforeEach(() => {
  setAnnouncedFlows(TEST_FLOWS)
})

beforeAll(async () => {
  originalEnv = { ...process.env }
  projectDir = await mkdtemp(path.join(tmpdir(), 'lander-server-project-'))
  secondProjectDir = await mkdtemp(
    path.join(tmpdir(), 'lander-server-second-project-'),
  )
  slug = projectSlug(projectDir)
  secondSlug = projectSlug(secondProjectDir)
  // Point the server's data root at a temp dir rather than letting it default
  // to ./data in the checkout: the suite creates, lands and deletes tasks, and
  // a run that dies before afterAll would otherwise strand a project dir inside
  // the developer's live data — as one interrupted run in fact did.
  dataDirRoot = await mkdtemp(path.join(tmpdir(), 'lander-server-data-'))
  dataRoot = path.join(dataDirRoot, normalizeProjectPath(projectDir))
  secondDataRoot = path.join(
    dataDirRoot,
    normalizeProjectPath(secondProjectDir),
  )
  tasksDir = path.join(dataRoot, 'tasks')
  secondTasksDir = path.join(secondDataRoot, 'tasks')
  await mkdir(tasksDir, { recursive: true })
  await mkdir(secondTasksDir, { recursive: true })

  process.env.NODE_ENV = 'test'
  process.env.LANDER_DATA_ROOT = dataDirRoot
  process.env.PROJECT_DIRS = `${projectDir}\n${secondProjectDir}`
  process.env.LANDER_UI_TOKEN = UI_TOKEN

  ;({ app, releaseCheckoutIfAtRest } = await import('./index'))
})

afterAll(async () => {
  await rm(projectDir, { recursive: true, force: true })
  await rm(secondProjectDir, { recursive: true, force: true })
  await rm(dataDirRoot, { recursive: true, force: true })
  process.env = originalEnv
})
