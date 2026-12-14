import { mkdtemp, readdir, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  saveAttachment,
  readAttachmentMeta,
  openAttachment,
  sanitizeName,
  isAttachmentId,
  AttachmentTooLargeError,
  MAX_ATTACHMENT_BYTES,
} from './attachments'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'lander-attach-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

async function fdsOpenedSince(before: string[]): Promise<string[]> {
  return (await readdir('/dev/fd')).filter((fd) => !before.includes(fd))
}

describe('saveAttachment', () => {
  it('persists a blob + metadata sidecar and returns the ref', async () => {
    const bytes = new TextEncoder().encode('a,b,c\n1,2,3\n')
    const meta = await saveAttachment(dir, {
      name: 'data.csv',
      mime: 'text/csv',
      body: [bytes.subarray(0, 5), bytes.subarray(5)],
    })
    expect(meta).toMatchObject({
      name: 'data.csv',
      mime: 'text/csv',
      size: bytes.byteLength,
    })
    expect(isAttachmentId(meta.id)).toBe(true)

    // Blob is the raw bytes at <dir>/<id>; sidecar is the JSON meta.
    const blob = await readFile(path.join(dir, meta.id))
    expect(new Uint8Array(blob)).toEqual(bytes)
    const sidecar = JSON.parse(
      await readFile(path.join(dir, `${meta.id}.json`), 'utf8'),
    )
    expect(sidecar).toEqual(meta)
  })

  it('defaults a missing/blank mime to application/octet-stream', async () => {
    const meta = await saveAttachment(dir, {
      name: 'thing',
      mime: '',
      body: [new Uint8Array([1, 2, 3])],
    })
    expect(meta.mime).toBe('application/octet-stream')
  })

  it('rejects an over-size upload and leaves nothing behind', async () => {
    const chunk = new Uint8Array(1024 * 1024)
    async function* oversized() {
      for (let sent = 0; sent <= MAX_ATTACHMENT_BYTES; sent += chunk.byteLength)
        yield chunk
    }
    await expect(
      saveAttachment(dir, { name: 'big.bin', mime: '', body: oversized() }),
    ).rejects.toBeInstanceOf(AttachmentTooLargeError)
    expect(await readdir(dir)).toEqual([])
  })
})

describe('readAttachmentMeta / openAttachment', () => {
  it('round-trips a saved attachment', async () => {
    const bytes = new Uint8Array([9, 8, 7])
    const meta = await saveAttachment(dir, {
      name: 'x.bin',
      mime: 'application/octet-stream',
      body: [bytes],
    })
    expect(await readAttachmentMeta(dir, meta.id)).toEqual(meta)
    const stream = openAttachment(dir, meta.id)!
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(bytes)
  })

  it('opens no file for a download nobody reads', async () => {
    const meta = await saveAttachment(dir, {
      name: 'x.bin',
      mime: 'application/octet-stream',
      body: [new Uint8Array([1])],
    })
    const before = await readdir('/dev/fd')
    const stream = openAttachment(dir, meta.id)
    expect(stream).not.toBeNull()
    expect(await fdsOpenedSince(before)).toEqual([])
  })

  it('closes the file when a download is cancelled partway', async () => {
    const meta = await saveAttachment(dir, {
      name: 'x.bin',
      mime: 'application/octet-stream',
      body: [new Uint8Array(1024 * 1024)],
    })
    const before = await readdir('/dev/fd')
    const reader = openAttachment(dir, meta.id)!.getReader()
    expect((await reader.read()).done).toBe(false)
    await reader.cancel()
    await vi.waitFor(async () => expect(await fdsOpenedSince(before)).toEqual([]))
  })

  it('returns null metadata for an unknown id', async () => {
    expect(await readAttachmentMeta(dir, 'does-not-exist')).toBeNull()
  })

  it('returns null for a path-unsafe id rather than reading outside the dir', async () => {
    expect(isAttachmentId('../secret')).toBe(false)
    expect(await readAttachmentMeta(dir, '../secret')).toBeNull()
    expect(openAttachment(dir, '../secret')).toBeNull()
  })
})

describe('sanitizeName', () => {
  it('drops directory components, keeping the basename', () => {
    expect(sanitizeName('/etc/passwd')).toBe('passwd')
    expect(sanitizeName('../../x.png')).toBe('x.png')
  })
  it('falls back to "file" for an empty/non-string name', () => {
    expect(sanitizeName('')).toBe('file')
    expect(sanitizeName(undefined)).toBe('file')
    expect(sanitizeName(42)).toBe('file')
  })
})
