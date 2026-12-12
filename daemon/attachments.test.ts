import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  materializeAttachments,
  buildManifestBlock,
  taskFilesDir,
  isImage,
} from './attachments'
import type { AttachmentRef } from '../server/protocol'

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'lander-daemon-attach-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

const ref = (over: Partial<AttachmentRef> = {}): AttachmentRef => ({
  id: 'id1',
  name: 'data.csv',
  mime: 'text/csv',
  size: 3,
  ...over,
})

describe('materializeAttachments', () => {
  it('fetches missing blobs and lists the local image path in the prompt', async () => {
    const fetchBody = vi.fn(async (r: AttachmentRef) => [
      new TextEncoder().encode(`bytes-of-${r.id}`),
    ])
    const out = await materializeAttachments({
      filesDir: dir,
      attachments: [ref(), ref({ id: 'img1', name: 'p.png', mime: 'image/png' })],
      fetchBody,
    })
    expect(fetchBody).toHaveBeenCalledTimes(2)
    // Blobs written at <dir>/<id>.
    expect(await readFile(path.join(dir, 'id1'), 'utf8')).toBe('bytes-of-id1')
    expect(await readFile(path.join(dir, 'img1'), 'utf8')).toBe('bytes-of-img1')
    expect(out.manifestBlock).toContain(path.join(dir, 'img1'))
    expect(out.filesDir).toBe(dir)
    expect(out.manifestBlock).toContain('data.csv')
  })

  it('does not re-fetch a blob already on disk (cached across turns)', async () => {
    await writeFile(path.join(dir, 'id1'), 'already-here')
    const fetchBody = vi.fn(async () => [new Uint8Array([0])])
    await materializeAttachments({
      filesDir: dir,
      attachments: [ref()],
      fetchBody,
    })
    expect(fetchBody).not.toHaveBeenCalled()
    expect(await readFile(path.join(dir, 'id1'), 'utf8')).toBe('already-here')
  })

  it('re-fetches on the next turn after a fetch fails midway', async () => {
    async function* cutOff() {
      yield new TextEncoder().encode('first half')
      throw new Error('connection reset')
    }
    await expect(
      materializeAttachments({
        filesDir: dir,
        attachments: [ref()],
        fetchBody: async () => cutOff(),
      }),
    ).rejects.toThrow('connection reset')

    await materializeAttachments({
      filesDir: dir,
      attachments: [ref()],
      fetchBody: async () => [new TextEncoder().encode('whole')],
    })
    expect(await readFile(path.join(dir, 'id1'), 'utf8')).toBe('whole')
  })

  it('unions manifest.json across turns, keyed by id', async () => {
    const fetchBody = async () => [new Uint8Array([1])]
    await materializeAttachments({
      filesDir: dir,
      attachments: [ref({ id: 'a' })],
      fetchBody,
    })
    await materializeAttachments({
      filesDir: dir,
      attachments: [ref({ id: 'b', name: 'b.txt', mime: 'text/plain' })],
      fetchBody,
    })
    const manifest = JSON.parse(
      await readFile(path.join(dir, 'manifest.json'), 'utf8'),
    ) as AttachmentRef[]
    expect(manifest.map((m) => m.id).sort()).toEqual(['a', 'b'])
  })
})

describe('refreshManifest run stamping', () => {
  it('stamps this run on new rows and leaves an earlier row’s run alone', async () => {
    const fetchBody = async () => [new Uint8Array([1])]
    await materializeAttachments({
      filesDir: dir,
      attachments: [ref({ id: 'a', name: 'a.txt' })],
      fetchBody,
      run: 'ride-1',
    })
    await materializeAttachments({
      filesDir: dir,
      attachments: [ref({ id: 'a', name: 'a.txt' }), ref({ id: 'b', name: 'b.txt' })],
      fetchBody,
      run: 'ride-2',
    })
    const manifest = JSON.parse(
      await readFile(path.join(dir, 'manifest.json'), 'utf8'),
    ) as { id: string; run?: string }[]
    // `a` arrived on ride-1 and keeps it even though ride-2 re-listed it; the
    // row belongs to the turn it arrived on.
    expect(manifest.find((m) => m.id === 'a')?.run).toBe('ride-1')
    expect(manifest.find((m) => m.id === 'b')?.run).toBe('ride-2')
  })
})

describe('buildManifestBlock', () => {
  it('is empty when there are no attachments', () => {
    expect(buildManifestBlock(dir, [])).toBe('')
  })

  it('lists image paths and attachment commands without choosing a provider tool', () => {
    const block = buildManifestBlock(
      dir,
      [ref({ id: 'img', name: 'p.png', mime: 'image/png' })],
    )
    expect(block).toContain('image-viewing tool')
    expect(block).toContain(path.join(dir, 'img'))
    expect(block).toContain('lander attachment cat')
    expect(block).toContain('lander attachment put')
    expect(block).not.toContain('already attached to your vision')
    expect(block).not.toContain('Read tool')
  })
})

describe('helpers', () => {
  it('taskFilesDir keys by project + task', () => {
    expect(taskFilesDir('/root', 'proj', 't1')).toBe(
      path.join('/root', 'proj', 't1'),
    )
  })
  it('isImage matches image/* mimes only', () => {
    expect(isImage('image/png')).toBe(true)
    expect(isImage('text/csv')).toBe(false)
  })
})
