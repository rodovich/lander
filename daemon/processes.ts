// Child-process plumbing shared by the daemon, its host processes, and what
// those hosts spawn.

import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ROOT } from './paths'

// Spawn a host process running a TypeScript entry. Three things are
// load-bearing:
//
//   - **`node --import tsx <entry>`, not the `tsx` bin.** The bin is a wrapper
//     process, so the child would be the wrapper rather than the entry.
//     daemon-watch spawns the daemon the same way (daemon-spawn.mjs).
//   - **`cwd` is lander's own root**, because `--import tsx` resolves against
//     the child's cwd. At a project root it works in this repository and fails
//     with ERR_MODULE_NOT_FOUND in every other one. The directory the work
//     happens in travels in the host's input instead.
//   - **Detached**, so the host leads its own process group and
//     killProcessGroup takes everything it spawned down with it.
export function spawnHostProcess(entry: string): ChildProcess {
  return spawn(process.execPath, ['--import', 'tsx', entry], {
    cwd: ROOT,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env },
  })
}

// How long a host waits for its children to exit after a SIGTERM before it
// SIGKILLs them. The supervisor waits longer than this before SIGKILLing the
// host's group itself.
export const HOST_STOP_GRACE_MS = 5_000

// Signal 0 sends nothing, and reports whether the group still has a member.
export function signalProcessGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal)
    return true
  } catch {
    return false
  }
}

const GROUP_POLL_MS = 100

export async function stopProcessGroups(groups: number[], graceMs: number): Promise<void> {
  for (const g of groups) signalProcessGroup(g, 'SIGTERM')
  const alive = (g: number) => signalProcessGroup(g, 0)
  const deadline = Date.now() + graceMs
  while (groups.some(alive) && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, GROUP_POLL_MS))
  for (const g of groups.filter(alive)) signalProcessGroup(g, 'SIGKILL')
}

// SIGKILL a host's whole process group, falling back to the host alone when
// the group signal isn't available.
export function killProcessGroup(child: ChildProcess): void {
  if (child.pid && signalProcessGroup(child.pid, 'SIGKILL')) return
  try {
    child.kill('SIGKILL')
  } catch {}
}

// Write `input` to a child's stdin and close it, so a child that reads stdin to
// EOF can't hang on it. The error listener is attached first: closing races the
// child's own exit, and a child that has already gone fails the write with
// EPIPE — an 'error' event that, unlistened, is an uncaught exception in
// whichever process spawned it. Ignoring it is correct, because a read end
// that's already gone gives the same guarantee the close exists for.
export function endStdin(child: ChildProcess, input = ''): void {
  child.stdin?.on('error', () => {})
  child.stdin?.end(input)
}

// Call `onLine` with each non-empty, trimmed line a stream produces, holding a
// partial line until the chunk that completes it.
export function onLines(
  stream: NodeJS.ReadableStream | null | undefined,
  onLine: (line: string) => void,
): void {
  let buf = ''
  stream?.on('data', (d: Buffer | string) => {
    buf += d.toString()
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (line) onLine(line)
    }
  })
}

// In a host: read stdin to its end and parse the first non-empty line, which
// is the one JSON input line the daemon writes.
export async function readInputLine<T>(host: string): Promise<T> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  const line = Buffer.concat(chunks)
    .toString('utf8')
    .split('\n')
    .find((l) => l.trim())
  if (!line) throw new Error(`${host}: no input on stdin`)
  return JSON.parse(line) as T
}

// Whether the module at `moduleUrl` is the process entry, as opposed to being
// imported by a test.
export function isEntry(moduleUrl: string): boolean {
  return (
    !!process.argv[1] &&
    fileURLToPath(moduleUrl) === path.resolve(process.argv[1])
  )
}
