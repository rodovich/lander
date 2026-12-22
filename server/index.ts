import { Hono, type Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { HTTPException } from 'hono/http-exception'
import { serve } from '@hono/node-server'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  readdir,
  readFile,
  writeFile,
  mkdir,
  rename,
  stat,
} from 'node:fs/promises'
import path from 'node:path'
import { errorMessage } from '../shared/errorMessage'
import { sleep } from '../shared/sleep'
import {
  attachDaemonServer,
  closeDaemonConnections,
  sendToDaemon,
  requestProjectGrant,
  requestAppStatus,
  requestAppAction,
  requestAppLog,
} from './daemon'
import {
  announcedWatchers,
  readWatchersStore,
  setWatcherEnabled,
  watcherRefusal,
} from './watchers'
import type { TelemetryItem } from './protocol'
import { drainMutationLocks, newestFirst, withMutationLock } from './store'
import type { Project } from './projects'
import { conversationText } from '../shared/conversationText'
import { readStamps, readThroughOf } from '../shared/readMarker'
import {
  publicTask,
  taskFlow,
  recordStatusTransition,
  reviveRiding,
  recordAttachmentOnMessage,
  applyRelaunch,
  applyRetryRecovery,
  relaunchBrief,
  attributedPrompt,
  armScheduledRelaunch,
  isSealedRun,
  openRide,
  pushUserItem,
  pushEventItem,
  userItems,
  hasOwnScheduledRide,
  hasPendingTrigger,
  clearPendingTriggers,
  saveWatchState,
  clearScheduledTime,
  type TaskActionInput,
} from './tasks'
import { actionText, recordTaskAction } from './task-actions'
import { TASK_ID, taskKey } from './task-identity'
import { etagMatches } from './task-links'
import { searchTasks } from './task-search'
import {
  conversationIndex,
  type ConversationIndex,
  type TaskSearch,
} from '../shared/conversationSearch'
import {
  saveAttachment,
  readAttachmentMeta,
  openAttachment,
  isAttachmentId,
  AttachmentTooLargeError,
  MAX_ATTACHMENT_BYTES,
  type Attachment,
} from './attachments'
import {
  createAsk,
  wireAsk,
  answerAsk,
  answerDelivery,
  chosenOption,
  withdrawOpenAsks,
  validateAskForm,
  askItems,
  nextAskId,
  relaunchRetryOf,
  type Ask,
  type AskForm,
} from './asks'
import { flowCaps, flowRegistry } from './flows'
import { TITLE_MAX_CHARS, generateTitle } from './title'
import { createSlowLog, fileWriter } from './slow-log'
import { readStats } from './stats'
import { createComposedStore, type ComposedMessage } from './composed'
import { unsettledChildren } from './managed'
import type { Task } from './task-record'
import {
  DAEMON_TOKEN,
  DATA_ROOT,
  PROJECTS,
  PROJECT_BY_SLUG,
  WATCHERS_FILE,
  port,
} from './config'
import {
  mutateTask,
  mutateTaskInPools,
  noSuchTask,
  noTask,
  readListed,
  readTask,
  readTasks,
  taskLinkIndex,
  writeTask,
} from './task-store'
import {
  parseWatchBody,
  resolveAfter,
  resolveAttachments,
  resolveNewTaskFlow,
  resolveRepeat,
  resolveSchedule,
  validateFlowConfig,
} from './request-inputs'
import {
  archiving,
  claimTaskRun,
  driveClaimedTask,
  endManagedTasks,
  ensureTitle,
  hasLiveRun,
  interruptRun,
  launchScheduled,
  launchTask,
  managedDescendants,
  markChildrenSeen,
  mutateThenDrive,
  readProjectFamily,
  recordCleanupFailure,
  recoverQueues,
  releaseCheckoutIfAtRest,
  touchApp,
  watcherRunRequest,
} from './engine'

export { launchScheduled, recoverQueues, releaseCheckoutIfAtRest }

// A task's id: a short, URL-safe nanoid-style token, distinct from the provider
// session id (see Task.sessionId). Chars are drawn from
// a 64-symbol alphabet, so `& 63` over random bytes is uniform. Tasks refer to
// each other by this id; it's the filename, the URL segment, the LANDER_TASK env,
// and the x-lander-task header.
const ID_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-'
function newTaskId(): string {
  const bytes = randomBytes(10)
  let id = ''
  for (let i = 0; i < bytes.length; i++) id += ID_ALPHABET[bytes[i] & 63]
  return id
}

// What a title over the limit is refused with, on creation and on rename alike.
const titleTooLong = `a title may be at most ${TITLE_MAX_CHARS} characters`
// Per project, the tasks whose row started an app that lander is running, as
// the daemon last reported them.
let tasksWithApps = new Map<string, string[]>()

// The latest telemetry snapshot each flow pushed, keyed by FLOW NAME (decision
// 6). A producing flow owns the fetch + refresh schedule and sends a `telemetry`
// message on each refresh, which lands here via the WS handler; the server only
// caches the items and serves them (the tasks poll embeds them, /api/telemetry
// returns them). The server never learns what the items mean, nor reads any
// credential — which is what lets it move into a credential-less container later.
const telemetryCache = new Map<string, TelemetryItem[]>()

// The shared secret that marks a request as coming from the human's browser
// (vs. a task's `lander` CLI). Prefer the env var dev.mjs sets — it hands the
// same value to Vite so the client can send it — and fall back to a persisted
// file so a manual API restart keeps the value the running browser already
// holds. Generated on first use.
//
// Tasks don't get this in their env — but only because two things keep it out:
// dev.mjs hands it to this process alone rather than to the environment all
// three processes inherit, and the daemon deletes its own copy once it has read
// it (server/secrets.ts). Both were absent until recently, and the value did
// reach every task's shell, where presenting it here resolves as `ui`.
//
// It is not out of a task's reach, and nothing here can put it there: a fully
// adversarial task on the same machine can read the file, fetch it from the Vite
// dev server, or read another process's exec-time environment. That is inherent
// to running untrusted agents as the same user. What the two measures above buy
// is that it no longer arrives by default, in every shell, for free.
async function loadUiToken(): Promise<string> {
  const fromEnv = process.env.LANDER_UI_TOKEN?.trim()
  if (fromEnv) return fromEnv
  const file = path.join(DATA_ROOT, '.ui-token')
  try {
    const existing = (await readFile(file, 'utf8')).trim()
    if (existing) return existing
  } catch {
    // not yet created
  }
  const token = randomUUID()
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, token + '\n', { mode: 0o600 })
  return token
}

const UI_TOKEN = await loadUiToken()

// Who made a mutating request. `ui` is the trusted human browser (presented the
// UI token) and may grant any permission. `task` is an authenticated task (sent
// a matching X-Lander-Token for the id it claims) and may only pass on perms it
// holds itself. `anon` is an unidentified caller and may grant nothing.
type Principal =
  | { kind: 'ui' }
  | { kind: 'task'; task: Task; slug: string; id: string }
  | { kind: 'anon' }

async function resolvePrincipal(req: {
  header(name: string): string | undefined
}): Promise<Principal> {
  if (req.header('x-lander-ui-token') === UI_TOKEN) return { kind: 'ui' }
  const token = req.header('x-lander-token')
  const taskId = req.header('x-lander-task')
  const projectSlug = req.header('x-lander-project')
  if (token && taskId && projectSlug && TASK_ID.test(taskId)) {
    const project = PROJECT_BY_SLUG.get(projectSlug)
    const task = project && (await readTask(project.dataDir, taskId))
    // Constant value compare is fine here: the token is a random UUID, so a
    // timing side-channel doesn't meaningfully narrow the search space. The
    // header id is the task's id, carried on the principal so callers needn't
    // re-read the (legacy-named) field off the task.
    if (task && task.token && task.token === token)
      return { kind: 'task', task, slug: projectSlug, id: taskId }
  }
  return { kind: 'anon' }
}

function isSelfPrincipal(principal: Principal, project: Project, id: string): boolean {
  return principal.kind === 'task' && principal.slug === project.slug && principal.id === id
}

// Whether the calling task launched this one, the test for one task landing,
// pacing, or archiving another. A task saved before spawnedByProject existed
// counts as the caller's when the caller's id is unique across projects.
async function launchedBy(
  task: Pick<Task, 'spawnedBy' | 'spawnedByProject'>,
  principal: Extract<Principal, { kind: 'task' }>,
): Promise<boolean> {
  if (task.spawnedBy !== principal.id) return false
  if (task.spawnedByProject !== undefined) return task.spawnedByProject === principal.slug
  try {
    const matches = await taskLinkIndex.linksForId(principal.id)
    return matches.length === 1 && matches[0].projectSlug === principal.slug
  } catch {
    return false
  }
}

async function recordPrincipalTaskAction(
  principal: Principal,
  targetProject: Project,
  action: TaskActionInput,
  at: string,
): Promise<void> {
  if (
    principal.kind !== 'task' ||
    isSelfPrincipal(principal, targetProject, action.target.id)
  )
    return
  const actorProject = PROJECT_BY_SLUG.get(principal.slug)
  if (!actorProject) return
  await recordTaskAction(
    path.join(actorProject.dataDir, `${principal.id}.json`),
    action,
    at,
    mutateTask,
  )
}

type AppEnv = { Variables: { principal: Principal } }
export const app = new Hono<AppEnv>()

app.onError((e, c) => {
  if (e instanceof AttachmentTooLargeError) return c.json({ error: e.message }, 413)
  if (e instanceof HTTPException) return c.json({ error: e.message }, e.status)
  console.error(e)
  return c.json({ error: errorMessage(e) }, 500)
})

async function jsonBody<T>(c: Pick<Context, 'req'>): Promise<T> {
  const body: unknown = await c.req.json().catch(() => undefined)
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new HTTPException(400, { message: 'the request body must be a JSON object' })
  return body as T
}

// A route's path and handler, to spread into app.get/post/patch. Taking the path
// here types the handler's params from it.
type Route<P extends string> = [P, (c: Context<AppEnv, P>) => Reply]
type Reply = Response | Promise<Response>

