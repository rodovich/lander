import { describe, expect, it } from 'vitest'
import ghIssues from './gh-issues'
import type { GitHub } from './github'
import { PermanentWatcherError } from './types'

type FakeItem = {
  number: number
  title: string
  html_url: string
  created_at: string
  user: { login: string; type?: string } | null
  labels?: ({ name?: string } | string)[]
  pull_request?: Record<string, unknown>
}

function issue(
  number: number,
  createdAt: string,
  opts: Partial<Omit<FakeItem, 'number' | 'created_at'>> = {},
): FakeItem {
  return {
    number,
    title: `Issue ${number}`,
    html_url: `https://github.com/o/r/issues/${number}`,
    created_at: createdAt,
    user: { login: 'alice', type: 'User' },
    labels: [],
    ...opts,
  }
}

function pr(number: number, createdAt: string): FakeItem {
  return {
    number,
    title: `PR ${number}`,
    html_url: `https://github.com/o/r/pull/${number}`,
    created_at: createdAt,
    user: { login: 'alice', type: 'User' },
    pull_request: { url: `https://api.github.com/repos/o/r/pulls/${number}` },
  }
}

function atMinute(minute: number): string {
  return new Date(Date.UTC(2026, 10, 1, 10, minute, 0)).toISOString().replace('.000', '')
}

type World = { items: FakeItem[] }

