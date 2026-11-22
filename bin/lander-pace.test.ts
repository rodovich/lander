import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const BIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const LANDER_BIN = path.join(BIN_DIR, 'lander')

let server: Server
let port: number
let requests: { method: string; url: string; body: Record<string, unknown> | null }[] = []
let sendResponse: Record<string, unknown> = { id: 'child-1', status: 'paced', items: [] }

function execLander(
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [LANDER_BIN, ...args],
      {
        env: {
          ...process.env,
          LANDER_API: `http://127.0.0.1:${port}`,
          LANDER_PROJECT: 'proj',
          LANDER_TASK: 'parent-1',
          LANDER_TOKEN: 'tok',
        },
        encoding: 'utf8',
        maxBuffer: 1024 * 1024,
        timeout: 10_000,
      },
      (error, stdout, stderr) =>
        resolve({
          stdout,
          stderr,
          code: error && typeof error.code === 'number' ? error.code : 0,
        }),
    )
  })
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null
    requests.push({ method: req.method ?? '', url: req.url ?? '', body })

    if (req.method === 'GET' && req.url?.includes('/composed/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: 'change plan' }))
      return
    }
    if (req.method === 'POST' && req.url?.endsWith('/messages')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(sendResponse))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'paced' }))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()))
})

beforeEach(() => {
  requests = []
  sendResponse = { id: 'child-1', status: 'paced', items: [] }
})

describe('lander pace', () => {
  it('requires at least one task id', async () => {
    const { stderr, code } = await execLander(['pace'])
    expect(code).not.toBe(0)
    expect(stderr).toContain('usage: lander pace <id…>')
    expect(requests).toHaveLength(0)
  })

  it('patches each id to paced and prints a confirmation per task', async () => {
    const { stdout, code } = await execLander(['pace', 'child-1', 'child-2'])
    expect(code).toBe(0)
    expect(requests).toEqual([
      { method: 'PATCH', url: '/api/proj/tasks/child-1', body: { status: 'paced' } },
      { method: 'PATCH', url: '/api/proj/tasks/child-2', body: { status: 'paced' } },
    ])
    expect(stdout).toBe('paced → child-1\npaced → child-2\n')
  })

  it('accepts a leading-dash id after --', async () => {
    const { stdout, code } = await execLander(['pace', '--', '-child'])
    expect(code).toBe(0)
    expect(requests).toEqual([
      { method: 'PATCH', url: '/api/proj/tasks/-child', body: { status: 'paced' } },
    ])
    expect(stdout).toBe('paced → -child\n')
  })

  it('prints usage for help without calling the server', async () => {
    const { stdout, code } = await execLander(['pace', '--help'])
    expect(code).toBe(0)
    expect(stdout).toContain('usage: lander pace <id…>')
    expect(requests).toHaveLength(0)
  })
})

describe('lander send mid-ride pace hint', () => {
  const queuedChild = {
    id: 'child-1',
    status: 'riding',
    spawnedBy: 'parent-1',
    spawnedByProject: 'proj',
    items: [{ kind: 'message', role: 'user', text: 'change plan', queued: true }],
  }

  it('prints a pace hint when queued behind a riding child the caller launched', async () => {
    sendResponse = queuedChild
    const { stdout, code } = await execLander(['send', 'child-1', '--composed', 'm1'])
    expect(code).toBe(0)
    expect(stdout).toContain('sent → child-1')
    expect(stdout).toContain('lander pace child-1')
  })

  it('omits the hint when the recipient is not spawned by the caller, not riding, not queued, or scheduled', async () => {
    const cases: { args: string[]; response: Record<string, unknown> }[] = [
      {
        args: ['send', 'sibling-1', '--composed', 'm1'],
        response: { ...queuedChild, id: 'sibling-1', spawnedBy: 'other-parent' },
      },
      {
        args: ['send', 'child-1', '--composed', 'm1'],
        response: { ...queuedChild, status: 'paced' },
      },
      {
        args: ['send', 'child-1', '--composed', 'm1'],
        response: {
          ...queuedChild,
          items: [{ kind: 'message', role: 'user', text: 'change plan' }],
        },
      },
      {
        args: ['send', 'child-1', '--composed', 'm1', '--time', '5'],
        response: queuedChild,
      },
    ]
    for (const c of cases) {
      sendResponse = c.response
      const { stdout, code } = await execLander(c.args)
      expect(code).toBe(0)
      expect(stdout).not.toContain('lander pace')
    }
  })
})