// A segment the wrapper's path pattern guarantees, which Hono's param typing
// can't see through a generic path type.
const segment = (c: Context<AppEnv>, name: 'project' | 'id') => c.req.param(name) ?? ''

function projectRoute<P extends `/api/:project/${string}`>(
  pattern: P,
  handler: (c: Context<AppEnv, P>, project: Project) => Reply,
): Route<P> {
  return [
    pattern,
    (c) => {
      const project = PROJECT_BY_SLUG.get(segment(c as Context<AppEnv>, 'project'))
      if (!project) return c.json({ error: 'unknown project' }, 404)
      return handler(c, project)
    },
  ]
}

// Whether the task exists is the handler's to decide.
function taskRoute<P extends `/api/:project/tasks/:id${string}`>(
  pattern: P,
  handler: (
    c: Context<AppEnv, P>,
    task: { project: Project; id: string; file: string },
  ) => Reply,
): Route<P> {
  return projectRoute(pattern, (c, project) => {
    const id = segment(c as Context<AppEnv>, 'id')
    if (!TASK_ID.test(id)) return c.json({ error: 'invalid task id' }, 400)
    return handler(c, { project, id, file: path.join(project.dataDir, `${id}.json`) })
  })
}

// Times every request; writes nothing until the boot block below gives it a
// file, so tests importing `app` leave no log behind.
let writeSlowLine: ((line: string) => void) | null = null
const slowLog = createSlowLog((line) => writeSlowLine?.(line))
app.use('*', slowLog.middleware)

app.use('/api/*', async (c, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) return next()

  const principal = await resolvePrincipal(c.req)
  c.set('principal', principal)
  if (principal.kind === 'anon')
    return c.json({ error: 'authentication required' }, 401)
  await next()
})

// The per-flow status telemetry each producing adapter pushes, as an { agent:
// items } map — the same cache the tasks poll embeds. Opaque to the server; empty
// object until the first push lands. (The Claude flow publishes two usage meters
// here; other flows publish their own items or none.)
app.get('/api/telemetry', (c) =>
  c.json(Object.fromEntries(telemetryCache)),
)

// List the configured projects; the first is the default the UI redirects to.
app.get('/api/projects', (c) =>
  c.json(PROJECTS.map((p) => ({ path: p.path, slug: p.slug }))),
)

app.get('/api/task-links', async (c) => {
  const snapshot = await taskLinkIndex.snapshot()
  c.header('ETag', snapshot.etag)
  c.header('Cache-Control', 'no-cache')
  if (etagMatches(c.req.header('if-none-match'), snapshot.etag))
    return c.body(null, 304)
  return c.json({ links: snapshot.links })
})

// The stats dashboard's facts across every configured project, each tagged with
// its project's slug so the client can narrow to one without a refetch.
app.get('/api/stats', async (c) => c.json(await readStats(PROJECTS)))

app.get(...projectRoute('/api/:project/tasks', async (c, project) => {
  // By default only active tasks are listed; `?archived=1` lists only the
  // archived ones instead, each tagged so the UI can mark the row and offer
  // Restore.
  // Flow status telemetry rides along with every tasks poll so the client never
  // has to decide when it's stale (the producing adapter refreshes and pushes it
  // — decision 6). It's global, not per-project — the same { agent: items } map
  // on every project's response.
  const telemetry = Object.fromEntries(telemetryCache)
  // So do the project's flows, for the same reason: a daemon's announcement
  // changes the picker options and grant capabilities without changing any task.
  const flows = flowRegistry(project.slug)
  // `?view=summary` serves each task without its conversation (see
  // taskSummary). Opt-in: with no param the response is what it always was,
  // so the running client and any third-party caller are unaffected.
  const summary = c.req.query('view') === 'summary'
  const archived = c.req.query('archived') === '1'
  const pool = archived ? project.archiveDir : project.dataDir
  const tag = <T extends object>(t: T) => (archived ? { ...t, archived: true } : t)
  // `?q=` searches each listed task's conversation, so a caller that lists
  // summaries can still find tasks by what was said in them.
  // `?expand=<id>:<n>,…` sets how many matches a task lists, in place of the
  // default.
  const query = (c.req.query('q') ?? '').trim().toLowerCase()
  const limits = new Map(
    (c.req.query('expand') ?? '').split(',').flatMap((pair) => {
      const [id, n] = pair.split(':')
      const limit = Number(n)
      return Number.isInteger(limit) && limit > 0 ? [[id, limit] as const] : []
    }),
  )
  let tasks: object[]
  let indexed: { id: string; index: ConversationIndex }[]
  if (summary) {
    const listed = (await readListed(pool)).flatMap(({ id, value }) =>
      value ? [{ id, ...value }] : [],
    )
    tasks = listed.map(({ summary: s }) => tag(s)).sort(newestFirst)
    indexed = listed
  } else {
    const full = await readTasks(pool)
    tasks = full.map((t) => publicTask(tag(t)))
    indexed = query ? full.map((t) => ({ id: t.id, index: conversationIndex(t) })) : []
  }
  return c.json({
    tasks,
    apps: tasksWithApps.get(project.slug) ?? [],
    telemetry,
    flows,
    ...(query
      ? {
          search: {
            query,
            matches: searchTasks(indexed, query, limits),
          } satisfies TaskSearch,
        }
      : {}),
  })
}))

// A single task by id (for `lander view`). Same public shape as the list, plus,
// with `?conversation=folded|expanded`, the conversation as plain text
// (conversationText) — rendered here so the dependency-free CLI folds turns with
// the same code the UI does.
app.get(...taskRoute('/api/:project/tasks/:id', async (c, { project, id }) => {
  const conversation = c.req.query('conversation')
  const respond = (task: Task) =>
    c.json({
      ...publicTask(task),
      ...(conversation === 'folded' || conversation === 'expanded'
        ? {
            conversation: conversationText(task, {
              expand: conversation === 'expanded',
            }),
          }
        : {}),
    })
  let viewed: Task | undefined
  const response = await withMutationLock(taskKey(project.slug, id), async () => {
    const task = await readTask(project.dataDir, id)
    if (task) {
      viewed = task
      return respond(task)
    }
    // Fall back to the archive under the same lock as pool moves, so restore
    // cannot slip between the two probes and manufacture a false 404.
    const archived = await readTask(project.archiveDir, id)
    if (archived) return respond({ ...archived, archived: true })
    return c.json({ error: noTask(id) }, 404)
  })
  if (viewed?.managed)
    await recordParentView(project, viewed, await resolvePrincipal(c.req))
  return response
}))

// A parent's view counts as reading every ride of the child that had ended by
// then, whatever part of it the caller went on to print.
async function recordParentView(
  project: Project,
  child: Task,
  viewer: Principal,
): Promise<void> {
  if (viewer.kind !== 'task' || viewer.slug !== project.slug) return
  if (viewer.id !== child.spawnedBy) return
  const endedAt = child.rides?.filter((r) => r.endedAt).at(-1)?.endedAt
  if (!endedAt) return
  await mutateTask(path.join(project.dataDir, `${viewer.id}.json`), (t) => {
    markChildrenSeen(t, { [child.id]: endedAt })
  }).catch(() => {})
}

// A SIBLING of the /flows/:name resolver below, not a replacement: that one
// serves the unrelated user command-flow scripts for the `lander flow` CLI. The
// two notions of "flow" converge in step 6; the different segment count keeps
// them from colliding until then.
app.get(...projectRoute('/api/:project/flows', async (c, project) => {
  return c.json({ flows: flowRegistry(project.slug) })
}))

app.get('/api/watchers', async (c) => {
  const { enabled } = await readWatchersStore(WATCHERS_FILE)
  return c.json({
    watchers: announcedWatchers().map((meta) => ({
      ...meta,
      enabled: enabled.includes(meta.name),
    })),
  })
})

// Human-only: a watcher reads outside systems with the user's credentials, so
// a task must not be able to switch one on for itself.
app.post('/api/watchers/:name', async (c) => {
  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'not authorized to switch watchers' }, 403)
  const { enabled } = await jsonBody<{ enabled?: unknown }>(c)
  if (typeof enabled !== 'boolean')
    return c.json({ error: 'enabled must be true or false' }, 400)
  const store = await setWatcherEnabled(WATCHERS_FILE, c.req.param('name'), enabled)
  return c.json({ enabled: store.enabled })
})

// Flow names are bare filenames (<name>.js under the project's flows dir), so
// reject anything with path separators or dots that could traverse out of it.
const FLOW_NAME = /^[\w-]+$/

// Resolve a flow script's path for the `lander flow` CLI to import and run. The
// server only locates the file (keeping it the source of truth for where flows
// live); execution happens in the CLI, which shares this filesystem.
app.get(...projectRoute('/api/:project/flows/:name', async (c, project) => {
  const name = c.req.param('name')
  if (!FLOW_NAME.test(name)) return c.json({ error: 'invalid flow name' }, 400)
  const file = path.join(project.flowsDir, `${name}.js`)
  try {
    await stat(file)
    return c.json({ path: file })
  } catch {
    return c.json({ error: `unknown flow: ${name}` }, 404)
  }
}))

// Both upload routes take one file per request as the raw body, typed by its
// content-type and named by the `name` query parameter, so it streams to disk.
// A declared over-size length is refused before reading: once the server answers
// mid-body, the client may see a reset connection instead of the 413.
async function saveUpload(c: Context, project: Project): Promise<Attachment> {
  if (Number(c.req.header('content-length')) > MAX_ATTACHMENT_BYTES)
    throw new AttachmentTooLargeError()
  return saveAttachment(project.attachmentsDir, {
    name: c.req.query('name'),
    mime: c.req.header('content-type'),
    body: c.req.raw.body ?? [],
  })
}

// Upload a file/image attachment to a project's durable blob store, returning
// its ref ({id,name,mime,size}). Only an identified caller may upload — the
// human (UI token) or an authenticated task — so an anon request can't fill the
// store. A follow-up POST /tasks or /messages carries the returned ids to
// associate them with a message.
app.post(...projectRoute('/api/:project/attachments', async (c, project) =>
  c.json({ attachment: await saveUpload(c, project) }, 201),
))

