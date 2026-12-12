import { afterEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const BIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const LANDER_BIN = path.join(BIN_DIR, 'lander')

function execLander(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [LANDER_BIN, ...args],
      { env, encoding: 'utf8', maxBuffer: 1024 * 1024, timeout: 5_000 },
      (error, stdout, stderr) => {
        resolve({
          stdout,
          stderr,
          code: error && typeof error.code === 'number' ? error.code : 0,
        })
      },
    )
  })
}

function bareEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.LANDER_API
  delete env.LANDER_TASK
  delete env.LANDER_PROJECT
  delete env.LANDER_TOKEN
  delete env.LANDER_FILES_DIR
  return env
}

async function makeFilesDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'lander-att-'))
  await writeFile(path.join(dir, 'id-a'), 'a,b\n1,2\n')
  await writeFile(
    path.join(dir, 'manifest.json'),
    JSON.stringify([{ id: 'id-a', name: 'data.csv', mime: 'text/csv', size: 8 }]),
  )
  return dir
}

type Captured = { url: string; headers: Record<string, string>; body: string }
function stubServer(reply: (n: number) => unknown, status = 201): Promise<{
  origin: string
  captured: Captured[]
  close: () => Promise<void>
}> {
  const captured: Captured[] = []
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      captured.push({
        url: req.url ?? '',
        headers: req.headers as Record<string, string>,
        body: Buffer.concat(chunks).toString('utf8'),
      })
      const body = reply(captured.length - 1)
      if (Buffer.isBuffer(body)) {
        res.writeHead(status, { 'content-type': 'application/octet-stream' })
        res.end(body)
      } else {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      resolve({
        origin: `http://127.0.0.1:${port}`,
        captured,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          }),
      })
    })
  })
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

