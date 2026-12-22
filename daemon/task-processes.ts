// Stopping what a task's commands left running once the task is done with its
// checkout. Agents start servers, watchers and browsers that outlive the
// command, the turn and the agent itself, each in a process group of its own
// that killProcessGroup never reaches. Every flow hands the task's environment
// to the commands it runs, so LANDER_PROJECT and LANDER_TASK still mark those
// processes after their parents have gone.

import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { isInside } from './paths'
import { HOST_STOP_GRACE_MS, stopProcessGroups } from './processes'

export type ProcessEntry = { pid: number; pgid: number; command: string }

export function parsePs(out: string): ProcessEntry[] {
  const entries: ProcessEntry[] = []
  for (const line of out.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s(.*)$/)
    if (m) entries.push({ pid: Number(m[1]), pgid: Number(m[2]), command: m[3] })
  }
  return entries
}

// The process groups holding a process the task started, given each process's
// arguments and environment as `ps axwwe` prints them. A whole group, because ps
// can't show every process's environment: macOS hides it for its own binaries
// (`/bin/sh`, `/bin/zsh`), and a process can overwrite it (Puma does, when it
// renames itself), while another member of the group still shows the tag. Never
// the group holding `selfPid`, which would take this process down with it.
export function taskProcessGroups(
  withEnv: ProcessEntry[],
  project: string,
  taskId: string,
  selfPid: number,
): number[] {
  const own = withEnv.find((e) => e.pid === selfPid)?.pgid
  const groups = new Set<number>()
  for (const e of withEnv) {
    if (e.pgid <= 1 || e.pgid === own) continue
    const words = e.command.split(/\s+/)
    if (words.includes(`LANDER_PROJECT=${project}`) && words.includes(`LANDER_TASK=${taskId}`))
      groups.add(e.pgid)
  }
  return [...groups]
}

export function parseLsofCwds(out: string): Map<number, string> {
  const cwds = new Map<number, string>()
  let pid = 0
  for (const line of out.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && pid) cwds.set(pid, line.slice(1))
  }
  return cwds
}

function run(cmd: string, args: string[], { partialOk = false } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 1 << 28 }, (err, stdout) => {
      if (err && !(partialOk && stdout)) reject(err)
      else resolve(stdout)
    })
  })
}

export type StoppedProcesses = {
  stopped: ProcessEntry[]
  // Processes running inside the checkout outside the task's groups. They may
  // be the user's own, so they are left alone.
  untagged: ProcessEntry[]
}

// The commands returned carry no environment, so they are safe to log.
export async function stopTaskProcesses(
  project: string,
  taskId: string,
  checkout: string | undefined,
  { graceMs = HOST_STOP_GRACE_MS, selfPid = process.pid } = {},
): Promise<StoppedProcesses> {
  const withEnv = parsePs(await run('ps', ['axwwe', '-o', 'pid=,pgid=,command=']))
  const entries = parsePs(await run('ps', ['axww', '-o', 'pid=,pgid=,command=']))
  const groups = taskProcessGroups(withEnv, project, taskId, selfPid)
  await stopProcessGroups(groups, graceMs)
  const stopped = entries.filter((e) => groups.includes(e.pgid))
  if (!checkout) return { stopped, untagged: [] }
  const inside = realpathSync(checkout)
  const cwds = parseLsofCwds(
    // lsof exits 1 when a process it lists has exited by the time it looks,
    // and still prints the rest.
    await run('lsof', ['-a', '-d', 'cwd', '-u', String(process.getuid?.()), '-Fpn'], {
      partialOk: true,
    }),
  )
  const untagged = entries.filter((e) => {
    const cwd = cwds.get(e.pid)
    return !groups.includes(e.pgid) && !!cwd && (cwd === inside || isInside(inside, cwd))
  })
  return { stopped, untagged }
}
