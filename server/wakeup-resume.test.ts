import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { REPLIES_MAX_CHARS } from './managed'
import { normalizeProjectPath, projectSlug } from './projects'
import { observeWrites } from './store'
import { attributedPrompt, type EventItem, type Item, type MessageItem } from './tasks'

// What a resumed session is told about why it is awake. Driven through one real
// sweep over a seeded data dir, because launchTask decides the wording from
// state the sweep resolves for it — neither half is observable alone.

const AT = '2026-01-01T00:00:00.000Z'
const LATE = '2099-01-01T00:00:00.000Z'

let app: (typeof import('./index'))['app']
let launchScheduled: (typeof import('./index'))['launchScheduled']
let projectDir: string
let dataDirRoot: string
let tasksDir: string
let originalEnv: NodeJS.ProcessEnv

// A task that has already run a turn: the `lander ride` shape, where nothing is
// queued and the wakeup drives the synthetic prompt rather than an opening
// message. Seeded straight onto disk, which is how the sweep always sees one.
function seed(id: string, extra: Record<string, unknown>): Promise<void> {
  return writeFile(
    path.join(tasksDir, `${id}.json`),
    JSON.stringify({
      id,
      title: id,
      status: 'riding',
      createdAt: AT,
      updatedAt: AT,
      shape: 2,
      items: [
        { id: `${id}-0`, at: AT, kind: 'message', role: 'user', text: 'go' },
        {
          id: `${id}-1`,
          at: AT,
          rideId: 'r0',
          kind: 'message',
          role: 'flow',
          text: 'on it',
        },
      ],
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
      ...extra,
    }),
  )
}

const replied = (id: string, text: string) =>
  `${id} (${id}), now paced, replied to the message you sent with --await:\n\n${text}`

async function readRaw(id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(tasksDir, `${id}.json`), 'utf8'))
}

// Every version of a task's record committed while `run` ran, for a field whose
// whole life is the moment in between: the delivery that stamps `revived` starts
// the drain that consumes and deletes it, so reading the file afterwards races
// that drain and loses often enough to flake.
async function writesDuring(
  id: string,
  run: () => Promise<unknown>,
): Promise<Record<string, unknown>[]> {
  const file = path.join(tasksDir, `${id}.json`)
  const writes: Record<string, unknown>[] = []
  const stop = observeWrites((written, value) => {
    if (written === file) writes.push(value as Record<string, unknown>)
  })
  try {
    await run()
    return writes
  } finally {
    stop()
  }
}

// The prompt the wakeup pushed, as the agent reads it. Read off the items rather
// than `queued`: the sweep fire-and-forgets the drive that drains the queue, so
// `queued` is a race while the item it pushed is not.
async function lastPrompt(id: string): Promise<string> {
  const raw = await readRaw(id)
  const items = (raw.items ?? []) as MessageItem[]
  const last = items.filter((i) => i.role === 'user').at(-1)
  return last ? attributedPrompt(last) : ''
}

// The wakeup is told as lander's notification: a 'notified' event carrying the
// prompt, which is lander's and not the human's.
async function expectNotified(id: string, trigger: string): Promise<void> {
  const items = (await readRaw(id)).items as Item[]
  const prompt = items
    .filter((i): i is MessageItem => i.kind === 'message' && i.role === 'user')
    .at(-1)!
  expect(prompt.from).toEqual({ lander: trigger })
  const event = items.filter((i): i is EventItem => i.kind === 'event').at(-1)!
  expect(event).toMatchObject({ eventKind: 'notified', message: prompt.id })
}

beforeAll(async () => {
  originalEnv = { ...process.env }
  projectDir = await mkdtemp(path.join(tmpdir(), 'lander-wakeup-project-'))
  dataDirRoot = await mkdtemp(path.join(tmpdir(), 'lander-wakeup-data-'))
  tasksDir = path.join(dataDirRoot, normalizeProjectPath(projectDir), 'tasks')

  process.env.NODE_ENV = 'test'
  process.env.LANDER_DATA_ROOT = dataDirRoot
  process.env.PROJECT_DIRS = projectDir
  process.env.LANDER_UI_TOKEN = 'test-ui-token'

  await mkdir(tasksDir, { recursive: true })
  // Importing the module does not start the scheduler (main() is gated on
  // NODE_ENV), so the test drives one pass itself.
  ;({ app, launchScheduled } = await import('./index'))
})