describe('lander attachment', () => {
  it('ls and cat read the local store', async () => {
    const dir = await makeFilesDir()
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const env = { ...bareEnv(), LANDER_FILES_DIR: dir }

    const ls = await execLander(['attachment', 'ls'], env)
    expect(ls.code).toBe(0)
    expect(ls.stdout).toContain('data.csv')

    const cat = await execLander(['attachment', 'cat', 'id-a'], env)
    expect(cat.code).toBe(0)
    expect(cat.stdout).toBe('a,b\n1,2\n')
  })

  it('cat recovers a missing local copy from the current project', async () => {
    const dir = await makeFilesDir()
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await unlink(path.join(dir, 'id-a'))
    const bytes = 'a,b\n1,2\n'
    const stub = await stubServer(() => Buffer.from(bytes), 200)
    cleanups.push(stub.close)
    const env = {
      ...bareEnv(),
      LANDER_API: stub.origin,
      LANDER_TASK: 'task-1',
      LANDER_PROJECT: 'proj',
      LANDER_TOKEN: 'secret',
      LANDER_FILES_DIR: dir,
    }

    const cat = await execLander(['attachment', 'cat', 'id-a'], env)
    expect(cat).toEqual({ code: 0, stdout: bytes, stderr: '' })
    expect(stub.captured).toHaveLength(1)
    expect(stub.captured[0]).toMatchObject({
      url: '/api/proj/attachments/id-a',
      headers: {
        'x-lander-task': 'task-1',
        'x-lander-project': 'proj',
        'x-lander-token': 'secret',
      },
    })
  })

  it('cat reports when the project store cannot find the attachment', async () => {
    const stub = await stubServer(() => ({ error: 'attachment not found' }), 404)
    cleanups.push(stub.close)
    const cat = await execLander(['attachment', 'cat', 'missing'], {
      ...bareEnv(),
      LANDER_API: stub.origin,
      LANDER_PROJECT: 'proj',
    })
    expect(cat).toEqual({ code: 1, stdout: '', stderr: 'lander: attachment not found\n' })
  })

  it('ls numbers each run in first-appearance order', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'lander-att-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    // Two turns, plus a row written before runs were stamped.
    await writeFile(
      path.join(dir, 'manifest.json'),
      JSON.stringify([
        { id: 'old', name: 'legacy.txt', mime: 'text/plain', size: 1 },
        { id: 'a', name: 'shot.png', mime: 'image/png', size: 2, run: 'ride-1' },
        { id: 'b', name: 'notes.md', mime: 'text/markdown', size: 3, run: 'ride-1' },
        { id: 'c', name: 'shot.png', mime: 'image/png', size: 4, run: 'ride-2' },
      ]),
    )
    const { stdout, code } = await execLander(['attachment', 'ls'], {
      ...bareEnv(),
      LANDER_FILES_DIR: dir,
    })
    expect(code).toBe(0)
    const rows = stdout.trim().split('\n')
    // An unstamped row reads as turn 0 rather than claiming a turn of its own.
    expect(rows[0]).toContain('0/legacy.txt')
    expect(rows[1]).toContain('1/shot.png')
    expect(rows[2]).toContain('1/notes.md')
    // The second turn's same-named file is distinguishable by its prefix, and
    // still addressable by the id in the first column.
    expect(rows[3]).toContain('2/shot.png')
    expect(rows[3]).toContain('c')
  })

  it('put stamps the run it was attached on', async () => {
    const dir = await makeFilesDir()
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const src = path.join(dir, 'out.txt')
    await writeFile(src, 'x')
    const stub = await stubServer(() => ({
      attachment: { id: 'blob-9', name: 'out.txt', mime: 'text/plain', size: 1 },
      hosted: true,
    }))
    cleanups.push(stub.close)

    await execLander(['attachment', 'put', src], {
      ...bareEnv(),
      LANDER_API: stub.origin,
      LANDER_TASK: 'task-1',
      LANDER_PROJECT: 'proj',
      LANDER_TOKEN: 'secret',
      LANDER_FILES_DIR: dir,
      LANDER_RUN: 'ride-7',
    })
    const manifest = JSON.parse(
      await readFile(path.join(dir, 'manifest.json'), 'utf8'),
    ) as { id: string; run?: string }[]
    expect(manifest.find((m) => m.id === 'blob-9')?.run).toBe('ride-7')
  })

  it('cat rejects a path-escaping id', async () => {
    const dir = await makeFilesDir()
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const { stderr, code } = await execLander(
      ['attachment', 'cat', '../manifest.json'],
      { ...bareEnv(), LANDER_FILES_DIR: dir },
    )
    expect(code).not.toBe(0)
    expect(stderr).toContain('invalid attachment id')
  })

  it('put sends the file to the task-scoped route and caches it locally', async () => {
    const dir = await makeFilesDir()
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const src = path.join(dir, 'report.md')
    await writeFile(src, '# hi\n')
    const stub = await stubServer(() => ({
      attachment: {
        id: 'blob-1',
        name: 'report.md',
        mime: 'text/markdown',
        size: 5,
      },
      hosted: true,
    }))
    cleanups.push(stub.close)

    const { stdout, stderr, code } = await execLander(['attachment', 'put', src], {
      ...bareEnv(),
      LANDER_API: stub.origin,
      LANDER_TASK: 'task-1',
      LANDER_PROJECT: 'proj',
      LANDER_TOKEN: 'secret',
      LANDER_FILES_DIR: dir,
    })
    expect(code).toBe(0)
    expect(stderr).toBe('')
    expect(stdout.trim()).toBe('report.md  blob-1  5')

    // Posted to the task's own attachment route, authenticated as that task.
    expect(stub.captured).toHaveLength(1)
    const [req] = stub.captured
    expect(req.url).toBe('/api/proj/tasks/task-1/attachments?name=report.md')
    expect(req.headers['x-lander-task']).toBe('task-1')
    expect(req.headers['x-lander-token']).toBe('secret')
    expect(req.headers['content-type']).toBe('text/markdown')
    expect(req.body).toBe('# hi\n')

    // Cached into the local store, so `cat` works with no round-trip and the
    // manifest lists it alongside the inputs the daemon materialized.
    expect(await readFile(path.join(dir, 'blob-1'), 'utf8')).toBe('# hi\n')
    const manifest = JSON.parse(
      await readFile(path.join(dir, 'manifest.json'), 'utf8'),
    ) as { id: string; name: string }[]
    expect(manifest.map((m) => m.id).sort()).toEqual(['blob-1', 'id-a'])

    const cat = await execLander(['attachment', 'cat', 'blob-1'], {
      ...bareEnv(),
      LANDER_FILES_DIR: dir,
    })
    expect(cat.stdout).toBe('# hi\n')
  })

  it('put attaches every path it is given', async () => {
    const dir = await makeFilesDir()
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const a = path.join(dir, 'a.png')
    const b = path.join(dir, 'b.png')
    await writeFile(a, 'A')
    await writeFile(b, 'B')
    const stub = await stubServer((n) => ({
      attachment: { id: `blob-${n}`, name: `${'ab'[n]}.png`, mime: 'image/png', size: 1 },
      hosted: true,
    }))
    cleanups.push(stub.close)

    const { stdout, code } = await execLander(['attachment', 'put', a, b], {
      ...bareEnv(),
      LANDER_API: stub.origin,
      LANDER_TASK: 'task-1',
      LANDER_PROJECT: 'proj',
      LANDER_TOKEN: 'secret',
      LANDER_FILES_DIR: dir,
    })
    expect(code).toBe(0)
    expect(stub.captured.map((c) => [c.url, c.body])).toEqual([
      ['/api/proj/tasks/task-1/attachments?name=a.png', 'A'],
      ['/api/proj/tasks/task-1/attachments?name=b.png', 'B'],
    ])
    expect(stdout.trim().split('\n')).toEqual(['a.png  blob-0  1', 'b.png  blob-1  1'])
  })

  it('put uploads nothing when any path is unreadable', async () => {
    const dir = await makeFilesDir()
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const a = path.join(dir, 'a.png')
    await writeFile(a, 'A')
    const stub = await stubServer(() => ({}))
    cleanups.push(stub.close)

    const { stderr, code } = await execLander(
      ['attachment', 'put', a, path.join(dir, 'missing.png')],
      {
        ...bareEnv(),
        LANDER_API: stub.origin,
        LANDER_TASK: 'task-1',
        LANDER_PROJECT: 'proj',
        LANDER_FILES_DIR: dir,
      },
    )
    expect(code).not.toBe(0)
    expect(stderr).toContain('missing.png')
    expect(stub.captured).toHaveLength(0)
  })

  it('put rejects --name with several paths', async () => {
    const { stderr, code } = await execLander(
      ['attachment', 'put', 'a.png', 'b.png', '--name', 'x.png'],
      { ...bareEnv(), LANDER_API: 'http://127.0.0.1:1', LANDER_TASK: 'task-1' },
    )
    expect(code).not.toBe(0)
    expect(stderr).toContain('--name needs a single path')
  })

  it('warns when the server found no turn to attach it to', async () => {
    const dir = await makeFilesDir()
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const src = path.join(dir, 'orphan.txt')
    await writeFile(src, 'x')
    const stub = await stubServer(() => ({
      attachment: { id: 'blob-2', name: 'orphan.txt', mime: 'text/plain', size: 1 },
      hosted: false,
    }))
    cleanups.push(stub.close)

    const { stderr, code } = await execLander(['attachment', 'put', src], {
      ...bareEnv(),
      LANDER_API: stub.origin,
      LANDER_TASK: 'task-1',
      LANDER_PROJECT: 'proj',
      LANDER_TOKEN: 'secret',
      LANDER_FILES_DIR: dir,
    })
    // Still a success — the blob is stored — but the agent is told the user
    // will not see it.
    expect(code).toBe(0)
    expect(stderr).toContain('not attached to any turn')
  })

  it('errors when LANDER_FILES_DIR is unset', async () => {
    const { stderr, code } = await execLander(['attachment', 'ls'], bareEnv())
    expect(code).not.toBe(0)
    expect(stderr).toContain('LANDER_FILES_DIR')
  })

  it('guards missing arguments and a missing API', async () => {
    const usage = await execLander(['attachment', 'put'], bareEnv())
    expect(usage.code).not.toBe(0)
    expect(usage.stderr).toContain('usage: lander attachment put')

    const bogus = await execLander(['attachment', 'bogus'], bareEnv())
    expect(bogus.code).not.toBe(0)
    expect(bogus.stderr).toContain('usage: lander attachment')

    const noApi = await execLander(['attachment', 'put', 'x.txt'], bareEnv())
    expect(noApi.code).not.toBe(0)
    expect(noApi.stderr).toContain('LANDER_API')
  })
})
