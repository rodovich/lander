import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { WebSocket } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachDaemonServer,
  closeRunChannel,
  daemonConnected,
  daemonServes,
} from './daemon'
import { normalizeProjectPath, projectSlug } from './projects'
import { clearHookRunState, mintHookCredential } from './hook-runs'
import { clearAnnouncedFlows, setAnnouncedFlows } from './flows'
import { observeWrites } from './store'
import { MAX_ACTION_TEXT } from './task-actions'
import { TITLE_MAX_CHARS } from './title'
import type { FlowAnnouncement, RevivedMarker, ScheduledRide } from './protocol'

const TEST_FLOWS: FlowAnnouncement[] = [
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

const UI_TOKEN = 'test-ui-token'
const AT = '2026-01-01T00:00:00.000Z'

let app: (typeof import('./index'))['app']
let releaseCheckoutIfAtRest: (typeof import('./index'))['releaseCheckoutIfAtRest']
let projectDir: string
let secondProjectDir: string
let dataDirRoot: string
let dataRoot: string
let secondDataRoot: string
let tasksDir: string
let secondTasksDir: string
let slug: string
let secondSlug: string
let originalEnv: NodeJS.ProcessEnv

async function post(pathname: string, body: unknown): Promise<Response> {
  return app.request(pathname, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-lander-ui-token': UI_TOKEN,
    },
    body: JSON.stringify(body),
  })
}

async function readTaskField(
  id: string,
  field: string,
  taskDirectory = tasksDir,
): Promise<unknown> {
  const raw = JSON.parse(
    await readFile(path.join(taskDirectory, `${id}.json`), 'utf8'),
  )
  return raw[field]
}

