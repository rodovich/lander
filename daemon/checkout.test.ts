import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  checkoutBranch,
  checkoutPath,
  checkoutReport,
  createTaskLocks,
  cleanUpAndRemoveCheckout,
  ensureCheckout,
  removeCheckout,
  sharedCheckout,
} from './checkout'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()

const commit = (cwd: string, msg: string, ...extra: string[]) =>
  git(cwd, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', ...extra, '-m', msg)

describe('task checkouts', () => {
  let root: string
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lander-checkout-')))
    git(root, 'init', '-q', '-b', 'main')
    commit(root, 'one', '--allow-empty')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('lives at <root>/.worktrees/<task id>, and refuses an id that could walk out', () => {
    expect(checkoutPath('/p', 'abc_D-1')).toBe('/p/.worktrees/abc_D-1')
    expect(() => checkoutPath('/p', '../x')).toThrow(/unsafe task id/)
  })

  it('is created detached at the main checkout’s HEAD, and reused after', async () => {
    const head = git(root, 'rev-parse', 'HEAD')
    const dir = await ensureCheckout(root, 't1')
    expect(dir).toBe(path.join(root, '.worktrees', 't1'))
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(head)
    expect(checkoutBranch(dir)).toBeUndefined()
    // The main checkout is untouched, still on its branch.
    expect(git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main')

    writeFileSync(path.join(dir, 'work.txt'), 'x')
    expect(await ensureCheckout(root, 't1')).toBe(dir)
    expect(existsSync(path.join(dir, 'work.txt'))).toBe(true)
  })

  it('is recreated when its directory was deleted by hand but git still lists it', async () => {
    const dir = await ensureCheckout(root, 't1')
    rmSync(dir, { recursive: true, force: true })
    await ensureCheckout(root, 't1')
    expect(existsSync(path.join(dir, '.git'))).toBe(true)
  })

  it('refuses a directory in its place that is not a worktree', async () => {
    mkdirSync(path.join(root, '.worktrees', 't1'), { recursive: true })
    await expect(ensureCheckout(root, 't1')).rejects.toThrow(/is not a git worktree/)
  })

  it("is shared as its owner's, and never recreated for a task sharing it", async () => {
    const dir = await ensureCheckout(root, 'owner')
    expect(sharedCheckout(root, 'owner')).toBe(dir)
    await removeCheckout(root, 'owner')
    expect(() => sharedCheckout(root, 'owner')).toThrow(
      /The worktree this task shares with task owner no longer exists/,
    )
  })

  describe('cleanUpAndRemoveCheckout', () => {
    const script = (name: string, body: string) => {
      mkdirSync(path.join(root, 'bin'), { recursive: true })
      writeFileSync(path.join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
      return `bin/${name}`
    }

    it('runs the cleanup from the project root with the worktree appended, then removes it', async () => {
      const dir = await ensureCheckout(root, 't1')
      const log = path.join(root, 'cleanup.log')
      const command = script('clean', `echo "$PWD $1 $2 $LANDER_DAEMON_TOKEN" > ${log}`)
      process.env.LANDER_DAEMON_TOKEN = 'secret'
      try {
        expect(await cleanUpAndRemoveCheckout(root, 't1', [command, '--quiet'])).toEqual({
          removed: true,
        })
      } finally {
        delete process.env.LANDER_DAEMON_TOKEN
      }
      expect(execFileSync('cat', [log], { encoding: 'utf8' }).trim()).toBe(`${root} --quiet ${dir}`)
      expect(existsSync(dir)).toBe(false)
    })

    it('keeps the worktree and says why when the cleanup fails', async () => {
      const dir = await ensureCheckout(root, 't1')
      const command = script('clean', 'echo database in use >&2; exit 3')
      expect(await cleanUpAndRemoveCheckout(root, 't1', [command])).toEqual({
        removed: false,
        cleanupError: 'database in use',
      })
      expect(existsSync(dir)).toBe(true)
    })

    it('does not run the cleanup when there is no worktree', async () => {
      const log = path.join(root, 'cleanup.log')
      const command = script('clean', `touch ${log}`)
      expect(await cleanUpAndRemoveCheckout(root, 't1', [command])).toEqual({ removed: false })
      expect(existsSync(log)).toBe(false)
    })
  })

  it('reports the branch checked out in it', async () => {
    const dir = await ensureCheckout(root, 't1')
    git(dir, 'switch', '-q', '-c', 'feature/x')
    expect(checkoutBranch(dir)).toBe('feature/x')
    expect(checkoutBranch(path.join(root, 'nowhere'))).toBeUndefined()
  })

  it('reports committed, uncommitted, and untracked changes since it left main', async () => {
    git(root, 'config', 'diff.renames', 'true')
    writeFileSync(path.join(root, 'kept.txt'), 'a\nb\nc\n')
    writeFileSync(path.join(root, 'old-name.txt'), 'one\ntwo\nthree\nfour\n')
    git(root, 'add', '.')
    commit(root, 'base', '-a')
    const dir = await ensureCheckout(root, 't1')
    const empty = await checkoutReport(root, dir)
    expect(empty).toEqual({
      path: dir,
      files: [],
      split: { commits: 0, committed: [], uncommitted: [] },
    })

    git(dir, 'switch', '-q', '-c', 'feature')
    writeFileSync(path.join(dir, 'kept.txt'), 'a\nB\nc\nd\n')
    commit(dir, 'edit', '-a')
    writeFileSync(path.join(dir, 'later.txt'), 'l\n')
    git(dir, 'add', 'later.txt')
    commit(dir, 'add later', '-a')
    writeFileSync(path.join(dir, 'kept.txt'), 'a\nB\nc\n')
    git(dir, 'mv', 'old-name.txt', 'new-name.txt')
    writeFileSync(path.join(dir, 'untracked.txt'), 'x\ny')
    writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([1, 0, 2]))
    // Main moving on afterward isn't this checkout's change.
    writeFileSync(path.join(root, 'main-only.txt'), 'm\n')
    git(root, 'add', 'main-only.txt')
    commit(root, 'main moves', '-a')

    expect(await checkoutReport(root, dir)).toEqual({
      path: dir,
      branch: 'feature',
      files: [
        { path: 'blob.bin', added: null, removed: null },
        { path: 'kept.txt', added: 1, removed: 1 },
        { path: 'later.txt', added: 1, removed: 0 },
        { path: 'new-name.txt', added: 0, removed: 0 },
        { path: 'untracked.txt', added: 2, removed: 0 },
      ],
      split: {
        commits: 2,
        committed: [
          { path: 'kept.txt', added: 2, removed: 1 },
          { path: 'later.txt', added: 1, removed: 0 },
        ],
        uncommitted: [
          { path: 'blob.bin', added: null, removed: null },
          { path: 'kept.txt', added: 0, removed: 1 },
          { path: 'new-name.txt', added: 0, removed: 0 },
          { path: 'untracked.txt', added: 2, removed: 0 },
        ],
      },
    })
  })

  it('is removed even when dirty or locked, leaving its branch', async () => {
    const dir = await ensureCheckout(root, 't1')
    git(dir, 'switch', '-q', '-c', 'keep-me')
    writeFileSync(path.join(dir, 'dirty.txt'), 'x')
    git(root, 'worktree', 'lock', dir)
    expect(await removeCheckout(root, 't1')).toBe(true)
    expect(existsSync(dir)).toBe(false)
    expect(git(root, 'branch', '--list', 'keep-me')).toContain('keep-me')
    // Nothing there now: a no-op.
    expect(await removeCheckout(root, 't1')).toBe(false)
  })

  describe('diff comparison with the main checkout’s upstream', () => {
    const commitFile = (cwd: string, file: string) => {
      writeFileSync(path.join(cwd, file), 'one\n')
      git(cwd, 'add', file)
      commit(cwd, file)
    }

    it.each(['behind', 'ahead', 'equal', 'diverged', 'detached', 'missing'])(
      'uses the appropriate base when the local branch is %s relative to its upstream',
      async (state) => {
        const initial = git(root, 'rev-parse', 'HEAD')
        const dir = await ensureCheckout(root, 't1')
        git(root, 'remote', 'add', 'tracked', 'https://invalid.example/repo.git')
        git(root, 'remote', 'add', 'origin', 'https://invalid.example/other.git')
        git(root, 'config', 'branch.main.remote', 'tracked')
        git(root, 'config', 'branch.main.merge', 'refs/heads/trunk')
        git(dir, 'switch', '-q', '-c', 'feature')

        if (state === 'behind' || state === 'diverged' || state === 'detached') {
          commitFile(dir, 'upstream.txt')
        }
        git(root, 'update-ref', 'refs/remotes/tracked/trunk', git(dir, 'rev-parse', 'HEAD'))
        git(root, 'update-ref', 'refs/remotes/origin/main', initial)
        if (state === 'ahead' || state === 'diverged') {
          commitFile(root, 'local.txt')
          if (state === 'ahead') git(dir, 'merge', '-q', '--ff-only', 'main')
        }
        if (state === 'detached') git(root, 'switch', '-q', '--detach')
        if (state === 'missing') git(root, 'update-ref', '-d', 'refs/remotes/tracked/trunk')
        commitFile(dir, 'task.txt')

        const files = [{ path: 'task.txt', added: 1, removed: 0 }]
        if (state === 'diverged' || state === 'detached') {
          files.push({ path: 'upstream.txt', added: 1, removed: 0 })
        }
        expect((await checkoutReport(root, dir)).files).toEqual(files)
      },
    )
  })

  it('takes a worktree the agent nested inside it along, leaving that branch too', async () => {
    const dir = await ensureCheckout(root, 't1')
    const inner = path.join(dir, '.claude', 'worktrees', 'inner')
    git(dir, 'worktree', 'add', '-q', '-b', 'worktree-inner', inner)
    git(root, 'worktree', 'lock', inner, '--reason', 'claude session inner')
    expect(await removeCheckout(root, 't1')).toBe(true)
    expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain('.worktrees')
    expect(git(root, 'branch', '--list', 'worktree-inner')).toContain('worktree-inner')
  })
})

describe('unborn repositories', () => {
  let root: string | undefined

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true })
      root = undefined
    }
  })

  it('gives the first task in an empty bare repo the default branch, and later tasks normal detached checkouts once committed', async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lander-bare-')))
    git(root, 'init', '--bare', '-q', '-b', 'main')

    const first = await ensureCheckout(root, 't1')
    expect(checkoutBranch(first)).toBe('main')

    writeFileSync(path.join(first, 'staged.txt'), 'a\nb\n')
    git(first, 'add', 'staged.txt')
    writeFileSync(path.join(first, 'staged.txt'), 'a\nb\nc\n')
    writeFileSync(path.join(first, 'untracked.txt'), 'x\n')
    expect(await checkoutReport(root, first)).toEqual({
      path: first,
      branch: 'main',
      files: [
        { path: 'staged.txt', added: 3, removed: 0 },
        { path: 'untracked.txt', added: 1, removed: 0 },
      ],
      split: {
        commits: 0,
        committed: [],
        uncommitted: [
          { path: 'staged.txt', added: 3, removed: 0 },
          { path: 'untracked.txt', added: 1, removed: 0 },
        ],
      },
    })

    const second = await ensureCheckout(root, 't2')
    expect(checkoutBranch(second)).toBe('t2')

    git(first, 'add', 'staged.txt', 'untracked.txt')
    commit(first, 'initial')
    const mainHead = git(root, 'rev-parse', 'HEAD')
    expect(git(first, 'rev-parse', 'HEAD')).toBe(mainHead)
    expect(await checkoutReport(root, first)).toEqual({
      path: first,
      branch: 'main',
      files: [],
      split: { commits: 0, committed: [], uncommitted: [] },
    })

    const third = await ensureCheckout(root, 't3')
    expect(checkoutBranch(third)).toBeUndefined()
    expect(git(third, 'rev-parse', 'HEAD')).toBe(mainHead)

    // An earlier orphan task with unrelated commits still reports its changes.
    writeFileSync(path.join(second, 'other.txt'), '1\n2\n')
    git(second, 'add', 'other.txt')
    commit(second, 'orphan work')
    writeFileSync(path.join(second, 'wip.txt'), 'w\n')
    expect(await checkoutReport(root, second)).toEqual({
      path: second,
      branch: 't2',
      files: [
        { path: 'other.txt', added: 2, removed: 0 },
        { path: 'wip.txt', added: 1, removed: 0 },
      ],
      split: {
        commits: 1,
        committed: [{ path: 'other.txt', added: 2, removed: 0 }],
        uncommitted: [{ path: 'wip.txt', added: 1, removed: 0 }],
      },
    })

    expect(await removeCheckout(root, 't1')).toBe(true)
    expect(await removeCheckout(root, 't2')).toBe(true)
    expect(await removeCheckout(root, 't3')).toBe(true)
  })

  it('creates a separate orphan branch in a non-bare repo with no commits and reports commits while main is unborn', async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lander-unborn-')))
    git(root, 'init', '-q', '-b', 'main')

    const dir = await ensureCheckout(root, 't1')
    expect(checkoutBranch(dir)).toBe('t1')

    writeFileSync(path.join(dir, 'init.txt'), 'hello\n')
    git(dir, 'add', 'init.txt')
    commit(dir, 'first')
    expect(await checkoutReport(root, dir)).toEqual({
      path: dir,
      branch: 't1',
      files: [{ path: 'init.txt', added: 1, removed: 0 }],
      split: {
        commits: 1,
        committed: [{ path: 'init.txt', added: 1, removed: 0 }],
        uncommitted: [],
      },
    })
  })

  it('assigns the default branch to only one task when two launch concurrently in an empty bare repo', async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lander-bare-race-')))
    git(root, 'init', '--bare', '-q', '-b', 'main')

    const [a, b] = await Promise.all([ensureCheckout(root, 't1'), ensureCheckout(root, 't2')])
    const branches = [checkoutBranch(a), checkoutBranch(b)]
    expect(branches).toContain('main')
    expect(new Set(branches).size).toBe(2)
  })

  it('propagates non-unborn git failures instead of falling back to an empty-tree report', async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lander-nogit-')))
    await expect(ensureCheckout(root, 't1')).rejects.toThrow(/not a git repository/i)
    await expect(
      checkoutReport(root, root, async () => {
        throw new Error('git timed out')
      }),
    ).rejects.toThrow('git timed out')
  })
})

describe('createTaskLocks', () => {
  it('runs work for one key in order and different keys concurrently', async () => {
    const lock = createTaskLocks()
    const log: string[] = []
    let releaseA!: () => void
    const a = lock('k', async () => {
      await new Promise<void>((r) => (releaseA = r))
      log.push('a')
    })
    const b = lock('k', async () => {
      log.push('b')
    })
    const other = lock('other', async () => {
      log.push('other')
    })
    await other
    expect(log).toEqual(['other'])
    releaseA()
    await Promise.all([a, b])
    expect(log).toEqual(['other', 'a', 'b'])
  })

  it('keeps going after a failure', async () => {
    const lock = createTaskLocks()
    await expect(lock('k', async () => Promise.reject(new Error('x')))).rejects.toThrow('x')
    await expect(lock('k', async () => 'ok')).resolves.toBe('ok')
  })
})
