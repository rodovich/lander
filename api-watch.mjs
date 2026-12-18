// Runs the API server, restarting it on source edits only once the edited code
// imports (see api-supervisor.mjs).

import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, watch } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { API_SOURCE_DIRS, createApiSupervisor } from './api-supervisor.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const ENTRY = 'server/index.ts'
const PREFLIGHT_TIMEOUT_MS = 30_000

// Tasks can't read the dev terminal, so this file is how one tells whether its
// edit is live: a server process started after the edit and hasn't exited since.
// Written without server/slow-log.ts's fileWriter so that a broken server edit
// can't keep this supervisor from starting.
const LOG_FILE = path.join(
  path.resolve(process.env.LANDER_DATA_ROOT || path.join(ROOT, 'data')),
  'logs',
  'api-watch.log',
)
const log = (message) => {
  const line = `${new Date().toISOString()} ${message}`
  console.error(line)
  try {
    mkdirSync(path.dirname(LOG_FILE), { recursive: true })
    appendFileSync(LOG_FILE, line + '\n')
  } catch {
    // an unwritable log must not stop the server from being run
  }
}

const isSource = (name) => name.endsWith('.ts') && !name.endsWith('.test.ts')

// `VITEST=true` makes server/index.ts skip its boot block: no recovery sweep, no
// listen. The explicit exit keeps a handle some module leaves open from holding
// the check until its timeout.
const preflight = () =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', `await import('./${ENTRY}'); process.exit(0)`],
      {
        cwd: ROOT,
        env: { ...process.env, VITEST: 'true' },
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: PREFLIGHT_TIMEOUT_MS,
      },
    )
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (e) => resolve({ ok: false, error: e.message }))
    child.on('exit', (code, signal) => {
      if (code === 0) resolve({ ok: true })
      else if (signal) resolve({ ok: false, error: `the import check was killed (${signal})` })
      else resolve({ ok: false, error: stderr.trim() || `the import check exited with code ${code}` })
    })
  })

const sup = createApiSupervisor({
  spawn: () =>
    spawn(process.execPath, ['--import', 'tsx', ENTRY], { cwd: ROOT, stdio: 'inherit' }),
  preflight,
  log,
})

let debounce = null
const changed = new Set()
const scheduleChange = (file) => {
  changed.add(file)
  clearTimeout(debounce)
  debounce = setTimeout(() => {
    log(`change detected: ${[...changed].join(', ')}`)
    changed.clear()
    sup.change()
  }, 300)
}

for (const dir of API_SOURCE_DIRS)
  watch(path.join(ROOT, dir), { recursive: true }, (_event, filename) => {
    if (filename && isSource(path.basename(filename))) scheduleChange(path.join(dir, filename))
  })

// The project list dev.mjs rewrites, which the server reads as it boots. Watched
// by its parent directory because dev.mjs replaces it by rename.
const projectsFile = process.env.LANDER_PROJECTS_FILE
if (projectsFile)
  watch(path.dirname(projectsFile), (_event, filename) => {
    if (filename === path.basename(projectsFile)) scheduleChange(filename)
  })

let exiting = false
for (const sig of ['SIGINT', 'SIGTERM'])
  process.on(sig, () => {
    if (exiting) return
    exiting = true
    void sup.shutdown().then(() => process.exit(0))
  })

log('api-watch started')
sup.start()