// A task's record once it has stopped moving: posting a message drives a turn
// that settles asynchronously (there is no daemon in this suite, so it settles
// by failing), and each stage of that rewrites the file. Two identical reads in
// a row is the settle; the content is returned so a caller can amend it without
// re-reading.
async function settled(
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
async function drained(id: string, ms = 2000): Promise<string> {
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
async function writesDuring(
  id: string,
  request: () => Promise<Response>,
): Promise<{ res: Response; writes: Record<string, unknown>[] }> {
  const file = path.join(tasksDir, `${id}.json`)
  const writes: Record<string, unknown>[] = []
  const stop = observeWrites((written, value) => {
    if (written === file) writes.push(value as Record<string, unknown>)
  })
  try {
    const res = await request()
    if (!writes.length) throw new Error(`nothing wrote ${id} while the request ran`)
    return { res, writes }
  } finally {
    stop()
  }
}

async function createTask(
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

// The hooks endpoint's own half: who may ask, what it refuses to ask the daemon,
// and how it fails when no daemon can answer. What a tree actually declares is
// the daemon's answer (daemon/hooks.test.ts) and the join is the store's
// (server/hooks.test.ts); no daemon is connected in this suite.
describe('hooks endpoint', () => {
  const get = (query: string) =>
    app.request(`/api/${slug}/hooks${query}`, {
      headers: { 'x-lander-ui-token': UI_TOKEN },
    })

  it('404s an unknown project', async () => {
    const res = await app.request('/api/not-a-project/hooks', {
      headers: { 'x-lander-ui-token': UI_TOKEN },
    })
    expect(res.status).toBe(404)
  })

  it('refuses an unidentified caller', async () => {
    const res = await app.request(`/api/${slug}/hooks`)
    expect(res.status).toBe(403)
  })

  it.each(['?trigger=../etc', '?by=a b', '?trigger=-x'])(
    'rejects %s before it reaches the daemon',
    async (query) => {
      const res = await get(query)
      expect(res.status).toBe(400)
    },
  )

  it('404s a task it is asked to resolve against that does not exist', async () => {
    const res = await get('?task=nosuchtask')
    expect(res.status).toBe(404)
  })

  it('reports that no daemon can answer, rather than answering emptily', async () => {
    const res = await get('?trigger=landed&by=agent')
    // An empty hook list and "nobody could look" are different facts, and only
    // one of them means "this task declares no hooks".
    expect(res.status).toBe(503)
    expect(await res.json()).toMatchObject({
      error: 'no daemon connected for this project',
    })
  })
})

describe('hook approval', () => {
  const CLEANUP = '.lander/hooks/landed/any/cleanup.js'
  const store = () => path.join(dataRoot, 'hooks.json')
  const readStore = async () =>
    JSON.parse(await readFile(store(), 'utf8')) as {
      trustRoot?: string | null
      approved: { path: string; blob: string; via: string }[]
    }

  afterEach(async () => {
    await rm(store(), { force: true })
  })

  const B1 = 'b10bb10bb10bb10bb10bb10bb10bb10bb10bb10b'
  const B2 = 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ffe'

  // An approved hook runs unattended with daemon privileges, so this is the
  // strongest form of the reason /allow is human-only: a task must not be able to
  // approve the hook that will run when it lands — nor, through the trusted
  // branch, to approve every hook at once by naming a ref it can advance itself.
  // Every one of the three, because they carry the same guard and only one of
  // them being asserted is how the other two acquire a different one.
  it.each([
    ['approve', { path: CLEANUP, blob: B1 }],
    ['revoke', { path: CLEANUP, blob: B1 }],
    ['trust-root', { ref: 'origin/main' }],
  ])('refuses a task and an anonymous caller on /%s', async (route, body) => {
    const task = await createTask(`Hook ${route}`)
    const raw = JSON.parse(
      await readFile(path.join(tasksDir, `${task.id}.json`), 'utf8'),
    )
    const asTask: Record<string, string> = {
      'x-lander-task': task.id,
      'x-lander-project': slug,
      'x-lander-token': raw.token,
    }
    for (const headers of [{} as Record<string, string>, asTask]) {
      const res = await app.request(`/api/${slug}/hooks/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      })
      expect(res.status).toBe(headers['x-lander-token'] ? 403 : 401)
    }
    expect(await readStore().catch(() => null)).toBeNull()
  })

  it.each([
    ['/etc/passwd', B1],
    ['.lander/hooks/landed/any/../../../evil.js', B1],
    // Three segments, so it satisfies the shape while naming a traversal — the
    // case a segment pattern that admits `..` would let through.
    ['.lander/hooks/../../evil.js', B1],
    [CLEANUP, 'not-a-blob'],
    // A short object name: unambiguous to git, useless as a key in a set of
    // exact strings, so it must not be stored as an approval that can never
    // match the pair it was meant to approve.
    [CLEANUP, 'b10bb10'],
    [CLEANUP, ''],
  ])('rejects (%s, %s)', async (hookPath, blob) => {
    const res = await post(`/api/${slug}/hooks/approve`, { path: hookPath, blob })
    expect(res.status).toBe(400)
  })

  // The daemon enumerates any five-segment `.lander/hooks/<t>/<by>/<name>.js`, so
  // a name this route refused would be listed as pending with an Approve button
  // that always fails.
  it('accepts every path shape the daemon can enumerate', async () => {
    const res = await post(`/api/${slug}/hooks/approve`, {
      path: '.lander/hooks/ride-ended/any/clean up (2).js',
      blob: B1,
    })
    expect(res.status).toBe(200)
  })

  it('records an approval, and withdrawing it removes it', async () => {
    expect(
      (await post(`/api/${slug}/hooks/approve`, { path: CLEANUP, blob: B1 })).status,
    ).toBe(200)
    expect((await readStore()).approved).toEqual([
      { path: CLEANUP, blob: B1, via: 'content', at: expect.any(String) },
    ])

    // Monotonic in versions: approving a second version leaves the first.
    await post(`/api/${slug}/hooks/approve`, { path: CLEANUP, blob: B2 })
    expect((await readStore()).approved).toHaveLength(2)

    await post(`/api/${slug}/hooks/revoke`, { path: CLEANUP, blob: B1 })
    expect((await readStore()).approved.map((e) => e.blob)).toEqual([B2])
  })

  it('names a trusted branch and clears it, without touching approvals', async () => {
    await post(`/api/${slug}/hooks/approve`, { path: CLEANUP, blob: B1 })
    const named = await post(`/api/${slug}/hooks/trust-root`, { ref: 'origin/main' })
    expect(await named.json()).toEqual({ ref: 'origin/main' })
    expect((await readStore()).trustRoot).toBe('origin/main')

    const cleared = await post(`/api/${slug}/hooks/trust-root`, { ref: null })
    expect(await cleared.json()).toEqual({ ref: null })
    const after = await readStore()
    expect(after.trustRoot).toBeNull()
    // Clearing the branch stops its approvals counting; it does not erase a
    // human's.
    expect(after.approved).toHaveLength(1)
  })

  it.each([
    ['--upload-pack=evil', 'could be read as a flag'],
    ['origin/../HEAD', 'traverses'],
    // Refused by name rather than left to resolve to nothing: the trust root has
    // to be a remote-tracking ref, because advancing one takes a push, where an
    // agent that can merge could advance a local branch itself.
    ['refs/heads/main', 'names a local branch'],
  ])('refuses a branch name that %s', async (ref) => {
    const res = await post(`/api/${slug}/hooks/trust-root`, { ref })
    expect(res.status).toBe(400)
  })
})

// The nudge: a hook appends a finding to its target and drives a turn, without
// the side effects an ordinary message delivery carries.
describe('the nudge', () => {
  const HOOK = '.lander/hooks/ride-ended/any/supervise.js'
  // A fresh id per test: a nudge drives a turn, whose drainer outlives the test
  // and would write into the next test's seed of a shared id.
  let ID = ''
  let n = 0
  beforeEach(() => {
    ID = `tsk-nudged-${++n}`
  })

  afterEach(() => clearHookRunState())

  const seed = async (over: Record<string, unknown> = {}): Promise<void> => {
    await writeFile(
      path.join(tasksDir, `${ID}.json`),
      JSON.stringify({
        id: ID,
        title: 'Supervised',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        token:`token-${ID}`,
        shape: 2,
        rides: [],
        // An action must find its own fire still pending and the target still
        // where the fire left it, so every fixture that expects to act carries
        // one. A test that omits it is testing the staleness refusal.
        pendingHooks: [
          { id: 'fire-1-abc', trigger: 'ride-ended', by: 'agent', at: AT },
          { id: 'fire-9', trigger: 'ride-ended', by: 'agent', at: AT },
        ],
        items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
        ...over,
      }),
    )
  }

  const cred = (over: Record<string, unknown> = {}) =>
    mintHookCredential({
      project: slug,
      target: ID,
      fireId: 'fire-1-abc',
      path: HOOK,
      blob: 'b10b',
      name: 'supervise',
      ...over,
    })

  const nudge = (
    token: string | undefined,
    body: Record<string, unknown>,
    target = ID,
  ) =>
    app.request(`/api/${slug}/tasks/${target}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-lander-hook-token': token } : {}),
      },
      body: JSON.stringify(body),
    })

  const raw = async (): Promise<Record<string, any>> =>
    JSON.parse(await settled(ID))

  it('appends the finding as a hook message and queues the same text', async () => {
    await seed()
    const res = await nudge(cred().token, { message: 'really finished?', key: 'nudge#0' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })

    const t = await raw()
    const hooks = t.items.filter((i: any) => i.kind === 'message' && i.role === 'hook')
    expect(hooks).toHaveLength(1)
    // Attribution is the server's, from the credential — a body cannot forge it.
    expect(hooks[0].text).toBe('From hook supervise:\n\nreally finished?')
    expect(hooks[0].from).toEqual({
      hook: 'supervise',
      path: HOOK,
      fireId: 'fire-1-abc',
    })
    // Never role `user`: it would enter lastTurnPrompts and be re-sent as the
    // user's words, and a hook reading "the user's messages" would read it too.
    expect(t.items.some((i: any) => i.role === 'user' && i.text.includes('really finished'))).toBe(false)
    expect(t.hookActions).toMatchObject([{ hook: HOOK, kind: 'nudge', key: 'nudge#0' }])
  })

  // The two suppressions that make a nudge not-a-message. A supervised target
  // waiting on a wakeup must keep it — that wakeup is what would have woken it
  // anyway — and an advisory ask is a question still worth answering.
  it('leaves the target’s wakeup armed and its advisory ask open', async () => {
    await seed({
      scheduledFor: '2099-01-01T00:00:00.000Z',
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
        {
          id: 'ask-0',
          at: AT,
          kind: 'ask',
          prompt: 'which one?',
          form: { type: 'text' },
          blocking: 'none',
          state: 'open',
        },
      ],
    })
    await nudge(cred().token, { message: 'still there?', key: 'nudge#0' })

    const t = await raw()
    expect(t.scheduledFor).toBe('2099-01-01T00:00:00.000Z')
    expect(t.items.find((i: any) => i.kind === 'ask').state).toBe('open')
  })

  // The negative control: the safeguards a nudge suppresses must still fire for
  // an ordinary message, or this passes by having disabled them outright.
  it('an ordinary message still disarms the wakeup and withdraws the ask', async () => {
    await seed({
      scheduledFor: '2099-01-01T00:00:00.000Z',
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
        {
          id: 'ask-0',
          at: AT,
          kind: 'ask',
          prompt: 'which one?',
          form: { type: 'text' },
          blocking: 'none',
          state: 'open',
        },
      ],
    })
    await post(`/api/${slug}/tasks/${ID}/messages`, { message: 'carry on' })

    const t = await raw()
    expect(t.scheduledFor).toBeUndefined()
    expect(t.items.find((i: any) => i.kind === 'ask').state).toBe('withdrawn')
  })

  it('revives a landed target, recording the crossing as the hook’s', async () => {
    await seed({ status: 'landed' })
    expect((await nudge(cred().token, { message: 'not done', key: 'nudge#0' })).status).toBe(200)

    const t = await raw()
    const unlanded = t.items.find((i: any) => i.eventKind === 'unlanded')
    expect(unlanded).toBeTruthy()
    // `by: 'hook'`, not `system`: hookBy maps a Principal, and a hook request
    // resolves anon — which would file the fire where no selector names it.
    const fire = (t.pendingHooks ?? []).find((f: any) => f.trigger === 'unlanded')
    expect(fire).toMatchObject({ by: 'hook', byHook: HOOK })
  })

  // A wedged task holds a question for its human, and the unwedged crossing
  // would withdraw it.
  it('refuses a wedged target and writes nothing', async () => {
    await seed({ status: 'wedged' })
    const before = await readFile(path.join(tasksDir, `${ID}.json`), 'utf8')
    const res = await nudge(cred().token, { message: 'get back to work', key: 'nudge#0' })
    expect(res.status).toBe(403)
    // The refusal carries its own prose, which the host reports verbatim rather
    // than re-deriving — it must not need the server's constants to explain
    // itself.
    expect(await res.json()).toMatchObject({
      ok: false,
      reason: 'wedged',
      error: expect.stringContaining('question for its human'),
    })
    expect(await readFile(path.join(tasksDir, `${ID}.json`), 'utf8')).toBe(before)
  })

  // Seeded rather than driven three times: a nudge starts a turn, and with no
  // daemon in this suite that turn fails and wedges the task — which would
  // refuse the next nudge for the wrong reason, intermittently.
  const spent = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      hook: HOOK,
      fireId: `spent-${i}`,
      key: 'nudge#0',
      kind: 'nudge',
      at: AT,
    }))

  it('refuses past the bound', async () => {
    await seed({ hookActions: spent(3) })
    const res = await nudge(cred({ fireId: 'fire-9' }).token, {
      message: 'once more',
      key: 'nudge#0',
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      ok: false,
      reason: 'bound',
      error: expect.stringContaining('since a human last touched it'),
    })
  })

  it('re-arms once a human touches the task', async () => {
    await seed({ hookActions: spent(3), hookActionsResetAt: '2027-01-01T00:00:00.000Z' })
    const res = await nudge(cred({ fireId: 'fire-9' }).token, {
      message: 'once more',
      key: 'nudge#0',
    })
    expect(res.status).toBe(200)
  })

  // The retry guarantee end to end: an interrupted run is re-dispatched and the
  // body presents the same action again. It must no-op — one nudge, not two.
  it('dedupes a retry of the same fire and key', async () => {
    await seed({
      hookActions: [
        { hook: HOOK, fireId: 'fire-1-abc', key: 'nudge#0', kind: 'nudge', at: AT },
      ],
    })
    const res = await nudge(cred().token, { message: 'a', key: 'nudge#0' })
    expect(await res.json()).toEqual({ ok: true, deduped: true })

    const t = JSON.parse(await readFile(path.join(tasksDir, `${ID}.json`), 'utf8'))
    expect(t.items.some((i: any) => i.role === 'hook')).toBe(false)
    expect(t.hookActions).toHaveLength(1)
  })

  it('answers an unknown token rather than falling through to a user message', async () => {
    await seed()
    const res = await nudge('not-a-real-token', { message: 'sneak', key: 'nudge#0' })
    expect(res.status).toBe(401)
    expect((await res.json()).reason).toBe('credential-unknown')

    const t = JSON.parse(await readFile(path.join(tasksDir, `${ID}.json`), 'utf8'))
    expect(t.items.some((i: any) => i.text?.includes('sneak'))).toBe(false)
  })

  // A fire can be held — a drain, the concurrency cap, a dispatch timeout that
  // leaves the body alive — and outlive the state it was recorded against.
  describe('staleness', () => {
    const LATER = '2026-01-02T00:00:00.000Z'

    // The cheapest signal: entries clear only when every hook has reported, so a
    // fire that has left the list already finished.
    it('refuses a fire that is no longer pending', async () => {
      await seed({ pendingHooks: [] })
      const res = await nudge(cred().token, { message: 'late', key: 'nudge#0' })
      expect(res.status).toBe(403)
      expect((await res.json()).reason).toBe('stale')
    })

    // The scenario the guarantee is written for: the target landed while the
    // fire was held, so nudging it would be an accidental reopen.
    it('refuses once the target has crossed a status since the fire', async () => {
      await seed({
        items: [
          { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
          { id: 'e1', at: LATER, kind: 'event', eventKind: 'landed', title: 'T' },
        ],
      })
      const res = await nudge(cred().token, { message: 'late', key: 'nudge#0' })
      expect(res.status).toBe(403)
      expect((await res.json()).reason).toBe('stale')
      // And nothing was written: no reopen, no queued prompt.
      const t = JSON.parse(await readFile(path.join(tasksDir, `${ID}.json`), 'utf8'))
      expect(t.items.some((i: any) => i.role === 'hook')).toBe(false)
    })

    // A user message opens a new segment, so the finding is about the previous
    // instruction — the "two segments old" case.
    it('refuses once a human has said something since the fire', async () => {
      await seed({
        items: [
          { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
          { id: 'u1', at: LATER, kind: 'message', role: 'user', text: 'actually, do this' },
        ],
      })
      const res = await nudge(cred().token, { message: 'late', key: 'nudge#0' })
      expect(res.status).toBe(403)
      expect((await res.json()).reason).toBe('stale')
    })

    // The control: a fire whose target has only produced assistant output since
    // is still fresh, or the check would refuse every ordinary supervision fire.
    it('permits a fire whose target has only ridden since', async () => {
      await seed({
        items: [
          { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
          { id: 'f1', at: LATER, rideId: 'r1', kind: 'message', role: 'flow', text: 'done' },
        ],
      })
      const res = await nudge(cred().token, { message: 'really?', key: 'nudge#0' })
      expect(res.status).toBe(200)
    })

    it('refuses a stale land too', async () => {
      await writeFile(
        path.join(tasksDir, `${ID}.json`),
        JSON.stringify({
          id: ID,
          title: 'Supervised',
          status: 'riding',
          createdAt: AT,
          updatedAt: AT,
          token: `token-${ID}`,
          shape: 2,
          rides: [],
          pendingHooks: [],
          items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
        }),
      )
      const res = await app.request(`/api/${slug}/tasks/${ID}`, {
        method: 'PATCH',
        headers: {
          'content-type': 'application/json',
          'x-lander-hook-token': cred().token,
        },
        body: JSON.stringify({ status: 'landed', key: 'land#0' }),
      })
      expect(res.status).toBe(403)
      expect((await res.json()).reason).toBe('stale')
    })
  })

  it('refuses a credential minted for another target', async () => {
    await seed()
    const res = await nudge(cred({ target: 'tsk-somebody-else' }).token, {
      message: 'wrong task',
      key: 'nudge#0',
    })
    expect(res.status).toBe(401)
  })

  it('refuses a credential minted for another project', async () => {
    await seed()
    const res = await nudge(cred({ project: 'other-project' }).token, {
      message: 'wrong project',
      key: 'nudge#0',
    })
    expect(res.status).toBe(401)
  })
})

// The bound's escape hatch, in both directions.
//
// `noteHumanContact` gates on the principal being the UI, and that single
// condition is the whole of it: human contact re-arms a hook that has spent its
// three actions, and nothing else may. Drop the guard — or stamp before the
// principal is known — and a sibling task can re-arm a runaway indefinitely,
// while every other test in this suite still passes. That is what these pin.
describe('the action bound’s reset', () => {
  // A fresh id per test, for the same reason as the nudge suite's: a message
  // drives a turn.
  let ID = ''
  let n = 0
  beforeEach(() => {
    ID = `tsk-reset-${++n}`
  })
  const SIBLING = 'tsk-sibling'

  const seedPair = async (): Promise<void> => {
    for (const id of [ID, SIBLING])
      await writeFile(
        path.join(tasksDir, `${id}.json`),
        JSON.stringify({
          id,
          flow: 'claude',
          title: 'Reset target',
          status: 'riding',
          createdAt: AT,
          updatedAt: AT,
          token: `token-${id}`,
          shape: 2,
          rides: [],
          items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
        }),
      )
  }

  const resetAt = async (): Promise<unknown> =>
    JSON.parse(await settled(ID)).hookActionsResetAt

  it('is stamped by a human’s message', async () => {
    await seedPair()
    await post(`/api/${slug}/tasks/${ID}/messages`, { message: 'carry on' })
    expect(await resetAt()).toBeTruthy()
  })

  // The signal a runaway must not be able to manufacture. Tasks message each
  // other constantly in this instance, so if a sibling's message reset the
  // bound, the bound would effectively not exist.
  it('is NOT stamped by a sibling task’s message', async () => {
    await seedPair()
    const res = await app.request(`/api/${slug}/tasks/${ID}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lander-task': SIBLING,
        'x-lander-project': slug,
        'x-lander-token': `token-${SIBLING}`,
      },
      body: JSON.stringify({ message: 'from your sibling' }),
    })
    expect(res.status).toBe(200)
    expect(await resetAt()).toBeUndefined()
  })

  it('rejects an unidentified caller without resetting the bound', async () => {
    await seedPair()
    const res = await app.request(`/api/${slug}/tasks/${ID}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'anonymous' }),
    })
    expect(res.status).toBe(401)
    expect(await resetAt()).toBeUndefined()
  })

  // Answering an ask and granting a tool rule are the whole of some tasks'
  // human interaction, so the reset cannot live on `/messages` alone.
  it('is stamped by answering a permission prompt', async () => {
    await seedPair()
    await post(`/api/${slug}/tasks/${ID}/allow`, { rule: 'Bash(ls)' })
    expect(await resetAt()).toBeTruthy()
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

// A hook may end its target when it judges the work finished. It shares PATCH
// with wedge and resume, so the branch is whitelisted; and it refuses the states
// where landing is not the reversible act the design chose it for.
describe('the land', () => {
  const HOOK = '.lander/hooks/ride-ended/any/supervise.js'
  const ID = 'tsk-landed'
  const file = () => path.join(tasksDir, `${ID}.json`)

  afterEach(() => clearHookRunState())

  const seed = async (over: Record<string, unknown> = {}): Promise<void> => {
    await writeFile(
      file(),
      JSON.stringify({
        id: ID,
        title: 'Supervised',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        token:`token-${ID}`,
        shape: 2,
        rides: [],
        // An action must find its own fire still pending and the target still
        // where the fire left it, so every fixture that expects to act carries
        // one. A test that omits it is testing the staleness refusal.
        pendingHooks: [
          { id: 'fire-1-abc', trigger: 'ride-ended', by: 'agent', at: AT },
          { id: 'fire-9', trigger: 'ride-ended', by: 'agent', at: AT },
        ],
        items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
        ...over,
      }),
    )
  }

  const cred = (over: Record<string, unknown> = {}) =>
    mintHookCredential({
      project: slug,
      target: ID,
      fireId: 'fire-1-abc',
      path: HOOK,
      blob: 'b10b',
      name: 'supervise',
      ...over,
    })

  const land = (token: string, body: Record<string, unknown> = {}) =>
    app.request(`/api/${slug}/tasks/${ID}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-lander-hook-token': token,
      },
      body: JSON.stringify({ status: 'landed', key: 'land#0', ...body }),
    })

  const raw = async (): Promise<Record<string, any>> =>
    JSON.parse(await readFile(file(), 'utf8'))

  it('lands a paced target and records the crossing as the hook’s', async () => {
    await seed()
    const res = await land(cred().token)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })

    const t = await raw()
    expect(t.status).toBe('landed')
    expect(t.items.some((i: any) => i.eventKind === 'landed')).toBe(true)
    expect(t.hookActions).toMatchObject([{ hook: HOOK, kind: 'land' }])
    // The fire the landing raised names its cause, so dispatch skips this hook
    // and only this hook — cleanup and review still see the landing.
    const fire = (t.pendingHooks ?? []).find((f: any) => f.trigger === 'landed')
    expect(fire).toMatchObject({ by: 'hook', byHook: HOOK })
  })

  // The whitelist. Without it the credential reaches `wedged` — which hooks.md
  // guarantees a hook never does — and `riding`, i.e. reopening, which the
  // design gates behind a replay harness that does not exist.
  it.each(['wedged', 'riding'])('refuses to set status %s', async (status) => {
    await seed()
    const res = await land(cred().token, { status })
    expect(res.status).toBe(403)
    expect((await res.json()).reason).toBe('not-permitted')
    expect((await raw()).status).toBe('riding')
  })

  // Landing deletes scheduledFor/waitingFor, and a reply restores neither — so
  // a landed task waiting on a wakeup is NOT reversible by a reply, which is the
  // whole reason landing is preferred to nudging.
  it.each([
    ['scheduledFor', { scheduledFor: '2099-01-01T00:00:00.000Z' }],
    ['waitingFor', { waitingFor: ['tsk-other'] }],
  ])('refuses a target waiting on %s', async (_name, over) => {
    await seed(over)
    const res = await land(cred().token)
    expect(res.status).toBe(403)
    expect((await res.json()).reason).toBe('scheduled')
    const t = await raw()
    expect(t.status).toBe('riding')
    expect(t.scheduledFor ?? t.waitingFor).toBeTruthy() // the wakeup survives
  })

  it('refuses a target waiting on a managed task it launched', async () => {
    await seed()
    await writeFile(
      path.join(tasksDir, 'tsk-landed-child.json'),
      JSON.stringify({
        id: 'tsk-landed-child',
        title: 'Still working',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        token: 'token-tsk-landed-child',
        shape: 2,
        items: [],
        rides: [],
        runId: 'run-landed-child',
        managed: true,
        spawnedBy: ID,
        spawnedByProject: slug,
      }),
    )
    const res = await land(cred().token)
    expect(res.status).toBe(403)
    expect((await res.json()).reason).toBe('managing')
    expect((await raw()).status).toBe('riding')
    await rm(path.join(tasksDir, 'tsk-landed-child.json'))
  })

  // The queue is not in publicTask's "live run" derivation, so a task that has
  // been sent a message but whose ride has not opened reads as paced.
  it('refuses a target with a queued prompt and no open ride', async () => {
    await seed({ queued: ['do more'] })
    const res = await land(cred().token)
    expect(res.status).toBe(403)
    expect((await res.json()).reason).toBe('riding')
  })

  it('refuses a wedged target', async () => {
    await seed({ status: 'wedged' })
    expect((await land(cred().token)).status).toBe(403)
    expect((await raw()).status).toBe('wedged')
  })

  it('is bounded and deduped by the same record as the nudge', async () => {
    await seed({
      hookActions: [
        { hook: HOOK, fireId: 'f0', key: 'nudge#0', kind: 'nudge', at: AT },
        { hook: HOOK, fireId: 'f1', key: 'nudge#0', kind: 'nudge', at: AT },
        { hook: HOOK, fireId: 'f2', key: 'nudge#0', kind: 'nudge', at: AT },
      ],
    })
    // Three nudges already spent, so the land — a different verb, the same
    // bound — is refused.
    const res = await land(cred().token)
    expect(res.status).toBe(403)
    expect((await res.json()).reason).toBe('bound')
  })

  it('dedupes a retry of the same fire and key', async () => {
    await seed({
      hookActions: [
        { hook: HOOK, fireId: 'fire-1-abc', key: 'land#0', kind: 'land', at: AT },
      ],
    })
    expect(await (await land(cred().token)).json()).toEqual({ ok: true, deduped: true })
    // The dedupe is a no-op, not a second landing.
    expect((await raw()).status).toBe('riding')
  })

  // A land that already happened leaves the target landed — so every refusal
  // below would fire on a state the action itself produced. The replay has to be
  // answered `done`, or a retry reports a finding as dropped when it was
  // delivered, and the host's ordinal never advances past a spent key.
  it('answers a replay `deduped` rather than refusing it for its own effect', async () => {
    await seed({
      status: 'landed',
      scheduledFor: '2099-01-01T00:00:00.000Z',
      pendingHooks: [],
      hookActions: [
        { hook: HOOK, fireId: 'fire-1-abc', key: 'land#0', kind: 'land', at: AT },
      ],
    })
    const res = await land(cred().token)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, deduped: true })
  })

  it('answers an unknown token rather than falling through to an ordinary land', async () => {
    await seed()
    const res = await land('not-a-real-token')
    expect(res.status).toBe(401)
    expect((await raw()).status).toBe('riding')
  })
})

// A hook may launch a task, for judgment that has to explore rather than reason
// over inputs the body already holds. It shares the create route, so the branch
// has to answer for everything that route computes — and the response is part of
// that: the host reads `ok`, not a task projection.
describe('the launch', () => {
  const HOOK = '.lander/hooks/landed/agent/review.js'
  const ID = 'tsk-launcher'
  const file = () => path.join(tasksDir, `${ID}.json`)

  afterEach(() => clearHookRunState())

  const seed = async (over: Record<string, unknown> = {}): Promise<void> => {
    await writeFile(
      file(),
      JSON.stringify({
        id: ID,
        flow: 'claude',
        title: 'Reviewed',
        status: 'landed',
        createdAt: AT,
        updatedAt: AT,
        token:`token-${ID}`,
        shape: 2,
        rides: [],
        pendingHooks: [{ id: 'fire-1-abc', trigger: 'landed', by: 'agent', at: AT }],
        items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
        ...over,
      }),
    )
  }

  const cred = (over: Record<string, unknown> = {}) =>
    mintHookCredential({
      project: slug,
      target: ID,
      fireId: 'fire-1-abc',
      path: HOOK,
      blob: 'b10b',
      name: 'review',
      ...over,
    })

  const launch = (token: string, body: Record<string, unknown> = {}) =>
    app.request(`/api/${slug}/tasks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lander-hook-token': token,
      },
      body: JSON.stringify({ message: 'review this', key: 'launch#0', ...body }),
    })

  const raw = async (): Promise<Record<string, any>> =>
    JSON.parse(await readFile(file(), 'utf8'))
  const created = async (id: string): Promise<Record<string, any>> =>
    JSON.parse(await readFile(path.join(tasksDir, `${id}.json`), 'utf8'))

  // "Did this request launch a task" asked as a set difference over the task
  // directory, filtered to hook-launched records.
  //
  // NOT a count of the directory. This suite shares `tasksDir` with every other
  // test in the file, so an unrelated create landing between the two reads made
  // a count-based assertion fail about one run in ten — a flake that says
  // nothing about the launch route. The set difference also states the property
  // the test is for, which a count only stood in for.
  //
  // Both reads take `*.json` alone. `writeTask` commits through a
  // `<file>.<uuid>.tmp` sidecar it renames into place, so a readdir taken while
  // any task is being rewritten can see a name that was not there before — and
  // the sidecar of a hook-launched task parses as one, which is exactly what the
  // difference is looking for. The launched task's own drain, a few milliseconds
  // behind the response, is enough to produce one.
  const taskJson = (names: string[]): string[] =>
    names.filter((n) => n.endsWith('.json'))
  const taskFiles = async (): Promise<Set<string>> =>
    new Set(taskJson(await readdir(tasksDir)))
  const hookLaunchesSince = async (before: Set<string>): Promise<string[]> => {
    const out: string[] = []
    for (const f of taskJson(await readdir(tasksDir)).filter((f) => !before.has(f))) {
      const t = JSON.parse(await readFile(path.join(tasksDir, f), 'utf8')) as {
        id: string
        hookOrigin?: unknown
      }
      if (t.hookOrigin) out.push(t.id)
    }
    return out
  }

  it('creates a task carrying its origin and the backlink', async () => {
    await seed()
    const res = await launch(cred().token)
    expect(res.status).toBe(201)
    // `ok` and an id, NOT a task projection: the host gates success on this
    // field and advances its dedupe ordinal only when it sees it.
    const body = (await res.json()) as { ok: boolean; id: string }
    expect(body.ok).toBe(true)

    const t = await created(body.id)
    expect(t.hookOrigin).toEqual({
      path: HOOK,
      name: 'review',
      fireId: 'fire-1-abc',
      target: ID,
      projectSlug: slug,
    })
    // No spawnedBy: there is no spawning task, which is also why no task can
    // land this one.
    expect(t.spawnedBy).toBeUndefined()
    // Composed from the credential, so a body cannot attribute its launch to a
    // hook that is not itself.
    expect(t.items[1].text).toBe(`Launched by hook review on ${ID}:\n\nreview this`)
    // Recorded against the TARGET, carrying the id, so a retry can answer with it.
    expect((await raw()).hookActions).toMatchObject([
      { hook: HOOK, kind: 'launch', key: 'launch#0', taskId: body.id },
    ])
  })

  it.each([
    ['flow', { flow: 'codex' }, 'codex'],
    ['legacy agent only', { flow: undefined, agent: 'codex' }, 'codex'],
  ])('inherits the target’s provider (%s)', async (_name, over, expected) => {
    await seed(over)
    const body = (await (await launch(cred().token)).json()) as { id: string }
    expect((await created(body.id)).flow).toBe(expected)
  })

  it('lets the body name a flow explicitly', async () => {
    await seed({ flow: 'codex' })
    const body = (await (await launch(cred().token, { flow: 'claude' })).json()) as {
      id: string
    }
    expect((await created(body.id)).flow).toBe('claude')
  })

  // Unlike the nudge and the land, a launch does not act on the target — so the
  // states those refuse are not this one's business. Refusing here would decline
  // to review a task because its human happens to be holding a question.
  it.each([
    ['wedged', { status: 'wedged' }],
    ['riding', { queued: ['more'], status: 'riding' }],
    ['scheduled', { scheduledFor: '2099-01-01T00:00:00.000Z' }],
  ])('launches for a %s target', async (_name, over) => {
    await seed(over)
    expect((await launch(cred().token)).status).toBe(201)
  })

  // But a fire the target has moved past is refused: the finding is about a
  // state it has left, so a review of it is noise.
  it('refuses a stale fire', async () => {
    await seed({ pendingHooks: [] })
    const res = await launch(cred().token)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ ok: false, reason: 'stale' })
  })

  it('is bounded by the same record as the nudge and the land', async () => {
    await seed({
      hookActions: [
        { hook: HOOK, fireId: 'f0', key: 'nudge#0', kind: 'nudge', at: AT },
        { hook: HOOK, fireId: 'f1', key: 'land#0', kind: 'land', at: AT },
        { hook: HOOK, fireId: 'f2', key: 'launch#0', kind: 'launch', at: AT },
      ],
    })
    const res = await launch(cred().token)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ ok: false, reason: 'bound' })
  })

  // The retry guarantee: an interrupted run is re-dispatched, and the body
  // re-presents the same key. One task, not two — and the answer names it, so
  // the body still has a handle on what its earlier attempt created.
  it('dedupes a retry and answers with the task the first attempt created', async () => {
    await seed()
    const first = (await (await launch(cred().token)).json()) as { id: string }
    const before = await taskFiles()

    // A retry composes a different message — a body is not required to be
    // deterministic, which is why the key is platform-owned rather than a hash.
    const again = await launch(cred().token, { message: 'review this (again)' })
    expect(await again.json()).toEqual({ ok: true, deduped: true, id: first.id })
    expect(await hookLaunchesSince(before)).toEqual([])
    expect((await raw()).hookActions).toHaveLength(1)
  })

  it('lets two deliberately different launches in one fire both through', async () => {
    await seed()
    const a = (await (await launch(cred().token, { key: 'launch#0' })).json()) as {
      id: string
    }
    const b = (await (await launch(cred().token, { key: 'launch#1' })).json()) as {
      id: string
    }
    expect(b.id).not.toBe(a.id)
    expect((await raw()).hookActions).toHaveLength(2)
  })

  it('refuses a launch with no message rather than spending a turn on the backlink', async () => {
    await seed()
    const res = await launch(cred().token, { message: '', title: 'Review' })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ ok: false })
    expect((await raw()).hookActions ?? []).toHaveLength(0)
  })

  it('answers an unknown token rather than falling through to an anonymous create', async () => {
    await seed()
    const before = await taskFiles()
    const res = await launch('not-a-real-token')
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ reason: 'credential-unknown' })
    expect(await hookLaunchesSince(before)).toEqual([])
  })

  // The exemption has to cover the chain, not just its head: a review task that
  // spawns a helper must not have that helper's landing wake the hook that
  // started the whole thing.
  it('is inherited by a task the launched task spawns', async () => {
    await seed()
    const first = (await (await launch(cred().token)).json()) as { id: string }

    const res = await app.request(`/api/${slug}/tasks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lander-task': first.id,
        'x-lander-project': slug,
        'x-lander-token': (await created(first.id)).token,
      },
      body: JSON.stringify({ message: 'help with this' }),
    })
    expect(res.status).toBe(201)
    const child = await created(((await res.json()) as { id: string }).id)
    expect(child.hookOrigin).toMatchObject({ path: HOOK })
    // And it still records its real spawner, which the hook-launched task above
    // has none of.
    expect(child.spawnedBy).toBe(first.id)
    expect(child.spawnedByProject).toBe(slug)
    expect(
      child.items.find((i: { role?: string }) => i.role === 'user'),
    ).toMatchObject({ text: 'help with this', from: { task: first.id, via: 'launch' } })
  })
})

// The privileged paths, sorted by who is asking (resolvePrincipal). Widening a
// task's tool sandbox is the human's call, and a task stays inside its own
// project. Most cases are stated as the refusal rather than the permission,
// because the refusals are what keep a task inside the sandbox it was given: a
// gate that silently stopped denying would still pass every test written from
// the allowed side.
describe('privileged paths by principal', () => {
  afterEach(() => clearHookRunState())

  const seedTask = async (
    id: string,
    over: Record<string, unknown> = {},
    taskDirectory = tasksDir,
  ) => {
    await mkdir(taskDirectory, { recursive: true })
    await writeFile(
      path.join(taskDirectory, `${id}.json`),
      JSON.stringify({
        id,
        title: 'Spawner',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        token:`token-${id}`,
        shape: 2,
        rides: [],
        items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
        ...over,
      }),
    )
  }

  const taskAuth = (id: string, token = `token-${id}`) => ({
    'x-lander-task': id,
    'x-lander-project': slug,
    'x-lander-token': token,
  })

  const create = (
    headers: Record<string, string>,
    body: Record<string, unknown> = {},
  ) =>
    app.request(`/api/${slug}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ title: 'Child', flow: 'codex', ...body }),
    })

  const patch = (
    id: string,
    headers: Record<string, string>,
    body: Record<string, unknown>,
  ) =>
    app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  const ride = (id: string, headers: Record<string, string>, body: unknown) =>
    app.request(`/api/${slug}/tasks/${id}/ride`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })

  it.each(['ui', 'task'])('lets the %s set, replace, and clear its ride schedule', async (caller) => {
    const id = 'ride-authorized'
    await seedTask(id)
    await seedTask('ride-dependency')
    const headers = caller === 'ui'
      ? { 'x-lander-ui-token': UI_TOKEN }
      : taskAuth(id)
    const at = '2099-01-01T00:00:00.000Z'
    expect((await ride(id, headers, { date: at })).status).toBe(200)
    expect(await readTaskField(id, 'scheduledFor')).toBe(at)

    expect((await ride(id, headers, { after: ['ride-dependency'] })).status).toBe(200)
    expect(await readTaskField(id, 'scheduledFor')).toBeUndefined()
    expect(await readTaskField(id, 'waitingFor')).toEqual(['ride-dependency'])

    expect((await ride(id, headers, { date: at, after: ['ride-dependency'] })).status).toBe(200)
    expect(await readTaskField(id, 'scheduledFor')).toBe(at)
    expect(await readTaskField(id, 'waitingFor')).toEqual(['ride-dependency'])

    expect((await ride(id, headers, { clear: true })).status).toBe(200)
    expect(await readTaskField(id, 'scheduledFor')).toBeUndefined()
    expect(await readTaskField(id, 'waitingFor')).toBeUndefined()
  })

  it.each(['parent', 'sibling', 'foreign-project'])('refuses ride changes by a %s without changing the target', async (caller) => {
    const id = 'ride-protected'
    await seedTask('ride-parent')
    await seedTask('ride-sibling')
    await seedTask('ride-dependency')
    await seedTask(id, {
      spawnedBy: 'ride-parent', spawnedByProject: slug,
      scheduledFor: '2099-01-01T00:00:00.000Z', waitingFor: ['ride-dependency'],
    })
    let headers = taskAuth(caller === 'parent' ? 'ride-parent' : 'ride-sibling')
    if (caller === 'foreign-project') {
      await mkdir(secondTasksDir, { recursive: true })
      await seedTask(id, { token: 'foreign-token' }, secondTasksDir)
      headers = { ...taskAuth(id, 'foreign-token'), 'x-lander-project': secondSlug }
    }
    const file = path.join(tasksDir, `${id}.json`)
    const before = await readFile(file, 'utf8')
    for (const body of [{ date: '2099-02-01T00:00:00.000Z' }, { clear: true }]) {
      const res = await ride(id, headers, body)
      expect(res.status).toBe(403)
      expect(await res.json()).toEqual({
        error: 'only the task itself or the browser may change its ride schedule',
      })
      expect(await readFile(file, 'utf8')).toBe(before)
    }
  })

  it.each(['self', 'parent', 'sibling', 'foreign-project'])('refuses early launch by a %s without consuming the schedule', async (caller) => {
    const id = 'launch-protected'
    await seedTask('launch-parent')
    await seedTask('launch-sibling')
    await seedTask('launch-dependency')
    await seedTask(id, {
      spawnedBy: 'launch-parent', spawnedByProject: slug,
      scheduledFor: '2099-01-01T00:00:00.000Z', waitingFor: ['launch-dependency'],
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
    })
    let headers = taskAuth(caller === 'self' ? id : `launch-${caller}`)
    if (caller === 'foreign-project') {
      await mkdir(secondTasksDir, { recursive: true })
      await seedTask(id, { token: 'foreign-token' }, secondTasksDir)
      headers = { ...taskAuth(id, 'foreign-token'), 'x-lander-project': secondSlug }
    }
    const file = path.join(tasksDir, `${id}.json`)
    const before = await readFile(file, 'utf8')
    const res = await app.request(`/api/${slug}/tasks/${id}/launch`, {
      method: 'POST', headers, body: '{}',
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({
      error: 'only the browser may launch a scheduled task early',
    })
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it('lets the browser launch ahead of both time and dependency triggers', async () => {
    const id = 'launch-browser'
    await seedTask('launch-browser-dependency')
    await seedTask(id, {
      scheduledFor: '2099-01-01T00:00:00.000Z', waitingFor: ['launch-browser-dependency'],
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
    })
    const res = await post(`/api/${slug}/tasks/${id}/launch`, {})
    expect(res.status).toBe(200)
    expect(await readTaskField(id, 'scheduledFor')).toBeUndefined()
    expect(await readTaskField(id, 'waitingFor')).toBeUndefined()
    expect(await readTaskField(id, 'items')).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'message', role: 'user', text: 'go ahead' }),
    ]))
  })

  const mutations = [
    ['POST', '/tasks'],
    ['PATCH', '/tasks/auth-target'],
    ...['launch', 'ride', 'relaunch', 'cwd', 'archive', 'retitle', 'composed',
      'messages', 'asks', 'asks/ask-1/answer', 'allow', 'seen', 'unread',
      'attachments'].map((route) => ['POST', `/tasks/auth-target/${route}`]),
    ['POST', '/attachments'],
    ...['approve', 'revoke', 'trust-root', 'materialize'].map((route) =>
      ['POST', `/hooks/${route}`]),
  ]

  it.each(mutations)('requires valid authentication for %s %s', async (method, route) => {
    await seedTask('auth-target')
    const file = path.join(tasksDir, 'auth-target.json')
    const before = await readFile(file, 'utf8')
    const namesBefore = (await readdir(tasksDir)).sort()
    const mine = taskAuth('auth-target')
    const invalid: Record<string, string>[] = [
      {},
      { 'x-lander-ui-token': 'wrong' },
      taskAuth('auth-target', 'wrong'),
      taskAuth('unknown-task'),
      { 'x-lander-task': mine['x-lander-task'], 'x-lander-token': mine['x-lander-token'] },
      { 'x-lander-task': mine['x-lander-task'], 'x-lander-project': slug },
    ]
    for (const headers of invalid) {
      const res = await app.request(`/api/${slug}${route}`, {
        method,
        headers: { 'content-type': 'application/json', ...headers },
        body: '{',
      })
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'authentication required' })
      expect(await readFile(file, 'utf8')).toBe(before)
      expect((await readdir(tasksDir)).sort()).toEqual(namesBefore)
    }
  })

  it.each(mutations.filter(([, route]) =>
    route !== '/tasks' && route !== '/tasks/auth-target' &&
    route !== '/tasks/auth-target/messages' && route !== '/hooks/materialize',
  ))('does not accept a hook credential for %s %s', async (method, route) => {
    await seedTask('auth-target')
    const file = path.join(tasksDir, 'auth-target.json')
    const before = await readFile(file, 'utf8')
    const { token } = mintHookCredential({
      project: slug, target: 'auth-target', fireId: 'fire-auth',
      path: '.lander/hooks/ride-ended/any/test.js', blob: 'b10b', name: 'test',
    })
    const res = await app.request(`/api/${slug}${route}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-lander-hook-token': token },
      body: '{',
    })
    expect(res.status).toBe(401)
    expect(await readFile(file, 'utf8')).toBe(before)
  })

  it.each(['ui', 'task'])('accepts an authenticated %s mutation', async (caller) => {
    await seedTask('auth-target')
    const headers = caller === 'ui'
      ? { 'x-lander-ui-token': UI_TOKEN }
      : taskAuth('auth-target')
    const res = await patch('auth-target', headers, { title: 'Authenticated edit' })
    expect(res.status).toBe(200)
    expect(await readTaskField('auth-target', 'title')).toBe('Authenticated edit')
  })

  it('never serves a task’s token over HTTP', async () => {
    const res = await create({ 'x-lander-ui-token': UI_TOKEN })
    expect(res.status).toBe(201)
    const body = (await res.json()) as Record<string, unknown>
    // publicTask strips it. Every task can reach this route, so a token served
    // here would let one task impersonate another for the whole check below.
    expect(body.token).toBeUndefined()
    expect(JSON.parse(await settled(body.id as string)).token).toEqual(
      expect.any(String),
    )
  })

  // Identity is the (id, token) pair, so knowing a task's id buys no identity
  // on its own — ids travel in plain sight, in prompts and in the CLI. A child
  // launched under a borrowed id can't be landed as the real task's.
  it('rejects a real task id carrying the wrong token', async () => {
    await seedTask('tsk-impersonated')
    const namesBefore = (await readdir(tasksDir)).sort()
    const res = await create(taskAuth('tsk-impersonated', 'not-the-token'))
    expect(res.status).toBe(401)
    expect((await readdir(tasksDir)).sort()).toEqual(namesBefore)

    const real = await create(taskAuth('tsk-impersonated'))
    expect(real.status).toBe(201)
    const realId = ((await real.json()) as { id: string }).id
    expect(JSON.parse(await settled(realId)).spawnedBy).toBe('tsk-impersonated')
  })

  // A task's sender and spawner are named by id alone, which holds only while
  // neither a launch nor a send can cross a project boundary.
  it('refuses a task a launch or a send into another project', async () => {
    await seedTask('tsk-crosser')
    const launch = await app.request(`/api/${secondSlug}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...taskAuth('tsk-crosser') },
      body: JSON.stringify({ message: 'over the fence' }),
    })
    expect(launch.status).toBe(403)
    expect(await launch.json()).toMatchObject({
      error: 'a task may only launch tasks in its own project',
    })

    const target = await createTask('Elsewhere', secondSlug)
    const send = await app.request(
      `/api/${secondSlug}/tasks/${target.id}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...taskAuth('tsk-crosser') },
        body: JSON.stringify({ message: 'over the fence' }),
      },
    )
    expect(send.status).toBe(403)
    expect(await send.json()).toMatchObject({
      error: 'a task may only message tasks in its own project',
    })
  })

  // The status path stays open to the task itself: it is how a bare
  // `lander land` or `lander wedge` reports in.
  it('lets a task set its own status', async () => {
    await seedTask('tsk-selfland')
    const res = await patch('tsk-selfland', taskAuth('tsk-selfland'), {
      status: 'landed',
    })
    expect(res.status).toBe(200)
    expect(await readTaskField('tsk-selfland', 'status')).toBe('landed')
  })

  it('refuses a task pacing itself, an unrelated task, or a task in another project', async () => {
    await seedTask('tsk-pace-self')
    const selfRes = await patch('tsk-pace-self', taskAuth('tsk-pace-self'), {
      status: 'paced',
    })
    expect(selfRes.status).toBe(403)
    expect(await selfRes.json()).toEqual({ error: 'a task may not pace itself' })

    await seedTask('tsk-pace-other')
    const otherRes = await patch('tsk-pace-other', taskAuth('tsk-pace-self'), {
      status: 'paced',
    })
    expect(otherRes.status).toBe(403)
    expect(await otherRes.json()).toEqual({
      error: 'a task may only pace tasks it launched',
    })

    const elsewhere = await createTask('Elsewhere', secondSlug)
    const crossRes = await app.request(`/api/${secondSlug}/tasks/${elsewhere.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', ...taskAuth('tsk-pace-self') },
      body: JSON.stringify({ status: 'paced' }),
    })
    expect(crossRes.status).toBe(403)
    expect(await crossRes.json()).toEqual({
      error: 'a task may only pace tasks it launched',
    })
  })

  it('lets a task pace an idle child, and refuses landed or wedged children', async () => {
    await seedTask('tsk-pace-parent')
    const childId = 'tsk-pace-child'
    await seedTask(childId, { spawnedBy: 'tsk-pace-parent', spawnedByProject: slug })

    const idleRes = await patch(childId, taskAuth('tsk-pace-parent'), {
      status: 'paced',
    })
    expect(idleRes.status).toBe(200)
    expect(((await idleRes.json()) as { status: string }).status).toBe('paced')

    for (const status of ['landed', 'wedged'] as const) {
      await patch(childId, { 'x-lander-ui-token': UI_TOKEN }, { status })
      const res = await patch(childId, taskAuth('tsk-pace-parent'), {
        status: 'paced',
      })
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({ error: `cannot pace a ${status} task` })
      expect(await readTaskField(childId, 'status')).toBe(status)
    }
  })

  const archive = (id: string, headers: Record<string, string>, archived = true) =>
    app.request(`/api/${slug}/tasks/${id}/archive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ archived }),
    })
  const archivedDir = () => path.join(dataRoot, 'archived')
  const poolOf = async (id: string) =>
    (await readdir(archivedDir()).catch((): string[] => [])).includes(`${id}.json`)
      ? 'archived'
      : (await readdir(tasksDir)).includes(`${id}.json`)
        ? 'tasks'
        : 'missing'
  const ui = { 'x-lander-ui-token': UI_TOKEN }
  const managedBy = (parent: string) => ({
    managed: true, spawnedBy: parent, spawnedByProject: slug,
  })

  it('lets a task archive and restore only the independent tasks it launched', async () => {
    await seedTask('arc-launcher')
    await seedTask('arc-mine', { spawnedBy: 'arc-launcher', spawnedByProject: slug, status: 'landed' })
    await seedTask('arc-other', { status: 'landed' })

    const other = await archive('arc-other', taskAuth('arc-launcher'))
    expect(other.status).toBe(403)
    expect(await other.json()).toEqual({ error: 'a task may only archive tasks it launched' })
    expect(await poolOf('arc-other')).toBe('tasks')

    expect((await archive('arc-mine', taskAuth('arc-launcher'))).status).toBe(200)
    expect(await poolOf('arc-mine')).toBe('archived')
    expect((await archive('arc-mine', taskAuth('arc-launcher'), false)).status).toBe(200)
    expect(await poolOf('arc-mine')).toBe('tasks')

    expect((await archive('arc-other', ui)).status).toBe(200)
    const restore = await archive('arc-other', taskAuth('arc-launcher'), false)
    expect(restore.status).toBe(403)
    expect(await restore.json()).toEqual({ error: 'a task may only restore tasks it launched' })
    expect(await poolOf('arc-other')).toBe('archived')
  })

  it('archives and restores a task’s managed tasks, and theirs, with it', async () => {
    await seedTask('fam-parent', { status: 'landed' })
    await seedTask('fam-child', { ...managedBy('fam-parent'), status: 'landed' })
    await seedTask('fam-grandchild', { ...managedBy('fam-child'), status: 'wedged' })
    await seedTask('fam-independent', { spawnedBy: 'fam-parent', spawnedByProject: slug })

    expect((await archive('fam-parent', ui)).status).toBe(200)
    expect(await poolOf('fam-child')).toBe('archived')
    expect(await poolOf('fam-grandchild')).toBe('archived')
    expect(await poolOf('fam-independent')).toBe('tasks')

    expect((await archive('fam-parent', ui, false)).status).toBe(200)
    for (const id of ['fam-parent', 'fam-child', 'fam-grandchild'])
      expect(await poolOf(id)).toBe('tasks')
  })

  it('refuses archiving or restoring a managed task by itself', async () => {
    await seedTask('solo-parent', { status: 'landed' })
    await seedTask('solo-child', { ...managedBy('solo-parent'), status: 'landed' })
    for (const headers of [ui, taskAuth('solo-parent')]) {
      const res = await archive('solo-child', headers)
      expect(res.status).toBe(409)
      expect(await res.json()).toEqual({
        error: 'task solo-child is managed by task solo-parent, so it is archived along with that task',
      })
      expect(await poolOf('solo-child')).toBe('tasks')
    }

    expect((await archive('solo-parent', ui)).status).toBe(200)
    const restore = await archive('solo-child', ui, false)
    expect(restore.status).toBe(409)
    expect(await restore.json()).toEqual({
      error: 'task solo-child is managed by task solo-parent, so it is restored along with that task',
    })
    expect(await poolOf('solo-child')).toBe('archived')
  })

  // No daemon is connected in this block, so the interrupt never lands.
  it('refuses to archive a task while a managed task under it keeps riding, moving nothing', async () => {
    await seedTask('busy-parent', { status: 'landed' })
    await seedTask('busy-child', { ...managedBy('busy-parent'), status: 'landed' })
    await seedTask('busy-grandchild', {
      ...managedBy('busy-child'),
      runId: 'run-busy',
      rides: [{ id: 'run-busy', startedAt: AT }],
    })
    const res = await archive('busy-parent', ui)
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({
      error: 'cannot archive a task while task busy-grandchild, which it manages, is still riding',
    })
    for (const id of ['busy-parent', 'busy-child', 'busy-grandchild'])
      expect(await poolOf(id)).toBe('tasks')
  })

  // Gated ahead of the daemon lookup, so the refusal holds even with no daemon
  // connected — there is none in this suite, and a task must not be able to
  // widen its own tool sandbox in that window either.
  it('refuses a task a tool-permission grant', async () => {
    await seedTask('tsk-allow')
    const res = await app.request(`/api/${slug}/tasks/tsk-allow/allow`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...taskAuth('tsk-allow') },
      body: JSON.stringify({ rule: 'Bash(rm:*)', scope: 'task' }),
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      error: 'not authorized to grant tool permissions',
    })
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

// Approval gates MATERIALIZATION, not only dispatch: a hook host asks again,
// after it has been spawned and before it imports anything, and a human who
// revoked in that window must be obeyed.
describe('hook materialization re-check', () => {
  const SUPERVISE = '.lander/hooks/ride-ended/any/supervise.js'
  const BLOB = 'b10bb10bb10bb10bb10bb10bb10bb10bb10bb10b'
  const store = () => path.join(dataRoot, 'hooks.json')

  afterEach(async () => {
    clearHookRunState()
    await rm(store(), { force: true })
  })

  const mint = (over: Partial<Parameters<typeof mintHookCredential>[0]> = {}) =>
    mintHookCredential({
      project: slug,
      target: 'tsk-target',
      fireId: 'fire-1-abc',
      path: SUPERVISE,
      blob: BLOB,
      name: 'supervise',
      ...over,
    })

  const materialize = (
    token: string | undefined,
    body: Record<string, unknown>,
  ) =>
    app.request(`/api/${slug}/hooks/materialize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { 'x-lander-hook-token': token } : {}),
      },
      body: JSON.stringify(body),
    })

  const ask = (token: string) =>
    materialize(token, { fireId: 'fire-1-abc', path: SUPERVISE, blob: BLOB })

  it('permits an approved pair', async () => {
    await post(`/api/${slug}/hooks/approve`, { path: SUPERVISE, blob: BLOB })
    const res = await ask(mint().token)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })

  // T7. The dispatch happened while the pair was approved; the revoke lands in
  // the window between the spawn and the import.
  it('refuses a pair revoked between dispatch and materialization', async () => {
    await post(`/api/${slug}/hooks/approve`, { path: SUPERVISE, blob: BLOB })
    const cred = mint()
    expect((await ask(cred.token)).status).toBe(200)

    await post(`/api/${slug}/hooks/revoke`, { path: SUPERVISE, blob: BLOB })
    const res = await ask(cred.token)
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ reason: 'not-approved' })
  })

  // Distinct from a revocation, and load-bearing: the server restarts on every
  // `server/**` edit, taking the credential map with it, and a host mid-run then
  // gets a miss that is nobody's fault. Collapsing the two would make the T7
  // check above confoundable by an incidental hot-reload, and would burn a retry
  // attempt on something that is not the fire's fault.
  it('answers credential-unknown for a token it never held', async () => {
    const res = await ask('not-a-token')
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ reason: 'credential-unknown' })
  })

  it('answers credential-unknown once the credential has expired', async () => {
    const cred = mint()
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date(Date.now() + 10 * 60_000))
      const res = await ask(cred.token)
      expect(res.status).toBe(401)
      expect(await res.json()).toMatchObject({ reason: 'credential-unknown' })
    } finally {
      vi.useRealTimers()
    }
  })

  // A credential names one version of one hook. Asking about anything else is
  // how a narrow credential would become a broad one.
  const mismatches: [string, { blob?: string; path?: string; fireId?: string }][] = [
    ['a different blob', { blob: 'c0ffee1c0ffee1c0ffee1c0ffee1c0ffee1c0ffe' }],
    ['a different path', { path: '.lander/hooks/landed/any/cleanup.js' }],
    ['a different fire', { fireId: 'fire-2-abc' }],
  ]
  it.each(mismatches)('refuses %s', async (_label, over) => {
    await post(`/api/${slug}/hooks/approve`, { path: SUPERVISE, blob: BLOB })
    // Approve the other pair too, so the refusal is the credential's doing and
    // not the approval store's.
    if (over.path)
      await post(`/api/${slug}/hooks/approve`, { path: over.path, blob: BLOB })
    if (over.blob)
      await post(`/api/${slug}/hooks/approve`, { path: SUPERVISE, blob: over.blob })
    const res = await materialize(mint().token, {
      fireId: 'fire-1-abc',
      path: SUPERVISE,
      blob: BLOB,
      ...over,
    })
    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({ reason: 'mismatch' })
  })

  it('refuses a credential minted for another project', async () => {
    await post(`/api/${slug}/hooks/approve`, { path: SUPERVISE, blob: BLOB })
    const res = await ask(mint({ project: 'some-other-project' }).token)
    expect(res.status).toBe(401)
  })

  it('confers nothing on routes that do not read it', async () => {
    const token = mint().token
    const hooked = (pathname: string, method = 'POST', body?: unknown) =>
      app.request(pathname, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-lander-hook-token': token,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })

    expect((await hooked(`/api/${slug}/hooks`, 'GET')).status).toBe(403)
    expect(
      (await hooked(`/api/${slug}/hooks/approve`, 'POST', {
        path: SUPERVISE,
        blob: BLOB,
      })).status,
    ).toBe(401)
    // And the approval store is untouched by any of it.
    expect(await readFile(store(), 'utf8').catch(() => null)).toBeNull()
  })
})

