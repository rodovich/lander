// The durable attachment blob store (server side). Each attachment persists as a
// `<id>` blob file plus an `<id>.json` metadata sidecar in the project's
// attachmentsDir. Kept free of the server's HTTP wiring so it can be unit-tested
// against a temp dir; index.ts binds these to the endpoints.
//
// The store is append-only: every id is referenced from conversation history, and
// a message's record of the bytes it carried must not change under it.

import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { ReadableStream as NodeReadableStream } from 'node:stream/web'

// The public shape shared by the message record, the daemon manifest, and
// `lander attachment ls`. Just enough to identify and size a file — never the bytes.
export type Attachment = { id: string; name: string; mime: string; size: number }

// A per-file bound on storage use: the store is append-only, so nothing ever
// reclaims an oversized file.
export const MAX_ATTACHMENT_BYTES = 128 * 1024 * 1024

// A path-safe attachment id: same closed alphabet as a task id (no `/`, `.`), so
// it can be a filename segment on both the server store and the daemon-local dir.
const ATTACHMENT_ID = /^[A-Za-z0-9_-]{1,64}$/
export function isAttachmentId(id: unknown): id is string {
  return typeof id === 'string' && ATTACHMENT_ID.test(id)
}

// Strip a client-supplied filename down to a safe, display-only basename: drop
// any directory components and control chars, cap the length. The name is never
// used to build a store path (the id is), so this is purely cosmetic hygiene.
export function sanitizeName(name: unknown): string {
  const base = typeof name === 'string' ? path.basename(name) : ''
  // Drop ASCII control characters (incl. NUL/newlines); path.basename already
  // stripped any directory components.
  const cleaned = [...base]
    .filter((ch) => {
      const code = ch.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join('')
    .trim()
  return (cleaned || 'file').slice(0, 255)
}

function metaFile(dir: string, id: string): string {
  return path.join(dir, `${id}.json`)
}
function blobFile(dir: string, id: string): string {
  return path.join(dir, id)
}

export class AttachmentTooLargeError extends Error {
  constructor() {
    super(`upload exceeds the ${MAX_ATTACHMENT_BYTES}-byte limit`)
    this.name = 'AttachmentTooLargeError'
  }
}

// Callers map AttachmentTooLargeError to a 413. The sidecar is written last
// because readAttachmentMeta is the store's existence check: until it lands, a
// partly written blob is unreachable.
export async function saveAttachment(
  attachmentsDir: string,
  input: {
    name: unknown
    mime: unknown
    body: Iterable<Uint8Array> | AsyncIterable<Uint8Array>
  },
): Promise<Attachment> {
  const id = randomUUID()
  const blob = blobFile(attachmentsDir, id)
  let size = 0
  await mkdir(attachmentsDir, { recursive: true })
  try {
    await pipeline(
      input.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        for await (const chunk of chunks) {
          size += chunk.byteLength
          if (size > MAX_ATTACHMENT_BYTES) throw new AttachmentTooLargeError()
          yield chunk
        }
      },
      createWriteStream(blob),
    )
  } catch (e) {
    await rm(blob, { force: true })
    throw e
  }
  const meta: Attachment = {
    id,
    name: sanitizeName(input.name),
    mime:
      typeof input.mime === 'string' && input.mime.trim()
        ? input.mime.trim().slice(0, 255)
        : 'application/octet-stream',
    size,
  }
  await writeFile(metaFile(attachmentsDir, id), JSON.stringify(meta, null, 2))
  return meta
}

// Read an attachment's metadata sidecar, or null if it's missing/unreadable —
// the existence probe the endpoints and message-association path use to reject
// unknown ids.
export async function readAttachmentMeta(
  attachmentsDir: string,
  id: string,
): Promise<Attachment | null> {
  if (!isAttachmentId(id)) return null
  try {
    const raw = await readFile(metaFile(attachmentsDir, id), 'utf8')
    return JSON.parse(raw) as Attachment
  } catch {
    return null
  }
}

// Serves the GET download endpoint. The file opens on the first read, so a
// response that is dropped unread (a HEAD request, or a client gone before the
// body starts) holds no descriptor.
export function openAttachment(
  attachmentsDir: string,
  id: string,
): ReadableStream<Uint8Array> | null {
  if (!isAttachmentId(id)) return null
  const file = blobFile(attachmentsDir, id)
  async function* read() {
    yield* createReadStream(file)
  }
  return NodeReadableStream.from(read()) as ReadableStream<Uint8Array>
}

