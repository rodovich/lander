import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { clearAnnouncedFlows } from './flows'
import { TITLE_MAX_CHARS } from './title'
import {
  AT,
  UI_TOKEN,
  app,
  createTask,
  post,
  readTaskField,
  slug,
  tasksDir,
} from './test-server'

describe('flow registry endpoint', () => {
  it('serves an empty list when no daemon has announced', async () => {
    clearAnnouncedFlows()
    const res = await app.request(`/api/${slug}/flows`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { flows: { name: string }[] }
    expect(body.flows).toEqual([])
  })

  it('serves each flow’s announced capabilities', async () => {
    const res = await app.request(`/api/${slug}/flows`)
    const body = (await res.json()) as {
      flows: { name: string; capabilities: Record<string, unknown> }[]
    }
    const claude = body.flows.find((f) => f.name === 'claude')
    const codex = body.flows.find((f) => f.name === 'codex')
    expect(claude?.capabilities).toMatchObject({
      grants: {
        task: true,
        project: true,
        placeholder: 'e.g. Bash(git:*)',
      },
      reportsCost: true,
    })
    expect(codex?.capabilities).toMatchObject({
      grants: { task: false, project: false },
      reportsCost: false,
    })
  })

  it('404s an unknown project', async () => {
    const res = await app.request('/api/not-a-project/flows')
    expect(res.status).toBe(404)
  })

  it('does not shadow the command-flow :name resolver', async () => {
    // The two notions of "flow" share the word and the path prefix. The list
    // endpoint is a sibling route (different segment count), so the script
    // resolver the `lander flow` CLI depends on must still answer.
    const res = await app.request(`/api/${slug}/flows/definitely-not-there`)
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({
      error: 'unknown flow: definitely-not-there',
    })
  })
})

// A name over the limit is refused wherever one can be supplied, so the limit
// generateTitle enforces on the model's answer cannot be bypassed by typing.
describe('the title length limit', () => {
  const ID = 'tsk-titled'
  const seed = async (): Promise<void> => {
    await writeFile(
      path.join(tasksDir, `${ID}.json`),
      JSON.stringify({
        id: ID,
        title: 'Short',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        token: `token-${ID}`,
        shape: 2,
        rides: [],
        items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
      }),
    )
  }
  const rename = (title: string) =>
    app.request(`/api/${slug}/tasks/${ID}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ title }),
    })

  it('refuses a launch with a title over the limit', async () => {
    const res = await post(`/api/${slug}/tasks`, {
      flow: 'codex',
      title: 'x'.repeat(TITLE_MAX_CHARS + 1),
      message: 'go',
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toContain(String(TITLE_MAX_CHARS))
  })

  it('refuses a rename over the limit, and takes one at it', async () => {
    await seed()
    expect((await rename('y'.repeat(TITLE_MAX_CHARS + 1))).status).toBe(400)
    expect(await readTaskField(ID, 'title')).toBe('Short')
    // Padding around the name does not count: it is trimmed before storing.
    const atLimit = 'y'.repeat(TITLE_MAX_CHARS)
    expect((await rename(`  ${atLimit}  `)).status).toBe(200)
    expect(await readTaskField(ID, 'title')).toBe(atLimit)
  })
})

// The naming child outlives nothing: it belongs to this process, and a
// `server/**` edit restarts the server on every save. So the record has to say
// "still needs a name" from the moment it is written, not once generation has
// come back and failed.
describe('a task born without a name', () => {
  const record = async (id: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(path.join(tasksDir, `${id}.json`), 'utf8'))

  // Read straight after the 201, before the naming child (seconds) can answer:
  // this is the state a process death during generation would leave behind.
  const launched = async (body: Record<string, unknown>) => {
    const res = await post(`/api/${slug}/tasks`, { flow: 'codex', ...body })
    expect(res.status).toBe(201)
    const { id } = (await res.json()) as { id: string }
    return await record(id)
  }

  it('is flagged for a retry by the write that creates it', async () => {
    const task = await launched({ message: 'name me later' })
    expect(task.title).toBe('…')
    expect(task.titlePending).toBe(true)
  })

  it('is not flagged when the caller supplied the name', async () => {
    const task = await launched({ title: 'Named on arrival', message: 'go' })
    expect(task.title).toBe('Named on arrival')
    expect(task.titlePending).toBeUndefined()
  })
})

// Landing is terminal, so any wakeup the task was still holding can only bring a
// finished task back to report it has nothing to do. Both observed halves of the
// problem meet here: every one of the recorded spurious resumes fired on a task
// that had ALREADY landed, and the scheduler will happily launch a landed task
// even though the daemon's wake-delivery table answers one with "ack and drop".
describe('landing disarms the task’s wakeups', () => {
  const taskFile = (id: string) => path.join(tasksDir, `${id}.json`)
  const readRaw = async (id: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(taskFile(id), 'utf8'))
  const patch = (id: string, body: unknown) =>
    app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify(body),
    })

  const seedArmed = (id: string) =>
    writeFile(
      taskFile(id),
      JSON.stringify({
        id,
        title: 'Paced task',
        status: 'riding',
        // Overdue on purpose: the trigger is one scheduler sweep away from
        // firing, which is exactly the state the seven observed cases were in.
        scheduledFor: AT,
        waitingFor: ['sibling-x'],
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
      }),
    )

  it('drops both triggers, so the wakeup can no longer launch it', async () => {
    const id = 'land-disarms'
    await seedArmed(id)
    expect((await patch(id, { status: 'landed' })).status).toBe(200)

    const raw = await readRaw(id)
    expect(raw.status).toBe('landed')
    expect(raw.scheduledFor).toBeUndefined()
    expect(raw.waitingFor).toBeUndefined()

    // The scheduler's own gate: nothing armed, nothing to launch. Before this
    // it would have driven a full "Resumed at …" ride on a landed task.
    const launch = await post(`/api/${slug}/tasks/${id}/launch`, {})
    expect(launch.status).toBe(409)
  })

  it('still un-lands, just with nothing stale left to fire', async () => {
    const id = 'land-disarms-unland'
    await seedArmed(id)
    expect((await patch(id, { status: 'landed' })).status).toBe(200)
    expect((await patch(id, { status: 'riding' })).status).toBe(200)

    const raw = await readRaw(id)
    expect(raw.status).toBe('riding')
    expect(
      ((raw.items as Record<string, unknown>[]) ?? [])
        .filter((i) => i.kind === 'event')
        .map((i) => i.eventKind),
    ).toEqual(['landed', 'unlanded'])
    expect(raw.scheduledFor).toBeUndefined()
    expect(raw.waitingFor).toBeUndefined()
  })

  // What Un-land sends.
  it('un-lands on a PATCH of paced', async () => {
    const id = 'land-then-paced'
    await seedArmed(id)
    expect((await patch(id, { status: 'landed' })).status).toBe(200)
    const res = await patch(id, { status: 'paced' })
    expect(res.status).toBe(200)
    expect((await res.json()).status).toBe('paced')
    expect((await readRaw(id)).status).toBe('riding')
  })
})

describe('GET /api/:project/tasks/:id', () => {
  it('adds the rendered conversation only when asked for it', async () => {
    const res = await post(`/api/${slug}/tasks`, {
      title: 'Viewed task',
      message: 'Hello.',
      flow: 'codex',
    })
    const { id } = (await res.json()) as { id: string }
    const get = (query: string) =>
      app.request(`/api/${slug}/tasks/${id}${query}`, {
        headers: { 'x-lander-ui-token': UI_TOKEN },
      })

    const plain = (await (await get('')).json()) as Record<string, unknown>
    expect(plain).not.toHaveProperty('conversation')
    const folded = (await (await get('?conversation=folded')).json()) as {
      conversation: { role: string; text: string }[]
    }
    expect(folded.conversation[0]).toEqual({ role: 'user', text: 'Hello.' })
  })
})

describe('PATCH /api/:project/tasks/:id', () => {
  it('404s an id that differs from the task’s only in case', async () => {
    const { id } = await createTask('case-sensitive id')
    const swapped = [...id]
      .map((ch) => (ch === ch.toUpperCase() ? ch.toLowerCase() : ch.toUpperCase()))
      .join('')
    const res = await app.request(`/api/${slug}/tasks/${swapped}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ title: 'Renamed' }),
    })
    expect(res.status).toBe(404)
    expect(await readdir(tasksDir)).toContain(`${id}.json`)
    expect(await readTaskField(id, 'title')).toBe('case-sensitive id')
  })

  it.each(['{"title":', 'null', '[]'])('400s a body that is not a JSON object: %s', async (body) => {
    const { id } = await createTask('malformed body')
    const res = await app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body,
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'the request body must be a JSON object' })
  })
})

describe('POST /api/:project/tasks/:id/seen and /unread', () => {
  it('marks all settled updates read while leaving the open ride uncounted', async () => {
    const { id } = await createTask('mark all read')
    const file = path.join(tasksDir, `${id}.json`)
    const task = JSON.parse(await readFile(file, 'utf8'))
    const endedAt = '2026-01-01T00:01:00.000Z'
    const openAt = '2026-01-01T00:02:00.000Z'
    await writeFile(file, JSON.stringify({
      ...task,
      status: 'riding',
      readThrough: '',
      rides: [
        { id: 'r1', startedAt: AT, endedAt },
        { id: 'r2', startedAt: openAt },
      ],
      items: [
        { id: 'm1', kind: 'message', role: 'flow', rideId: 'r1', at: AT, text: 'Done.' },
        { id: 'n1', kind: 'event', eventKind: 'notified', at: AT },
        { id: 'm2', kind: 'message', role: 'flow', rideId: 'r2', at: openAt, text: 'Working.' },
      ],
    }))

    const res = await post(`/api/${slug}/tasks/${id}/seen`, { all: true })
    expect(res.status).toBe(200)
    expect(await readTaskField(id, 'readThrough')).toBe(endedAt)
  })

  it('advances readThrough monotonically, and sets it back on unread', async () => {
    const { id } = await createTask('read marker')
    expect(typeof (await readTaskField(id, 'readThrough'))).toBe('string')

    const later = '2099-01-01T00:00:00.000Z'
    await post(`/api/${slug}/tasks/${id}/seen`, { at: later })
    expect(await readTaskField(id, 'readThrough')).toBe(later)
    // A stale mark never moves it back.
    await post(`/api/${slug}/tasks/${id}/seen`, { at: AT })
    expect(await readTaskField(id, 'readThrough')).toBe(later)

    // Unread sets it to the client's pick, or to nothing without one.
    await post(`/api/${slug}/tasks/${id}/unread`, { at: AT })
    expect(await readTaskField(id, 'readThrough')).toBe(AT)
    await post(`/api/${slug}/tasks/${id}/unread`, {})
    expect(await readTaskField(id, 'readThrough')).toBe('')
  })
})

describe('POST /api/:project/tasks/:id/star', () => {
  it('stars and unstars a task', async () => {
    const { id } = await createTask('star me')
    const starred = await post(`/api/${slug}/tasks/${id}/star`, { starred: true })
    expect(starred.status).toBe(200)
    expect((await starred.json()).starred).toBe(true)
    expect(await readTaskField(id, 'starred')).toBe(true)

    const unstarred = await post(`/api/${slug}/tasks/${id}/star`, { starred: false })
    expect((await unstarred.json()).starred).toBeUndefined()
    expect(await readTaskField(id, 'starred')).toBeUndefined()
  })

  it('rejects a body without a boolean', async () => {
    const { id } = await createTask('star me maybe')
    const res = await post(`/api/${slug}/tasks/${id}/star`, { starred: 'yes' })
    expect(res.status).toBe(400)
    expect(await readTaskField(id, 'starred')).toBeUndefined()
  })
})
