import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  makeFlow,
  resolveLaunchDir,
  codexOptionsFromEnv,
  codexThreadSettings,
  codexUsageBody,
  type CodexFlowDeps,
} from './codex'
import { buildManifestBlock } from '../attachments'
import { captureDriverTurn, driveFlow, goldenInput, recordingSpawn, settle, type DriverTurnFixture } from './testCtx'
import { createCtxRuntime } from './ctx'
import type { HostEvent } from '../host-protocol'

const TASK_PROMPT_TEMPLATE = 'Task prompt.'
function codexFlow(overrides: Partial<CodexFlowDeps> = {}) {
  return makeFlow({
    taskPromptTemplate: TASK_PROMPT_TEMPLATE,
    readProjectDoc: () => undefined,
    resolveGitDirs: () => [],
    ...overrides,
  })
}

function runCodex(input: DriverTurnFixture, overrides: Partial<CodexFlowDeps> = {}) {
  return captureDriverTurn(codexFlow(overrides), input)
}

function permissionArgs(
  projectRoot = '/repo',
  gitDirs: string[] = [],
): string[] {
  const commonDirRule = gitDirs.map((dir) => `,"${dir}"="write"`).join('')
  const profile = `description="Lander workspace edit access",extends=":workspace",workspace_roots={"${projectRoot}"=true},filesystem={":workspace_roots"={".git"="write"}${commonDirRule}},network={enabled=true,allow_local_binding=true}`
  return [
    '--config',
    'default_permissions="lander-edit"',
    '--config',
    `permissions.lander-edit={${profile}}`,
  ]
}

function managedPrompt(prompt: string): string {
  return `${TASK_PROMPT_TEMPLATE}\n\n${prompt}`
}