// Stream an attachment's bytes from the durable store. Serves both the browser
// (thumbnails/downloads, UI token) and the daemon, which fetches here to
// materialize a task's files at turn time (authenticating with the task's
// LANDER_TOKEN). Only an identified caller may read; the store isn't scoped
// per-task, so any task in the project may fetch any of its attachments — fine
// under the same-project trust model.
app.get(...projectRoute('/api/:project/attachments/:id', async (c, project) => {
  const principal = await resolvePrincipal(c.req)
  if (principal.kind === 'anon')
    return c.json({ error: 'not authorized' }, 403)
  const id = c.req.param('id')
  if (!isAttachmentId(id)) return c.json({ error: 'invalid attachment id' }, 400)
  const meta = await readAttachmentMeta(project.attachmentsDir, id)
  const bytes = meta && openAttachment(project.attachmentsDir, id)
  if (!meta || !bytes) return c.json({ error: 'attachment not found' }, 404)
  return c.body(bytes, 200, {
    'content-type': meta.mime,
    'content-length': String(meta.size),
  })
}))

// Attach a file a task produced to the turn that produced it.
//
// Auth is narrower than the plain project upload, and that is the load-bearing
// part: uploading a blob is a project-wide right, but writing a ref onto task T's
// turn is a claim about what T produced, so only T itself (or the human) may post
// here. Reads need no route of their own — the ref carries a blob id, which the
// project-scoped download already serves.
app.post(...taskRoute('/api/:project/tasks/:id/attachments', async (c, { project, id, file }) => {
  if (!(await readTask(project.dataDir, id)))
    return c.json({ error: await noSuchTask(project, id) }, 404)

  const principal = c.get('principal')
  if (principal.kind !== 'ui' && !isSelfPrincipal(principal, project, id))
    return c.json(
      { error: 'only the task itself may attach its own output' },
      403,
    )

  const blob = await saveUpload(c, project)

  const now = new Date().toISOString()
  let hosted = false
  await mutateTask(file, (t) => {
    hosted = recordAttachmentOnMessage(t, blob, now) !== undefined
    t.updatedAt = now
  })
  // Not an error when unhosted: the blob is saved and fetchable by id, so this
  // reports only that no turn will render it.
  return c.json({ attachment: blob, hosted }, 201)
}))

async function replyWithTask(
  c: Pick<Context, 'json'>,
  project: Project,
  id: string,
  extra: object = {},
): Promise<Response> {
  const task = await readTask(project.dataDir, id)
  if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
  return c.json({ ...publicTask(task), ...extra })
}

// Snapshot the awaited tasks (id + current title) for an `awaiting` event, so
// the UI can render them as links without a second lookup. A vanished task falls
// back to its short id. Ids are assumed pre-validated by resolveAfter.
async function describeAwaited(
  project: Project,
  ids: string[],
): Promise<{ id: string; title: string }[]> {
  const out: { id: string; title: string }[] = []
  for (const id of ids) {
    const t = await readTask(project.dataDir, id)
    out.push({ id, title: t?.title ?? id.slice(0, 8) })
  }
  return out
}

app.post(...projectRoute('/api/:project/tasks', async (c, project) => {
  const body = await jsonBody<{
    title?: unknown
    message?: unknown
    date?: unknown
    time?: unknown
    after?: unknown
    managed?: unknown
    worktree?: unknown
    flow?: unknown
    flowConfig?: unknown
    attachments?: unknown
  }>(c)
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  const message = typeof body.message === 'string' ? body.message : ''

  // Identify the caller once: it gates cross-project launches below and, when
  // a task spawned this one, is recorded as the spawner and message sender.
  const principal = c.get('principal')

  if (principal.kind === 'task' && principal.slug !== project.slug)
    return c.json(
      { error: 'a task may only launch tasks in its own project' },
      403,
    )

  const parent = principal.kind === 'task' ? principal.task : undefined
  const flowResolution = resolveNewTaskFlow(
    project.slug,
    body.flow ?? (parent ? taskFlow(parent) : undefined),
  )
  if ('error' in flowResolution)
    return c.json({ error: flowResolution.error }, 400)
  const flow = flowResolution.flow

  const flowConfig = validateFlowConfig(body.flowConfig)
  if ('error' in flowConfig) return c.json({ error: flowConfig.error }, 400)
  if (!title && !message.trim())
    return c.json({ error: 'title or message is required' }, 400)
  if (title.length > TITLE_MAX_CHARS)
    return c.json({ error: titleTooLong }, 400)

  // A scheduled/awaiting task is created paced and launched later by the
  // scheduler. Resolve the launch triggers up front so a bad value fails loudly
  // rather than silently creating a task that never runs. The two combine: the
  // task launches on whichever fires first.
  const sched = resolveSchedule(body)
  if ('error' in sched) return c.json({ error: sched.error }, 400)
  const scheduledFor = sched.scheduledFor ?? undefined
  const awaited = await resolveAfter(project, body.after)
  if ('error' in awaited) return c.json({ error: awaited.error }, 400)
  const waitingFor = awaited.waitFor.length ? awaited.waitFor : undefined
  // Resolve any attachment refs up front so an unknown id fails the request
  // rather than creating a task whose opening message points at nothing.
  const attached = await resolveAttachments(project, body.attachments)
  if ('error' in attached) return c.json({ error: attached.error }, 400)
  const attachments = attached.attachments.length
    ? attached.attachments
    : undefined
  // Only defer when there's actually a message to run later; a deferred task
  // with nothing to do would just sit idle forever.
  const deferred =
    (scheduledFor !== undefined || waitingFor !== undefined) &&
    message.trim() !== ''

  // When a task spawns this one, the opening message records the spawner as its
  // sender, and the agent reads it named ahead of the words (attributedPrompt).
  const from =
    principal.kind === 'task'
      ? { task: principal.id, via: 'launch' as const }
      : undefined

  // Title is optional; when omitted, show a "…" placeholder and have haiku
  // name the task in the background so creation never blocks on it.
  const id = newTaskId()
  const now = new Date().toISOString()
  // The creation event's snapshot of any awaited tasks (for links), computed
  // before we build the record (the readTask calls are async).
  const createdAwaiting =
    deferred && waitingFor
      ? await describeAwaited(project, waitingFor)
      : undefined
  const task: Task = {
    id,
    flow,
    ...(flowConfig.config ? { flowConfig: flowConfig.config } : {}),
    title: title || '…',
    // An unnamed task is born needing a name, so the flag that drives the retry
    // is written with the record rather than when generation fails. The naming
    // child belongs to this process (see title.ts) and takes seconds to answer;
    // a `server/**` edit restarting us inside that window orphans it, and a flag
    // written only in ensureTitle's failure branch would never be written at
    // all — leaving a task called "…" with nothing left to name it.
    ...(title ? {} : { titlePending: true }),
    // Stored status is the collapsed vocabulary (`riding | wedged | landed`). A
    // deferred task stores `riding` with no open ride, so publicTask serves it
    // as `paced` (decorated with scheduledFor) until the scheduler launches
    // it; an immediate task rides while the agent works the opening message; a
    // task with no message is `wedged` — it needs the user to supply a first
    // prompt.
    status: message.trim() || deferred ? 'riding' : 'wedged',
    createdAt: now,
    updatedAt: now,
    // Read as of creation: the opening message (and launch event) are the
    // creator's own, so they don't warrant an unseen dot. Anything that lands
    // afterwards — the assistant reply, lifecycle events — is newer than this and
    // shows as unread until viewed.
    readThrough: now,
    // Provenance: when another task spawned this one, remember which, so it can
    // later land what it launched (see the PATCH land gate). A UI-started task
    // has no spawner.
    ...(principal.kind === 'task'
      ? {
          spawnedBy: principal.id,
          spawnedByProject: principal.slug,
          ...(body.managed === true ? { managed: true as const } : {}),
          ...(body.managed === true && body.worktree !== true
            ? { worktreeOf: principal.task.worktreeOf ?? principal.id }
            : {}),
        }
      : {}),
    // Authenticates this task's own callbacks (see Task.token).
    token: randomUUID(),
    // A fresh record is born at the current shape.
    shape: 2,
    items: [],
    // The opening message rides the same queue as follow-ups; driveTask drains
    // it (immediately, or when the scheduler launches a deferred task). It stays
    // as a user item in the log above for display.
    queued: message.trim() ? [attributedPrompt({ text: message, from })] : [],
    // Both triggers persist when deferred; the scheduler fires on whichever
    // comes first. Omitted entirely on an immediate task.
    ...(deferred && scheduledFor ? { scheduledFor } : {}),
    ...(deferred && waitingFor ? { waitingFor } : {}),
  }
  // The creation event, a hair before the opening message so the timeline shows
  // it ahead of that message. A task awaiting other tasks gets an "awaiting"
  // event (carrying them, for links) even with a time fallback — the condition is
  // what's shown; a purely time-deferred task gets "scheduled"; an immediate task
  // gets "launched" (the matching launch is re-recorded when it runs).
  pushEventItem(
    task,
    {
      eventKind: !deferred ? 'launched' : waitingFor ? 'awaiting' : 'scheduled',
      ...(title ? { title } : {}),
      ...(createdAwaiting
        ? { awaiting: createdAwaiting }
        : deferred && scheduledFor
          ? { scheduledFor }
          : {}),
    },
    new Date(Date.parse(now) - 1).toISOString(),
  )
  pushUserItem(task, message, now, {
    ...(attachments ? { attachments } : {}),
    ...(from ? { from } : {}),
  })

  let creationClaimed = false
  await mkdir(project.dataDir, { recursive: true })
  await withMutationLock(taskKey(project.slug, id), async () => {
    await writeTask(path.join(project.dataDir, `${id}.json`), task)
    if (message.trim() && !deferred)
      creationClaimed = claimTaskRun(project, id)
  })

  // Fire-and-forget the title generation; the UI polls and picks it up. If it
  // fails, ensureTitle flags the task so the next wakeup retries.
  if (!title) void ensureTitle(project, id, message).catch(() => {})

  // Kick off the turn (driveTask hands it to the daemon); reply is appended
  // when it finishes. A deferred task waits for the scheduler instead.
  if (creationClaimed) void driveClaimedTask(project, id)

  // The target exists and any immediate drive has been claimed. Record the
  // task principal's successful launch intent on the actor.
  const trigger = deferred && waitingFor
    ? {
        kind: 'awaiting' as const,
        tasks: waitingFor.map((waitId) => ({
          id: waitId,
          projectSlug: project.slug,
        })),
        ...(scheduledFor ? { scheduledFor } : {}),
      }
    : deferred && scheduledFor
      ? { kind: 'scheduled' as const, scheduledFor }
      : undefined
  await recordPrincipalTaskAction(
    principal,
    project,
    {
      action: 'launch',
      target: {
        id,
        projectSlug: project.slug,
        ...(title ? { title } : {}),
      },
      ...(trigger ? { trigger } : {}),
    },
    now,
  )

  return c.json(publicTask(task), 201)
}))


