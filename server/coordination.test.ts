import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { projectSlug } from './projects'
import { MAX_ACTION_TEXT } from './task-actions'
import {
  AT,
  app,
  createTask,
  post,
  secondSlug,
  secondTasksDir,
  settled,
  slug,
  tasksDir,
  writesDuring,
} from './test-server'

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
