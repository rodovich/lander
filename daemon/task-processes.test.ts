import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseLsofCwds,
  parsePs,
  stopTaskProcesses,
  taskProcessGroups,
} from './task-processes'

describe('taskProcessGroups', () => {
  const entries = parsePs(
    [
      '  10    10 sh -c serve LANDER_PROJECT=p LANDER_TASK=t PATH=/bin',
      '  11    10 puma 8.0.2 (tcp://0.0.0.0:3000) [t]',
      '  20    20 node serve.js LANDER_PROJECT=p LANDER_TASK=other',
      '  30    30 node serve.js LANDER_PROJECT=q LANDER_TASK=t',
      '  40    40 grep LANDER_TASK=t',
      '  50    50 node daemon LANDER_PROJECT=p LANDER_TASK=t',
      '  51    51 orphan LANDER_PROJECT=p LANDER_TASK=t',
      '  60     1 launchd-child LANDER_PROJECT=p LANDER_TASK=t',
    ].join('\n'),
  )

  it('picks the groups holding a process tagged with both the project and the task', () => {
    expect(taskProcessGroups(entries, 'p', 't', 999)).toEqual([10, 50, 51])
  })

  it('never picks its own group or group 1', () => {
    expect(taskProcessGroups(entries, 'p', 't', 50)).toEqual([10, 51])
  })
})

describe('parseLsofCwds', () => {
  it('maps each pid to its working directory', () => {
    expect(parseLsofCwds('p12\nfcwd\nn/a/b c\np34\nfcwd\nn/d\n')).toEqual(
      new Map([
        [12, '/a/b c'],
        [34, '/d'],
      ]),
    )
  })
})

describe('stopTaskProcesses', () => {
  const pids: number[] = []
  const dirs: string[] = []
  afterEach(() => {
    for (const pid of pids.splice(0))
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  const waitDead = (pid: number) => vi.waitFor(() => expect(alive(pid)).toBe(false))

  // An orphaned `node` in a process group of its own, like an agent's server
  // after its parent has gone. The `sh` that starts it exits at once, so `node`
  // is reparented and reaped by init rather than lingering here as a zombie once
  // killed. Its `sleep` child is a member of the group with no tag.
  const INNER = `
    if (process.env.IGNORE_TERM) process.on('SIGTERM', () => {})
    const child = require('node:child_process').spawn('/bin/sleep', ['300'], { env: {}, stdio: 'ignore' })
    console.log(child.pid)
    console.log(process.pid)
    setInterval(() => {}, 1e6)
  `
  async function start(env: Record<string, string>, cwd?: string) {
    const child = spawn('sh', ['-c', '"$0" -e "$1" & exit 0', process.execPath, INNER], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
      cwd,
    })
    let out = ''
    await new Promise<void>((resolve) =>
      child.stdout!.on('data', (d) => {
        out += d
        if (out.split('\n').length > 2) resolve()
      }),
    )
    child.stdout!.destroy()
    const [member, leader] = out.split('\n').map(Number)
    pids.push(leader, member)
    return { leader, member }
  }

  const id = `test-${process.pid}-${Date.now()}`

  it("stops the task's groups, including untagged members, and leaves other tasks' alone", async () => {
    const mine = await start({ LANDER_PROJECT: 'proj', LANDER_TASK: id })
    const other = await start({ LANDER_PROJECT: 'proj', LANDER_TASK: `${id}-other` })
    const { stopped } = await stopTaskProcesses('proj', id, undefined, { graceMs: 1000 })
    await waitDead(mine.leader)
    await waitDead(mine.member)
    expect(stopped.map((p) => p.pid)).toEqual(expect.arrayContaining([mine.leader, mine.member]))
    expect(stopped.some((p) => p.command.includes('LANDER_'))).toBe(false)
    expect(alive(other.leader)).toBe(true)
    expect(alive(other.member)).toBe(true)
  })

  it('kills a group that ignores SIGTERM once the grace period ends', async () => {
    const stubborn = await start({
      LANDER_PROJECT: 'proj',
      LANDER_TASK: `${id}-stubborn`,
      IGNORE_TERM: '1',
    })
    await stopTaskProcesses('proj', `${id}-stubborn`, undefined, { graceMs: 200 })
    await waitDead(stubborn.leader)
    await waitDead(stubborn.member)
  })

  it('reports untagged processes inside the checkout without stopping them', async () => {
    const checkout = mkdtempSync(path.join(os.tmpdir(), 'task-processes-'))
    dirs.push(checkout)
    const users = await start({}, checkout)
    const { stopped, untagged } = await stopTaskProcesses('proj', `${id}-none`, checkout, {
      graceMs: 200,
    })
    expect(stopped).toEqual([])
    expect(untagged.map((p) => p.pid)).toContain(users.leader)
    expect(alive(users.leader)).toBe(true)
  })
})