app.patch(...taskRoute('/api/:project/tasks/:id', async (c, { project, id, file }) => {
  const task = await readTask(project.dataDir, id)
  if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)

  const body = await jsonBody<{
    title?: unknown
    status?: unknown
  }>(c)

  const principal = c.get('principal')

  if (typeof body.title === 'string' && body.title.trim().length > TITLE_MAX_CHARS)
    return c.json({ error: titleTooLong }, 400)

  const selfInitiated = isSelfPrincipal(principal, project, id)
  if (
    (body.status === 'landed' || body.status === 'paced') &&
    principal.kind === 'task'
  ) {
    if (body.status === 'paced' && selfInitiated)
      return c.json({ error: 'a task may not pace itself' }, 403)
    if (!selfInitiated && !(await launchedBy(task, principal))) {
      const verb = body.status === 'landed' ? 'land' : 'pace'
      return c.json({ error: `a task may only ${verb} tasks it launched` }, 403)
    }
  }

  // A task that launched managed tasks said it would read their results.
  if (body.status === 'landed' && selfInitiated) {
    const unsettled = unsettledChildren(id, await readProjectFamily(project))
    if (unsettled.length)
      return c.json(
        {
          error:
            `managed tasks you launched are still working or have results you haven't read: ${unsettled.join(', ')}. ` +
            'End your turn to get their results, or land them first with `lander land <ids>`.',
        },
        409,
      )
  }

  // Any status change from anyone but the task's own CLI stops an in-flight
  // run: the run is being pulled out from under the agent — the human
  // redirecting a wedge or pacing it, or a spawner winding down a child it
  // launched. A task wedging or landing *itself* is finishing its own turn and
  // runs on, and the run stays live under the new status until its process
  // exits, which can be long after the agent's last word when it left
  // background work for the CLI to wait on. The interrupt fires after the
  // status write below; the run's reducer folds in the partial reply and
  // (applyDone only wedges a still-riding task on a non-deliberate exit)
  // leaves the new status as-is. A pace (`paced`, stored as `riding`) is only
  // the interrupt: the closed ride is what serves the task back as paced.
  let runId: string | undefined
  let paceRefused: string | undefined
  let changedStatusAt: string | undefined
  let changedStatusTitle: string | undefined

  // Route the write through mutateTask — a fresh read immediately before the
  // atomic rename — so it can't clobber the streaming reducer's concurrent
  // writes. The same reason `ride` does, and load-bearing now that a wedge
  // can arrive mid-run.
  await mutateTask(file, (t) => {
    if (
      body.status === 'paced' &&
      principal.kind === 'task' &&
      (t.status === 'landed' || t.status === 'wedged')
    ) {
      paceRefused = t.status
      return
    }
    runId = t.runId
    if (typeof body.title === 'string' && body.title.trim()) {
      const next = body.title.trim()
      // The user named it themselves, so drop any pending retry — their name
      // stands and shouldn't be overwritten on the next wakeup.
      delete t.titlePending
      // A user rename; record it (snapshotting the new name) when it actually
      // changes the title. The initial generated name goes through setTitle,
      // which amends the launch event instead — so it never lands here.
      if (next !== t.title) {
        pushEventItem(t, { eventKind: 'renamed', title: next }, new Date().toISOString())
        t.updatedAt = new Date().toISOString()
      }
      t.title = next
    }
    if (typeof body.status === 'string') {
      const at = new Date().toISOString()
      // Normalize to the collapsed stored vocabulary: the UI's Un-wedge and
      // Un-land actions (and any client) PATCH `paced`, but idle is a derived
      // presentation of a `riding` task with no open ride, so store `riding`.
      // publicTask serves `paced` back. wedged/landed store as sent.
      const next = body.status === 'paced' ? 'riding' : body.status
      // A manual land/resume supersedes any open ask; a fresh wedge keeps it.
      // Both fall out of the crossing itself — recordStatusTransition settles
      // open asks on every crossing but the one into `wedged`.
      recordStatusTransition(t, next, at)
      if (next !== t.status) {
        t.updatedAt = at
        changedStatusAt = at
        changedStatusTitle = t.title
      }
      t.status = next
    }
  })

  if (paceRefused)
    return c.json({ error: `cannot pace a ${paceRefused} task` }, 409)

  if (changedStatusAt && typeof body.status === 'string') {
    const sameProjectActor =
      principal.kind === 'task' && principal.slug === project.slug
    await recordPrincipalTaskAction(
      principal,
      project,
      {
        action: 'status',
        target: {
          id,
          projectSlug: project.slug,
          ...(sameProjectActor && changedStatusTitle && changedStatusTitle !== '…'
            ? { title: changedStatusTitle }
            : {}),
        },
        toStatus: body.status,
      },
      changedStatusAt,
    )
  }

  if (typeof body.status === 'string' && !selfInitiated && runId)
    await interruptRun(project, id, runId)
  if (changedStatusAt && body.status === 'landed') {
    void releaseCheckoutIfAtRest(project.slug, id)
    void endManagedTasks(project, id)
  }

  return replyWithTask(c, project, id)
}))

// Launch a scheduled task immediately, ahead of its scheduled time (the UI's
// "launch" button on a scheduled task — paced, or wedged on a deferred
// session-limit retry). Clears the schedule, records the "launched" event (and
// the un-wedge, if it was wedged), and drives the queued opening message.
app.post(...taskRoute('/api/:project/tasks/:id/launch', async (c, { project, id }) => {
  const principal = c.get('principal')
  if (principal.kind !== 'ui')
    return c.json({ error: 'only the browser may launch a scheduled task early' }, 403)
  const launched = await launchTask(project, id, {
    kind: 'manual',
  })
  if (!launched)
    return c.json({ error: 'task is not scheduled' }, 409)
  return replyWithTask(c, project, id)
}))

// Schedule a ride so the task rides again when a trigger fires (`lander ride`).
// Mirrors a deferred `new`: it sets scheduledFor and/or waitingFor and records a
// `scheduled` or `awaiting` event, so the scheduler relaunches it on whichever
// trigger fires first. Unlike `new`, the task has already run, so launchTask
// wakes the agent with a generated resume prompt naming the trigger that fired
// (resumePrompt) rather than a queued opening message. Called by the in-task CLI
// while the agent's turn is in flight, so it goes through mutateTask to avoid
// clobbering the concurrent streaming writes.
//
// `{ clear: true }` (`lander ride --clear`) is the inverse: it drops whatever
// triggers a prior ride (or deferred `new`) set, taking no trigger of its own.
// The case: a ride another task's message left scheduled, or an await a user's
// message left, that the task no longer wants. We only drop the triggers —
// never touch status, and record no event (the past `scheduled`/`awaiting`
// event stands as history of the ride that was scheduled). Idempotent: clearing
// nothing succeeds and reports `cleared: false`.
app.post(...taskRoute('/api/:project/tasks/:id/ride', async (c, { project, id, file }) => {
  if (!(await readTask(project.dataDir, id)))
    return c.json({ error: await noSuchTask(project, id) }, 404)

  const principal = c.get('principal')
  if (principal.kind !== 'ui' && !isSelfPrincipal(principal, project, id))
    return c.json(
      { error: 'only the task itself or the browser may change its ride schedule' },
      403,
    )

  const body = await jsonBody<{
    date?: unknown
    time?: unknown
    after?: unknown
    clear?: unknown
    watch?: unknown
  }>(c)

  if (body.clear) {
    if (
      body.date != null ||
      body.time != null ||
      body.after != null ||
      body.watch != null
    )
      return c.json(
        { error: 'clear takes no trigger (--date/--time/--after/--watch)' },
        400,
      )
    let cleared = false
    await mutateTask(file, (t) => {
      cleared = hasPendingTrigger(t)
      if (!cleared) return
      clearPendingTriggers(t)
      t.updatedAt = new Date().toISOString()
    })
    return replyWithTask(c, project, id, { cleared })
  }

  if (body.watch != null) {
    if (body.date != null || body.time != null || body.after != null)
      return c.json(
        { error: '--watch combines with no other trigger (--date/--time/--after)' },
        400,
      )
    const watch = parseWatchBody(body.watch)
    if ('error' in watch) return c.json({ error: watch.error }, 400)
    const refusal = await watcherRefusal(WATCHERS_FILE, watch.watcher)
    if (refusal) return c.json({ error: refusal.message }, 400)
    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
    // The first run happens now, outside the task's lock, so the arming turn's
    // streamed updates don't queue behind a watcher that takes its whole budget.
    const res = await watcherRunRequest(project, id, task, watch)
    if (!res.ok || !res.outcome)
      return c.json({ error: `could not run ${watch.watcher}: ${res.error}` }, 503)
    const outcome = res.outcome
    if (outcome.kind === 'error')
      return c.json({ error: outcome.error }, outcome.permanent ? 400 : 503)
    const armedAt = new Date().toISOString()
    let landed = false
    await mutateTask(file, (t) => {
      // Landed while the watcher ran: arming now would revive it.
      landed = t.status === 'landed' && task.status !== 'landed'
      if (landed) return
      saveWatchState(t, watch, outcome.state)
      clearPendingTriggers(t)
      if (outcome.kind === 'fired') return
      recordStatusTransition(t, 'riding', armedAt)
      t.watch = { ...watch, armedAt, lastRunAt: armedAt }
      t.status = 'riding'
      t.updatedAt = armedAt
    })
    if (landed) return c.json({ error: 'the task landed; no watch armed' }, 409)
    return replyWithTask(
      c,
      project,
      id,
      outcome.kind === 'fired' ? { fired: true, message: outcome.message } : {},
    )
  }

  const sched = resolveSchedule(body)
  if ('error' in sched) return c.json({ error: sched.error }, 400)
  const awaited = await resolveAfter(project, body.after, id)
  if ('error' in awaited) return c.json({ error: awaited.error }, 400)
  const scheduledFor = sched.scheduledFor ?? undefined
  const waitingFor = awaited.waitFor.length ? awaited.waitFor : undefined
  if (!scheduledFor && !waitingFor)
    return c.json(
      { error: 'a time (--date/--time) or condition (--after) is required' },
      400,
    )
  // Snapshot the awaited tasks for the event's links before entering the
  // mutation (the readTask calls are async).
  const awaiting = waitingFor
    ? await describeAwaited(project, waitingFor)
    : undefined

  const at = new Date().toISOString()
  await mutateTask(file, (t) => {
    // Record leaving any notable status (wedged/landed); paced is a derived,
    // quiet presentation, so for the common riding→paced this is a no-op.
    recordStatusTransition(t, 'riding', at)
    // Replace any prior triggers so re-arming doesn't leave a stale one armed.
    clearPendingTriggers(t)
    if (scheduledFor) t.scheduledFor = scheduledFor
    if (waitingFor) t.waitingFor = waitingFor
    // An await condition is what's shown (with its links) even alongside a time
    // fallback; a pure time wakeup keeps the scheduled event.
    pushEventItem(
      t,
      waitingFor
        ? { eventKind: 'awaiting', title: t.title, awaiting }
        : { eventKind: 'scheduled', title: t.title, scheduledFor },
      at,
    )
    // Stored status collapses to `riding`; publicTask serves `paced`
    // (decorated with the scheduledFor/waitingFor set above) since no ride is
    // open. The daemon-driven turn, if one is still streaming, closes its ride
    // on `done`, at which point the rest presentation takes over cleanly.
    t.status = 'riding'
    t.updatedAt = at
  })
  return replyWithTask(c, project, id)
}))