afterAll(async () => {
  await rm(projectDir, { recursive: true, force: true })
  await rm(dataDirRoot, { recursive: true, force: true })
  process.env = originalEnv
})

describe('the prompt a fired wakeup drives', () => {
  it('names the awaited tasks that landed, and no time', async () => {
    await seed('await-one-landed', { status: 'landed' })
    await seed('awaits-one', { waitingFor: ['await-one-landed'] })

    await launchScheduled()

    expect(await lastPrompt('awaits-one')).toBe('Task landed: await-one-landed')
    expect((await readRaw('awaits-one')).waitingFor).toBeUndefined()
    await expectNotified('awaits-one', 'await')
  })

  it('pluralizes the noun alone, listing every awaited id', async () => {
    await seed('await-two-a', { status: 'landed' })
    await seed('await-two-b', { status: 'landed' })
    await seed('awaits-two', { waitingFor: ['await-two-a', 'await-two-b'] })

    await launchScheduled()

    expect(await lastPrompt('awaits-two')).toBe(
      'Tasks landed: await-two-a, await-two-b',
    )
  })

  it('states the date when the condition was a time', async () => {
    await seed('due-timer', { scheduledFor: AT })

    await launchScheduled()

    expect(await lastPrompt('due-timer')).toMatch(/^Current date: .*[^.]$/)
    await expectNotified('due-timer', 'time')
  })

  // The OR fallback with only the timer due: the await condition was never met,
  // so nothing may say it was.
  it('does not claim a landing when the fallback timer is what fired', async () => {
    await seed('fallback-sibling', { status: 'riding' })
    await seed('fallback-timer', {
      scheduledFor: AT,
      waitingFor: ['fallback-sibling'],
    })

    await launchScheduled()

    expect(await lastPrompt('fallback-timer')).toMatch(/^Current date: /)
    await expectNotified('fallback-timer', 'time')
    // Both arms are cleared by the launch, the unfired one included.
    expect((await readRaw('fallback-timer')).waitingFor).toBeUndefined()
  })

  it('drives a wedged task’s deferred retry as a plain launch', async () => {
    await seed('due-retry', {
      status: 'wedged',
      scheduledFor: AT,
      queued: ['try again'],
    })

    await launchScheduled()

    const items = (await readRaw('due-retry')).items as Item[]
    const event = items.filter((i): i is EventItem => i.kind === 'event').at(-1)!
    expect(event.eventKind).toBe('launched')
  })

  it('notifies a task that scheduled a ride and then wedged itself', async () => {
    await seed('due-own-ride-wedged', { status: 'wedged', scheduledFor: AT })

    await launchScheduled()

    expect(await lastPrompt('due-own-ride-wedged')).toMatch(/^Current date: /)
    await expectNotified('due-own-ride-wedged', 'time')
  })

  // A human pressing Launch fires no trigger at all: it is the human telling the
  // task to proceed, so it reads as their message and claims no condition.
  it('delivers the human’s Launch as their own “go ahead”', async () => {
    await seed('hand-launched', {
      scheduledFor: LATE,
      waitingFor: ['fallback-sibling'],
    })
    const { app } = await import('./index')
    const res = await app.request(
      `/api/${projectSlug(projectDir)}/tasks/hand-launched/launch`,
      { method: 'POST', headers: { 'x-lander-ui-token': 'test-ui-token' } },
    )
    expect(res.status).toBe(200)

    expect(await lastPrompt('hand-launched')).toBe('go ahead')
    const items = (await readRaw('hand-launched')).items as Item[]
    expect(items.at(-1)).not.toHaveProperty('from')
    // A plain launch, carrying nothing: the message stands as the human's.
    const event = items.filter((i): i is EventItem => i.kind === 'event').at(-1)!
    expect(event.eventKind).toBe('launched')
    expect(event.message).toBeUndefined()
  })
})

