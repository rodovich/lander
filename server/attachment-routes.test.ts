import { readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AT,
  UI_TOKEN,
  app,
  dataRoot,
  post,
  slug,
  tasksDir,
} from './test-server'

function postFile(
  route: string,
  file: { name: string; type: string; bytes: Uint8Array },
  headers: Record<string, string> = { 'x-lander-ui-token': UI_TOKEN },
): Promise<Response> {
  return Promise.resolve(
    app.request(`/api/${slug}${route}?name=${encodeURIComponent(file.name)}`, {
      method: 'POST',
      headers: { 'content-type': file.type, ...headers },
      body: file.bytes as BodyInit,
    }),
  )
}

describe('attachments', () => {
  const upload = (
    file: { name: string; type: string; bytes: Uint8Array },
    headers?: Record<string, string>,
  ) => postFile('/attachments', file, headers)

  it('uploads a file and streams it back with its mime', async () => {
    const bytes = new TextEncoder().encode('a,b\n1,2\n')
    const res = await upload({ name: 'data.csv', type: 'text/csv', bytes })
    expect(res.status).toBe(201)
    const { attachment } = (await res.json()) as {
      attachment: { id: string; name: string; mime: string; size: number }
    }
    expect(attachment).toMatchObject({
      name: 'data.csv',
      mime: 'text/csv',
      size: bytes.byteLength,
    })

    const dl = await app.request(`/api/${slug}/attachments/${attachment.id}`, {
      headers: { 'x-lander-ui-token': UI_TOKEN },
    })
    expect(dl.status).toBe(200)
    expect(dl.headers.get('content-type')).toBe('text/csv')
    expect(dl.headers.get('content-length')).toBe(String(bytes.byteLength))
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(bytes)
  })

  it('refuses a declared over-size upload with a 413', async () => {
    const res = await upload(
      { name: 'big.bin', type: 'application/octet-stream', bytes: new Uint8Array([1]) },
      { 'x-lander-ui-token': UI_TOKEN, 'content-length': String(1024 ** 3) },
    )
    expect(res.status).toBe(413)
  })

  it('rejects an anonymous upload', async () => {
    const res = await upload(
      { name: 'x', type: 'text/plain', bytes: new Uint8Array([1]) },
      {},
    )
    expect(res.status).toBe(401)
  })

  it('rejects an anonymous download', async () => {
    const { attachment } = (await (
      await upload({ name: 'x', type: 'text/plain', bytes: new Uint8Array([1]) })
    ).json()) as { attachment: { id: string } }
    const res = await app.request(`/api/${slug}/attachments/${attachment.id}`)
    expect(res.status).toBe(403)
  })

  it('404s an unknown attachment id', async () => {
    const res = await app.request(`/api/${slug}/attachments/nope`, {
      headers: { 'x-lander-ui-token': UI_TOKEN },
    })
    expect(res.status).toBe(404)
  })

  it('associates uploaded attachments with a deferred message (no drive)', async () => {
    const { attachment } = (await (
      await upload({ name: 'p.png', type: 'image/png', bytes: new Uint8Array([1, 2]) })
    ).json()) as { attachment: { id: string } }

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
      attachments: [attachment.id],
    })
    expect(res.status).toBe(200)
    const raw = JSON.parse(
      await readFile(path.join(tasksDir, `${pacedId}.json`), 'utf8'),
    )
    expect(raw.scheduledMessages[0].attachments).toHaveLength(1)
    expect(raw.scheduledMessages[0].attachments[0].id).toBe(attachment.id)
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

  const attach = (
    id: string,
    file: { name: string; type: string; bytes: Uint8Array },
    opts: { headers?: Record<string, string> } = {},
  ) => postFile(`/tasks/${id}/attachments`, file, opts.headers)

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

  it('404s an unknown task', async () => {
    const missing = await attach('no-such-task', {
      name: 'x.txt',
      type: 'text/plain',
      bytes: new Uint8Array([1]),
    })
    expect(missing.status).toBe(404)
  })
})