// Relaunch the current task under a fresh provider session, keeping the same
// task id (`lander relaunch`). A task's provider session lives entirely in
// `task.sessionId`, decoupled from the task id: the daemon starts a new session
// whenever it's handed a turn with no `sessionId` (and resumes the same one
// otherwise), so "relaunch under a new session" is just "clear sessionId, then
// drive the next turn" — the session is created lazily on the delivering turn,
// never pre-allocated.
//
// Immediate (no trigger): seal the session now and queue `message` for the next
// turn (applyRelaunch). Called mid-turn of the old session in the normal path, so
// the in-flight driveTask loop drains the queued message after the current turn's
// `done`; because the session is now sealed, that turn hands the daemon no
// session and a fresh one is minted. The old turn is never interrupted — only
// next-turn state is touched — so it keeps streaming into its old reply until
// `done`, the 'relaunched' event renders as the divider, and the queued message
// is dimmed until the new session reads it.
//
// Scheduled (`--date`/`--time`/`--after`): seal AT the trigger, not now. Stash a
// relaunch-flagged scheduled message (armScheduledRelaunch); the old session
// stays live until the trigger, so pre-trigger interim messages resume it, and
// deliverScheduledMessages seals + drives when it fires. We don't set task-level
// `scheduledFor` (that would block delivery and could double-fire launchTask) —
// the message's own trigger drives it.
//
// `{ clear: true }` drops a pending scheduled relaunch (the relaunch-flagged
// scheduled messages); it leaves the armed 'relaunched' event as history, like
// `ride --clear` leaves its 'scheduled' event. Only the task itself or the UI may
// relaunch — a task relaunches its own session.
app.post(...taskRoute('/api/:project/tasks/:id/relaunch', async (c, { project, id, file }) => {
  if (!(await readTask(project.dataDir, id)))
    return c.json({ error: await noSuchTask(project, id) }, 404)

  const principal = c.get('principal')
  if (
    principal.kind !== 'ui' &&
    !isSelfPrincipal(principal, project, id)
  )
    return c.json({ error: 'only the task itself may relaunch its session' }, 403)

  const body = await jsonBody<{
    message?: unknown
    date?: unknown
    time?: unknown
    after?: unknown
    interval?: unknown
    repeatCount?: unknown
    repeatUntil?: unknown
    clear?: unknown
    flow?: unknown
  }>(c)

  // Drop a pending scheduled relaunch armed earlier — the analog of `ride
  // --clear`. Removes only the relaunch-flagged scheduled messages (an ordinary
  // `lander send` deferral is untouched); idempotent, reporting whether anything
  // was disarmed.
  if (body.clear) {
    if (body.date != null || body.time != null || body.after != null)
      return c.json(
        { error: 'clear takes no trigger (--date/--time/--after)' },
        400,
      )
    let cleared = false
    await mutateTask(file, (t) => {
      const pending = t.scheduledMessages ?? []
      const rest = pending.filter((m) => !m.relaunch)
      cleared = rest.length !== pending.length
      if (!cleared) return
      if (rest.length) t.scheduledMessages = rest
      else delete t.scheduledMessages
      t.updatedAt = new Date().toISOString()
    })
    return replyWithTask(c, project, id, { cleared })
  }

  const rawMessage = typeof body.message === 'string' ? body.message : ''
  if (!rawMessage.trim()) return c.json({ error: 'message is required' }, 400)

  // A `--date`/`--time` and/or `--after` relaunch defers the seal to the
  // trigger; absent all, seal now. Mirror `lander send`'s trigger resolution.
  const sched = resolveSchedule(body)
  if ('error' in sched) return c.json({ error: sched.error }, 400)
  const awaited = await resolveAfter(project, body.after)
  if ('error' in awaited) return c.json({ error: awaited.error }, 400)
  // `--interval` (with an optional `--repeat-count`/`--repeat-until` bound) makes
  // the relaunch repeat: each occurrence arms the next one `interval` minutes
  // later. Absent `--interval` it's a one-shot, as before.
  const rep = resolveRepeat(body)
  if ('error' in rep) return c.json({ error: rep.error }, 400)
  const deliverAt = sched.scheduledFor ?? undefined
  const waitFor = awaited.waitFor.length ? awaited.waitFor : undefined
  const repeat = rep.repeat ?? undefined
  // `--flow` moves the fresh session onto another flow, checked as a new
  // task's flow is.
  let flow: string | undefined
  if (body.flow != null) {
    const resolved = resolveNewTaskFlow(project.slug, body.flow)
    if ('error' in resolved) return c.json({ error: resolved.error }, 400)
    flow = resolved.flow
  }

  const at = new Date().toISOString()

  if (deliverAt || waitFor) {
    // Scheduled (B): arm a relaunch-flagged scheduled message; the session is
    // sealed by deliverScheduledMessages when the trigger fires, not now. A
    // repeat spec rides along and re-arms the next occurrence on each delivery.
    await mutateTask(file, (t) => {
      armScheduledRelaunch(t, { text: rawMessage, deliverAt, waitFor, repeat, flow }, at)
    })
    return replyWithTask(c, project, id)
  }

  // Immediate (A): seal now and queue the message for the fresh session. A
  // repeat spec arms the first successor off this delivery.
  // The normal path is a mid-turn call, where the pair-keyed running claim exists:
  // the in-flight drainer picks up the queued message and the sealed session
  // mints a fresh one. If nothing is running (e.g. relaunching a rested/landed
  // task), start a drainer now.
  await mutateThenDrive(project, id, (t) => {
    applyRelaunch(t, rawMessage, at, {
      repeat,
      flow,
    })
    // Same as /messages: the crossing inside applyRelaunch covers a
    // wedged/landed task, and this covers the advisory ask on a task that was
    // riding all along, where there's no crossing to carry the rule.
    withdrawOpenAsks(t)
    return true
  })
  return replyWithTask(c, project, id)
}))

