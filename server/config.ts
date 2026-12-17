import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseProjects, type Project } from './projects'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const LANDER_BIN_DIR = path.join(ROOT, 'bin')

// Everything this installation persists — per-project task dirs, the UI token —
// lives under here. ./data in the checkout normally; LANDER_DATA_ROOT moves it,
// which is how the test suite keeps its scratch project out of the developer's
// live data dir (the suite recursively deletes its own root at teardown, and an
// interrupted run would otherwise strand a task dir inside the repo).
export const DATA_ROOT = process.env.LANDER_DATA_ROOT
  ? path.resolve(process.env.LANDER_DATA_ROOT)
  : path.join(ROOT, 'data')

export const PROJECTS = parseProjects(DATA_ROOT, process.env, process.cwd())
// Which bundled watchers the user has switched on (see watchers.ts).
export const WATCHERS_FILE = path.join(DATA_ROOT, 'watchers.json')
export const PROJECT_BY_SLUG = new Map<string, Project>(
  PROJECTS.map((p) => [p.slug, p]),
)
// Daemon split: runs are driven by the host
// daemon over a WebSocket — the server holds task state, drives the queue, and
// serves the API/UI, but never spawns a process, touches a pid, or parses
// stream-json. The daemon authenticates its WS upgrade with DAEMON_TOKEN.
export const DAEMON_TOKEN =
  process.env.LANDER_DAEMON_TOKEN?.trim() ||
  process.env.LANDER_UI_TOKEN?.trim() ||
  ''

export const port = Number(process.env.PORT ?? 6181)