describe('server task provider behavior', () => {
  it.each([undefined, '', '   ', 42])(
    'requires a flow without a parent (%s)',
    async (flow) => {
      const res = await post(`/api/${slug}/tasks`, { title: 'No driver', flow })
      expect(res.status).toBe(400)
      expect(await res.json()).toEqual({ error: 'flow is required' })
    },
  )

  it.each([
    ['claude flow', { flow: 'claude' }, 'claude'],
    ['codex flow', { flow: 'codex' }, 'codex'],
    ['legacy agent', { agent: 'codex' }, 'codex'],
  ])('inherits the parent driver (%s)', async (_label, provider, expected) => {
    const parent = await createTask('Parent driver')
    const file = path.join(tasksDir, `${parent.id}.json`)
    const raw = JSON.parse(await readFile(file, 'utf8'))
    delete raw.flow
    delete raw.agent
    Object.assign(raw, provider)
    await writeFile(file, JSON.stringify(raw))
    const res = await app.request(`/api/${slug}/tasks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lander-task': parent.id,
        'x-lander-project': slug,
        'x-lander-token': raw.token,
      },
      body: JSON.stringify({ title: 'Inherited driver' }),
    })
    expect(res.status).toBe(201)
    const child = await res.json()
    expect(child.flow).toBe(expected)
    expect(await readTaskField(child.id, 'flow')).toBe(expected)
    expect(child.spawnedBy).toBe(parent.id)
  })


  it('honors an explicit flow over the parent driver', async () => {
    const parent = await createTask('Codex parent')
    const raw = JSON.parse(
      await readFile(path.join(tasksDir, `${parent.id}.json`), 'utf8'),
    )
    const res = await app.request(`/api/${slug}/tasks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lander-task': parent.id,
        'x-lander-project': slug,
        'x-lander-token': raw.token,
      },
      body: JSON.stringify({ title: 'Claude child', flow: 'claude' }),
    })
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ flow: 'claude' })
  })

  it('stores the explicitly selected flow on new tasks without a legacy agent field', async () => {
    const task = await createTask('Explicit Codex task')

    expect(task.flow).toBe('codex')
    expect(task.agent).toBeUndefined()
    const res = await app.request(`/api/${slug}/tasks/${task.id}`)
    expect(await res.json()).toMatchObject({ flow: 'codex' })
    expect(await readTaskField(task.id, 'flow')).toBe('codex')
    expect(await readTaskField(task.id, 'agent')).toBeUndefined()
  })

  it('derives a flow for a task stored before the field existed', async () => {
    // The permanent union-read. Nothing rewrites these, so this is the path
    // every pre-step-4 task takes forever.
    const id = 'legacy-derives'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        agent: 'claude',
        title: 'Legacy',
        status: 'paced',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [],
      }),
    )
    const res = await app.request(`/api/${slug}/tasks/${id}`)
    expect(await res.json()).toMatchObject({ agent: 'claude', flow: 'claude' })
    expect(await readTaskField(id, 'flow')).toBeUndefined()
  })

  it('rejects an unknown flow rather than silently defaulting', async () => {
    // A silent default would make `--flow example-flow` against a daemon lacking it
    // produce a claude task that runs the prompt anyway.
    const res = await post(`/api/${slug}/tasks`, {
      title: 'Bad flow',
      flow: 'no-such-flow',
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain(
      'unknown flow: no-such-flow',
    )
  })

  it('validates flowConfig shape and size', async () => {
    // bin/ has no typecheck coverage, so the CLI's --key parsing rests on this.
    const notObject = await post(`/api/${slug}/tasks`, {
      flow: 'codex',
      title: 'Bad config',
      flowConfig: 'nope',
    })
    expect(notObject.status).toBe(400)
    expect(((await notObject.json()) as { error: string }).error).toContain(
      'flowConfig must be a JSON object',
    )

    const arrayConfig = await post(`/api/${slug}/tasks`, {
      flow: 'codex',
      title: 'Bad config',
      flowConfig: [1, 2, 3],
    })
    expect(arrayConfig.status).toBe(400)

    const tooBig = await post(`/api/${slug}/tasks`, {
      flow: 'codex',
      title: 'Big config',
      flowConfig: { blob: 'x'.repeat(20 * 1024) },
    })
    expect(tooBig.status).toBe(400)
    expect(((await tooBig.json()) as { error: string }).error).toContain('too large')

    const ok = await post(`/api/${slug}/tasks`, {
      flow: 'codex',
      title: 'Good config',
      flowConfig: { dryRun: false, attempts: 3, name: 'x' },
    })
    expect(ok.status).toBe(201)
    const created = (await ok.json()) as { id: string }
    // Types survive the round trip — not stringified.
    expect(await readTaskField(created.id, 'flowConfig')).toEqual({
      dryRun: false,
      attempts: 3,
      name: 'x',
    })
  })

  it('carries items on GET /tasks/:id', async () => {
    // The ask-reading path, and a flow's own ctx.view(), depend on `items`
    // passing through publicTask untouched on the single-task endpoint.
    const task = await createTask('Items on the single-task endpoint')
    await post(`/api/${slug}/tasks/${task.id}/messages`, { message: 'hello' })

    const res = await app.request(`/api/${slug}/tasks/${task.id}`)
    const body = (await res.json()) as { items?: { kind: string }[] }
    expect(body.items?.some((i) => i.kind === 'message')).toBe(true)
  })

  it('serves the task list with its conversation when no view is asked for', async () => {
    // The opt-in half of `?view=summary`: an unparameterized list request is
    // byte-for-byte what it always was, so the running client and any
    // third-party caller of `lander.list()` see no change.
    const task = await createTask('Full list row')
    await post(`/api/${slug}/tasks/${task.id}/messages`, { message: 'hello full' })
    // Populate the fields the summary projection drops, so they fall inside the
    // frozen set below rather than being absent from it — a row that never rode
    // would pin `items` alone and let `rides` vanish unnoticed. The ride is
    // closed and the deferred message is dated past any horizon, so neither
    // makes this task look live to anything else in the suite.
    //
    // All three are written by hand, after waiting for the drain to take the
    // message's turn. The turn rewrites the record asynchronously, so a
    // hand-written field placed before that lands under it; and `revived` is a
    // ONE-SHOT marker the drain deletes as it launches the run, so the wait has
    // to be `drained` rather than `settled` — see its note. What this test
    // freezes is the projection's field set, not how a field came to be set.
    const file = path.join(tasksDir, `${task.id}.json`)
    const stored = JSON.parse(await drained(task.id))
    await writeFile(
      file,
      JSON.stringify({
        ...stored,
        revived: { from: 'landed' },
        rides: [{ id: 'r1', startedAt: AT, endedAt: AT, outcome: 'done' }],
        scheduledMessages: [{ text: 'later', deliverAt: '2099-01-01T00:00:00.000Z' }],
      }),
    )

    const body = (await (await app.request(`/api/${slug}/tasks`)).json()) as {
      tasks: {
        id: string
        items?: { kind: string }[]
        scheduledMessages?: { text?: string }[]
      }[]
      telemetry?: unknown
    }
    const row = body.tasks.find((t) => t.id === task.id)!
    // The field set is frozen as a literal rather than asserted against
    // `publicTask`'s own output. The promise is made to callers who never run
    // this code, so a test that recomputed the projection would follow it
    // wherever it went — dropping `rides` from `publicTask` would leave this
    // green while the wire changed under `lander.list()` and the old client.
    // Adding or removing a field here IS the breaking change; editing the
    // literal is how you say you meant to make it.
    expect(Object.keys(row).sort()).toEqual([
      'createdAt',
      'flow',
      'id',
      'items',
      // Task hooks: the fires recorded and not yet dispatched. Deliberately
      // served — it is not a secret, and "why did this not fire" is answered by
      // seeing whether it was ever recorded. Stripped from the summary
      // projection below, which exists to be small.
      'pendingHooks',
      'readThrough',
      'revived',
      'rides',
      'scheduledMessages',
      'shape',
      'status',
      'title',
      'updatedAt',
    ])
    expect(row.items?.some((i) => i.kind === 'message')).toBe(true)
    // Present *and* unprojected: the summary's `scheduledMessages` map keeps the
    // key while dropping the text, so the key set alone can't tell the two paths
    // apart.
    expect(row.scheduledMessages?.[0].text).toBe('later')
    expect(body).toHaveProperty('telemetry')
  })

  it('drops the conversation under ?view=summary, in both list branches', async () => {
    const active = await createTask('Summary of an active task')
    await post(`/api/${slug}/tasks/${active.id}/messages`, { message: 'hello summary' })
    const gone = await createTask('Summary of an archived task')
    // The prose goes onto the record directly rather than through POST
    // /messages. A posted message starts a drive, and a task with one in flight
    // is riding and so cannot be archived — which is the endpoint behaving
    // correctly, and nothing this test is about: the subject is the summary
    // projection over the archived pool.
    const file = path.join(tasksDir, `${gone.id}.json`)
    const record = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
    record.items = [
      {
        id: 'u1',
        at: record.createdAt,
        kind: 'message',
        role: 'user',
        text: 'archived prose',
      },
    ]
    await writeFile(file, JSON.stringify(record))
    expect((await post(`/api/${slug}/tasks/${gone.id}/archive`, {})).status).toBe(200)

    for (const [query, id] of [
      ['?view=summary', active.id],
      ['?archived=1&view=summary', gone.id],
    ]) {
      const res = await app.request(`/api/${slug}/tasks${query}`)
      const raw = await res.text()
      const body = JSON.parse(raw) as {
        tasks: Record<string, unknown>[]
        telemetry?: unknown
      }
      const row = body.tasks.find((t) => t.id === id)!
      expect(row, query).toBeTruthy()
      expect('items' in row, query).toBe(false)
      expect('rides' in row, query).toBe(false)
      expect(row.title, query).toBe(
        id === active.id ? 'Summary of an active task' : 'Summary of an archived task',
      )
      // The telemetry envelope is what makes this a projection inside each
      // branch rather than a third branch beside them.
      expect(body, query).toHaveProperty('telemetry')
      expect(raw, query).not.toContain('hello summary')
      expect(raw, query).not.toContain('archived prose')
    }
  })

  it('searches the listed conversations under ?q=, in both list branches', async () => {
    const say = (id: string, text: string) => ({
      id,
      at: AT,
      kind: 'message',
      role: 'user',
      text,
    })
    const writeItems = async (id: string, items: unknown[]) => {
      const file = path.join(tasksDir, `${id}.json`)
      const record = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
      await writeFile(file, JSON.stringify({ ...record, items }))
    }
    const hit = await createTask('Search hit')
    await writeItems(hit.id, [
      say('u1', 'a Zephyrine here, a zephyrine there'),
      say('u2', 'zephyrine again'),
      say('u3', 'and zephyrine twice more: zephyrine'),
    ])
    const miss = await createTask('Search miss')
    await writeItems(miss.id, [say('u1', 'nothing to see')])
    const gone = await createTask('Search archived')
    await writeItems(gone.id, [say('u1', 'an archived zephyrine')])
    expect((await post(`/api/${slug}/tasks/${gone.id}/archive`, {})).status).toBe(200)

    type Body = {
      tasks: { id: string }[]
      search?: {
        query: string
        matches: Record<string, { count: number; list: { itemId: string }[] }>
      }
    }
    const list = async (params: string) =>
      (await (await app.request(`/api/${slug}/tasks?view=summary${params}`)).json()) as Body

    const found = await list('&q=%20ZEPHYRINE%20')
    expect(found.search?.query).toBe('zephyrine')
    expect(found.tasks.map((t) => t.id)).toEqual(expect.arrayContaining([hit.id, miss.id]))
    expect(Object.keys(found.search!.matches)).toEqual([hit.id])
    expect(found.search!.matches[hit.id].count).toBe(5)
    expect(found.search!.matches[hit.id].list.map((m) => m.itemId)).toEqual(['u1', 'u1', 'u2'])

    const expanded = await list(`&q=zephyrine&expand=${hit.id}:4`)
    expect(expanded.search!.matches[hit.id].list).toHaveLength(4)

    const archived = await list('&archived=1&q=zephyrine')
    expect(Object.keys(archived.search!.matches)).toEqual([gone.id])

    expect(await list('')).not.toHaveProperty('search')
  })

  it('reads an archived task on GET /tasks/:id, tagged archived', async () => {
    // `lander view` resolves an id across both pools, so the single-task endpoint
    // must fall back to the archive — otherwise a viewable id would 404.
    const task = await createTask('Archived but viewable')
    expect((await post(`/api/${slug}/tasks/${task.id}/archive`, {})).status).toBe(200)

    const res = await app.request(`/api/${slug}/tasks/${task.id}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: task.id, archived: true })
  })

  it('names a missing id, and says when the task it names is archived', async () => {
    const missing = await app.request(`/api/${slug}/tasks/no-such-task`)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'no task no-such-task in this project' })

    const task = await createTask('Archived, so not messageable')
    expect((await post(`/api/${slug}/tasks/${task.id}/archive`, {})).status).toBe(200)
    const sent = await post(`/api/${slug}/tasks/${task.id}/messages`, { message: 'hello' })
    expect(sent.status).toBe(404)
    expect(await sent.json()).toEqual({ error: `task ${task.id} is archived` })
  })

  it('drops pending hook fires when a task is archived', async () => {
    const id = 'tsk-archived-with-fires'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        title: 'Archived with fires',
        status: 'landed',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        rides: [],
        items: [],
        pendingHooks: [{ id: 'fire-1-abc', trigger: 'landed', by: 'agent', at: AT }],
      }),
    )
    expect((await post(`/api/${slug}/tasks/${id}/archive`, {})).status).toBe(200)

    expect(
      await readTaskField(id, 'pendingHooks', path.join(dataRoot, 'archived')),
    ).toBeUndefined()
  })

  it('answers an app status request with 503 when no daemon is connected', async () => {
    const res = await app.request(`/api/${slug}/tasks/any-task/app`)
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'no daemon connected' })
  })

  it('lets only the browser control an app or read its log', async () => {
    const task = await createTask('Agent and app')
    const raw = JSON.parse(await readFile(path.join(tasksDir, `${task.id}.json`), 'utf8'))
    const asTask = {
      'x-lander-task': task.id,
      'x-lander-project': slug,
      'x-lander-token': raw.token,
    }
    const start = await app.request(`/api/${slug}/tasks/${task.id}/app/start`, {
      method: 'POST',
      headers: asTask,
    })
    expect(start.status).toBe(403)
    const log = await app.request(`/api/${slug}/tasks/${task.id}/app/log`, { headers: asTask })
    expect(log.status).toBe(403)
    const touch = await app.request(`/api/${slug}/tasks/${task.id}/app/touch`, {
      method: 'POST',
      headers: asTask,
    })
    expect(touch.status).toBe(403)
  })

  it('refuses to start an app for a landed task', async () => {
    const task = await createTask('Landed app')
    await writeFile(
      path.join(tasksDir, `${task.id}.json`),
      JSON.stringify({ ...task, status: 'landed' }),
    )
    const res = await post(`/api/${slug}/tasks/${task.id}/app/start`, {})
    expect(res.status).toBe(409)
  })

  it('serves a cache-validated global task-link projection', async () => {
    const active = await createTask('Link feed active')
    const archived = await createTask('Link feed archived')
    expect(
      (await post(`/api/${slug}/tasks/${archived.id}/archive`, {})).status,
    ).toBe(200)

    const first = await app.request('/api/task-links')
    expect(first.status).toBe(200)
    const etag = first.headers.get('etag')
    expect(etag).toBeTruthy()
    const body = (await first.json()) as {
      links: { id: string; projectSlug: string; archived: boolean }[]
    }
    expect(body.links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: active.id,
          projectSlug: slug,
          archived: false,
        }),
        expect.objectContaining({
          id: archived.id,
          projectSlug: slug,
          archived: true,
        }),
      ]),
    )

    const unchanged = await app.request('/api/task-links', {
      headers: { 'if-none-match': etag! },
    })
    expect(unchanged.status).toBe(304)
    expect(await unchanged.text()).toBe('')
  })

  // A drive records its runId only once a daemon is serving, so between the
  // message and that write the task is riding with nothing on the record saying
  // so. Archiving there used to be allowed, and the turn then wrote its run
  // pointer to a path that had moved to archived/ — an unhandled ENOENT, which
  // ends the server process. No daemon is connected in this suite, which is
  // exactly the window: the drive sits in the daemon wait for the whole test.
  it('refuses to archive a task whose turn is still being dispatched', async () => {
    const task = await createTask('Archived mid-dispatch')
    expect(
      (await post(`/api/${slug}/tasks/${task.id}/messages`, { message: 'go' }))
        .status,
    ).toBe(200)

    const res = await post(`/api/${slug}/tasks/${task.id}/archive`, {})
    expect(res.status).toBe(409)
    expect(await res.json()).toMatchObject({
      error: 'cannot archive a task while it is riding',
    })
    // And it stayed put, so the turn still has a record to write to.
    expect(await readFile(path.join(tasksDir, `${task.id}.json`), 'utf8')).toContain(
      task.id,
    )
  })

  it('serves the persisted provider', async () => {
    const task = await createTask('Persisted Codex task')

    const res = await app.request(`/api/${slug}/tasks/${task.id}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ id: task.id, flow: 'codex' })
  })

  it('delegates project grants to the daemon', async () => {
    const task = await createTask('Neutral Codex affordances')

    const grant = await post(`/api/${slug}/tasks/${task.id}/allow`, {
      scope: 'project',
      rule: 'Bash(npm test)',
    })
    expect(grant.status).toBe(503)
    expect(await grant.json()).toEqual({
      error: 'no daemon connected for this project',
    })
  })

  it('rejects task allow rules when the flow does not support task grants', async () => {
    const task = await createTask('Codex task allow rule')

    const res = await post(`/api/${slug}/tasks/${task.id}/allow`, {
      scope: 'task',
      rule: 'Bash(npm test)',
    })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      error: 'Task permission grants are not supported for codex tasks.',
    })
    const raw = JSON.parse(
      await readFile(path.join(tasksDir, `${task.id}.json`), 'utf8'),
    )
    expect(raw.allow).toBeUndefined()
  })

  it('bounds the recorded cwd to the project root', async () => {
    const task = await createTask('Cwd bound task')

    // A subdir under the root is accepted and persisted.
    const sub = path.join(projectDir, 'sub', 'dir')
    const subRes = await post(`/api/${slug}/tasks/${task.id}/cwd`, { cwd: sub })
    expect(subRes.status).toBe(200)
    expect(await readTaskField(task.id, 'cwd')).toBe(sub)

    // A worktree path inside the project is accepted too.
    const wt = path.join(projectDir, '.worktrees', 'feat')
    const wtRes = await post(`/api/${slug}/tasks/${task.id}/cwd`, { cwd: wt })
    expect(wtRes.status).toBe(200)
    expect(await readTaskField(task.id, 'cwd')).toBe(wt)

    // A wandered /tmp path is rejected, and the last good cwd stays put.
    const tmpRes = await post(`/api/${slug}/tasks/${task.id}/cwd`, { cwd: '/tmp' })
    expect(tmpRes.status).toBe(400)
    expect(await tmpRes.json()).toEqual({
      error: 'cwd must be under the project root',
    })
    expect(await readTaskField(task.id, 'cwd')).toBe(wt)
  })

  it('keeps a cwd from the old flow out of a task relaunched into another', async () => {
    const sealedAs = async (rideFlow: string) => {
      const task = await createTask(`Sealed ${rideFlow} cwd task`)
      const file = path.join(tasksDir, `${task.id}.json`)
      const raw = JSON.parse(await readFile(file, 'utf8'))
      await writeFile(
        file,
        JSON.stringify({
          ...raw,
          flow: 'claude',
          runId: 'run-old',
          sealedRunId: 'run-old',
          rides: [{ id: 'run-old', startedAt: AT, flow: rideFlow }],
        }),
      )
      const res = await post(`/api/${slug}/tasks/${task.id}/cwd`, {
        cwd: path.join(projectDir, 'sub'),
      })
      expect(res.status).toBe(200)
      return readTaskField(task.id, 'cwd')
    }
    expect(await sealedAs('codex')).toBeUndefined()
    expect(await sealedAs('claude')).toBe(path.join(projectDir, 'sub'))
  })
})