// Whether a path is the project root or lives under it (a subdir, or a worktree
// inside it). Used to bound the recorded cwd so a wandered `/tmp` or
// sibling-repo path is never persisted.
function isUnderRoot(root: string, p: string): boolean {
  const rel = path.relative(root, p)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// The session's working directory at the end of a turn, posted by Claude's Stop
// hook via `lander record-cwd` — see Task.cwd for what reads it. A bare cwd
// write isn't a turn boundary, so it doesn't bump updatedAt or emit an event —
// it's invisible to the sort order and the timeline.
app.post(...taskRoute('/api/:project/tasks/:id/cwd', async (c, { project, id, file }) => {
  if (!(await readTask(project.dataDir, id)))
    return c.json({ error: await noSuchTask(project, id) }, 404)

  const principal = c.get('principal')
  if (
    principal.kind !== 'ui' &&
    !isSelfPrincipal(principal, project, id)
  )
    return c.json({ error: 'only the task itself may record its cwd' }, 403)

  const body = await jsonBody<{ cwd?: unknown }>(c)
  if (typeof body.cwd !== 'string' || !body.cwd)
    return c.json({ error: 'cwd is required' }, 400)
  const cwd = body.cwd
  // An independent server-side bound: only persist a cwd under the project root
  // (the root itself, a subdir, or a worktree inside it). A wandered `/tmp` or
  // sibling-repo cwd is dropped, so it can
  // never become the next turn's launch dir regardless of adapter. The daemon's
  // launch-at-root already neutralizes the practical harm for Claude; this caps
  // Codex's resume-from-recorded-cwd (and its one cross-repo gitCommonDir edge).
  if (!isUnderRoot(project.path, cwd))
    return c.json({ error: 'cwd must be under the project root' }, 400)

  await mutateTask(file, (t) => {
    // A relaunch into another flow drops the old flow's cwd, and the run it
    // sealed reports its own cwd once more as it finishes.
    const sealed = isSealedRun(t, t.runId)
      ? t.rides?.find((r) => r.id === t.runId)
      : undefined
    if (sealed?.flow && sealed.flow !== taskFlow(t)) return
    t.cwd = cwd
  })
  return replyWithTask(c, project, id)
}))

async function moveTask(
  project: Project,
  id: string,
  archived: boolean,
): Promise<{ moved: Task } | { refused: 'missing' | 'conflict' | 'riding' }> {
  const fromDir = archived ? project.dataDir : project.archiveDir
  const toDir = archived ? project.archiveDir : project.dataDir
  return withMutationLock(taskKey(project.slug, id), async () => {
    const task = await readTask(fromDir, id)
    if (!task) return { refused: 'missing' }
    await mkdir(toDir, { recursive: true })
    if ((await readdir(toDir)).includes(`${id}.json`)) return { refused: 'conflict' }
    // A live run can't be archived: the reducer must keep writing to it. Keyed
    // on the run, not stored status — under the collapse an idle "paced" task
    // stores `riding` too, and it must stay archivable.
    if (archived && hasLiveRun(project.slug, id, task)) return { refused: 'riding' }
    await rename(path.join(fromDir, `${id}.json`), path.join(toDir, `${id}.json`))
    taskLinkIndex.observeMove(project, id, task, archived)
    return { moved: task }
  })
}

// Archive or restore a task by moving its JSON between the project's tasks/ and
// archived/ dirs. Archiving takes a (non-riding) task out of the list and out of
// the scheduler's and recovery's view — both of which scan only tasks/ — so an
// archived task is inert; restoring (`{ archived: false }`) moves it back. A
// riding task can't be archived: it has a live run the reducer must keep
// reattaching to, so the caller has to let its turn finish first.
//
// A task's managed tasks, and theirs, move with it, and the UI and other tasks
// can't move one by itself. A task may archive or restore only the tasks it
// launched.
app.post(...taskRoute('/api/:project/tasks/:id/archive', async (c, { project, id }) => {
  const body = await c.req
    .json<{ archived?: unknown }>()
    .catch(() => ({}) as { archived?: unknown })
  const archived = body.archived !== false // default: archive
  const fromDir = archived ? project.dataDir : project.archiveDir
  const missing = async () =>
    c.json(
      {
        error: archived
          ? await noSuchTask(project, id)
          : `no archived task ${id} in this project`,
      },
      404,
    )
  const task = await readTask(fromDir, id)
  if (!task) return missing()
  const verb = archived ? 'archive' : 'restore'
  if (task.managed && task.spawnedBy)
    return c.json(
      {
        error: `task ${id} is managed by task ${task.spawnedBy}, so it is ${verb}d along with that task`,
      },
      409,
    )
  const principal = c.get('principal')
  if (principal.kind === 'task' && !(await launchedBy(task, principal)))
    return c.json({ error: `a task may only ${verb} tasks it launched` }, 403)

  const descendants = await managedDescendants(fromDir, id)
  if (archived && hasLiveRun(project.slug, id, task))
    return c.json({ error: 'cannot archive a task while it is riding' }, 409)
  const key = taskKey(project.slug, id)
  if (archived) archiving.add(key)
  try {
    if (archived) {
      const riding = async () => {
        for (const child of descendants) {
          const t = await readTask(fromDir, child)
          if (t && hasLiveRun(project.slug, child, t)) return { child }
        }
      }
      // Its managed tasks' runs stop, as when it lands. A task stays in
      // `running` a moment after its ride closes, so wait on that too.
      let busy = await riding()
      if (busy) {
        let sent = false
        for (const child of descendants) {
          const runId = (await readTask(fromDir, child))?.runId
          if (runId) sent = sendToDaemon({ type: 'interrupt', runId }) || sent
        }
        const deadline = Date.now() + 3000
        while (sent && busy && Date.now() < deadline) {
          await sleep(50)
          busy = await riding()
        }
      }
      if (busy)
        return c.json(
          { error: `cannot archive a task while task ${busy.child}, which it manages, is still riding` },
          409,
        )
    }
    const moved: string[] = []
    let refusal: { of: string; reason: 'missing' | 'conflict' | 'riding' } | undefined
    let movedTask: Task | undefined
    for (const each of [...descendants, id]) {
      const result = await moveTask(project, each, archived)
      if ('moved' in result) {
        moved.push(each)
        if (each === id) movedTask = result.moved
      } else if (each === id || result.refused !== 'missing') {
        // A missing descendant was already moved by a request for the same family.
        refusal = { of: each, reason: result.refused }
        break
      }
    }
    if (refusal) {
      for (const back of moved) await moveTask(project, back, !archived)
      if (refusal.reason === 'missing') return missing()
      const child = refusal.of === id ? undefined : `task ${refusal.of}, which it manages,`
      if (refusal.reason === 'conflict')
        return c.json({ error: `${child ?? 'task'} already exists in destination pool` }, 409)
      return c.json({ error: `cannot archive a task while ${child ?? 'it'} is riding` }, 409)
    }
    if (archived)
      for (const one of moved) void releaseCheckoutIfAtRest(project.slug, one)
    return c.json(publicTask({ ...movedTask!, archived }))
  } finally {
    archiving.delete(key)
  }
}))

app.get(...taskRoute('/api/:project/tasks/:id/app', async (c, { project, id }) => {
  const result = await requestAppStatus({ project: project.slug, taskId: id })
  if (!result.ok)
    return c.json({ error: result.error }, (result.status ?? 500) as ContentfulStatusCode)
  return c.json({ app: result.app ?? null })
}))

app.get(...taskRoute('/api/:project/tasks/:id/app/log', async (c, { project, id }) => {
  if ((await resolvePrincipal(c.req)).kind !== 'ui')
    return c.json({ error: 'only the browser may read an app log' }, 403)
  const result = await requestAppLog({ project: project.slug, taskId: id })
  if (!result.ok)
    return c.json({ error: result.error }, (result.status ?? 500) as ContentfulStatusCode)
  return c.json({ text: result.text ?? '' })
}))

app.post(...taskRoute('/api/:project/tasks/:id/app/:action', async (c, { project, id }) => {
  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'only the browser may control an app' }, 403)
  const action = c.req.param('action')
  if (action === 'touch') {
    touchApp(project.slug, id, 'activity')
    return c.body(null, 204)
  }
  if (action !== 'start' && action !== 'stop' && action !== 'restart')
    return c.json({ error: 'unknown app action' }, 404)
  if (action !== 'stop') {
    const task = await readTask(project.dataDir, id)
    if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
    if (task.status === 'landed') return c.json({ error: 'task has landed' }, 409)
  }
  const result = await requestAppAction({ project: project.slug, taskId: id, action })
  if (!result.ok)
    return c.json({ error: result.error }, (result.status ?? 500) as ContentfulStatusCode)
  return c.json({ app: result.app ?? null })
}))

// Re-title a task from its conversation (its user messages — see below). Unlike
// the background generation at creation time, this blocks and returns the updated
// task so the UI can show the new title immediately.
app.post(...taskRoute('/api/:project/tasks/:id/retitle', async (c, { project, id, file }) => {
  const task = await readTask(project.dataDir, id)
  if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)

  // Title from the user's own messages only. The goal lives in what the user
  // asked for; the assistant's replies are execution detail that dominates the
  // transcript by volume and pulls titles off-goal and over-length.
  const goal = userItems(task)
    .map((m) => m.text)
    .join('\n\n')
  const next = await generateTitle(project.path, goal)
  // Generation failed — keep the current title rather than blanking it.
  if (!next) return c.json(publicTask(task))
  // Apply through mutateTask (a fresh read under the per-file lock) so the
  // slow generateTitle above didn't read a task that a concurrent run has
  // since written — the rename would otherwise clobber that streamed update.
  await mutateTask(file, (t) => {
    // This deliberate naming settles the title, so a pending retry from an
    // earlier failure shouldn't fire on the next wakeup and overwrite it.
    delete t.titlePending
    // A deliberate re-title (the "suggest a title" button), so record it as a
    // rename — unlike the automatic first naming, which amends the launch event.
    if (next !== t.title) {
      pushEventItem(t, { eventKind: 'renamed', title: next }, new Date().toISOString())
      t.updatedAt = new Date().toISOString()
    }
    t.title = next
  })
  return replyWithTask(c, project, id)
}))

const composed = createComposedStore()

app.post(...taskRoute('/api/:project/tasks/:id/composed', async (c, { project, id }) => {
  const body = await jsonBody<{ message?: unknown; managed?: unknown }>(c)
  const message = typeof body.message === 'string' ? body.message : ''
  if (!message.trim()) return c.json({ error: 'message is required' }, 400)
  const draft: ComposedMessage =
    body.managed === true ? { message, managed: true } : { message }
  return c.json({ id: composed.put(project.slug, id, draft) }, 201)
}))

app.get(...taskRoute('/api/:project/tasks/:id/composed/:draft', async (c, { project, id }) => {
  const draft = composed.get(project.slug, id, c.req.param('draft'))
  if (draft === undefined)
    return c.json({ error: 'no such composed message; compose it again' }, 404)
  return c.json(draft)
}))

