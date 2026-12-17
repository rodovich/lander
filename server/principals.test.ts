import {
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AT,
  UI_TOKEN,
  app,
  createTask,
  dataRoot,
  post,
  readTaskField,
  secondSlug,
  secondTasksDir,
  settled,
  slug,
  tasksDir,
} from './test-server'

// The privileged paths, sorted by who is asking (resolvePrincipal). Widening a
// task's tool sandbox is the human's call, and a task stays inside its own
// project. Most cases are stated as the refusal rather than the permission,
// because the refusals are what keep a task inside the sandbox it was given: a
// gate that silently stopped denying would still pass every test written from
// the allowed side.
describe('privileged paths by principal', () => {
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
      'messages', 'asks', 'asks/ask-1/answer', 'allow', 'seen', 'unread', 'star',
      'attachments'].map((route) => ['POST', `/tasks/auth-target/${route}`]),
    ['POST', '/attachments'],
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
