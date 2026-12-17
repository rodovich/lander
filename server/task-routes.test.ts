import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { projectSlug } from './projects'
import {
  AT,
  app,
  createTask,
  drained,
  post,
  projectDir,
  readTaskField,
  slug,
  tasksDir,
} from './test-server'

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