app.post(...taskRoute('/api/:project/tasks/:id/messages', async (c, { project, id, file }) => {
  const task = await readTask(project.dataDir, id)
  if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)

  const body = await jsonBody<{
    message?: unknown
    date?: unknown
    time?: unknown
    after?: unknown
    attachments?: unknown
    await?: unknown
  }>(c)
  const rawMessage = typeof body.message === 'string' ? body.message : ''
  if (!rawMessage.trim()) return c.json({ error: 'message is required' }, 400)
  if (c.get('principal').kind === 'ui') touchApp(project.slug, id, 'activity')

  // A task may only message tasks in its own project (the human, via the UI
  // token, may message any). The `lander send` CLI always targets the caller's
  // own project, so this just enforces that server-side.
  const principal = c.get('principal')
  if (principal.kind === 'task' && principal.slug !== c.req.param('project'))
    return c.json(
      { error: 'a task may only message tasks in its own project' },
      403,
    )

  // When one task messages another, the message records its sender, so the
  // recipient's agent reads it named ahead of the words (attributedPrompt) and
  // a human reader sees who sent it. A task messaging itself, or the human via
  // the UI, is unattributed.
  const from =
    principal.kind === 'task' && principal.id !== id
      ? { task: principal.id, via: 'send' as const }
      : undefined
  // `--await` wakes the sender, so it applies only where there is a sending
  // task to wake — ignored, like `launch --await`, for the human and for a
  // task messaging itself.
  const notify = body.await === true && !!from
  const message = rawMessage

  // What an action record echoes back on the sender: their own words — the
  // actor's timeline already knows who it is.
  const sentText = actionText(rawMessage)

  // A `--date`/`--time` and/or `--after` send defers delivery; absent all,
  // deliver now.
  const sched = resolveSchedule(body)
  if ('error' in sched) return c.json({ error: sched.error }, 400)
  const awaited = await resolveAfter(project, body.after)
  if ('error' in awaited) return c.json({ error: awaited.error }, 400)
  const attached = await resolveAttachments(project, body.attachments)
  if ('error' in attached) return c.json({ error: attached.error }, 400)
  const attachments = attached.attachments.length
    ? attached.attachments
    : undefined
  const deliverAt = sched.scheduledFor ?? undefined
  const waitFor = awaited.waitFor.length ? awaited.waitFor : undefined

  if (deliverAt || waitFor) {
    // Stash on the recipient; the scheduler delivers and drives it when the
    // trigger fires (the due time or all awaited tasks landing, whichever
    // first). Don't touch status or queue now — the recipient may be waiting
    // (or even landed) until then. mutateTask avoids clobbering a concurrent
    // run. Any attachments ride along until delivery (see applyDueMessages).
    let targetTitle = task.title
    await mutateTask(file, (t) => {
      targetTitle = t.title
      ;(t.scheduledMessages ??= []).push({
        text: message,
        deliverAt,
        waitFor,
        ...(attachments ? { attachments } : {}),
        ...(from ? { from } : {}),
        ...(notify ? { notify: true as const } : {}),
      })
    })
    const actionAt = new Date().toISOString()
    const trigger = waitFor
      ? {
          kind: 'awaiting' as const,
          tasks: waitFor.map((waitId) => ({
            id: waitId,
            projectSlug: project.slug,
          })),
          ...(deliverAt ? { scheduledFor: deliverAt } : {}),
        }
      : { kind: 'scheduled' as const, scheduledFor: deliverAt! }
    await recordPrincipalTaskAction(
      principal,
      project,
      {
        action: 'message',
        target: {
          id,
          projectSlug: project.slug,
          ...(targetTitle && targetTitle !== '…' ? { title: targetTitle } : {}),
        },
        trigger,
        ...(sentText ? { text: sentText } : {}),
      },
      actionAt,
    )
    return replyWithTask(c, project, id)
  }

  const now = new Date().toISOString()
  // If a run is already in flight it will drain this message when it
  // finishes; otherwise start a drainer to resume the session now.
  let targetTitle = task.title
  await mutateThenDrive(project, id, (t) => {
    targetTitle = t.title
    const ownRide = hasOwnScheduledRide(t)
    reviveRiding(t, now)
    // A time that holds back queued work goes whoever sent the message: the
    // message does that work now, and the time would only ride it again (a
    // deferred launch would launch twice). Nothing is lost, so the woken turn
    // is not told. A launch the message starts has nothing left to await
    // either; on a task that has run, an `await` is a real dependency on
    // sibling tasks that an unrelated message must not cancel.
    //
    // A ride the task scheduled for itself goes only for the human's message
    // (or the task's own), which has moved the conversation past the moment
    // it was scheduled for; the woken turn is told what it lost. A message
    // from another task leaves it, and the woken turn is reminded of it
    // (scheduledRideOf). The notice is stamped here rather than in
    // recordStatusTransition because the paced case can't ride that funnel:
    // riding↔paced isn't a crossing (both store as `riding`), so it returns
    // early.
    if (!ownRide) {
      delete t.scheduledFor
      if (!t.rides?.length) delete t.waitingFor
    } else if (!from) clearScheduledTime(t)
    pushUserItem(t, message, now, {
      ...(attachments ? { attachments } : {}),
      ...(from ? { from } : {}),
      notify,
    })
    t.queued = [...(t.queued ?? []), attributedPrompt({ text: message, from })]
    // A fresh message is the user's new intent; drop any pending retry so its
    // button doesn't linger over the revived conversation.
    delete t.retry
    // Reviving a wedged/landed task already withdrew its ask on the crossing
    // above. This is for the case with no crossing to ride: an advisory
    // `lander ask` left a question open on a task that never stopped riding,
    // and answering it by just typing instead is the documented way out.
    withdrawOpenAsks(t)
    return true
  })

  await recordPrincipalTaskAction(
    principal,
    project,
    {
      action: 'message',
      target: {
        id,
        projectSlug: project.slug,
        ...(targetTitle && targetTitle !== '…' ? { title: targetTitle } : {}),
      },
      ...(sentText ? { text: sentText } : {}),
    },
    now,
  )
  return replyWithTask(c, project, id)
}))

// Raise an ask on a task: a stored question that, when task-blocking, wedges the
// task until it's answered; when advisory (`blocking: 'none'`, `lander ask`) it
// leaves the status alone — the task waits with the question attached, nothing in
// the list. Principal: the task itself (posting its own ask mid-turn —
// self-initiated, so no run interrupt, exactly like `lander wedge`) or the UI
// (mirror the task-attachment gate). Ride-blocking (`ride`) ships in the
// vocabulary but 400s here until its behavior exists.
app.post(...taskRoute('/api/:project/tasks/:id/asks', async (c, { project, id, file }) => {
  if (!(await readTask(project.dataDir, id)))
    return c.json({ error: await noSuchTask(project, id) }, 404)

  const principal = c.get('principal')
  if (
    principal.kind !== 'ui' &&
    !isSelfPrincipal(principal, project, id)
  )
    return c.json({ error: 'only the task itself may raise its asks' }, 403)

  const body = await jsonBody<{
    prompt?: unknown
    form?: unknown
    blocking?: unknown
  }>(c)
  // Prompt is optional: an agent wedge omits it (its own message is the
  // question). Only the form is required.
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  const formError = validateAskForm(body.form)
  if (formError) return c.json({ error: formError }, 400)
  const form = body.form as AskForm
  // Task-blocking (`lander wedge --option`) and advisory (`lander ask`,
  // blocking: 'none') asks are reachable; ride-blocking (long-poll) isn't
  // implemented, so reject rather than store a shape whose behavior doesn't
  // exist yet.
  const blocking = body.blocking ?? 'task'
  if (blocking !== 'task' && blocking !== 'none')
    return c.json(
      { error: `blocking: '${blocking}' is not implemented yet` },
      400,
    )

  let created: Ask | undefined
  await mutateTask(file, (t) => {
    const at = new Date().toISOString()
    const askId = nextAskId(t, Date.now())
    // The last ask raised in a turn wins: a fresh ask supersedes any still open
    // (the agent has no way to withdraw one to revise it). This also keeps the
    // "at most one open ask" invariant the UI relies on. Mint the id first —
    // withdrawing doesn't change the ask count, so the seq stays correct.
    withdrawOpenAsks(t)
    // A task-blocking ask wedges the task in the same write, recording the
    // crossing so it surfaces in the timeline (decision 2). driveTask's finally
    // only demotes riding→paced, so a wedge set here survives a self-post. A
    // `none` ask leaves the status untouched — the task waits, nothing in the
    // list — and only the create endpoint ever wedges, never un-wedges.
    if (blocking === 'task') {
      recordStatusTransition(t, 'wedged', at)
      t.status = 'wedged'
    }
    t.updatedAt = at
    // Agent-raised asks anchor to the ride that raised them, so the form
    // renders as that turn's footer. Raised with no ride in flight (e.g. by
    // the UI principal), the ask stands alone in the timeline instead.
    const rideId = openRide(t)?.id
    created = wireAsk(
      createAsk(t, {
        id: askId,
        ...(prompt ? { prompt } : {}),
        form,
        blocking,
        ...(rideId ? { rideId } : {}),
        at,
      }),
    )
  })
  return c.json({ ask: created }, 201)
}))

// Answer an ask (UI principal only — answering re-drives the session). Stamps the answer and un-wedges: a chosen option carrying a future
// `at` stays wedged and schedules the delivery for then (via scheduledFor, drained
// by launchTask — exactly the deferred-retry path); otherwise the task goes riding
// now and the answer is delivered as a visible user message. An `origin: 'retry'`
// ask delivers nothing of its own — the retry recovery, or a relaunch, composes
// the turn.
app.post(...taskRoute('/api/:project/tasks/:id/asks/:askId/answer', async (c, { project, id }) => {
  const askId = c.req.param('askId')
  if (!(await readTask(project.dataDir, id)))
    return c.json({ error: await noSuchTask(project, id) }, 404)

  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'not authorized to answer' }, 403)

  const body = await jsonBody<{ optionId?: unknown; text?: unknown }>(c)
  const optionId = typeof body.optionId === 'string' ? body.optionId : undefined
  const text = typeof body.text === 'string' ? body.text : undefined

  const now = new Date().toISOString()
  let fail: { error: string; status: 404 | 409 | 400 } | undefined
  await mutateThenDrive(project, id, (t) => {
    // An open retry ask's relaunch option names a flow that has to still be
    // provided now, not just when the ask was raised.
    const target = askItems(t).find((a) => a.id === askId)
    let relaunch =
      target?.origin === 'retry' && target.state === 'open'
        ? relaunchRetryOf(optionId)
        : undefined
    if (relaunch?.flow) {
      const resolved = resolveNewTaskFlow(project.slug, relaunch.flow)
      if ('error' in resolved) {
        fail = { error: resolved.error, status: 400 }
        return false
      }
      relaunch = { flow: resolved.flow }
    }
    const res = answerAsk(t, askId, { optionId, text, at: now })
    if (!res.ok) {
      fail = { error: res.error, status: res.status }
      return false
    }
    const ask = res.ask
    const opt = chosenOption(ask)
    const scheduleAt = opt?.at
    const defer = !!scheduleAt && Date.parse(scheduleAt) > Date.now()
    // A platform retry ask drives its own turn instead of a generic delivery:
    // retry-now recovers from the `retry` stash immediately (a nudge or the
    // prompts re-sent), retry-at-reset (a future option `at`) schedules that
    // for then, and a relaunch option hands the failed turn to a fresh session.
    if (ask.origin === 'retry') {
      if (relaunch) {
        applyRelaunch(t, relaunchBrief(t.id), now, relaunch)
        withdrawOpenAsks(t)
      } else applyRetryRecovery(t, { defer, resetsAt: scheduleAt, now })
      return !defer
    }
    // Deliver the answer as a visible user message so it appears in the
    // re-entry prompt; a plain answer's text is queued for the session.
    const delivery = answerDelivery(ask)
    if (delivery != null) {
      pushUserItem(t, delivery, now)
      t.queued = [...(t.queued ?? []), delivery]
    }
    if (defer && scheduleAt) {
      // Scheduling is not an un-wedge: stay wedged (the moon shows via
      // scheduledFor) until launchTask fires the wakeup and drains the
      // queued delivery — mirrors the deferred retry exactly.
      t.scheduledFor = scheduleAt
      pushEventItem(
        t,
        { eventKind: 'scheduled', title: t.title, scheduledFor: scheduleAt },
        now,
      )
      t.updatedAt = now
      return false
    }
    reviveRiding(t, now)
    return true
  })
  if (fail) return c.json({ error: fail.error }, fail.status)
  return replyWithTask(c, project, id)
}))

