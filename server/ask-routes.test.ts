import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AT,
  UI_TOKEN,
  app,
  post,
  slug,
  tasksDir,
  writesDuring,
} from './test-server'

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