describe('Codex flow launch', () => {
  describe('resolveLaunchDir', () => {
    const yes = () => true

    it('resumes from the recorded cwd when it still exists', async () => {
      expect(
        resolveLaunchDir({
          root: '/repo',
          recordedCwd: '/repo/sub',
          isDir: yes,
        }),
      ).toEqual({ cwd: '/repo/sub' })
    })

    it('falls back to root when the recorded cwd is gone', async () => {
      expect(
        resolveLaunchDir({
          root: '/repo',
          recordedCwd: '/repo/sub',
          isDir: () => false,
        }),
      ).toEqual({ cwd: '/repo' })
    })

    it('falls back to root when the recorded cwd is root or absent', async () => {
      expect(
        resolveLaunchDir({
          root: '/repo',
          recordedCwd: '/repo',
          isDir: yes,
        }),
      ).toEqual({ cwd: '/repo' })
      expect(resolveLaunchDir({ root: '/repo', isDir: yes })).toEqual({ cwd: '/repo' })
    })
  })

  it('builds first-turn Codex exec args with the workspace edit profile', async () => {
    const launch = await runCodex({
      task: {},
      prompt: 'hello codex',
      root: '/repo',
      cwd: '/repo/subdir',
      env: {
        PATH: '/repo/bin:/usr/bin',
        LANDER_API: 'http://localhost:6181',
        LANDER_PROJECT: 'proj',
        LANDER_TASK: 'task-1',
        LANDER_TOKEN: 'secret-token',
      },
    })

    expect(launch.env).toMatchObject({
      PATH: '/repo/bin:/usr/bin',
      LANDER_API: 'http://localhost:6181',
      LANDER_PROJECT: 'proj',
      LANDER_TASK: 'task-1',
      LANDER_TOKEN: 'secret-token',
    })
    expect(launch.args).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      ...permissionArgs(),
      '--config',
      'shell_environment_policy.inherit=all',
      '--config',
      'shell_environment_policy.ignore_default_excludes=true',
      '--config',
      'shell_environment_policy.include_only=["PATH","LANDER_*"]',
      '--cd',
      '/repo/subdir',
      '--',
      managedPrompt('hello codex'),
    ])
    expect(launch.args.join('\0')).not.toContain('secret-token')
    expect(launch.args).not.toContain('--sandbox')
    expect(launch.args.join('\0')).not.toContain('sandbox_mode')
    expect(launch.args.join('\0')).toContain('extends=":workspace"')
    expect(launch.args.join('\0')).toContain('":workspace_roots"={".git"="write"}')
  })

  it('makes a lander checkout the whole workspace and tells the agent about it', async () => {
    const wt = '/repo/.worktrees/t1'
    const launch = await runCodex(
      { task: {}, prompt: 'work', root: '/repo', cwd: wt, checkout: wt },
      {
        resolveGitDirs: (cwd) => {
          expect(cwd).toBe(wt)
          return ['/repo/.git', '/repo/.git/worktrees/t1']
        },
      },
    )
    const joined = launch.args.join('\0')
    expect(joined).toContain(
      permissionArgs(wt, ['/repo/.git', '/repo/.git/worktrees/t1'])[3],
    )
    expect(joined).not.toContain('workspace_roots={"/repo"=true}')
    expect(launch.args.slice(-4, -2)).toEqual(['--cd', wt])
    expect(launch.args.at(-1)).toContain(
      'This task works in a git worktree lander created for it at `/repo/.worktrees/t1`',
    )

    const outside = await runCodex({
      task: {},
      prompt: 'work',
      root: '/repo',
      cwd: '/repo',
    })
    expect(outside.args.at(-1)).not.toContain('git worktree lander created')
  })

  it('resolves a linked worktree’s own git dir as well as the common dir', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'lander-codex-gitdirs-')))
    try {
      const git = (cwd: string, ...args: string[]) =>
        execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' })
      git(root, 'init', '-q')
      git(root, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'x')
      const wt = path.join(root, '.worktrees', 't1')
      git(root, 'worktree', 'add', '-q', '--detach', wt)
      const launch = await runCodex(
        { task: {}, prompt: 'work', root, cwd: wt, checkout: wt },
        { resolveGitDirs: undefined },
      )
      const joined = launch.args.join('\0')
      expect(joined).toContain(`"${path.join(root, '.git')}"="write"`)
      expect(joined).toContain(`"${path.join(root, '.git', 'worktrees', 't1')}"="write"`)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('grants worktrees access to the resolved Git dirs', async () => {
    const options: Partial<CodexFlowDeps> = {
      taskPromptTemplate: TASK_PROMPT_TEMPLATE,
      resolveGitDirs: (cwd) => {
        expect(cwd).toBe('/worktrees/feature')
        return ['/repo/.git']
      },
    }

    const launch = await runCodex({
      task: {},
      prompt: 'edit worktree',
      root: '/worktrees/feature',
      cwd: '/worktrees/feature',
      env: {},
    }, options)

    expect(launch.args).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      ...permissionArgs('/worktrees/feature', ['/repo/.git']),
      '--config',
      'shell_environment_policy.inherit=all',
      '--config',
      'shell_environment_policy.ignore_default_excludes=true',
      '--config',
      'shell_environment_policy.include_only=["PATH","LANDER_*"]',
      '--cd',
      '/worktrees/feature',
      '--',
      managedPrompt('edit worktree'),
    ])
  })

  it('builds Codex resume args from the provider session id', async () => {
    const launch = await runCodex({
      task: {
        sessionId: '019f0000-0000-7000-8000-000000000001',
      },
      prompt: 'follow up',
      root: '/repo',
      cwd: '/repo/subdir',
      env: { LANDER_TASK: 'task-1' },
    })

    expect(launch.args).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      ...permissionArgs(),
      '--config',
      'shell_environment_policy.inherit=all',
      '--config',
      'shell_environment_policy.ignore_default_excludes=true',
      '--config',
      'shell_environment_policy.include_only=["PATH","LANDER_*"]',
      '--cd',
      '/repo/subdir',
      'resume',
      '019f0000-0000-7000-8000-000000000001',
      '--',
      managedPrompt('follow up'),
    ])
  })

  it('adds optional Codex profile and config flags before resume', async () => {
    const options: Partial<CodexFlowDeps> = {
      taskPromptTemplate: TASK_PROMPT_TEMPLATE,
      profile: 'lander-codex',
      configOverrides: ['model="gpt-5-codex"', 'approval_policy="never"'],
    }
    const launch = await runCodex({
      task: {
        sessionId: '019f0000-0000-7000-8000-000000000001',
      },
      prompt: 'configured follow up',
      root: '/repo',
      cwd: '/repo/subdir',
      env: { LANDER_TASK: 'task-1' },
    }, options)

    expect(launch.args).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--profile',
      'lander-codex',
      '--config',
      'model="gpt-5-codex"',
      '--config',
      'approval_policy="never"',
      ...permissionArgs(),
      '--config',
      'shell_environment_policy.inherit=all',
      '--config',
      'shell_environment_policy.ignore_default_excludes=true',
      '--config',
      'shell_environment_policy.include_only=["PATH","LANDER_*"]',
      '--cd',
      '/repo/subdir',
      'resume',
      '019f0000-0000-7000-8000-000000000001',
      '--',
      managedPrompt('configured follow up'),
    ])
  })

  it('adds optional Codex profile and config flags before per-run env config', async () => {
    const options: Partial<CodexFlowDeps> = {
      taskPromptTemplate: TASK_PROMPT_TEMPLATE,
      profile: 'lander-codex',
      configOverrides: ['model="gpt-5-codex"', 'approval_policy="never"'],
    }
    const launch = await runCodex({
      task: {},
      prompt: 'use configured codex',
      root: '/repo',
      cwd: '/repo',
      env: { LANDER_TASK: 'task-1' },
    }, options)

    expect(launch.args).toEqual([
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--profile',
      'lander-codex',
      '--config',
      'model="gpt-5-codex"',
      '--config',
      'approval_policy="never"',
      ...permissionArgs(),
      '--config',
      'shell_environment_policy.inherit=all',
      '--config',
      'shell_environment_policy.ignore_default_excludes=true',
      '--config',
      'shell_environment_policy.include_only=["PATH","LANDER_*"]',
      '--cd',
      '/repo',
      '--',
      managedPrompt('use configured codex'),
    ])
  })

  // Codex parses the prompt as a positional, so a prompt whose first character
  // is `-` is read as a flag: `codex exec "- bullet"` errors with "unexpected
  // argument" (v0.144.5), and codex's own tip is to pass it after `--`. The
  // task-management template currently leads every prompt, so no user text can
  // reach argv position 1 — these assertions keep that a property of the argv
  // rather than an accident of what the template happens to start with.
  it('terminates flag parsing before the prompt on a fresh exec', async () => {
    const launch = await runCodex({
      task: {},
      prompt: '- bullet one\n- bullet two',
      root: '/repo',
      cwd: '/repo',
      env: {},
    })

    expect(launch.args.at(-2)).toBe('--')
    expect(launch.args.at(-1)).toContain('- bullet one')
  })

  it('terminates flag parsing before the prompt on resume', async () => {
    const launch = await runCodex({
      task: {
        sessionId: '019f0000-0000-7000-8000-000000000001',
      },
      prompt: '--help me',
      root: '/repo',
      cwd: '/repo',
      env: {},
    })

    expect(launch.args.at(-2)).toBe('--')
    expect(launch.args.at(-1)).toContain('--help me')
  })

  it.each([undefined, 'thread-1'])('offers image paths without attaching pixels (session %s)', async (sessionId) => {
    const attachments = [
      { id: 'img1', name: 'first.png', mime: 'image/png', size: 12 },
      { id: 'img2', name: 'second.png', mime: 'image/png', size: 13 },
    ]
    const filesDir = '/files'
    const manifestBlock = buildManifestBlock(filesDir, attachments)
    const launch = await runCodex({
      task: { sessionId },
      prompt: 'look at this',
      root: '/repo',
      cwd: '/repo',
      env: {},
      attachments,
      filesDir,
      materialized: { filesDir, manifestBlock },
    })

    expect(launch.args).not.toContain('-i')
    expect(launch.args).not.toContain('--image')
    expect(launch.args.at(-2)).toBe('--')
    expect(launch.args.at(-1)).toContain(manifestBlock)
    expect(launch.args.at(-1)).toContain('/files/img1')
    expect(launch.args.at(-1)).toContain('/files/img2')
  })

  it('parses optional Codex profile and config overrides from env', async () => {
    expect(
      codexOptionsFromEnv({
        LANDER_CODEX_PROFILE: ' lander-codex ',
        LANDER_CODEX_CONFIG: '\nmodel="gpt-5-codex"\n approval_policy="never" \n',
      }),
    ).toEqual({
      profile: 'lander-codex',
      configOverrides: ['model="gpt-5-codex"', 'approval_policy="never"'],
    })
    expect(codexOptionsFromEnv({ LANDER_CODEX_PROFILE: ' ', LANDER_CODEX_CONFIG: '\n' })).toEqual(
      {},
    )
  })

  it('does not mint a session before Codex reports its thread', async () => {
    const launch = await runCodex({ task: {}, root: '/repo', cwd: '/repo' })
    expect(launch.events.filter((e) => e.kind === 'state-patch')).toEqual([])
  })

  it('publishes model and effort while Codex is idle after turn.started', async () => {
    const events: HostEvent[] = []
    const { calls, spawn } = recordingSpawn()
    const runtime = createCtxRuntime(goldenInput({ name: 'settings', chunks: [] }), {
      emit: (event) => events.push(event),
      spawn,
    })
    const threads: string[] = []
    const model = { model: 'gpt-6-astra', effort: 'low' }
    let resolveSettings!: (settings: typeof model) => void
    const settings = new Promise<typeof model>((resolve) => { resolveSettings = resolve })
    const turn = runtime.runTurn(codexFlow({
      readThreadSettings: (threadId) => {
        threads.push(threadId)
        return settings
      },
    }))
    await settle()
    const child = calls[0].child
    try {
      child.stdout.emit('data', Buffer.from(
        '{"type":"thread.started","thread_id":"thread-1"}\n{"type":"turn.started"}\n',
      ))
      await settle()
      expect(events.some((event) => event.kind === 'update' && event.committed)).toBe(true)
      expect(threads).toEqual(['thread-1'])
      resolveSettings(model)
      await settle()
      expect(events.at(-1)).toMatchObject({
        kind: 'update',
        drivingModel: 'gpt-6-astra',
        reasoningEffort: 'low',
        usageChanged: false,
      })
      child.stdout.emit('data', Buffer.from(
        '{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":7}}\n',
      ))
    } finally {
      resolveSettings(model)
      child.emit('close', 0)
      await turn
    }
    expect(threads).toEqual(['thread-1'])
  })

  it.each([2, 3])('publishes settings when lookup %i first finds the model', async (availableAt) => {
    const threads: string[] = []
    const { events } = await driveFlow(
      {
        name: 'settings',
        chunks: [[
          JSON.stringify({ type: 'thread.started', thread_id: 'thread-1' }),
          JSON.stringify({ type: 'turn.started' }),
        ], [
          JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'hello' } }),
        ], [
          JSON.stringify({
            type: 'turn.completed',
            usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 },
          }),
        ]],
      },
      codexFlow({
        readThreadSettings: async (threadId) => {
          threads.push(threadId)
          if (threads.length < availableAt) return {}
          return { model: 'gpt-6-astra', effort: 'low' }
        },
      }),
    )
    expect(threads).toEqual(Array.from({ length: availableAt }, () => 'thread-1'))
    const modelAt = events.findIndex((e) => e.kind === 'update' && e.drivingModel === 'gpt-6-astra')
    const usageAt = events.findIndex((e) => e.kind === 'update' && e.usageChanged)
    expect(modelAt).toBeGreaterThan(-1)
    expect(usageAt).toBeGreaterThan(-1)
    expect(modelAt < usageAt).toBe(availableAt === 2)
  })

  it('reads the 5-hour and weekly windows from the app-server’s rate limits', () => {
    const result = {
      rateLimits: {
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1793856921 },
        secondary: { usedPercent: 32, windowDurationMins: 10080, resetsAt: 1794425663 },
      },
    }
    expect(codexUsageBody(result)).toEqual({
      session: { utilization: 100, resetsAt: '2026-11-05T05:35:21.000Z' },
      weekly: { utilization: 32, resetsAt: '2026-11-11T19:34:23.000Z' },
    })
    expect(codexUsageBody({ rateLimits: { primary: null, secondary: null } })).toBeNull()
  })

  it('reads a thread’s model and effort from thread/read', () => {
    expect(
      codexThreadSettings({
        thread: { id: 't', model: 'gpt-6-astra', reasoningEffort: 'low' },
      }),
    ).toEqual({ model: 'gpt-6-astra', effort: 'low' })
    expect(codexThreadSettings({ thread: { model: null, reasoningEffort: null } })).toEqual({})
  })

  it('leaves the stdin banner out of a failed run’s stderr', async () => {
    const { result } = await driveFlow(
      {
        name: 'out of credits',
        chunks: [],
        exitCode: 1,
        stderrChunks: [
          'Reading additional input from stdin...\nYour workspace is out of credits.\n',
        ],
      },
      codexFlow(),
    )
    expect(result).toEqual({ exitCode: 1, stderr: 'Your workspace is out of credits.' })
  })
})