describe('a deferred message to a task with a ride scheduled', () => {
  it('is delivered when due, and the ride stays scheduled', async () => {
    await seed('ride-holder', {
      scheduledFor: LATE,
      waitingFor: ['ride-holder-sibling'],
      scheduledMessages: [
        { text: 'due now', deliverAt: AT, from: { task: 'sender-x', via: 'send' } },
      ],
    })

    await launchScheduled()

    expect(await lastPrompt('ride-holder')).toBe('From sender-x:\n\ndue now')
    const raw = await readRaw('ride-holder')
    expect(raw.scheduledFor).toBe(LATE)
    expect(raw.waitingFor).toEqual(['ride-holder-sibling'])
  })

  // The control: a launch that has not happened yet still holds its messages.
  it('waits for a deferred launch', async () => {
    await seed('launch-holder', {
      scheduledFor: LATE,
      rides: [],
      scheduledMessages: [{ text: 'due now', deliverAt: AT }],
    })

    await launchScheduled()

    expect((await readRaw('launch-holder')).scheduledMessages).toHaveLength(1)
  })
})

describe('a managed child', () => {
  const managedBy = (parent: string) => ({ spawnedBy: parent, managed: true })
  const childPrompts = async (id: string) =>
    ((await readRaw(id)).items as MessageItem[]).filter(
      (i) => i.role === 'user' && i.from && 'lander' in i.from && i.from.lander === 'children',
    )

  it('wakes an idle parent once with its results', async () => {
    await seed('deliver-parent', {})
    await seed('deliver-child', managedBy('deliver-parent'))

    await launchScheduled()

    expect(await lastPrompt('deliver-parent')).toContain('on it')
    await expectNotified('deliver-parent', 'children')
    expect((await readRaw('deliver-parent')).childrenSeen).toEqual({ 'deliver-child': AT })
  })

  it('waits while a sibling is still riding', async () => {
    const justNow = new Date().toISOString()
    await seed('barrier-parent', {})
    await seed('barrier-done', {
      ...managedBy('barrier-parent'),
      rides: [{ id: 'r0', startedAt: justNow, endedAt: justNow, outcome: 'done' }],
    })
    await seed('barrier-riding', {
      ...managedBy('barrier-parent'),
      rides: [{ id: 'r0', startedAt: AT }],
    })

    await launchScheduled()

    expect(await childPrompts('barrier-parent')).toHaveLength(0)
  })

  it('stops waiting for a riding sibling once a result has waited long enough, and names it', async () => {
    await seed('overdue-parent', {})
    await seed('overdue-done', managedBy('overdue-parent'))
    await seed('overdue-riding', {
      ...managedBy('overdue-parent'),
      rides: [{ id: 'r0', startedAt: AT }],
    })

    await launchScheduled()

    await expectNotified('overdue-parent', 'children')
    const prompt = await lastPrompt('overdue-parent')
    expect(prompt).toContain('From overdue-done (overdue-done), now paced.')
    expect(prompt).toContain('Still working: overdue-riding (overdue-riding).')
  })

  it('leaves a wedged parent wedged, and reaches its next turn', async () => {
    await seed('wedged-parent', { status: 'wedged' })
    await seed('wedged-child', managedBy('wedged-parent'))

    await launchScheduled()
    expect(await childPrompts('wedged-parent')).toHaveLength(0)
    expect((await readRaw('wedged-parent')).status).toBe('wedged')

    const raw = await readRaw('wedged-parent')
    await writeFile(
      path.join(tasksDir, 'wedged-parent.json'),
      JSON.stringify({ ...raw, scheduledMessages: [{ text: 'carry on', deliverAt: AT }] }),
    )
    await launchScheduled()
    await vi.waitFor(async () => {
      expect(await childPrompts('wedged-parent')).toHaveLength(1)
    })
    const items = (await readRaw('wedged-parent')).items as Item[]
    const typed = items.findIndex((i) => i.kind === 'message' && i.text === 'carry on')
    const note = items.findIndex((i) => i.kind === 'event' && i.eventKind === 'notified')
    expect(typed).toBeGreaterThanOrEqual(0)
    expect(note).toBeGreaterThan(typed)
  })

  it('counts a `send --await` answer as seen, so it is not delivered twice', async () => {
    await seed('answer-parent', {})
    await seed('answer-child', {
      ...managedBy('answer-parent'),
      pendingNotify: [{ to: 'answer-parent', at: AT, rideId: 'r0' }],
    })

    await launchScheduled()

    expect(await lastPrompt('answer-parent')).toBe(replied('answer-child', 'on it'))
    expect((await readRaw('answer-parent')).childrenSeen).toEqual({ 'answer-child': AT })
    expect(await childPrompts('answer-parent')).toHaveLength(0)
  })

  it('does not repeat a `send --await` answer a turn already delivered', async () => {
    await seed('repeat-parent', { childrenSeen: { 'repeat-child': AT } })
    await seed('repeat-child', {
      ...managedBy('repeat-parent'),
      pendingNotify: [{ to: 'repeat-parent', at: AT, rideId: 'r0' }],
    })

    await launchScheduled()

    expect(await lastPrompt('repeat-parent')).toBe('go')
  })

  it('leaves earlier unread rides to be delivered after a `send --await` answer', async () => {
    const LATER = '2026-01-01T00:01:00.000Z'
    await seed('earlier-parent', {})
    await seed('earlier-child', {
      ...managedBy('earlier-parent'),
      rides: [
        { id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' },
        { id: 'r1', startedAt: LATER, endedAt: LATER, outcome: 'done' },
      ],
      pendingNotify: [{ to: 'earlier-parent', at: LATER, rideId: 'r1' }],
    })

    await launchScheduled()

    expect((await readRaw('earlier-parent')).childrenSeen).toBeUndefined()
  })

  it('counts a view by its parent as seen, and nobody else’s', async () => {
    const slug = projectSlug(projectDir)
    await seed('viewing-parent', { token: 'parent-token', status: 'landed' })
    await seed('viewing-stranger', { token: 'stranger-token', status: 'landed' })
    await seed('viewed-child', managedBy('viewing-parent'))
    const view = (task: string, token: string) =>
      app.request(`/api/${slug}/tasks/viewed-child`, {
        headers: { 'x-lander-task': task, 'x-lander-project': slug, 'x-lander-token': token },
      })

    await view('viewing-stranger', 'stranger-token')
    expect((await readRaw('viewing-stranger')).childrenSeen).toBeUndefined()
    await view('viewing-parent', 'parent-token')
    expect((await readRaw('viewing-parent')).childrenSeen).toEqual({ 'viewed-child': AT })
  })
})

// A `--await` delivery is a message, not a scheduled ride firing — it never
// drives the synthetic prompt — and like a message from another task it leaves
// the ride the woken task scheduled.
describe('a notify delivery', () => {
  it('leaves the scheduled ride and the await in place', async () => {
    await seed('notify-launcher', {
      scheduledFor: LATE,
      waitingFor: ['notify-child'],
    })
    await seed('notify-child', {
      pendingNotify: [{ to: 'notify-launcher', at: AT, rideId: 'r0' }],
    })

    const writes = await writesDuring('notify-launcher', launchScheduled)

    const raw = await readRaw('notify-launcher')
    // From lander: the child didn't write the notice around its words.
    expect(await lastPrompt('notify-launcher')).toBe(replied('notify-child', 'on it'))
    expect((raw.items as { text?: string; from?: unknown }[]).at(-1)).toMatchObject({
      text: replied('notify-child', 'on it'),
      from: { lander: 'answer' },
    })
    // Nothing cleared, so nothing to tell the woken turn it lost.
    expect(raw.scheduledFor).toBe(LATE)
    expect(writes.some((w) => w.revived)).toBe(false)
    expect(raw.waitingFor).toEqual(['notify-child'])
    // One-shot: consumed on delivery so the next sweep doesn't wake it again.
    expect((await readRaw('notify-child')).pendingNotify).toBeUndefined()
  })

  it('leaves a launcher with no scheduled ride nothing to report', async () => {
    await seed('notify-plain-launcher', {})
    await seed('notify-plain-child', {
      pendingNotify: [{ to: 'notify-plain-launcher', at: AT, rideId: 'r0' }],
    })

    await launchScheduled()

    await vi.waitFor(async () => {
      expect(await lastPrompt('notify-plain-launcher')).toBe(
        replied('notify-plain-child', 'on it'),
      )
    })
    expect((await readRaw('notify-plain-launcher')).revived).toBeUndefined()
  })

  // The shape from before several could wait, still on disk if it fired before
  // an upgrade and was not yet delivered.
  it('delivers a notification stored as a single object', async () => {
    await seed('notify-legacy-launcher', {})
    await seed('notify-legacy-child', {
      pendingNotify: { to: 'notify-legacy-launcher', at: AT, rideId: 'r0' },
    })

    await launchScheduled()

    expect(await lastPrompt('notify-legacy-launcher')).toBe(
      replied('notify-legacy-child', 'on it'),
    )
    expect((await readRaw('notify-legacy-child')).pendingNotify).toBeUndefined()
  })

  // Each waiter hears the turn that fired its notification, which in one drain
  // need not be the same turn.
  it('wakes every waiter with the closing message of its own turn', async () => {
    await seed('notify-many-launcher', {})
    await seed('notify-many-sender', {})
    await seed('notify-many-child', {
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
        { id: 'f0', at: AT, rideId: 'r0', kind: 'message', role: 'flow', text: 'first' },
        { id: 'u1', at: AT, kind: 'message', role: 'user', text: 'and?' },
        { id: 'f1', at: AT, rideId: 'r1', kind: 'message', role: 'flow', text: 'second' },
      ],
      rides: [
        { id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' },
        { id: 'r1', startedAt: AT, endedAt: AT, outcome: 'done' },
      ],
      pendingNotify: [
        { to: 'notify-many-launcher', at: AT, rideId: 'r0' },
        { to: 'notify-many-sender', at: AT, rideId: 'r1' },
      ],
    })

    await launchScheduled()

    expect(await lastPrompt('notify-many-launcher')).toBe(
      replied('notify-many-child', 'first'),
    )
    expect(await lastPrompt('notify-many-sender')).toBe(
      replied('notify-many-child', 'second'),
    )
    expect((await readRaw('notify-many-child')).pendingNotify).toBeUndefined()
  })

  // Delivered on the message the way a `send --attach` is, so the woken turn
  // materializes them like any other incoming file.
  it('carries the files the notifying turn put, from any of its items', async () => {
    const file = (id: string) => ({ id, name: `${id}.txt`, mime: 'text/plain', size: 1 })
    await seed('notify-files-launcher', {})
    await seed('notify-files-child', {
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
        {
          id: 'f0', at: AT, rideId: 'r0', kind: 'message', role: 'flow',
          text: 'earlier turn', attachments: [file('old')],
        },
        { id: 'u1', at: AT, kind: 'message', role: 'user', text: 'and?' },
        {
          id: 'f1', at: AT, rideId: 'r1', kind: 'message', role: 'flow',
          text: 'made it', attachments: [file('a')],
        },
        {
          id: 'f2', at: AT, rideId: 'r1', kind: 'message', role: 'flow',
          text: 'done', attachments: [file('b')],
        },
      ],
      rides: [
        { id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' },
        { id: 'r1', startedAt: AT, endedAt: AT, outcome: 'done' },
      ],
      pendingNotify: [{ to: 'notify-files-launcher', at: AT, rideId: 'r1' }],
    })

    await launchScheduled()

    const items = (await readRaw('notify-files-launcher')).items as MessageItem[]
    expect(items.filter((i) => i.role === 'user').at(-1)).toMatchObject({
      text: replied('notify-files-child', 'done'),
      attachments: [file('a'), file('b')],
    })
  })

  it('says how to read a reply too long to include', async () => {
    const long = 'x'.repeat(REPLIES_MAX_CHARS + 1)
    await seed('notify-long-launcher', {})
    await seed('notify-long-child', {
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
        { id: 'f0', at: AT, rideId: 'r0', kind: 'message', role: 'flow', text: 'earlier' },
        {
          id: 'u1', at: AT, kind: 'message', role: 'user', text: 'and?',
          deliveredIn: 'r1', from: { task: 'notify-long-launcher', via: 'send' },
        },
        { id: 'f1', at: AT, rideId: 'r1', kind: 'message', role: 'flow', text: long },
      ],
      rides: [
        { id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' },
        { id: 'r1', startedAt: AT, endedAt: AT, outcome: 'done' },
      ],
      pendingNotify: [{ to: 'notify-long-launcher', at: AT, rideId: 'r1' }],
    })

    await launchScheduled()

    const prompt = await lastPrompt('notify-long-launcher')
    expect(prompt).not.toContain(long)
    expect(prompt).toContain('`lander view <id> --messages <N>`')
    expect(prompt).toMatch(
      /^notify-long-child \(notify-long-child\), now paced: 1 message, [\d,]+ characters$/m,
    )
  })
})