// Grant a permission rule the agent was blocked on. scope "task" appends it to
// this task's `allow` list; scope "project" asks the daemon to persist it in the
// provider-specific project config. The rule comes from the popup's textarea, so
// the user may have edited it before granting.
app.post(...taskRoute('/api/:project/tasks/:id/allow', async (c, { project, id, file }) => {
  // Granting a tool rule widens what the agent can run, so it's the human's
  // call: only the UI may do it. A task can't self-grant past its sandbox.
  if (c.get('principal').kind !== 'ui')
    return c.json({ error: 'not authorized to grant tool permissions' }, 403)

  const body = await jsonBody<{ rule?: unknown; scope?: unknown }>(c)
  const rule = typeof body.rule === 'string' ? body.rule.trim() : ''
  const scope = body.scope === 'project' ? 'project' : 'task'
  if (!rule) return c.json({ error: 'rule is required' }, 400)

  const task = await readTask(project.dataDir, id)
  if (!task) return c.json({ error: await noSuchTask(project, id) }, 404)
  const grantFlow = taskFlow(task)

  if (scope === 'project') {
    const result = await requestProjectGrant({
      project: project.slug,
      flow: grantFlow,
      rule,
    })
    if (!result.ok)
      return c.json(
        { error: result.error ?? 'project grant failed' },
        (result.status ?? 500) as ContentfulStatusCode,
      )
  } else {
    if (!flowCaps(grantFlow).grants.task) {
      return c.json(
        {
          error: `Task permission grants are not supported for ${grantFlow} tasks.`,
        },
        400,
      )
    }
    try {
      await mutateTask(file, (t) => {
        const allow = (t.allow ??= [])
        if (!allow.includes(rule)) allow.push(rule)
      })
    } catch {
      return c.json({ error: await noSuchTask(project, id) }, 404)
    }
  }
  return c.json({ ok: true, rule, scope })
}))

// Harmless view-state, so any authenticated caller may update it.
app.post(...taskRoute('/api/:project/tasks/:id/seen', async (c, { project, id }) => {
  const body = await jsonBody<{ at?: unknown; all?: unknown }>(c)
  const at = typeof body.at === 'string' ? body.at : ''
  const all = body.all === true
  if (!at && !all) return c.json({ error: 'at is required' }, 400)

  const updated = await mutateTaskInPools(project, id, (t) => {
    const stamps = all ? readStamps(t) : null
    const marker = stamps ? readThroughOf(stamps, stamps.length) : at
    if (marker > (t.readThrough ?? '')) t.readThrough = marker
  })
  if (!updated) return c.json({ error: noTask(id) }, 404)
  return c.json(publicTask(updated))
}))

// Mark a task unread, re-showing its unseen-update dot in the UI: set
// `readThrough` back to the given `at` (the client picks it — it owns what an
// entry's stamp is), or to "" — read through nothing — when none is given. The
// next /seen call advances the marker forward as the viewer reads. Unlike /seen
// this deliberately moves the marker backwards, so it sets unconditionally.
// Harmless view-state, so any authenticated caller may update it.
app.post(...taskRoute('/api/:project/tasks/:id/unread', async (c, { project, id }) => {
  const body = await c.req.json<{ at?: unknown }>().catch(() => ({}))
  const at =
    'at' in body && typeof body.at === 'string' ? body.at : ''
  const updated = await mutateTaskInPools(project, id, (t) => {
      t.readThrough = at
    })
  if (!updated) return c.json({ error: noTask(id) }, 404)
  return c.json(publicTask(updated))
}))

// Star or unstar a task, active or archived. Harmless view-state, so any
// authenticated caller may update it.
app.post(...taskRoute('/api/:project/tasks/:id/star', async (c, { project, id }) => {
  const body = await c.req
    .json<{ starred?: unknown } | null>()
    .catch(() => null)
  const starred = body?.starred
  if (typeof starred !== 'boolean')
    return c.json({ error: 'starred must be true or false' }, 400)
  const updated = await mutateTaskInPools(project, id, (t) => {
    if (starred) t.starred = true
    else delete t.starred
  })
  if (!updated) return c.json({ error: noTask(id) }, 404)
  return c.json(publicTask(updated))
}))

if (process.env.NODE_ENV !== 'test' && process.env.VITEST !== 'true') {
  // Before the boot work below, so a slow boot shows up as a blocked loop.
  writeSlowLine = fileWriter(path.join(DATA_ROOT, 'logs', 'slow.log'))
  slowLog.start()

  // Claim every recoverable active task before accepting archive or mutation
  // requests. driveTask takes its in-memory claim synchronously before its first
  // await, so recoverQueues may return while the daemon reattachment proceeds
  // without leaving an unguarded move window.
  await recoverQueues()

  // Loopback only: this API controls agent processes and serves private task
  // conversations. Every client reaches it as `localhost`
  // (Vite's proxy, the daemon, the in-task CLI), which falls back from ::1 to
  // 127.0.0.1.
  const server = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' })
  console.log(`api listening on http://127.0.0.1:${port}`)

  // Accept the host daemon's WebSocket and route runs to it. The server's
  // @hono/node-server serve() returns a Node http.Server, which we hand to the WS
  // layer to handle the /daemon upgrade. The daemon owns usage end to end
  // (decision 6): each pushed snapshot lands straight in the cache the tasks poll
  // embeds and the daemon's connect-time push primes it.
  attachDaemonServer(server as unknown as import('node:http').Server, {
    token: DAEMON_TOKEN,
    // Warn at register time about a slug mismatch between how the daemon was
    // launched and the projects this server serves — the usual silent cause of a
    // task wedging with "daemon does not serve this project". A project we serve
    // that the daemon doesn't is the one that breaks tasks (missing); a slug the
    // daemon serves that we don't is harmless launch-arg drift (extra), logged for
    // symmetry. Both point back at the PROJECT_DIRS the two sides were launched with.
    onRegister: (slugs) => {
      const served = new Set(slugs)
      const configured = new Set(PROJECTS.map((p) => p.slug))
      const missing = PROJECTS.map((p) => p.slug).filter((s) => !served.has(s))
      const extra = slugs.filter((s) => !configured.has(s))
      if (missing.length)
        console.warn(
          `daemon does NOT serve ${missing.length} configured project(s): ` +
            `${missing.join(', ')} — tasks for these will wedge. ` +
            `Launch the daemon with the same project dirs as the server.`,
        )
      if (extra.length)
        console.warn(
          `daemon serves ${extra.length} project(s) this server doesn't: ` +
            `${extra.join(', ')} — launch-arg drift, harmless.`,
        )
    },
    onTelemetry: (agent, items) => {
      telemetryCache.set(agent, items)
    },
    onCheckoutCleanupFailed: ({ project, taskId, error }) => {
      void recordCleanupFailure(project, taskId, error)
    },
    onApps: (apps) => {
      const next = new Map<string, string[]>()
      for (const { project, taskId } of apps)
        next.set(project, [...(next.get(project) ?? []), taskId])
      tasksWithApps = next
    },
  })
  console.log(`daemon WS endpoint at ws://localhost:${port}/daemon`)
  console.log('projects:')
  for (const p of PROJECTS) console.log(`  ${p.slug}  ${p.path}`)
  // Launch due scheduled tasks on boot (catching any whose time passed while the
  // server was down), then sweep every 15s to launch each as it comes due.
  void launchScheduled()
  const scheduler = setInterval(() => void launchScheduled(), 15_000)

  // Shut down cleanly when the watcher restarts us (or on Ctrl-C): stop the
  // scheduler and let the HTTP server finish the requests already in flight
  // before exiting, so a reload doesn't drop a write mid-flight. In-flight runs
  // need no special handling — they live in the daemon, which outlives the
  // server; the fresh process reattaches over the WS and resumes each from the
  // persisted cursor (resume-from). A timeout forces the exit if a connection
  // refuses to close.
  let shuttingDown = false
  function shutdown(): void {
    if (shuttingDown) return
    shuttingDown = true
    clearInterval(scheduler)
    // A backstop, not the routine exit — and it must stay well under daemon.ts's
    // RECONNECT_GRACE_MS (15s). Closing the daemon link below arms that grace,
    // and a process that outlived it would push `crashed` into runs whose daemon
    // is alive and well: a platform-kill wedge on disk, and the `runId` the fresh
    // server needs to reattach deleted with it.
    const force = setTimeout(() => process.exit(0), 3_000)
    force.unref()
    server.close(() => {
      void drainMutationLocks().finally(() => {
        clearTimeout(force)
        process.exit(0)
      })
    })
    // After server.close(), so the listener is already shut. Without this the
    // callback above never fires at all — the daemon's upgraded socket holds the
    // drain open forever and the force timer is the only way out. In-flight HTTP
    // is deliberately untouched: that is what the drain exists to finish.
    closeDaemonConnections()
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}