function github(world: World, requests: string[] = []): GitHub {
  return {
    async get(path) {
      requests.push(path)
      const url = new URL(path, 'https://api.github.com')
      const page = Number(url.searchParams.get('page') ?? 1)
      const perPage = Number(url.searchParams.get('per_page') ?? 100)
      const sorted = [...world.items].sort(
        (a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.number - a.number,
      )
      return { body: sorted.slice((page - 1) * perPage, page * perPage) }
    },
  }
}

function run(
  world: World,
  prev?: unknown,
  args: Record<string, string> = {},
  requests?: string[],
) {
  return ghIssues.run(
    { cwd: '/repo', signal: new AbortController().signal, github: github(world, requests) },
    { repo: 'o/r', ...args },
    prev,
  )
}

describe('gh-issues', () => {
  it('sets a baseline on the first run and fires once for each new issue', async () => {
    const world: World = { items: [issue(1, atMinute(0))] }
    const base = await run(world)
    expect(base.fired).toBe(false)
    expect((await run(world, base.state)).fired).toBe(false)

    world.items.push(
      issue(2, atMinute(5), { labels: [{ name: 'bug' }, { name: 'p0' }] }),
    )
    const fired = await run(world, base.state)
    expect(fired).toMatchObject({
      fired: true,
      message: [
        'New issue in o/r:',
        '- #2: Issue 2 (by alice, labels: bug, p0) https://github.com/o/r/issues/2',
        'Read it with `gh issue view 2 --repo o/r --comments`.',
      ].join('\n'),
    })
    expect((await run(world, fired.state)).fired).toBe(false)
  })

  it('lists multiple new issues oldest first and skips pull requests', async () => {
    const world: World = { items: [] }
    const base = await run(world)
    world.items.push(
      issue(10, atMinute(1)),
      pr(11, atMinute(2)),
      issue(12, atMinute(3), { user: { login: 'bob' } }),
    )
    const fired = await run(world, base.state)
    expect(fired).toMatchObject({
      fired: true,
      message: [
        'New issues in o/r:',
        '- #10: Issue 10 (by alice) https://github.com/o/r/issues/10',
        '- #12: Issue 12 (by bob) https://github.com/o/r/issues/12',
        'Read one with `gh issue view <number> --repo o/r --comments`.',
      ].join('\n'),
    })
  })

  it('handles repos with more than one page without falsely firing when issues close or reopen', async () => {
    const requests: string[] = []
    const world: World = {
      items: Array.from({ length: 120 }, (_, i) => issue(i + 1, atMinute(i))),
    }
    const base = await run(world, undefined, {}, requests)
    expect(base.fired).toBe(false)
    expect(requests).toHaveLength(1)

    // Closing an issue on page 1 pulls #20 onto page 1; it is older than the baseline.
    world.items = world.items.filter((i) => i.number !== 115)
    expect((await run(world, base.state)).fired).toBe(false)

    // An issue created in the exact same second as the baseline still fires.
    world.items.push(issue(121, atMinute(119)))
    const fired = await run(world, base.state)
    expect(fired).toMatchObject({
      fired: true,
      message: expect.stringContaining('#121: Issue 121'),
    })

    world.items = world.items.filter((i) => i.number !== 121)
    const closed = await run(world, fired.state)
    expect(closed.fired).toBe(false)
    world.items.push(issue(121, atMinute(119)))
    expect((await run(world, closed.state)).fired).toBe(false)
  })

  it('catches pre-baseline issues that start matching a filter when baseline fits on one page', async () => {
    const world: World = { items: [issue(5, atMinute(10))] }
    const base = await run(world, undefined, { labels: 'bug' })
    world.items.push(issue(2, atMinute(1)))
    expect(await run(world, base.state, { labels: 'bug' })).toMatchObject({
      fired: true,
      message: expect.stringContaining('#2: Issue 2'),
    })
  })

  it('catches post-baseline issues that start matching a filter after a newer issue fired', async () => {
    const world: World = {
      items: Array.from({ length: 100 }, (_, i) => issue(i + 1, atMinute(i))),
    }
    const base = await run(world, undefined, { labels: 'bug' })
    world.items.push(issue(102, atMinute(105)))
    const afterNewer = await run(world, base.state, { labels: 'bug' })
    expect(afterNewer.fired).toBe(true)

    world.items.push(issue(101, atMinute(102)))
    expect(await run(world, afterNewer.state, { labels: 'bug' })).toMatchObject({
      fired: true,
      message: expect.stringContaining('#101: Issue 101'),
    })
  })

  it('reports issues strictly after since on the first run and does not repeat them', async () => {
    const since = atMinute(10)
    const world: World = {
      items: [issue(1, atMinute(5)), issue(2, atMinute(10)), issue(3, atMinute(15))],
    }
    const first = await run(world, undefined, { since })
    expect(first).toMatchObject({
      fired: true,
      message: expect.stringContaining('#3: Issue 3'),
    })
    expect((first as { message: string }).message).not.toContain('#2')
    expect((first as { message: string }).message).not.toContain('#1')

    const quiet = await run(world, first.state, { since })
    expect(quiet.fired).toBe(false)

    world.items.push(issue(4, atMinute(20)))
    expect(await run(world, quiet.state, { since })).toMatchObject({
      fired: true,
      message: expect.stringContaining('#4: Issue 4'),
    })
  })

  it('paginates bursts larger than one page and advances the window afterward', async () => {
    const world: World = { items: [issue(1, atMinute(0))] }
    const base = await run(world)
    for (let i = 2; i <= 130; i++) world.items.push(issue(i, atMinute(i)))

    const burstRequests: string[] = []
    const burst = await run(world, base.state, {}, burstRequests)
    expect(burstRequests).toHaveLength(2)
    expect(burst.fired).toBe(true)
    const message = (burst as { message: string }).message
    expect(message).toContain('#2: Issue 2')
    expect(message).toContain('#130: Issue 130')

    world.items = world.items.filter((i) => i.number !== 130)
    const followUpRequests: string[] = []
    const quiet = await run(world, burst.state, {}, followUpRequests)
    expect(followUpRequests).toHaveLength(1)
    expect(quiet.fired).toBe(false)
  })

  it('notes truncation when more than 1,000 items match the window', async () => {
    const world: World = {
      items: Array.from({ length: 1050 }, (_, i) => issue(i + 1, atMinute(i + 1))),
    }
    const fired = await run(world, undefined, { since: atMinute(0) })
    expect(fired).toMatchObject({
      fired: true,
      message: expect.stringContaining('More than 1000 items matched; older issues may have been omitted.'),
    })
  })

  it('includes bots by default and excludes them when exclude-bots is true', async () => {
    const world: World = { items: [] }
    const base = await run(world)
    world.items.push(
      issue(1, atMinute(1), { user: { login: 'dependabot[bot]', type: 'Bot' } }),
      issue(2, atMinute(2), { user: null }),
    )
    const withBots = await run(world, base.state)
    expect(withBots).toMatchObject({
      fired: true,
      message: expect.stringMatching(/dependabot\[bot\][\s\S]*by unknown/),
    })

    const noBots = await run(world, base.state, { 'exclude-bots': 'true' })
    expect(noBots).toMatchObject({ fired: true })
    expect((noBots as { message: string }).message).not.toContain('dependabot')
    expect((noBots as { message: string }).message).toContain('by unknown')
  })

  it('forwards filters to the GitHub issues endpoint', async () => {
    const requests: string[] = []
    await run(
      { items: [] },
      undefined,
      {
        labels: ' bug , good first issue ',
        author: 'alice',
        assignee: 'none',
        state: 'all',
      },
      requests,
    )
    const url = new URL(requests[0], 'https://api.github.com')
    expect(url.pathname).toBe('/repos/o/r/issues')
    expect(url.searchParams.get('state')).toBe('all')
    expect(url.searchParams.get('sort')).toBe('created')
    expect(url.searchParams.get('direction')).toBe('desc')
    expect(url.searchParams.get('labels')).toBe('bug,good first issue')
    expect(url.searchParams.get('creator')).toBe('alice')
    expect(url.searchParams.get('assignee')).toBe('none')
  })

  it('refuses malformed arguments as permanent errors', async () => {
    const cases: Record<string, string>[] = [
      { repo: 'not-a-repo' },
      { labels: ' , ' },
      { author: '   ' },
      { assignee: '  ' },
      { 'exclude-bots': '' },
      { 'exclude-bots': 'false' },
      { state: 'closed' },
      { since: '' },
      { since: 'not-a-date' },
    ]
    for (const args of cases) {
      await expect(run({ items: [] }, undefined, args)).rejects.toBeInstanceOf(
        PermanentWatcherError,
      )
    }
  })
})
