import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Project } from './projects'
import { TaskLinkIndex, etagMatches } from './task-links'

let root: string
let project: Project

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'lander-task-links-'))
  project = {
    path: root,
    slug: 'one',
    dataDir: path.join(root, 'tasks'),
    archiveDir: path.join(root, 'archived'),
    runsDir: path.join(root, 'runs'),
    flowsDir: path.join(root, 'flows'),
    attachmentsDir: path.join(root, 'attachments'),
  }
  await Promise.all([
    mkdir(project.dataDir, { recursive: true }),
    mkdir(project.archiveDir, { recursive: true }),
  ])
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const write = (dir: string, id: string, task: Record<string, unknown>) =>
  writeFile(path.join(dir, `${id}.json`), JSON.stringify({ id, ...task }))

describe('TaskLinkIndex', () => {
  it('scans all pools once and serves the compact public status', async () => {
    await write(project.dataDir, 'active', {
      title: 'Active',
      createdAt: '2026-10-28T15:00:00.000Z',
      updatedAt: '2026-10-29T15:00:00.000Z',
      status: 'riding',
      rides: [],
    })
    await write(project.archiveDir, 'old', {
      title: 'Old',
      createdAt: '2026-08-21T20:00:00.000Z',
      status: 'landed',
      rides: [],
    })
    const snapshot = await new TaskLinkIndex([project]).snapshot()
    expect(snapshot.links).toEqual([
      {
        id: 'active',
        projectSlug: 'one',
        title: 'Active',
        createdAt: '2026-10-28T15:00:00.000Z',
        updatedAt: '2026-10-29T15:00:00.000Z',
        status: 'paced',
        archived: false,
      },
      {
        id: 'old',
        projectSlug: 'one',
        title: 'Old',
        createdAt: '2026-08-21T20:00:00.000Z',
        status: 'landed',
        archived: true,
      },
    ])
  })

  it('updates warm snapshots in memory and leaves the ETag stable for no-ops', async () => {
    await write(project.dataDir, 'task', {
      title: 'First',
      status: 'riding',
      rides: [],
    })
    const index = new TaskLinkIndex([project])
    const first = await index.snapshot()
    index.observeWrite(path.join(project.dataDir, 'task.json'), {
      id: 'task',
      title: 'Second',
      status: 'riding',
      rides: [],
    })
    const second = await index.snapshot()
    expect(second.links[0].title).toBe('Second')
    expect(second.etag).not.toBe(first.etag)
    index.observeWrite(path.join(project.dataDir, 'task.json'), {
      id: 'task',
      title: 'Second',
      status: 'riding',
      rides: [],
    })
    expect((await index.snapshot()).etag).toBe(second.etag)
    const withCreationTime = {
      id: 'task',
      title: 'Second',
      status: 'riding',
      rides: [],
      createdAt: '2026-10-28T15:00:00.000Z',
    }
    const file = path.join(project.dataDir, 'task.json')
    index.observeWrite(file, withCreationTime)
    const dated = await index.snapshot()
    expect(dated.links[0].createdAt).toBe('2026-10-28T15:00:00.000Z')
    expect(dated.etag).not.toBe(second.etag)
    index.observeWrite(file, {
      ...withCreationTime,
      updatedAt: '2026-10-29T15:00:00.000Z',
    })
    const updated = await index.snapshot()
    expect(updated.links[0].updatedAt).toBe('2026-10-29T15:00:00.000Z')
    expect(updated.etag).not.toBe(dated.etag)
  })

  it('carries when the last turn ended, and whether the task is managed', async () => {
    const ended = {
      id: 'r1',
      startedAt: '2026-10-28T15:00:00.000Z',
      endedAt: '2026-10-28T15:05:00.000Z',
    }
    const open = { id: 'r2', startedAt: '2026-10-28T16:00:00.000Z' }
    const task = { title: 'Child', status: 'paced', managed: true }
    await write(project.dataDir, 'task', { ...task, rides: [ended, open] })
    const index = new TaskLinkIndex([project])
    const first = await index.snapshot()
    expect(first.links[0]).toMatchObject({ managed: true, newsAt: ended.endedAt })

    const endedAt = '2026-10-28T16:05:00.000Z'
    index.observeWrite(path.join(project.dataDir, 'task.json'), {
      id: 'task',
      ...task,
      rides: [ended, { ...open, endedAt }],
    })
    const second = await index.snapshot()
    expect(second.links[0].newsAt).toBe(endedAt)
    expect(second.etag).not.toBe(first.etag)
  })

  it('counts a wedge as news only while the task is wedged, and if later than its last turn', async () => {
    const T = (minute: number) => new Date(Date.UTC(2026, 9, 28, 15, minute)).toISOString()
    const wedge = (minute: number) => ({
      id: `e${minute}`,
      kind: 'event',
      eventKind: 'wedged',
      at: T(minute),
    })
    const rides = [{ id: 'r1', startedAt: T(0), endedAt: T(5) }]
    const task = { title: 'Task', status: 'wedged', rides }
    await write(project.dataDir, 'between', { ...task, items: [wedge(2), wedge(9)] })
    await write(project.dataDir, 'midturn', { ...task, items: [wedge(4)] })
    await write(project.dataDir, 'neverran', { ...task, rides: [], items: [wedge(1)] })
    await write(project.dataDir, 'unwedged', { ...task, status: 'paced', items: [wedge(9)] })
    const { links } = await new TaskLinkIndex([project]).snapshot()
    expect(Object.fromEntries(links.map((l) => [l.id, l.newsAt]))).toEqual({
      between: T(9),
      midturn: T(5),
      neverran: T(1),
      unwedged: T(5),
    })
  })

  it('does not return to task files after the index is warm', async () => {
    await write(project.dataDir, 'task', {
      title: 'Durable snapshot',
      status: 'landed',
      rides: [],
    })
    const index = new TaskLinkIndex([project])
    const first = await index.snapshot()
    await rm(project.dataDir, { recursive: true })
    expect(await index.snapshot()).toEqual(first)
  })

  it('overlays writes that commit during the lazy bootstrap', async () => {
    await write(project.dataDir, 'task', {
      title: 'Before',
      status: 'riding',
      rides: [],
    })
    const index = new TaskLinkIndex([project])
    const booting = index.snapshot()
    index.observeWrite(path.join(project.dataDir, 'task.json'), {
      id: 'task',
      title: 'During',
      status: 'landed',
      rides: [],
    })
    expect((await booting).links[0]).toMatchObject({
      title: 'During',
      status: 'landed',
    })
  })

  it('moves a link between pools as one projection update', async () => {
    await write(project.dataDir, 'task', {
      title: 'Task',
      status: 'landed',
      rides: [],
    })
    const index = new TaskLinkIndex([project])
    await index.snapshot()
    index.observeMove(
      project,
      'task',
      { id: 'task', title: 'Task', status: 'landed', rides: [] },
      true,
    )
    expect((await index.snapshot()).links[0].archived).toBe(true)
  })

  it('fails closed on filename/body identity mismatches', async () => {
    await writeFile(
      path.join(project.dataDir, 'wanted.json'),
      JSON.stringify({ id: 'other', title: 'Wrong', status: 'landed' }),
    )
    await expect(new TaskLinkIndex([project]).snapshot()).rejects.toThrow(
      'does not match filename',
    )
  })
})

describe('etagMatches', () => {
  it('accepts weak validators and comma-separated lists', () => {
    expect(etagMatches('"old", W/"epoch-3"', '"epoch-3"')).toBe(true)
    expect(etagMatches('*', '"epoch-3"')).toBe(true)
    expect(etagMatches('"epoch-2"', '"epoch-3"')).toBe(false)
  })
})