describe('acting task coordination history', () => {
  type Raw = Record<string, unknown>
  type Action = Raw & {
    action: 'launch' | 'message' | 'status'
    target: { id: string; projectSlug: string; title?: string }
    trigger?:
      | { kind: 'scheduled'; scheduledFor: string }
      | {
          kind: 'awaiting'
          tasks: { id: string; projectSlug: string; title?: string }[]
          scheduledFor?: string
        }
    toStatus?: string
    text?: string
  }

  const rawTask = async (
    id: string,
    taskDirectory = tasksDir,
  ): Promise<Raw> =>
    JSON.parse(await readFile(path.join(taskDirectory, `${id}.json`), 'utf8'))

  const actions = async (
    id: string,
    taskDirectory = tasksDir,
  ): Promise<Action[]> => {
    const raw = await rawTask(id, taskDirectory)
    return ((raw.items as Raw[]) ?? []).filter(
      (item): item is Action => item.kind === 'task-action',
    )
  }

  const asTask = async (
    actorId: string,
    pathname: string,
    method: 'POST' | 'PATCH',
    body: unknown,
  ): Promise<Response> => {
    const actor = await rawTask(actorId)
    return app.request(pathname, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-lander-task': actorId,
        'x-lander-project': slug,
        'x-lander-token': String(actor.token),
      },
      body: JSON.stringify(body),
    })
  }

  const launchAs = (
    actorId: string,
    project: string,
    body: unknown,
  ): Promise<Response> =>
    asTask(actorId, `/api/${project}/tasks`, 'POST', body)

  it('records immediate, scheduled, and awaiting launches exactly once', async () => {
    const actor = await createTask('Launch action actor')
    const waiter = await createTask('Launch action condition')
    const before = await rawTask(actor.id)

    const immediate = await launchAs(actor.id, slug, {
      title: 'Immediate child',
    })
    const scheduled = await launchAs(actor.id, slug, {
      title: 'Scheduled child',
      message: 'Acknowledge and land.',
      time: 60,
    })
    const awaiting = await launchAs(actor.id, slug, {
      title: 'Awaiting child',
      message: 'Acknowledge and land.',
      after: [waiter.id],
    })
    const titleOnly = await launchAs(actor.id, slug, {
      title: 'Title-only child',
      time: 60,
    })

    expect([
      immediate.status,
      scheduled.status,
      awaiting.status,
      titleOnly.status,
    ]).toEqual([201, 201, 201, 201])

    const rows = await actions(actor.id)
    expect(rows).toHaveLength(4)
    expect(rows[0]).toMatchObject({
      action: 'launch',
      target: {
        id: ((await immediate.json()) as { id: string }).id,
        projectSlug: slug,
        title: 'Immediate child',
      },
    })
    expect(rows[0].trigger).toBeUndefined()
    expect(rows[1]).toMatchObject({
      action: 'launch',
      target: { projectSlug: slug, title: 'Scheduled child' },
      trigger: { kind: 'scheduled' },
    })
    expect(rows[2]).toMatchObject({
      action: 'launch',
      target: { projectSlug: slug, title: 'Awaiting child' },
      trigger: {
        kind: 'awaiting',
        tasks: [{ id: waiter.id, projectSlug: slug }],
      },
    })
    expect(rows[2].trigger).not.toHaveProperty('tasks.0.title')
    expect(rows[3]).toMatchObject({
      action: 'launch',
      target: { projectSlug: slug, title: 'Title-only child' },
    })
    expect(rows[3].trigger).toBeUndefined()
    expect((await rawTask(actor.id)).updatedAt).toBe(before.updatedAt)
  })

  it.each([
    ['managed', { managed: true }, true],
    ['independent', {}, undefined],
  ])('records whether a %s child is managed', async (_label, flags, expected) => {
    const actor = await createTask('Managing launcher')
    const child = await launchAs(actor.id, slug, { title: 'Child', ...flags })
    expect(child.status).toBe(201)
    const childId = ((await child.json()) as { id: string }).id
    expect((await rawTask(childId)).managed).toBe(expected)
  })

  it('refuses a task landing itself while a managed task it launched is still working', async () => {
    const actor = await createTask('Managing self-lander')
    const child = (over: Record<string, unknown>) =>
      writeFile(
        path.join(tasksDir, 'tsk-working-child.json'),
        JSON.stringify({
          id: 'tsk-working-child',
          flow: 'claude',
          title: 'Working child',
          status: 'riding',
          createdAt: AT,
          updatedAt: AT,
          token: 'token-working-child',
          shape: 2,
          items: [],
          rides: [],
          managed: true,
          spawnedBy: actor.id,
          spawnedByProject: slug,
          ...over,
        }),
      )
    const land = () =>
      asTask(actor.id, `/api/${slug}/tasks/${actor.id}`, 'PATCH', { status: 'landed' })
    await child({ runId: 'run-working-child' })
    const refused = await land()
    expect(refused.status).toBe(409)
    expect(((await refused.json()) as { error: string }).error).toContain('tsk-working-child')
    expect((await rawTask(actor.id)).status).not.toBe('landed')

    await child({ status: 'landed' })
    expect((await land()).status).toBe(200)
  })

  it("puts a managed child in its launcher's worktree, or that worktree's owner's, unless asked for its own", async () => {
    const launch = async (by: string, flags: Record<string, unknown>) => {
      const res = await launchAs(by, slug, { title: 'Child', ...flags })
      expect(res.status).toBe(201)
      return rawTask(((await res.json()) as { id: string }).id)
    }
    const owner = await createTask('Worktree owner')
    const child = await launch(owner.id, { managed: true })
    expect(child.worktreeOf).toBe(owner.id)
    expect((await launch(String(child.id), { managed: true })).worktreeOf).toBe(owner.id)
    expect((await launch(owner.id, { managed: true, worktree: true })).worktreeOf).toBeUndefined()
    expect((await launch(owner.id, {})).worktreeOf).toBeUndefined()
  })

  it('records both deferred message forms, echoing what the sender wrote', async () => {
    const actor = await createTask('Message action actor')
    const immediate = await createTask('Immediate recipient')
    const scheduled = await createTask('Scheduled recipient')
    const awaiting = await createTask('Awaiting recipient')
    const waiter = await createTask('Message action condition')
    const before = await rawTask(actor.id)

    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${immediate.id}/messages`,
          'POST',
          { message: 'Immediate secret body' },
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${scheduled.id}/messages`,
          'POST',
          { message: 'Scheduled secret body', time: 60 },
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${awaiting.id}/messages`,
          'POST',
          { message: 'Awaiting secret body', after: [waiter.id] },
        )
      ).status,
    ).toBe(200)

    const rows = await actions(actor.id)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toMatchObject({
      action: 'message',
      target: {
        id: immediate.id,
        projectSlug: slug,
        title: 'Immediate recipient',
      },
      text: 'Immediate secret body',
    })
    expect(rows[0].trigger).toBeUndefined()
    expect(rows[1]).toMatchObject({
      action: 'message',
      target: { id: scheduled.id, projectSlug: slug },
      trigger: { kind: 'scheduled' },
      text: 'Scheduled secret body',
    })
    expect(rows[2]).toMatchObject({
      action: 'message',
      target: { id: awaiting.id, projectSlug: slug },
      trigger: {
        kind: 'awaiting',
        tasks: [{ id: waiter.id, projectSlug: slug }],
      },
      text: 'Awaiting secret body',
    })
    expect((await rawTask(actor.id)).updatedAt).toBe(before.updatedAt)
  })

  it('records `send --await` on the message, and only for a sending task', async () => {
    const actor = await createTask('Notify sender')
    const immediate = await createTask('Notify immediate recipient')
    const deferred = await createTask('Notify deferred recipient')
    const human = await createTask('Notify human recipient')

    const sends = [
      asTask(actor.id, `/api/${slug}/tasks/${immediate.id}/messages`, 'POST', {
        message: 'Answer me',
        await: true,
      }),
      asTask(actor.id, `/api/${slug}/tasks/${deferred.id}/messages`, 'POST', {
        message: 'Answer me later',
        time: 60,
        await: true,
      }),
      post(`/api/${slug}/tasks/${human.id}/messages`, {
        message: 'From the human',
        await: true,
      }),
    ]
    for (const res of await Promise.all(sends)) expect(res.status).toBe(200)

    const lastUser = async (id: string) => {
      const raw = JSON.parse(await settled(id)) as { items: Raw[] }
      return raw.items.filter((i) => i.role === 'user').at(-1)
    }
    expect(await lastUser(immediate.id)).toMatchObject({
      text: 'Answer me',
      from: { task: actor.id, via: 'send' },
      notify: true,
    })
    expect((await rawTask(deferred.id)).scheduledMessages).toEqual([
      expect.objectContaining({ text: 'Answer me later', notify: true }),
    ])
    expect(await lastUser(human.id)).not.toHaveProperty('notify')
  })

  it('echoes the sender’s own words, clamped, not the delivered copy', async () => {
    const actor = await createTask('Message echo actor')
    const recipient = await createTask('Message echo recipient')

    const long = 'x'.repeat(MAX_ACTION_TEXT + 500)
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${recipient.id}/messages`,
          'POST',
          { message: `  ${long}  ` },
        )
      ).status,
    ).toBe(200)

    const [row] = await actions(actor.id)
    // The echo is the words they typed — trimmed, and clamped with an ellipsis.
    expect(row.text).toBe('x'.repeat(MAX_ACTION_TEXT) + '\n…')
    expect(row.text).not.toContain(`From ${actor.id}:`)
    // The recipient's record holds the same words, with the sender beside them
    // rather than written into them.
    const delivered = ((await rawTask(recipient.id)).items as Raw[]).at(-1) as {
      text: string
      from?: unknown
    }
    expect(delivered.text).toBe(`  ${long}  `)
    expect(delivered.from).toEqual({ task: actor.id, via: 'send' })
  })

  // What the agent reads is composed from the record: the sender named ahead of
  // the words, on the queue a turn drains.
  it('queues a task’s message for the agent with its sender named', async () => {
    const actor = await createTask('Queued sender')
    const recipient = await createTask('Queued recipient')
    const { writes } = await writesDuring(recipient.id, () =>
      asTask(actor.id, `/api/${slug}/tasks/${recipient.id}/messages`, 'POST', {
        message: 'look at this',
      }),
    )
    expect(writes).toContainEqual(
      expect.objectContaining({ queued: [`From ${actor.id}:\n\nlook at this`] }),
    )
  })

  it('names the sender on a deferred message once it delivers', async () => {
    const actor = await createTask('Deferred sender')
    const recipient = await createTask('Deferred recipient')
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${recipient.id}/messages`,
          'POST',
          { message: 'later', time: 60 },
        )
      ).status,
    ).toBe(200)
    expect((await rawTask(recipient.id)).scheduledMessages).toMatchObject([
      { from: { task: actor.id, via: 'send' } },
    ])
  })

  it('leaves the human’s and a task’s own messages unattributed', async () => {
    const actor = await createTask('Self sender')
    expect(
      (
        await asTask(actor.id, `/api/${slug}/tasks/${actor.id}/messages`, 'POST', {
          message: 'note to self',
        })
      ).status,
    ).toBe(200)
    expect(
      (await post(`/api/${slug}/tasks/${actor.id}/messages`, { message: 'from the human' }))
        .status,
    ).toBe(200)
    const users = ((await rawTask(actor.id)).items as Raw[]).filter(
      (i) => i.kind === 'message' && i.role === 'user',
    )
    expect(users.map((u) => u.from)).toEqual(users.map(() => undefined))
  })

  it('uses project-qualified identity and records no refused cross-project action', async () => {
    const actor = await createTask('Cross-project action actor')
    const waiter = await createTask('Remote condition title', secondSlug)

    const forbiddenLaunch = await launchAs(actor.id, secondSlug, {
      title: 'Explicit remote title',
      message: 'Acknowledge and land.',
      after: [waiter.id],
    })
    expect(forbiddenLaunch.status).toBe(403)

    // The same id in another project is not self. A task principal is the pair
    // (project slug, id), so this remote status change must still be recorded.
    await mkdir(secondTasksDir, { recursive: true })
    await writeFile(
      path.join(secondTasksDir, `${actor.id}.json`),
      JSON.stringify({
        id: actor.id,
        title: 'Remote same-id title',
        status: 'wedged',
        createdAt: AT,
        updatedAt: AT,
        token:'remote-same-id-token',
        shape: 2,
        items: [],
        rides: [],
      }),
    )
    const changed = await asTask(
      actor.id,
      `/api/${secondSlug}/tasks/${actor.id}`,
      'PATCH',
      { status: 'riding' },
    )
    expect(changed.status).toBe(200)

    const forbiddenSend = await asTask(
      actor.id,
      `/api/${secondSlug}/tasks/${waiter.id}/messages`,
      'POST',
      { message: 'not permitted', time: 60 },
    )
    expect(forbiddenSend.status).toBe(403)

    const rows = await actions(actor.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      action: 'status',
      target: { id: actor.id, projectSlug: secondSlug },
      toStatus: 'riding',
    })
    expect(rows[0].target.title).toBeUndefined()
  })

  it('omits self, anonymous, failed, rejected, and no-op actions', async () => {
    const actor = await createTask('Excluded action actor')
    const unrelated = await createTask('Unrelated status target')

    const childResponse = await launchAs(actor.id, slug, {
      title: 'Landable child',
    })
    const child = (await childResponse.json()) as { id: string }
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${child.id}`,
          'PATCH',
          { status: 'landed' },
        )
      ).status,
    ).toBe(200)
    const afterSuccess = await actions(actor.id)
    expect(afterSuccess).toHaveLength(2)
    expect(afterSuccess[1]).toMatchObject({
      action: 'status',
      target: { id: child.id, projectSlug: slug, title: 'Landable child' },
      toStatus: 'landed',
    })

    // Repeating the same stored status is a no-op; messaging and status changes
    // to the actor itself are successful target writes, but not outbound acts.
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${child.id}`,
          'PATCH',
          { status: 'landed' },
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${actor.id}/messages`,
          'POST',
          { message: 'self note', time: 60 },
        )
      ).status,
    ).toBe(200)
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${actor.id}`,
          'PATCH',
          { status: 'riding' },
        )
      ).status,
    ).toBe(200)

    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/${unrelated.id}`,
          'PATCH',
          { status: 'landed' },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await asTask(
          actor.id,
          `/api/${slug}/tasks/no-such-task/messages`,
          'POST',
          { message: 'missing' },
        )
      ).status,
    ).toBe(404)
    expect((await launchAs(actor.id, slug, {})).status).toBe(400)
    expect(
      (
        await app.request(`/api/${slug}/tasks/${unrelated.id}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'anonymous', time: 60 }),
        })
      ).status,
    ).toBe(401)

    expect(await actions(actor.id)).toEqual(afterSuccess)
  })
})

describe('attachments', () => {
  async function upload(
    files: { name: string; type: string; bytes: Uint8Array }[],
    headers: Record<string, string> = { 'x-lander-ui-token': UI_TOKEN },
  ): Promise<Response> {
    const fd = new FormData()
    for (const f of files)
      fd.append(
        'file',
        new File([f.bytes as BlobPart], f.name, { type: f.type }),
      )
    return app.request(`/api/${slug}/attachments`, {
      method: 'POST',
      headers,
      body: fd,
    })
  }

  it('uploads a file and streams it back with its mime', async () => {
    const bytes = new TextEncoder().encode('a,b\n1,2\n')
    const res = await upload([{ name: 'data.csv', type: 'text/csv', bytes }])
    expect(res.status).toBe(201)
    const { attachments } = (await res.json()) as {
      attachments: { id: string; name: string; mime: string; size: number }[]
    }
    expect(attachments).toHaveLength(1)
    expect(attachments[0]).toMatchObject({
      name: 'data.csv',
      mime: 'text/csv',
      size: bytes.byteLength,
    })

    const dl = await app.request(
      `/api/${slug}/attachments/${attachments[0].id}`,
      { headers: { 'x-lander-ui-token': UI_TOKEN } },
    )
    expect(dl.status).toBe(200)
    expect(dl.headers.get('content-type')).toBe('text/csv')
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(bytes)
  })

  it('accepts several files in one upload', async () => {
    const res = await upload([
      { name: 'a.txt', type: 'text/plain', bytes: new Uint8Array([1]) },
      { name: 'b.txt', type: 'text/plain', bytes: new Uint8Array([2, 3]) },
    ])
    const { attachments } = (await res.json()) as { attachments: unknown[] }
    expect(attachments).toHaveLength(2)
  })

  it('rejects an anonymous upload', async () => {
    const res = await upload(
      [{ name: 'x', type: 'text/plain', bytes: new Uint8Array([1]) }],
      {},
    )
    expect(res.status).toBe(401)
  })

  it('rejects an anonymous download', async () => {
    const { attachments } = (await (
      await upload([{ name: 'x', type: 'text/plain', bytes: new Uint8Array([1]) }])
    ).json()) as { attachments: { id: string }[] }
    const res = await app.request(
      `/api/${slug}/attachments/${attachments[0].id}`,
    )
    expect(res.status).toBe(403)
  })

  it('404s an unknown attachment id', async () => {
    const res = await app.request(`/api/${slug}/attachments/nope`, {
      headers: { 'x-lander-ui-token': UI_TOKEN },
    })
    expect(res.status).toBe(404)
  })

  it('associates uploaded attachments with a deferred message (no drive)', async () => {
    const { attachments } = (await (
      await upload([{ name: 'p.png', type: 'image/png', bytes: new Uint8Array([1, 2]) }])
    ).json()) as { attachments: { id: string }[] }

    // Seed a paced task so the send has a target and doesn't need a daemon.
    const pacedId = 'paced-attach-task'
    await writeFile(
      path.join(tasksDir, `${pacedId}.json`),
      JSON.stringify(
        {
          id: pacedId,
          title: 'Paced',
          status: 'paced',
          createdAt: AT,
          updatedAt: AT,
          messages: [],
        },
        null,
        2,
      ),
    )

    // A deferred send (has --date) stashes the message without driving a run.
    const res = await post(`/api/${slug}/tasks/${pacedId}/messages`, {
      message: 'look at this',
      date: '2999-01-01T00:00:00.000Z',
      attachments: attachments.map((a) => a.id),
    })
    expect(res.status).toBe(200)
    const raw = JSON.parse(
      await readFile(path.join(tasksDir, `${pacedId}.json`), 'utf8'),
    )
    expect(raw.scheduledMessages[0].attachments).toHaveLength(1)
    expect(raw.scheduledMessages[0].attachments[0].id).toBe(attachments[0].id)
  })

  it('rejects a task created with an unknown attachment id', async () => {
    const res = await post(`/api/${slug}/tasks`, {
      flow: 'codex',
      title: 'bad',
      message: 'hi',
      attachments: ['no-such-id'],
    })
    expect(res.status).toBe(400)
  })
})

describe('task attachments (a task attaching its own output)', () => {
  const attachmentsDir = () => path.join(dataRoot, 'attachments')

  async function seedTask(
    id: string,
    over: Record<string, unknown> = {},
  ): Promise<void> {
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify(
        {
          id,
          title: 'Output task',
          status: 'riding',
          createdAt: AT,
          updatedAt: AT,
          token:`token-${id}`,
          runId: `run-${id}`,
          shape: 2,
          rides: [{ id: `run-${id}`, startedAt: AT }],
          items: [
            { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'make a file' },
            {
              id: 'f0',
              at: AT,
              rideId: `run-${id}`,
              kind: 'message',
              role: 'flow',
              text: 'working',
            },
          ],
          ...over,
        },
        null,
        2,
      ),
    )
  }

  async function attach(
    id: string,
    file: { name: string; type: string; bytes: Uint8Array },
    opts: { name?: string; headers?: Record<string, string> } = {},
  ): Promise<Response> {
    const fd = new FormData()
    fd.append('file', new File([file.bytes as BlobPart], file.name, { type: file.type }))
    if (opts.name) fd.append('name', opts.name)
    return app.request(`/api/${slug}/tasks/${id}/attachments`, {
      method: 'POST',
      headers: opts.headers ?? { 'x-lander-ui-token': UI_TOKEN },
      body: fd,
    })
  }

  const raw = async (id: string) =>
    JSON.parse(await readFile(path.join(tasksDir, `${id}.json`), 'utf8'))

  it('stores the blob and records the ref on the generating flow item', async () => {
    const id = 'att-basic'
    await seedTask(id)
    const res = await attach(id, {
      name: 'out.txt',
      type: 'text/plain',
      bytes: new Uint8Array([1, 2, 3]),
    })
    expect(res.status).toBe(201)
    const { attachment, hosted } = (await res.json()) as {
      attachment: { id: string; name: string; size: number }
      hosted: boolean
    }
    expect(hosted).toBe(true)
    expect(attachment.name).toBe('out.txt')
    expect(attachment.size).toBe(3)

    const t = await raw(id)
    const flow = (t.items as { role?: string; attachments?: { id: string }[] }[]).find(
      (i) => i.role === 'flow',
    )!
    expect(flow.attachments).toEqual([attachment])

    // The bytes come back from the existing project-scoped download, by id — no
    // new read route, and no by-name indirection.
    const dl = await app.request(`/api/${slug}/attachments/${attachment.id}`, {
      headers: { 'x-lander-ui-token': UI_TOKEN },
    })
    expect(dl.status).toBe(200)
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('keeps both versions when one name is attached twice', async () => {
    const id = 'att-twice'
    await seedTask(id)
    const a = (await (
      await attach(id, { name: 'r.txt', type: 'text/plain', bytes: new Uint8Array([1]) })
    ).json()) as { attachment: { id: string; size: number } }
    const b = (await (
      await attach(id, { name: 'r.txt', type: 'text/plain', bytes: new Uint8Array([2, 2]) })
    ).json()) as { attachment: { id: string; size: number } }
    expect(a.attachment.id).not.toBe(b.attachment.id)

    // Two refs, each its own size — not one slot collapsing to the latest.
    const t = await raw(id)
    const flow = (t.items as { role?: string; attachments?: { id: string; size: number }[] }[]).find(
      (i) => i.role === 'flow',
    )!
    expect(flow.attachments!.map((x) => x.id)).toEqual([a.attachment.id, b.attachment.id])
    expect(flow.attachments!.map((x) => x.size)).toEqual([1, 2])

    // And both sets of bytes are still fetchable.
    const entries = await readdir(attachmentsDir())
    expect(entries).toContain(a.attachment.id)
    expect(entries).toContain(b.attachment.id)
  })

  it('opens a flow item when the ride has produced nothing yet', async () => {
    const id = 'att-prespeech'
    await seedTask(id, {
      items: [{ id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' }],
    })
    const res = await attach(id, {
      name: 'diff.patch',
      type: 'text/plain',
      bytes: new Uint8Array([9]),
    })
    expect(res.status).toBe(201)
    expect(((await res.json()) as { hosted: boolean }).hosted).toBe(true)

    const t = await raw(id)
    const flow = (t.items as { role?: string; rideId?: string; attachments?: unknown[] }[]).find(
      (i) => i.role === 'flow',
    )!
    expect(flow.rideId).toBe(`run-${id}`)
    expect(flow.attachments).toHaveLength(1)
  })

  it('lets the task itself attach, and refuses a sibling task', async () => {
    const id = 'att-self'
    const other = 'att-other'
    await seedTask(id)
    await seedTask(other)

    const own = await attach(
      id,
      { name: 'mine.txt', type: 'text/plain', bytes: new Uint8Array([1]) },
      {
        headers: {
          'x-lander-token': `token-${id}`,
          'x-lander-task': id,
          'x-lander-project': slug,
        },
      },
    )
    expect(own.status).toBe(201)

    // A sibling holds a valid project token, but writing a ref onto this task's
    // turn would be a claim about what THIS task produced.
    const forged = await attach(
      id,
      { name: 'forged.txt', type: 'text/plain', bytes: new Uint8Array([1]) },
      {
        headers: {
          'x-lander-token': `token-${other}`,
          'x-lander-task': other,
          'x-lander-project': slug,
        },
      },
    )
    expect(forged.status).toBe(403)

    const anon = await attach(
      id,
      { name: 'anon.txt', type: 'text/plain', bytes: new Uint8Array([1]) },
      { headers: {} },
    )
    expect(anon.status).toBe(401)

    const t = await raw(id)
    const flow = (t.items as { role?: string; attachments?: { name: string }[] }[]).find(
      (i) => i.role === 'flow',
    )!
    expect(flow.attachments!.map((x) => x.name)).toEqual(['mine.txt'])
  })

  it('404s an unknown task and 400s a bodyless post', async () => {
    const id = 'att-edge'
    await seedTask(id)
    const missing = await attach('no-such-task', {
      name: 'x.txt',
      type: 'text/plain',
      bytes: new Uint8Array([1]),
    })
    expect(missing.status).toBe(404)

    const empty = await app.request(`/api/${slug}/tasks/${id}/attachments`, {
      method: 'POST',
      headers: { 'x-lander-ui-token': UI_TOKEN },
      body: new FormData(),
    })
    expect(empty.status).toBe(400)
  })
})

describe('asks', () => {
  type Raw = Record<string, unknown>
  const taskFile = (id: string) => path.join(tasksDir, `${id}.json`)
  const readRaw = async (id: string): Promise<Raw> =>
    JSON.parse(await readFile(taskFile(id), 'utf8'))
  // Storage is the v2 item log now; project the ask/event/user-message items out
  // for assertions that used to read the parallel asks[]/events[]/messages[].
  const asksOf = (raw: Raw): Raw[] =>
    ((raw.items as Raw[]) ?? []).filter((i) => i.kind === 'ask')
  const eventsOf = (raw: Raw): Raw[] =>
    ((raw.items as Raw[]) ?? []).filter((i) => i.kind === 'event')
  const userMsgsOf = (raw: Raw): Raw[] =>
    ((raw.items as Raw[]) ?? []).filter(
      (i) => i.kind === 'message' && (i as Raw).role === 'user',
    )

  // Seed a wedged task on disk with a token, so a create/answer has an owner and
  // (for answer tests) an ask already open. Ask fixtures are written in the
  // ask-payload form (`asks: [openAsk()]`) for readability and folded here into
  // the ask items storage actually holds.
  async function seedTask(id: string, over: Raw = {}): Promise<void> {
    const { asks, items, ...rest } = over as Raw & { asks?: Raw[]; items?: Raw[] }
    const askItems = (asks ?? []).map(({ createdAt, ...ask }) => ({
      ...ask,
      at: createdAt,
      kind: 'ask',
    }))
    await writeFile(
      taskFile(id),
      JSON.stringify(
        {
          id,
          title: 'Ask task',
          status: 'riding',
          createdAt: AT,
          updatedAt: AT,
          token:`token-${id}`,
          shape: 2,
          rides: [],
          ...rest,
          items: [
            ...(items ?? [
              { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
            ]),
            ...askItems,
          ],
        },
        null,
        2,
      ),
    )
  }

  const choiceForm = {
    type: 'choice',
    options: [
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta' },
    ],
  }

  const openAsk = (over: Raw = {}) => ({
    id: 'ask-seed-0',
    createdAt: AT,
    prompt: 'Pick one',
    form: choiceForm,
    blocking: 'task',
    state: 'open',
    ...over,
  })

  const headers = (h: Record<string, string>) => ({
    'content-type': 'application/json',
    ...h,
  })
  const taskAuth = (id: string) => ({
    'x-lander-task': id,
    'x-lander-project': slug,
    'x-lander-token': `token-${id}`,
  })

  async function create(
    id: string,
    body: unknown,
    h: Record<string, string> = { 'x-lander-ui-token': UI_TOKEN },
  ): Promise<Response> {
    return app.request(`/api/${slug}/tasks/${id}/asks`, {
      method: 'POST',
      headers: headers(h),
      body: JSON.stringify(body),
    })
  }

  async function answer(
    id: string,
    askId: string,
    body: unknown,
    h: Record<string, string> = { 'x-lander-ui-token': UI_TOKEN },
  ): Promise<Response> {
    return app.request(`/api/${slug}/tasks/${id}/asks/${askId}/answer`, {
      method: 'POST',
      headers: headers(h),
      body: JSON.stringify(body),
    })
  }

  it('creates a task-blocking ask, wedging the task in the same write', async () => {
    const id = 'ask-create'
    await seedTask(id)
    const res = await create(id, { prompt: 'Deploy?', form: choiceForm })
    expect(res.status).toBe(201)
    const { ask } = (await res.json()) as { ask: { id: string; state: string } }
    expect(ask.state).toBe('open')

    const raw = await readRaw(id)
    expect(raw.status).toBe('wedged')
    expect(asksOf(raw).map((a) => a.id)).toEqual([ask.id])
    // The wedge crossing is recorded so it surfaces in the timeline.
    expect(eventsOf(raw).some((e) => e.eventKind === 'wedged')).toBe(true)
  })

  it('lets the task itself raise its ask but rejects a foreign task and anon', async () => {
    const id = 'ask-create-auth'
    await seedTask(id)
    const mine = await create(id, { prompt: 'p', form: choiceForm }, taskAuth(id))
    expect(mine.status).toBe(201)

    await seedTask('ask-other')
    const foreign = await create(
      id,
      { prompt: 'p', form: choiceForm },
      taskAuth('ask-other'),
    )
    expect(foreign.status).toBe(403)
    const anon = await create(id, { prompt: 'p', form: choiceForm }, {})
    expect(anon.status).toBe(401)
  })

  it('creates a promptless ask (the agent message is the question)', async () => {
    const id = 'ask-create-noprompt'
    await seedTask(id)
    const res = await create(id, { form: choiceForm })
    expect(res.status).toBe(201)
    const { ask } = (await res.json()) as { ask: { prompt?: string } }
    expect(ask.prompt).toBeUndefined()
    const raw = await readRaw(id)
    expect(raw.status).toBe('wedged')
  })

  it('anchors the ask to the open ride, even when an earlier ride wrote the last prose', async () => {
    // The regression case: a wedge raised before its own turn streams any prose
    // must anchor to the ride that raised it, not to a stale message from a
    // previous turn (where the form would render in the wrong bubble).
    const id = 'ask-create-anchor'
    await seedTask(id, {
      shape: 2,
      items: [
        {
          id: 'old-prose',
          at: AT,
          rideId: 'ride-old',
          kind: 'message',
          role: 'flow',
          text: 'earlier turn',
        },
      ],
      rides: [
        { id: 'ride-old', startedAt: AT, endedAt: AT, outcome: 'done' },
        { id: 'ride-live', startedAt: AT },
      ],
    })
    expect((await create(id, { form: choiceForm })).status).toBe(201)
    const item = asksOf(await readRaw(id))[0]
    expect(item.rideId).toBe('ride-live')
    expect(item.parentId).toBeUndefined()
  })

  it('leaves an ask raised with no ride in flight unanchored', async () => {
    const id = 'ask-create-no-ride'
    await seedTask(id, { shape: 2, items: [], rides: [] })
    expect((await create(id, { form: choiceForm })).status).toBe(201)
    expect(asksOf(await readRaw(id))[0].rideId).toBeUndefined()
  })

  it('400s a malformed form or an unimplemented blocking level', async () => {
    const id = 'ask-create-valid'
    await seedTask(id)
    expect(
      (await create(id, { form: { type: 'choice', options: [] } })).status,
    ).toBe(400)
    const ride = await create(id, { form: choiceForm, blocking: 'ride' })
    expect(ride.status).toBe(400)
    expect(((await ride.json()) as { error: string }).error).toMatch(/not implemented/)
  })

  it('creates an advisory (blocking:none) ask without wedging', async () => {
    const id = 'ask-create-none'
    await seedTask(id) // default status: 'riding'
    const res = await create(id, { form: choiceForm, blocking: 'none' })
    expect(res.status).toBe(201)
    const { ask } = (await res.json()) as {
      ask: { blocking: string; state: string }
    }
    expect(ask).toMatchObject({ blocking: 'none', state: 'open' })
    const raw = await readRaw(id)
    // No status transition — the task waits with the question attached, and the
    // wedge crossing that a task-blocking ask records is absent.
    expect(raw.status).toBe('riding')
    expect(eventsOf(raw).some((e) => e.eventKind === 'wedged')).toBe(false)
  })

  it('withdraws the prior open ask when a fresh one supersedes it (last-in-turn wins)', async () => {
    const id = 'ask-create-supersede'
    await seedTask(id, { status: 'wedged', asks: [openAsk()] })
    const res = await create(id, { form: choiceForm, blocking: 'none' })
    expect(res.status).toBe(201)
    const asks = asksOf(await readRaw(id))
    // The seeded ask is withdrawn; only the fresh one stays open — at most one
    // open ask, so the UI's single-open-ask finder still holds.
    expect(asks).toHaveLength(2)
    expect(asks[0].state).toBe('withdrawn')
    expect(asks[1].state).toBe('open')
    expect(asks.filter((a) => a.state === 'open')).toHaveLength(1)
  })

  it('answers an advisory ask: delivers the bare value, delivery queued to ride', async () => {
    const id = 'ask-answer-none'
    await seedTask(id, {
      status: 'paced',
      // Promptless (the agent message was the question), like an agent wedge.
      asks: [openAsk({ blocking: 'none', prompt: undefined })],
    })
    const res = await answer(id, 'ask-seed-0', { optionId: 'b' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { status: string; items: Raw[] }
    // Stored `riding` with no open ride (no daemon in-test to start one) serves as
    // `paced`; the queued delivery below rides it as soon as a daemon picks it up.
    expect(body.status).toBe('paced')
    const asks = body.items.filter((it) => it.kind === 'ask')
    expect(asks[0].state).toBe('answered')
    // A promptless ask delivers the bare chosen label as the next user message.
    const userItems = body.items.filter(
      (it) => it.kind === 'message' && it.role === 'user',
    )
    expect(userItems[userItems.length - 1]).toMatchObject({
      role: 'user',
      text: 'Beta',
    })
  })

  it('answers immediately: un-wedges, queues the delivery, marks the ask answered', async () => {
    const id = 'ask-answer'
    await seedTask(id, { status: 'wedged', asks: [openAsk()] })
    const res = await answer(id, 'ask-seed-0', { optionId: 'b' })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { status: string; items: Raw[] }
    // Un-wedges to stored `riding`; with no open ride yet (no daemon in-test) that
    // serves as `paced`, and the queued delivery rides once a daemon picks it up.
    expect(body.status).toBe('paced')
    const asks = body.items.filter((it) => it.kind === 'ask')
    expect(asks[0].state).toBe('answered')
    // The delivery is appended as a queued user message carrying the chosen label.
    const userItems = body.items.filter(
      (it) => it.kind === 'message' && it.role === 'user',
    )
    const last = userItems[userItems.length - 1]
    expect(last).toMatchObject({
      role: 'user',
      text: 'Answer to "Pick one": Beta',
      queued: true,
    })
  })

  it('answers with a future-at option: stays wedged and schedules the delivery', async () => {
    const id = 'ask-answer-sched'
    const resetsAt = '2099-01-01T00:00:00.000Z'
    await seedTask(id, {
      status: 'wedged',
      asks: [
        openAsk({
          form: {
            type: 'choice',
            options: [
              { id: 'now', label: 'Now' },
              { id: 'later', label: 'Later', at: resetsAt },
            ],
          },
        }),
      ],
    })
    const res = await answer(id, 'ask-seed-0', { optionId: 'later' })
    expect(res.status).toBe(200)
    const raw = await readRaw(id)
    // Stays wedged, with a scheduled wakeup and the delivery queued for it.
    expect(raw.status).toBe('wedged')
    expect(raw.scheduledFor).toBe(resetsAt)
    expect(eventsOf(raw).some((e) => e.eventKind === 'scheduled')).toBe(true)
    expect(raw.queued).toEqual(['Answer to "Pick one": Later'])
    expect(asksOf(raw)[0].state).toBe('answered')
  })

  it('gates answering to the UI, 404s an unknown ask, and 409s a non-open one', async () => {
    const id = 'ask-answer-auth'
    await seedTask(id, { status: 'wedged', asks: [openAsk()] })
    const asTask = await answer(id, 'ask-seed-0', { optionId: 'a' }, taskAuth(id))
    expect(asTask.status).toBe(403)

    expect((await answer(id, 'nope', { optionId: 'a' })).status).toBe(404)

    expect((await answer(id, 'ask-seed-0', { optionId: 'a' })).status).toBe(200)
    // Already answered → 409.
    expect((await answer(id, 'ask-seed-0', { optionId: 'a' })).status).toBe(409)
  })

  it('withdraws an open ask when a fresh message supersedes it', async () => {
    const id = 'ask-withdraw-msg'
    await seedTask(id, { status: 'wedged', asks: [openAsk()] })
    const res = await post(`/api/${slug}/tasks/${id}/messages`, {
      message: 'never mind, do this instead',
    })
    expect(res.status).toBe(200)
    const raw = await readRaw(id)
    expect(asksOf(raw)[0].state).toBe('withdrawn')
    expect(raw.status).toBe('riding')
  })

  it('withdraws an open ask when the task is manually moved off wedged', async () => {
    const id = 'ask-withdraw-patch'
    await seedTask(id, { status: 'wedged', asks: [openAsk()] })
    const res = await app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: headers({ 'x-lander-ui-token': UI_TOKEN }),
      body: JSON.stringify({ status: 'landed' }),
    })
    expect(res.status).toBe(200)
    const raw = await readRaw(id)
    expect(asksOf(raw)[0].state).toBe('withdrawn')
  })

  // A task can wait with a wakeup armed and *then* wedge (a platform kill, an
  // assistant error) before it fires. The wakeup resumes the task by its own
  // route, so the ask it left open is moot — it must not linger over the resumed
  // conversation.
  it('withdraws an open ask when a scheduled wakeup resumes the task', async () => {
    const id = 'ask-withdraw-launch'
    await seedTask(id, {
      status: 'wedged',
      scheduledFor: AT,
      // A turn already ran (a settled ride), so the wakeup drives the synthetic
      // resume prompt rather than a queued opening message — the `lander ride`
      // path, not a deferred `new`.
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
      items: [
        { id: 'u0', at: AT, kind: 'message', role: 'user', text: 'go' },
        { id: 'f0', at: AT, rideId: 'r0', kind: 'message', role: 'flow', text: 'on it' },
      ],
      asks: [openAsk()],
    })
    const res = await post(`/api/${slug}/tasks/${id}/launch`, {})
    expect(res.status).toBe(200)
    const raw = await readRaw(id)
    expect(asksOf(raw)[0].state).toBe('withdrawn')
    expect(raw.status).toBe('riding')
    // The launch still drives its prompt — withdrawing the ask doesn't swallow
    // the turn the launch exists to start.
    expect(userMsgsOf(raw).at(-1)!.text).toBe('go ahead')
  })

  // Withdrawal rides on the status crossing (recordStatusTransition, unit-tested
  // in tasks.test.ts), so it reaches paths that never call withdrawOpenAsks
  // themselves. `ride` from a wedge is one that used to miss it.
  it('withdraws an open ask when a wedged task arms a ride', async () => {
    const id = 'ask-withdraw-ride'
    await seedTask(id, { status: 'wedged', asks: [openAsk()] })
    const res = await post(`/api/${slug}/tasks/${id}/ride`, { time: 30 })
    expect(res.status).toBe(200)
    const raw = await readRaw(id)
    expect(asksOf(raw)[0].state).toBe('withdrawn')
  })

  // The mirror image: an advisory `lander ask` never wedged, so waiting with the
  // question still up is the whole point of it — no crossing, no withdrawal.
  it('keeps an advisory ask open when a riding task arms a ride', async () => {
    const id = 'ask-advisory-ride'
    await seedTask(id, {
      status: 'riding',
      asks: [openAsk({ blocking: 'none' })],
    })
    const res = await post(`/api/${slug}/tasks/${id}/ride`, { time: 30 })
    expect(res.status).toBe(200)
    const raw = await readRaw(id)
    expect(asksOf(raw)[0].state).toBe('open')
  })
  it('withdraws an open ask when the task is relaunched', async () => {
    const id = 'ask-withdraw-relaunch'
    await seedTask(id, { status: 'wedged', asks: [openAsk()] })
    const res = await post(`/api/${slug}/tasks/${id}/relaunch`, {
      message: 'start over',
    })
    expect(res.status).toBe(200)
    const raw = await readRaw(id)
    expect(asksOf(raw)[0].state).toBe('withdrawn')
  })
  it('refuses a relaunch into a flow no daemon provides, sealing nothing', async () => {
    const id = 'relaunch-unknown-flow'
    await seedTask(id, { status: 'wedged', sessionId: 'sess-kept' })
    const res = await post(`/api/${slug}/tasks/${id}/relaunch`, {
      message: 'start over',
      flow: 'no-such-flow',
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toMatch(/unknown flow: no-such-flow/)
    expect((await readRaw(id)).sessionId).toBe('sess-kept')
  })

  // A platform retry ask (origin:'retry') routes the answer through the
  // retry-recovery machinery instead of a generic delivery.
  const retryAsk = (over: Raw = {}) => ({
    id: 'ask-retry-0',
    createdAt: AT,
    prompt: 'The assistant run failed.',
    form: { type: 'choice', options: [{ id: 'retry-now', label: 'Try again' }] },
    blocking: 'task',
    state: 'open',
    origin: 'retry',
    ...over,
  })

  it('answers retry-now on a committed wedge: nudges the session and un-wedges', async () => {
    const id = 'ask-retry-committed'
    await seedTask(id, {
      status: 'wedged',
      retry: { committed: true, prompts: ['do the thing'] },
      asks: [retryAsk()],
    })
    const { res, writes } = await writesDuring(id, () =>
      answer(id, 'ask-retry-0', { optionId: 'retry-now' }),
    )
    expect(res.status).toBe(200)
    // Committed → a "try again" nudge (re-sending would duplicate the turn).
    // Read off what the answer committed, which the drain empties moments later.
    expect(writes.map((w) => w.queued)).toContainEqual(['try again'])
    const raw = await readRaw(id)
    expect(raw.status).toBe('riding')
    expect(raw.retry).toBeUndefined()
    expect(asksOf(raw)[0].state).toBe('answered')
    // No generic "Answer to …" delivery message for a retry ask.
    const texts = userMsgsOf(raw).map((m) => m.text as string)
    expect(texts.some((t) => t.startsWith('Answer to'))).toBe(false)
  })

  const relaunchingRetryAsk = () =>
    retryAsk({
      form: {
        type: 'choice',
        options: [
          { id: 'retry-now', label: 'Try again' },
          { id: 'relaunch-retry', label: 'Relaunch and retry', menu: true },
          { id: 'relaunch-retry:no-such-flow', label: 'Relaunch elsewhere', menu: true },
        ],
      },
    })

  it('answers relaunch-retry: hands the failed turn to a fresh session', async () => {
    const id = 'ask-relaunch-retry'
    await seedTask(id, {
      status: 'wedged',
      sessionId: 'sess-expired',
      retry: { committed: true, prompts: ['do the thing'] },
      asks: [relaunchingRetryAsk()],
    })
    const { res, writes } = await writesDuring(id, () =>
      answer(id, 'ask-retry-0', { optionId: 'relaunch-retry' }),
    )
    expect(res.status).toBe(200)
    const queued = writes.map((w) => w.queued as string[] | undefined).find((q) => q?.length)
    expect(queued?.[0]).toContain(`lander view ${id} --messages all`)
    const raw = await readRaw(id)
    expect(raw.sessionId).toBeUndefined()
    expect(raw.retry).toBeUndefined()
    expect(asksOf(raw)[0].state).toBe('answered')
  })

  it('refuses a relaunch-retry into a flow no daemon provides, leaving the ask open', async () => {
    const id = 'ask-relaunch-retry-gone'
    await seedTask(id, {
      status: 'wedged',
      sessionId: 'sess-kept',
      retry: { committed: true, prompts: ['do the thing'] },
      asks: [relaunchingRetryAsk()],
    })
    const res = await answer(id, 'ask-retry-0', { optionId: 'relaunch-retry:no-such-flow' })
    expect(res.status).toBe(400)
    const raw = await readRaw(id)
    expect(raw.sessionId).toBe('sess-kept')
    expect(asksOf(raw)[0].state).toBe('open')
  })

  it('answers retry-now on an uncommitted wedge: re-sends the un-received prompts', async () => {
    const id = 'ask-retry-resend'
    await seedTask(id, {
      status: 'wedged',
      retry: { committed: false, prompts: ['first', 'second'] },
      asks: [retryAsk({ form: { type: 'choice', options: [{ id: 'retry-now', label: 'Resend' }] } })],
    })
    const { res, writes } = await writesDuring(id, () =>
      answer(id, 'ask-retry-0', { optionId: 'retry-now' }),
    )
    expect(res.status).toBe(200)
    // Not committed → re-queue the exact prompts (already in messages[]).
    expect(writes.map((w) => w.queued)).toContainEqual(['first', 'second'])
    expect((await readRaw(id)).status).toBe('riding')
  })

  it('answers retry-at-reset: stays wedged and schedules the recovery for the reset', async () => {
    const id = 'ask-retry-deferred'
    const resetsAt = '2099-01-01T00:00:00.000Z'
    await seedTask(id, {
      status: 'wedged',
      retry: { committed: true, prompts: ['do it'], resetsAt },
      asks: [
        retryAsk({
          prompt: 'Usage limit reached.',
          form: {
            type: 'choice',
            options: [
              { id: 'retry-now', label: 'Retry now' },
              {
                id: 'retry-at-reset',
                label: 'Retry when the limit resets',
                at: resetsAt,
                style: 'primary',
              },
            ],
          },
        }),
      ],
    })
    const res = await answer(id, 'ask-retry-0', { optionId: 'retry-at-reset' })
    expect(res.status).toBe(200)
    const raw = await readRaw(id)
    // Stays wedged, schedules the wakeup, queues the recovery for it.
    expect(raw.status).toBe('wedged')
    expect(raw.scheduledFor).toBe(resetsAt)
    expect(raw.queued).toEqual(['try again'])
    expect(eventsOf(raw).some((e) => e.eventKind === 'scheduled')).toBe(true)
    expect(asksOf(raw)[0].state).toBe('answered')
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

// A daemon that dies mid-turn (a supervisor max-drain SIGTERM, a crash) can't
// settle its own runs; the server crashes the abandoned run once the reconnect
// grace lapses. That platform kill must wedge the task with a retry ask — not
// leave it silently waiting like an interrupt would. Driven end to end over a real
// attachDaemonServer with a fake daemon that HOLDS runs open (never sends a done),
// so the only way its run ends is a crash. A user interrupt (the status PATCH
// path) must keep its no-ask semantics.
describe('platform-kill wedge (daemon vanishes mid-run)', () => {
  let http: Server
  let ws: WebSocket
  const received: { type: string; runId?: string; taskId?: string; project?: string }[] = []
  // The platform-kill retry ask's prompts (index.ts PLATFORM_KILL_PROMPT_*) —
  // pinned here as the user-facing contract. The prompt states the kill rather
  // than asking about it: the options are the question, and the prompt stays
  // behind as the record once they're gone.
  const KILL_PROMPT =
    'This ride was killed when the daemon running it stopped while work was in flight.'
  const RESTART_PROMPT =
    'This ride was killed when lander restarted while work was in flight.'
  // When true, the fake daemon answers an interrupt with a clean interrupted done,
  // mirroring the real daemon's stop → done{interrupted:true}. Off during the
  // crash test (which ends the run by disconnecting, not interrupting).
  let answerInterrupt = false

  type Raw = Record<string, unknown>
  const waitFor = async (pred: () => boolean, ms = 3000): Promise<void> => {
    const start = Date.now()
    while (Date.now() - start < ms) {
      if (pred()) return
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('waitFor timed out')
  }
  const readRaw = async (id: string): Promise<Raw> =>
    JSON.parse(await readFile(path.join(tasksDir, `${id}.json`), 'utf8'))
  // Poll the persisted task file until `pred` holds (real timers only).
  const waitForRaw = async (
    id: string,
    pred: (raw: Raw) => boolean,
    ms = 3000,
  ): Promise<Raw> => {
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
  const asksOf = (raw: Raw): Raw[] =>
    ((raw.items as Raw[]) ?? []).filter((i) => i.kind === 'ask')
  const startRuns = (id: string) =>
    received.filter((m) => m.type === 'start-run' && m.taskId === id)

  async function seed(id: string, over: Raw = {}): Promise<void> {
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Kill task',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        token:`token-${id}`,
        shape: 2,
        items: [],
        rides: [],
        ...over,
      }),
    )
  }

  // Connect (or reconnect) the fake daemon and wait until the server routes this
  // project's runs to it. Called once up front, and again by the tests that end by
  // disconnecting it to stage a crash.
  async function connectDaemon(): Promise<void> {
    const port = (http.address() as AddressInfo).port
    ws = new WebSocket(`ws://localhost:${port}/daemon?token=${UI_TOKEN}`)
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject)
      ws.on('open', () => resolve())
    })
    ws.on('message', (d) => {
      const msg = JSON.parse(d.toString()) as {
        type: string
        runId?: string
        taskId?: string
        project?: string
      }
      received.push(msg)
      // Runs are held open (no done for start-run). Only interrupts get a reply,
      // and only when the current test opts in.
      if (msg.type === 'interrupt' && answerInterrupt)
        ws.send(
          JSON.stringify({
            type: 'done',
            runId: msg.runId,
            exitCode: 0,
            interrupted: true,
            stderr: '',
          }),
        )
    })
    ws.send(
      JSON.stringify({
        type: 'register',
        projects: [{ slug }],
        draining: false,
        runs: [],
        flows: TEST_FLOWS,
      }),
    )
    // The register handler records the slugs we serve — its landing confirms the
    // server routes this project's runs to us.
    await waitFor(() => daemonServes(slug))
  }

  // Disconnect the daemon and expire the reconnect grace, so the server gives up
  // on the run it abandoned and crashes it. Only setTimeout is faked, so real
  // WS/fs I/O still flows and setImmediate stays a genuine event-loop yield.
  async function killDaemon(): Promise<void> {
    // Fake timers go in FIRST and stay in: the grace timer has to be armed while
    // they're installed for advanceTimersByTime to reach it. A timer already
    // scheduled on the real clock would just sit there.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    ws.close()
    // Yield real I/O ticks until the server has registered the disconnect and
    // armed that timer. Bound this by the wall clock rather than by a tick count:
    // a fixed budget buys less and less real time as the suite gets busier, and
    // exhausting it here used to fall through silently — the grace timer would
    // then be armed *after* we stopped faking, so it never fired, and the failure
    // surfaced downstream as the caller's own poll timing out. Only setTimeout is
    // faked, so Date.now() and setImmediate are still real.
    const deadline = Date.now() + 10_000
    while (daemonConnected() && Date.now() < deadline)
      await new Promise((r) => setImmediate(r))
    if (daemonConnected()) {
      vi.useRealTimers()
      throw new Error(
        'killDaemon: server never registered the disconnect, so the reconnect ' +
          'grace timer was never armed',
      )
    }
    // Alternate advancing with real yields instead of advancing once. The daemon
    // going away and the grace timer being armed are not the same tick: the
    // disconnect is recorded first and reconcileGrace runs behind some I/O, so a
    // single advance can land in the window before the timer exists. It would
    // then be armed on the fake clock we are about to uninstall — and a
    // fake-armed timer that never gets advanced simply never fires, which
    // surfaced as the task sitting at status=riding until the caller's poll gave
    // up. Each yield lets pending work arm its timer; each advance fires it.
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(30_000)
      await new Promise((r) => setImmediate(r))
    }
    vi.useRealTimers()
  }

  beforeAll(async () => {
    await mkdir(tasksDir, { recursive: true })
    http = createServer()
    attachDaemonServer(http, { token: UI_TOKEN })
    await new Promise<void>((r) => http.listen(0, r))
    await connectDaemon()
  })

  afterAll(async () => {
    vi.useRealTimers()
    if (ws.readyState === ws.OPEN)
      await new Promise<void>((r) => {
        ws.on('close', () => r())
        ws.close()
      })
    await new Promise<void>((r) => http.close(() => r()))
  })

  // Drop each test's run channel once it's finished with it. Run channels are
  // module state shared by every suite in this file, and an open one with no live
  // owner keeps the server's reconnect-grace timer armed. That timer is armed on
  // the REAL clock, and reconcileGrace won't replace an existing one — so a
  // leaked channel from an earlier test made the next killDaemon unable to arm a
  // FAKE timer it could advance, leaving that test to wait out the real 15s
  // grace. It showed up as this suite occasionally taking 16s instead of 2.6s,
  // and as an outright failure whenever the per-test budget ran out first.
  //
  // The wire is not enough to find them all. A test that ends by answering a
  // retry-now re-drives the task while this suite has the daemon disconnected,
  // so the server opens that run's channel and `start-run` finds nobody to send
  // it to — no message, nothing to close by. Take the ids off disk as well, so a
  // run nobody was ever told about is dropped too.
  afterEach(async () => {
    answerInterrupt = false
    for (const m of received)
      if (m.type === 'start-run' && m.runId) closeRunChannel(m.runId)
    received.length = 0
    for (const f of await readdir(tasksDir).catch(() => [])) {
      if (!f.endsWith('.json')) continue
      const raw = await readRaw(f.slice(0, -'.json'.length)).catch(() => null)
      if (raw?.runId) closeRunChannel(String(raw.runId))
    }
  })

  it.each([
    ['is mid-turn', 'wt-turn', { runId: 'run-wt-turn-sharer' }],
    [
      'has hook fires to dispatch',
      'wt-fires',
      { status: 'landed', pendingHooks: [{ id: 'fire-1-abc', trigger: 'landed', by: 'agent', at: AT }] },
    ],
  ])('keeps a worktree while a task sharing it %s, and releases it after', async (_label, p, holding) => {
    const released = () =>
      received
        .filter((m) => m.type === 'release-checkout' && m.taskId?.startsWith(p))
        .map((m) => m.taskId)
    await seed(`${p}-owner`, { status: 'landed' })
    await seed(`${p}-sharer`, { worktreeOf: `${p}-owner`, ...holding })
    await seed(`${p}-idle-sharer`, { worktreeOf: `${p}-owner` })
    await seed(`${p}-control`, { status: 'landed' })
    await releaseCheckoutIfAtRest(slug, `${p}-owner`)
    // Sent after anything the owner's check sent, on the same socket.
    await releaseCheckoutIfAtRest(slug, `${p}-control`)
    await waitFor(() => released().includes(`${p}-control`))
    expect(released()).toEqual([`${p}-control`])

    await seed(`${p}-sharer`, { worktreeOf: `${p}-owner` })
    await releaseCheckoutIfAtRest(slug, `${p}-sharer`)
    await waitFor(() => released().includes(`${p}-owner`))
    expect(released()).toEqual([`${p}-control`, `${p}-owner`])
  })

  const landAsUser = (id: string) =>
    app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ status: 'landed' }),
    })
  const managedBy = (parent: string) => ({ managed: true, spawnedBy: parent, spawnedByProject: slug })

  it('releases the worktrees of the managed tasks under a landed task, leaving their statuses', async () => {
    await seed('end-parent')
    await seed('end-child', managedBy('end-parent'))
    await seed('end-grandchild', { ...managedBy('end-child'), status: 'wedged' })
    expect((await landAsUser('end-parent')).status).toBe(200)
    for (const id of ['end-child', 'end-grandchild'])
      await waitFor(() =>
        received.some((m) => m.type === 'release-checkout' && m.taskId === id),
      )
    expect((await readRaw('end-child')).status).toBe('riding')
    expect((await readRaw('end-grandchild')).status).toBe('wedged')
  })

  it('stops the run of a managed task under an archived task, and archives it too', async () => {
    await seed('arch-stop-parent', { status: 'landed' })
    await seed('arch-stop-child', {
      ...managedBy('arch-stop-parent'),
      runId: 'run-arch-stop-child',
      rides: [{ id: 'run-arch-stop-child', startedAt: AT }],
    })
    const archived = post(`/api/${slug}/tasks/arch-stop-parent/archive`, {})
    await waitFor(() => received.some((m) => m.type === 'interrupt' && m.runId === 'run-arch-stop-child'))
    // The interrupt goes unanswered here, so close the ride the archive is waiting on.
    await seed('arch-stop-child', managedBy('arch-stop-parent'))
    expect((await archived).status).toBe(200)
    expect(await readdir(path.join(dataRoot, 'archived'))).toEqual(
      expect.arrayContaining(['arch-stop-parent.json', 'arch-stop-child.json']),
    )
  })

  it('stops the run of a managed task under a landed task', async () => {
    await seed('stop-parent')
    await seed('stop-child', {
      ...managedBy('stop-parent'),
      runId: 'run-stop-child',
      rides: [{ id: 'run-stop-child', startedAt: AT }],
    })
    expect((await landAsUser('stop-parent')).status).toBe(200)
    await waitFor(() => received.some((m) => m.type === 'interrupt' && m.runId === 'run-stop-child'))
    // The interrupt goes unanswered here, so close the ride the land is waiting on.
    await seed('stop-child', managedBy('stop-parent'))
  })

  it('wedges a turn of a managed task whose manager has landed, naming it', async () => {
    await seed('gate-parent', { status: 'landed' })
    await seed('gate-child', managedBy('gate-parent'))
    expect((await post(`/api/${slug}/tasks/gate-child/messages`, { message: 'go' })).status).toBe(200)
    const raw = await waitForRaw('gate-child', (r) => r.status === 'wedged')
    expect(raw.items as Raw[]).toContainEqual(
      expect.objectContaining({
        eventKind: 'wedged',
        reason: "This task can't take a turn: task gate-parent, which manages it, has landed.",
      }),
    )
    expect(asksOf(raw)).toEqual([])
    expect(startRuns('gate-child')).toEqual([])
  })

  // A flow reads its durable state as a free ride-in on start-run, and its
  // producer seeds the state-patch rev counter from what comes with it. Without
  // the revision, the server's applyStatePatch guard (`rev <= flowStateRev`)
  // would silently drop every ride's writes after the first — so the revision
  // has to reach the daemon, not just the blob. Runs first, on the daemon
  // beforeAll connected: the later tests in this block disconnect it to stage a
  // crash, and connecting a second one here would orphan a socket past teardown.
  it('rides flowState and its revision in on start-run', async () => {
    const id = 'flowstate-start'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Stateful task',
        status: 'idle',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [],
        flowState: { sessionId: 'sess-kept', phase: 'reviewing' },
        flowStateRev: 4,
      }),
    )

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const started = startRuns(id)[0] as unknown as {
      runId: string
      flowState?: Record<string, unknown>
      flowStateRev?: number
    }
    expect(started.flowState).toEqual({
      sessionId: 'sess-kept',
      phase: 'reviewing',
    })
    expect(started.flowStateRev).toBe(4)
    expect(((await readRaw(id)).rides as Raw[])[0].flow).toBe('claude')

    // Settle it: this suite holds runs open by default, and an unfinished run
    // keeps the server's reduce loop alive past teardown.
    ws.send(
      JSON.stringify({
        type: 'done',
        runId: started.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  // A start-run's idle window has to clear the Claude CLI's ~600s foreground-Bash
  // cap (see daemon/claude.ts): at or below it, the watchdog kills the run before
  // the CLI's auto-background can hand control back and re-arm the window. Runs on
  // the beforeAll daemon too, for the reason the test above gives.
  it('rides an idle window clear of the foreground-Bash cap on start-run', async () => {
    const id = 'idle-window'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Windowed task',
        status: 'idle',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [],
      }),
    )

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const started = startRuns(id)[0] as unknown as {
      runId: string
      idleTimeoutMs: number
    }
    expect(started.idleTimeoutMs).toBeGreaterThan(600_000)

    ws.send(
      JSON.stringify({
        type: 'done',
        runId: started.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  // The revival marker is one-shot: the drain that launches the reviving turn
  // takes it under the same lock that takes the queue, so the notice rides that
  // turn and nothing after it. Also runs on the beforeAll daemon, before the
  // tests that disconnect it.
  it('rides the revival marker in on start-run, once, then clears it', async () => {
    const id = 'revived-once'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Wedged task',
        status: 'wedged',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [],
      }),
    )

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const first = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
    }
    expect(first.revived).toEqual({ from: 'wedged' })
    // Already gone from the record by the time the run was handed over.
    expect((await readRaw(id)).revived).toBeUndefined()

    // Settle the first run, then send again: the second turn is an ordinary one.
    ws.send(
      JSON.stringify({
        type: 'done',
        runId: first.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'again' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 2)
    const second = startRuns(id)[1] as unknown as {
      runId: string
      revived?: RevivedMarker
    }
    expect(second.revived).toBeUndefined()

    ws.send(
      JSON.stringify({
        type: 'done',
        runId: second.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  // A relaunch usually seals the session while the run that asked for it is still
  // streaming. What that run writes afterward — live, or replayed on a reconnect —
  // belongs to the sealed session, and its failure is not the fresh session's to
  // retry. Also runs on the beforeAll daemon.
  it('ignores a sealed run’s session writes and failure', async () => {
    const id = 'sealed-mid-run'
    await seed(id, { status: 'idle' })
    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    const sealed = startRuns(id)[0].runId!

    expect(
      (await post(`/api/${slug}/tasks/${id}/relaunch`, { message: 'start over' })).status,
    ).toBe(200)
    for (const msg of [
      { type: 'session', sessionId: 'sess-sealed' },
      { type: 'turn-context', context: 'sealed context' },
      {
        type: 'state-patch',
        ops: [{ op: 'set', path: ['sessionId'], value: 'sess-sealed' }],
        rev: 1,
      },
      { type: 'done', exitCode: 1, interrupted: false, stderr: 'boom' },
    ])
      ws.send(JSON.stringify({ ...msg, runId: sealed }))

    await waitFor(() => startRuns(id).length === 2)
    const fresh = startRuns(id)[1] as unknown as {
      runId: string
      sessionId?: string
      flowState?: unknown
      prompt: string
    }
    expect(fresh.sessionId).toBeUndefined()
    expect(fresh.flowState).toBeUndefined()
    expect(fresh.prompt).toContain('start over')
    const raw = await readRaw(id)
    expect(asksOf(raw)).toEqual([])

    ws.send(
      JSON.stringify({
        type: 'done',
        runId: fresh.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  it('marks the open ride while its run waits on background work', async () => {
    const id = 'waiting-ride'
    await seed(id, { status: 'idle' })
    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    const runId = startRuns(id)[0].runId!
    const rideOf = (r: Record<string, any>) =>
      (r.rides as Record<string, any>[]).find((ride) => ride.id === runId)

    ws.send(JSON.stringify({ type: 'waiting', runId, waiting: true }))
    await waitForRaw(id, (r) => rideOf(r)?.waiting === true)
    ws.send(JSON.stringify({ type: 'waiting', runId, waiting: false }))
    await waitForRaw(id, (r) => rideOf(r)?.waiting === undefined)

    // A run stopped mid-wait closes its ride without a last waiting message.
    ws.send(JSON.stringify({ type: 'waiting', runId, waiting: true }))
    await waitForRaw(id, (r) => rideOf(r)?.waiting === true)
    ws.send(
      JSON.stringify({ type: 'done', runId, exitCode: 0, interrupted: true, stderr: '' }),
    )
    await waitForRaw(id, (r) => !r.runId)
    expect(rideOf(await readRaw(id))).not.toHaveProperty('waiting')
  })

  // The human answering supersedes the time they or the task scheduled; an await
  // is a real dependency on sibling tasks that no message cancels.
  it('a human message clears a scheduled time, keeps the await, and says both', async () => {
    const id = 'revived-paced'
    const until = new Date(Date.now() + 3_600_000).toISOString()
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Paced task',
        // Stored `riding` with no open ride IS paced — the collapsed
        // vocabulary. Both triggers armed at once, which `lander ride --after
        // --time` produces and which is the only way to watch the split.
        status: 'riding',
        scheduledFor: until,
        waitingFor: ['sibling-x'],
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
      }),
    )

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
      scheduledRide?: ScheduledRide
    }
    // The notice names the time, so scheduling it again is one actionable step
    // rather than a guess.
    expect(run.revived).toEqual({ waitingUntil: new Date(until).toLocaleString() })
    expect(run.scheduledRide).toEqual({ awaiting: ['sibling-x'] })

    const raw = await readRaw(id)
    expect(raw.scheduledFor).toBeUndefined()
    expect(raw.waitingFor).toEqual(['sibling-x'])

    ws.send(
      JSON.stringify({
        type: 'done',
        runId: run.runId,
        exitCode: 0,
        interrupted: false,
        stderr: '',
      }),
    )
    await waitForRaw(id, (r) => !r.runId)
  })

  const taskHeaders = (actor: string) => ({
    'content-type': 'application/json',
    'x-lander-task': actor,
    'x-lander-project': slug,
    'x-lander-token': `token-${actor}`,
  })
  const sendAs = (sender: string, id: string, body: Record<string, unknown>) =>
    app.request(`/api/${slug}/tasks/${id}/messages`, {
      method: 'POST',
      headers: taskHeaders(sender),
      body: JSON.stringify(body),
    })
  const patchAs = (actor: string, id: string, body: Record<string, unknown>) =>
    app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: taskHeaders(actor),
      body: JSON.stringify(body),
    })
  const finish = (runId: string, exitCode = 0) =>
    ws.send(
      JSON.stringify({ type: 'done', runId, exitCode, interrupted: false, stderr: '' }),
    )

  it('a message from another task leaves the scheduled ride, and the turn is reminded', async () => {
    const sender = 'ride-sender'
    const id = 'ride-keeper'
    const until = new Date(Date.now() + 3_600_000).toISOString()
    await seed(sender)
    await seed(id, {
      scheduledFor: until,
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
    })

    expect((await sendAs(sender, id, { message: 'report' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
      scheduledRide?: ScheduledRide
    }
    expect(run.revived).toBeUndefined()
    expect(run.scheduledRide).toEqual({ at: new Date(until).toLocaleString() })
    expect((await readRaw(id)).scheduledFor).toBe(until)

    finish(run.runId)
    await waitForRaw(id, (r) => !r.runId)
  })

  // Its first turn is the launch the time was for, so keeping the time would
  // launch it twice.
  it('a message from another task clears the time of a deferred launch it starts', async () => {
    const sender = 'launch-sender'
    const id = 'deferred-launch'
    await seed(sender)
    await seed(id, {
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
      waitingFor: ['launch-sibling'],
    })

    expect((await sendAs(sender, id, { message: 'start now' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      scheduledRide?: ScheduledRide
    }
    expect(run.scheduledRide).toBeUndefined()
    const raw = await readRaw(id)
    expect(raw.scheduledFor).toBeUndefined()
    expect(raw.waitingFor).toBeUndefined()

    finish(run.runId)
    await waitForRaw(id, (r) => !r.runId)
  })

  // Wedged by its own `lander wedge` after `lander ride`: nothing is queued
  // behind the time, so it is the task's own ride.
  it('a message from another task leaves a wedged task’s own ride', async () => {
    const sender = 'own-ride-sender'
    const id = 'own-ride-wedged'
    const until = new Date(Date.now() + 3_600_000).toISOString()
    await seed(sender)
    await seed(id, {
      status: 'wedged',
      scheduledFor: until,
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'done' }],
    })

    expect((await sendAs(sender, id, { message: 'unblocked' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
      scheduledRide?: ScheduledRide
    }
    expect(run.revived).toEqual({ from: 'wedged' })
    expect(run.scheduledRide).toEqual({ at: new Date(until).toLocaleString() })
    expect((await readRaw(id)).scheduledFor).toBe(until)

    finish(run.runId)
    await waitForRaw(id, (r) => !r.runId)
  })

  // The message drives the queued retry now, so the time it waited for would
  // only ride a second, empty turn.
  it('a message from another task clears a wedged task’s deferred retry', async () => {
    const sender = 'retry-sender'
    const id = 'deferred-retry'
    await seed(sender)
    await seed(id, {
      status: 'wedged',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
      queued: ['try again'],
      rides: [{ id: 'r0', startedAt: AT, endedAt: AT, outcome: 'error' }],
    })

    expect((await sendAs(sender, id, { message: 'status?' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)

    const run = startRuns(id)[0] as unknown as {
      runId: string
      revived?: RevivedMarker
      scheduledRide?: ScheduledRide
    }
    // Nothing lost, so nothing to schedule again.
    expect(run.revived).toEqual({ from: 'wedged' })
    expect(run.scheduledRide).toBeUndefined()
    expect((await readRaw(id)).scheduledFor).toBeUndefined()

    finish(run.runId)
    await waitForRaw(id, (r) => !r.runId)
  })

  // A `send --await` that arrives mid-turn must not fire when that turn ends:
  // the turn that reads the message is the one that answers it.
  it('fires `send --await` on the turn that reads the message', async () => {
    const sender = 'notify-sender'
    const id = 'notify-recipient'
    await seed(sender)
    await seed(id)

    expect((await sendAs(sender, id, { message: 'first' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    expect(
      (await sendAs(sender, id, { message: 'answer me', await: true })).status,
    ).toBe(200)

    // The turn already running ends without the message: nobody is notified.
    finish(startRuns(id)[0].runId!)
    await waitFor(() => startRuns(id).length === 2)
    const reading = await readRaw(id)
    expect(reading.pendingNotify).toBeUndefined()
    expect(reading.notify).toEqual([sender])

    const second = startRuns(id)[1].runId!
    finish(second)
    const answered = await waitForRaw(id, (r) => !r.runId)
    expect(answered.pendingNotify).toEqual([
      expect.objectContaining({ to: sender, rideId: second }),
    ])
    expect(answered.notify).toBeUndefined()
  })

  // A message queued mid-turn still drives a turn after that turn fails.
  it('withdraws a failed turn’s retry ask when a queued message drives the next turn', async () => {
    const sender = 'requeue-sender'
    const id = 'requeue-after-error'
    await seed(sender)
    await seed(id)

    expect((await sendAs(sender, id, { message: 'first' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    expect((await sendAs(sender, id, { message: 'follow-up' })).status).toBe(200)

    finish(startRuns(id)[0].runId!, 1)
    await waitFor(() => startRuns(id).length === 2)
    finish(startRuns(id)[1].runId!, 1)
    const raw = await waitForRaw(id, (r) => !r.runId && r.status === 'wedged')
    expect(asksOf(raw).filter((a) => a.origin === 'retry')).toHaveLength(2)
    expect(
      asksOf(raw).filter((a) => a.origin === 'retry' && a.state === 'open'),
    ).toHaveLength(1)
  })

  it('un-wedges a task whose queued message drives the turn after a failure', async () => {
    const sender = 'requeue-revive-sender'
    const id = 'requeue-revive'
    await seed(sender)
    await seed(id)

    expect((await sendAs(sender, id, { message: 'first' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    expect((await sendAs(sender, id, { message: 'follow-up' })).status).toBe(200)

    finish(startRuns(id)[0].runId!, 1)
    await waitFor(() => startRuns(id).length === 2)
    expect((startRuns(id)[1] as { revived?: unknown }).revived).toEqual({ from: 'wedged' })
    finish(startRuns(id)[1].runId!)
    const raw = await waitForRaw(id, (r) => !r.runId)
    expect(raw.status).toBe('riding')
    expect(raw.revived).toBeUndefined()
    const events = (raw.items as Record<string, unknown>[])
      .filter((i) => i.kind === 'event')
      .map((i) => i.eventKind)
    expect(events).toEqual(expect.arrayContaining(['wedged', 'unwedged']))
  })

  // Runs before the crash test, which disconnects the shared daemon.
  it('a user PATCH interrupt wedges without a retry ask (semantics unchanged)', async () => {
    const id = 'kill-user-interrupt'
    await seed(id)
    answerInterrupt = true

    // Drive a turn; the daemon holds the run open, so the task is riding with a runId.
    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    // runTurn writes riding + runId before handing off the run.
    await waitForRaw(id, (raw) => !!raw.runId)

    // The human wedges the riding task from the UI: it interrupts the run, the
    // daemon answers a clean interrupted done, and the ride closes — no retry ask.
    const res = await app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ status: 'wedged' }),
    })
    expect(res.status).toBe(200)
    const raw = await waitForRaw(id, (r) => !r.runId)
    expect(raw.status).toBe('wedged')
    expect(raw.retry).toBeUndefined()
    expect(asksOf(raw).some((a) => a.origin === 'retry')).toBe(false)
    answerInterrupt = false
  })

  // Pacing is the same interrupt without leaving the riding/paced superstate:
  // the PATCH answers once the ride has closed, so it serves back as paced.
  it('a user PATCH to paced interrupts the run and stays riding', async () => {
    const id = 'kill-user-pace'
    await seed(id)
    answerInterrupt = true

    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    await waitForRaw(id, (raw) => !!raw.runId)

    const res = await app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ status: 'paced' }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as Raw).status).toBe('paced')
    const raw = await waitForRaw(id, (r) => !r.runId)
    expect(raw.status).toBe('riding')
    expect((raw.rides as Raw[]).at(-1)?.outcome).toBe('interrupted')
    expect(asksOf(raw).some((a) => a.origin === 'retry')).toBe(false)
    answerInterrupt = false
  })

  // A task that wedges itself keeps its run until the process exits, and Claude
  // keeps that process alive while background work it started is still running.
  // One pace must stop it, not just clear the wedge.
  it('a user PATCH to paced interrupts a run the task wedged itself during', async () => {
    const id = 'kill-self-wedged-pace'
    await seed(id)

    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    const runId = (await waitForRaw(id, (raw) => !!raw.runId)).runId

    const wedge = await patchAs(id, id, { status: 'wedged' })
    expect(wedge.status).toBe(200)
    const wedged = await readRaw(id)
    expect(wedged.status).toBe('wedged')
    expect(wedged.runId).toBe(runId)

    // Interrupts went unanswered until now, so one sent for the wedge would
    // have left the run open and would show up below as a second interrupt.
    answerInterrupt = true
    const pace = await app.request(`/api/${slug}/tasks/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-lander-ui-token': UI_TOKEN },
      body: JSON.stringify({ status: 'paced' }),
    })
    expect(pace.status).toBe(200)
    const raw = await waitForRaw(id, (r) => !r.runId)
    expect(received.filter((m) => m.type === 'interrupt' && m.runId === runId)).toHaveLength(1)
    expect(raw.status).toBe('riding')
    expect((raw.rides as Raw[]).at(-1)?.outcome).toBe('interrupted')
  })

  it('a parent task PATCH to paced interrupts its riding child, while an unrelated task does not', async () => {
    const parentId = 'pace-parent'
    const otherId = 'pace-unrelated'
    const childId = 'pace-child'
    await seed(parentId)
    await seed(otherId)
    await seed(childId, { spawnedBy: parentId, spawnedByProject: slug })

    expect((await post(`/api/${slug}/tasks/${childId}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(childId).length === 1)
    const runId = (await waitForRaw(childId, (raw) => !!raw.runId)).runId

    const refused = await patchAs(otherId, childId, { status: 'paced' })
    expect(refused.status).toBe(403)
    expect(received.filter((m) => m.type === 'interrupt' && m.runId === runId)).toHaveLength(0)

    answerInterrupt = true
    const paced = await patchAs(parentId, childId, { status: 'paced' })
    expect(paced.status).toBe(200)
    expect(((await paced.json()) as Raw).status).toBe('paced')
    const raw = await waitForRaw(childId, (r) => !r.runId)
    expect(received.filter((m) => m.type === 'interrupt' && m.runId === runId)).toHaveLength(1)
    expect(raw.status).toBe('riding')
    expect((raw.rides as Raw[]).at(-1)?.outcome).toBe('interrupted')
    answerInterrupt = false
  })

  // The two tests below wait on the server's reconnect grace, and that wait is
  // usually instant but sometimes real. killDaemon fakes the clock so it can
  // expire the grace immediately — but reconcileGrace refuses to replace a timer
  // that is already armed (`if (graceTimer) return`), and an open run channel
  // with no live owner, left behind by any earlier suite in this file, keeps one
  // armed on the REAL clock. When that happens there is no fake timer to advance
  // and the grace genuinely takes its full 15 seconds.
  //
  // So both carry a budget that can absorb it. Measured: ~2.6s for the whole file
  // normally, ~16s when a stale timer forces the real wait. Trimming them back to
  // the 5s default reintroduces an intermittent failure that presents as an
  // unrelated timeout rather than as anything to do with the grace.
  it('crashes a run whose daemon vanished into a retry-ask wedge, and answering retries', async () => {
    const id = 'kill-platform'
    await seed(id)

    // Drive a turn; the daemon holds the run open (never a done).
    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    await waitForRaw(id, (raw) => !!raw.runId)

    // Past the grace, the run is unowned → crashed. reduceRunWs folds that in.
    await killDaemon()

    const raw = await waitForRaw(id, (r) => r.status === 'wedged', 25_000)
    expect(raw.status).toBe('wedged')
    // The ride closed as an error (a platform kill, not a user interrupt).
    expect((raw.rides as Raw[]).at(-1)?.outcome).toBe('error')
    // Nothing streamed, and nothing is written in the agent's voice on its
    // behalf: the ask prompt is the kill's record.
    const flow = ((raw.items as Raw[]) ?? []).filter(
      (i) => i.kind === 'message' && i.role === 'flow',
    )
    expect(flow).toEqual([])
    // Wedged with a platform-kill retry ask naming the cause; nothing streamed, so
    // the turn is uncommitted and the ask offers a single Resend.
    const ask = asksOf(raw).find((a) => a.origin === 'retry')
    expect(ask).toBeTruthy()
    expect(ask!.prompt).toBe(KILL_PROMPT)
    expect(raw.retry).toMatchObject({ committed: false, prompts: ['go'] })

    // Answering the retry re-drives: the un-received prompt is re-queued and the
    // task goes riding (the retry stash is consumed).
    const { res: answered, writes } = await writesDuring(id, () =>
      post(`/api/${slug}/tasks/${id}/asks/${String(ask!.id)}/answer`, {
        optionId: 'retry-now',
      }),
    )
    expect(answered.status).toBe(200)
    // Read off what the answer committed: the drain empties the queue as it
    // takes it, and the crashed turn is still writing this record besides.
    expect(writes.map((w) => w.queued)).toContainEqual(['go'])
    const after = await readRaw(id)
    expect(after.status).toBe('riding')
    expect(after.retry).toBeUndefined()
  }, 30_000)

  // A kill that lands mid-reply leaves the streamed text standing, so there's no
  // empty turn to fill and no synthetic error line — the ask's prompt carries the
  // record on its own (buildTimeline keeps rendering it once the form is gone).
  it('leaves a mid-reply kill to the ask prompt, with no error line over the streamed text', async () => {
    const id = 'kill-streamed'
    await seed(id)
    await connectDaemon()

    expect((await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status).toBe(200)
    await waitFor(() => startRuns(id).length === 1)
    const raw0 = await waitForRaw(id, (r) => !!r.runId)

    // The turn streams a partial reply, then the daemon vanishes before its done.
    ws.send(
      JSON.stringify({
        type: 'update',
        runId: String(raw0.runId),
        seq: 1,
        steps: [],
        finalText: 'partial reply',
        usageChanged: false,
      }),
    )
    await waitForRaw(id, (r) =>
      ((r.items as Raw[]) ?? []).some((i) => i.text === 'partial reply'),
    )
    await killDaemon()

    const raw = await waitForRaw(id, (r) => r.status === 'wedged', 25_000)
    // The streamed text stands alone: no error line appended over it, and none
    // written into it.
    const flow = ((raw.items as Raw[]) ?? []).filter(
      (i) => i.kind === 'message' && i.role === 'flow',
    )
    expect(flow.map((i) => i.text)).toEqual(['partial reply'])
    // Text streamed, so the turn counts as committed: the ask offers a nudge
    // rather than a re-send, and its prompt is the kill's record.
    expect(raw.retry).toMatchObject({ committed: true })
    const ask = asksOf(raw).find((a) => a.origin === 'retry')
    expect(ask!.prompt).toBe(KILL_PROMPT)
    expect((ask!.form as { options: Raw[] }).options[0].label).toBe('Try again')

    // Answering settles the form but must not erase the prompt — it's the only
    // account of the kill the conversation has.

    const answer = await post(
      `/api/${slug}/tasks/${id}/asks/${String(ask!.id)}/answer`,
      { optionId: 'retry-now' },
    )
    expect(answer.status).toBe(200)
    const settled = asksOf(await readRaw(id)).find((a) => a.origin === 'retry')!
    expect(settled.state).toBe('answered')
    expect(settled.prompt).toBe(KILL_PROMPT)
  }, 30_000)

  // The same kill found on a reattach rather than watched live: the server comes
  // up holding a tracked run and no daemon claims it, because the daemon went
  // down with it — a whole-stack restart. The prompt must say that, not blame the
  // daemon alone. A message drives the task, whose reattach is the `resume` path.
  it('names a restart when a reattached run is never claimed', async () => {
    const id = 'kill-restart'
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        flow: 'claude',
        title: 'Kill task',
        status: 'riding',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [{ id: 'r-restart', startedAt: AT }],
        runId: 'run-kill-restart',
        runCursor: 0,
      }),
    )

    // The run has no owner whatever the daemon's state, so the reattach arms the
    // grace; advance it on a fake clock until the crash lands.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let raw: Raw
    try {
      const posted = post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })
      const deadline = Date.now() + 10_000
      do {
        await vi.advanceTimersByTimeAsync(30_000)
        await new Promise((r) => setImmediate(r))
        raw = await readRaw(id)
      } while (
        !asksOf(raw).some((a) => a.origin === 'retry') &&
        Date.now() < deadline
      )
      expect((await posted).status).toBe(200)
    } finally {
      vi.useRealTimers()
    }
    // The queued 'go' drives a turn as soon as the crash wedges the task, so the
    // wedge shows in the record's events and retry ask, not its status.
    expect(raw.items as Record<string, unknown>[]).toContainEqual(
      expect.objectContaining({ kind: 'event', eventKind: 'wedged' }),
    )
    const ask = asksOf(raw).find((a) => a.origin === 'retry')
    expect(ask!.prompt).toBe(RESTART_PROMPT)
    closeRunChannel('run-kill-restart')
  }, 30_000)
})

// C6's dispatch gate, end to end over a real attachDaemonServer. The invariant:
// a task is never dispatched to a daemon that hasn't announced its flow. The
// failure it prevents is the silent one — a task whose flow the daemon lacks
// running as claude and executing the prompt anyway.
describe('flow dispatch gate', () => {
  let http: Server
  let ws: WebSocket
  const received: Record<string, unknown>[] = []

  const waitFor = async (pred: () => boolean, ms = 3000): Promise<void> => {
    const start = Date.now()
    while (Date.now() - start < ms) {
      if (pred()) return
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error('waitFor timed out')
  }
  const readRaw = async (id: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(path.join(tasksDir, `${id}.json`), 'utf8'))
  const waitForRaw = async (
    id: string,
    pred: (raw: Record<string, unknown>) => boolean,
    ms = 5000,
  ): Promise<Record<string, unknown>> => {
    const start = Date.now()
    let last: Record<string, unknown> | undefined
    while (Date.now() - start < ms) {
      last = await readRaw(id)
      if (pred(last)) return last
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error(`waitForRaw timed out; last status=${String(last?.status)}`)
  }

  async function seed(id: string, fields: Record<string, unknown>): Promise<void> {
    await writeFile(
      path.join(tasksDir, `${id}.json`),
      JSON.stringify({
        id,
        title: 'Gate task',
        status: 'paced',
        createdAt: AT,
        updatedAt: AT,
        shape: 2,
        items: [],
        rides: [],
        ...fields,
      }),
    )
  }

  // Announce exactly `flows`, so the gate has something real to disagree with.
  async function connect(flows: string[]): Promise<void> {
    const port = (http.address() as AddressInfo).port
    ws = new WebSocket(`ws://localhost:${port}/daemon?token=${UI_TOKEN}`)
    await new Promise<void>((resolve, reject) => {
      ws.on('error', reject)
      ws.on('open', () => resolve())
    })
    ws.on('message', (d) => received.push(JSON.parse(d.toString())))
    ws.send(
      JSON.stringify({
        type: 'register',
        projects: [{ slug }],
        draining: false,
        runs: [],
        flows: flows.map((name) => ({
          scope: 'bundled',
          meta: {
            api: 1,
            name,
            description: name,
            driver: true,
            capabilities: {
              worktrees: false,
              grants: { task: false, project: false },
              usageSnapshot: false,
              rateLimitRetry: false,
              reportsCost: false,
            },
          },
        })),
      }),
    )
    await waitFor(() => daemonServes(slug))
  }

  beforeAll(async () => {
    // Created lazily by task creation elsewhere in this file, so seed() alone
    // can't rely on it (notably when this describe runs under a -t filter).
    await mkdir(tasksDir, { recursive: true })
    http = createServer()
    attachDaemonServer(http, { token: UI_TOKEN })
    await new Promise<void>((r) => http.listen(0, r))
  })

  afterAll(async () => {
    ws?.close()
    await new Promise<void>((r) => http.close(() => r()))
  })

  // Run channels are module state shared by every suite in this file, and an
  // open one with no live owner keeps the reconnect-grace timer armed — see the
  // note on the platform-kill suite's afterEach.
  afterEach(() => {
    for (const m of received)
      if (m.type === 'start-run' && m.runId) closeRunChannel(String(m.runId))
    received.length = 0
  })

  // Other suites in this file share the server process and can be driving their
  // own tasks, so every assertion here is scoped to OUR taskId.
  const startRunFor = (id: string): Record<string, unknown> | undefined =>
    received.find((m) => m.type === 'start-run' && m.taskId === id)

  it('wedges a task whose flow the daemon never announced', async () => {
    await connect(['claude', 'codex'])
    const id = 'gate-unknown'
    await seed(id, { flow: 'example-flow' })

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)

    const raw = await waitForRaw(id, (r) => r.status === 'wedged')
    // It wedged with a named cause rather than running as something else. The
    // retry ask carries the cause alone: no agent ran, so nothing is written in
    // its voice.
    const items = raw.items as Record<string, unknown>[]
    expect(items.filter((i) => i.kind === 'message' && i.role === 'flow')).toEqual([])
    const ask = items.find((i) => i.kind === 'ask' && i.origin === 'retry')
    expect(ask?.prompt).toBe(
      "The connected daemon does not provide the 'example-flow' flow; available: claude, codex.",
    )
    // And crucially: nothing was dispatched for this task.
    expect(startRunFor(id)).toBeUndefined()
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)

  it('dispatches an announced non-legacy flow with `flow` and no `agent`', async () => {
    await connect(['claude', 'codex', 'example-flow'])
    const id = 'gate-announced'
    await seed(id, { flow: 'example-flow', flowConfig: { dryRun: true } })

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)

    await waitFor(() => !!startRunFor(id))
    const start = startRunFor(id)!
    expect(start.flow).toBe('example-flow')
    // No `agent`: an old daemon must not be able to read this as a claude run.
    expect(start.agent).toBeUndefined()
    expect(start.flowConfig).toEqual({ dryRun: true })
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)

  it('serves the project’s flows with the list, as announced now', async () => {
    clearAnnouncedFlows()
    const flows = async () =>
      ((await (await app.request(`/api/${slug}/tasks?view=summary`)).json()) as {
        flows: { name: string; capabilities: { grants: unknown } }[]
      }).flows
    expect(await flows()).toEqual([])

    await connect(['claude', 'codex', 'example-flow'])
    const announced = await flows()
    expect(announced.map((f) => f.name)).toEqual(['claude', 'codex', 'example-flow'])
    expect(announced.find((f) => f.name === 'claude')?.capabilities.grants).toEqual({
      task: false,
      project: false,
    })
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)

  it('dispatches a legacy task whose only provider field is agent when its flow is announced', async () => {
    await connect(['claude', 'codex'])
    const id = 'gate-legacy'
    await seed(id, { agent: 'codex' })

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)

    await waitFor(() => !!startRunFor(id))
    const start = startRunFor(id)!
    expect(start.flow).toBe('codex')
    expect(start.agent).toBeUndefined()
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)

  it('wedges a legacy task when the daemon announced nothing', async () => {
    await connect([])
    const id = 'gate-legacy-noannounce'
    await seed(id, { agent: 'claude' })

    expect(
      (await post(`/api/${slug}/tasks/${id}/messages`, { message: 'go' })).status,
    ).toBe(200)

    const raw = await waitForRaw(id, (r) => r.status === 'wedged')
    const items = raw.items as Record<string, unknown>[]
    const ask = items.find((i) => i.kind === 'ask' && i.origin === 'retry')
    expect(ask?.prompt).toBe(
      "The connected daemon does not provide the 'claude' flow; available: (none).",
    )
    expect(startRunFor(id)).toBeUndefined()
    ws.close()
    await waitFor(() => !daemonConnected())
  }, 20_000)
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

describe('POST /api/:project/tasks/:id/seen and /unread', () => {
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
