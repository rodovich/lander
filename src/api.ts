import type { TaskMatches, TaskSearch } from '../shared/conversationSearch'
import type { StatsFacts } from './stats'
import { taskKey, type TaskRef } from './taskRef'
import type {
  AppAction,
  AppStatus,
  FlowMeta,
  Item,
  Task,
  TaskLink,
  TaskWithProject,
  TelemetryItem,
  Watcher,
} from './types'

// The per-flow status telemetry map (agent → items) the tasks poll carries. Global,
// so every project's response repeats it; an agent with no items is simply absent.
export type FlowTelemetry = Record<string, TelemetryItem[]>

export type TaskLinkResponse =
  | { notModified: true; etag: string | null }
  | { notModified: false; etag: string | null; links: TaskLink[] }

// How long a poll-shaped read may run, headers and body together, before the
// client gives up on it. Nothing else bounds one: the dev proxy can strand a
// response mid-body when the server restarts, and `fetch` alone would wait
// until the OS dropped the socket — and the poll loop waiting on it would stop
// with it. Generous on purpose: an idle full-list answer is ~200ms and under
// load the point is to outlast seconds, not to police them.
export const READ_TIMEOUT_MS = 30_000

// The abort that enforces READ_TIMEOUT_MS, and the error it surfaces as. The
// DOMException's own message ("signal timed out") names neither the request nor
// the bound, and it is what the poll's error banner would show.
const readTimeout = () => AbortSignal.timeout(READ_TIMEOUT_MS)
function describeTimeout(e: unknown, url: string, bound = READ_TIMEOUT_MS): unknown {
  return e instanceof DOMException && e.name === 'TimeoutError'
    ? new Error(`no response from ${url} within ${bound / 1000}s`)
    : e
}

// A response whose body wasn't the JSON the route promises. Same standard as the
// timeout above, for the same reason: `JSON.parse('')` throws "Unexpected end of
// JSON input", which names neither the request nor the cause, and the poll's
// error banner is where it would land.
const unreadable = (url: string, status: number) =>
  new Error(`unreadable response from ${url} (HTTP ${status})`)

// The JSON body of a response, or an error describing why there isn't one. A
// body that fails to parse is routine rather than hypothetical: the dev proxy
// answers a request it cannot reach the API server with — every restart of the
// server opens a window of those — with an empty 502.
async function jsonOf(
  r: Response,
  url: string,
  valid?: (body: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const body = (await r.json().catch(() => undefined)) as
    | Record<string, unknown>
    | undefined
  if (!r.ok) {
    const stated = typeof body?.error === 'string' ? body.error : ''
    throw new Error(
      stated || `${url} failed: HTTP ${r.status} ${r.statusText}`.trimEnd(),
    )
  }
  if (!body || (valid && !valid(body))) throw unreadable(url, r.status)
  return body
}

async function readJson(
  url: string,
  valid?: (body: Record<string, unknown>) => boolean,
  headers?: Record<string, string>,
): Promise<Record<string, unknown>> {
  try {
    return await jsonOf(await fetch(url, { signal: readTimeout(), headers }), url, valid)
  } catch (e) {
    throw describeTimeout(e, url)
  }
}

// A browser mutation's bound: a stranded response would otherwise leave its
// control busy for good, as with a read. Longer than a read's, because a
// retitle waits on a naming call the server allows 60s.
const MUTATION_TIMEOUT_MS = 90_000

export async function sendJson<T = Record<string, unknown>>(
  url: string,
  { method = 'POST', body, headers = uiHeaders() }: {
    method?: string
    body?: BodyInit
    headers?: Record<string, string>
  } = {},
): Promise<T> {
  try {
    const signal = AbortSignal.timeout(MUTATION_TIMEOUT_MS)
    return (await jsonOf(await fetch(url, { method, headers, body, signal }), url)) as T
  } catch (e) {
    throw describeTimeout(e, url, MUTATION_TIMEOUT_MS)
  }
}

// One installation-wide link projection, conditionally fetched. After the
// first response an unchanged poll is a bodyless 304; the server serves it from
// memory, so this neither repeats task conversations over the wire nor scans
// task files on disk.
export async function loadTaskLinks(etag?: string): Promise<TaskLinkResponse> {
  const url = '/api/task-links'
  try {
    const r = await fetch(url, {
      headers: etag ? { 'if-none-match': etag } : undefined,
      signal: readTimeout(),
    })
    if (r.status === 304)
      return { notModified: true, etag: r.headers.get('etag') ?? etag ?? null }
    const body = await jsonOf(r, url)
    return {
      notModified: false,
      etag: r.headers.get('etag'),
      links: (body.links ?? []) as TaskLink[],
    }
  } catch (e) {
    throw describeTimeout(e, url)
  }
}

export async function loadAppStatus(slug: string, id: string): Promise<AppStatus | null> {
  const body = await readJson(`/api/${slug}/tasks/${id}/app`)
  return (body.app ?? null) as AppStatus | null
}

export async function postAppAction(
  slug: string,
  id: string,
  action: AppAction,
): Promise<AppStatus | null> {
  const body = await sendJson(`/api/${slug}/tasks/${id}/app/${action}`)
  return (body.app ?? null) as AppStatus | null
}

export function touchApp(slug: string, id: string): void {
  void fetch(`/api/${slug}/tasks/${id}/app/touch`, { method: 'POST', headers: uiHeaders() }).catch(
    () => {},
  )
}

export async function loadAppLog(slug: string, id: string): Promise<string> {
  const body = await readJson(`/api/${slug}/tasks/${id}/app/log`, undefined, uiTokenHeader())
  return String(body.text ?? '')
}

// Every browser mutation authenticates with the UI token. dev.mjs supplies the
// shared value to Vite and the API server.
const uiTokenHeader = (): Record<string, string> => {
  const token = import.meta.env.VITE_LANDER_UI_TOKEN
  return token ? { 'x-lander-ui-token': token } : {}
}

const uiHeaders = (): Record<string, string> => ({
  'content-type': 'application/json',
  ...uiTokenHeader(),
})

// Upload attachments to a project's durable store, returning their ids to thread
// into a task-create / message POST. One request per file: the server takes each
// file as a raw body so it can stream it to disk.
export async function uploadAttachments(
  slug: string,
  files: File[],
): Promise<string[]> {
  return Promise.all(
    files.map(async (f) => {
      // The file's own type, not JSON's, so the token header alone.
      const body = await sendJson<{ attachment: { id: string } }>(
        `/api/${slug}/attachments?name=${encodeURIComponent(f.name)}`,
        { body: f, headers: uiTokenHeader() },
      )
      return body.attachment.id
    }),
  )
}

// One stored attachment's bytes, or null when the server won't serve them.
// Fetched through JS because the UI token can't ride a bare media or download
// URL; blob URLs made from the result can then be handed to the browser's
// native image, media, and PDF renderers.
export async function loadAttachment(
  slug: string,
  id: string,
): Promise<Blob | null> {
  const r = await fetch(`/api/${slug}/attachments/${id}`, { headers: uiTokenHeader() })
  return r.ok ? r.blob() : null
}

// Every configured project's stats facts; the dashboard narrows and buckets
// them itself.
export async function loadStats(): Promise<StatsFacts> {
  return (await readJson('/api/stats')) as StatsFacts
}

export async function loadWatchers(): Promise<Watcher[]> {
  const body = await readJson('/api/watchers', (b) => Array.isArray(b.watchers))
  return body.watchers as Watcher[]
}

// Switch a bundled watcher on or off. Human-only server-side: a watcher reads
// outside systems with the user's credentials.
export async function setWatcherEnabled(name: string, enabled: boolean): Promise<void> {
  await sendJson(`/api/watchers/${encodeURIComponent(name)}`, {
    body: JSON.stringify({ enabled }),
  })
}

export async function loadTask(
  slug: string,
  id: string,
): Promise<TaskWithProject> {
  const body = await readJson(
    `/api/${slug}/tasks/${id}`,
    (b) => typeof b.id === 'string',
  )
  return {
    ...(body as unknown as Task),
    items: Array.isArray(body.items) ? (body.items as Item[]) : [],
    projectSlug: slug,
  }
}

// A conversation search to run alongside a list load: the query, and the tasks
// whose match lists should run longer than the server's default.
export type TaskSearchRequest = {
  query: string
  limits: (TaskRef & { limit: number })[]
}

// What a search found: the query it ran (which can trail the one being typed),
// and each matching task's matches, by task key.
export type TaskSearchResult = {
  query: string
  matches: Map<string, TaskMatches>
}

// Fetch and merge tasks across every shown project, tagging each with its
// project slug and sorting the combined list by recency. The tasks come back as
// the metadata-only projection (see taskSummary), without `items`/`rides`,
// which is the whole conversation and ~99% of the bytes; `search` has the
// server search those conversations.
export async function loadShownTasks(
  slugs: string[],
  includeArchived: boolean,
  search?: TaskSearchRequest,
): Promise<{
  tasks: TaskWithProject[]
  // Keys of the tasks from whose header lander started an app it is running.
  appTasks: Set<string>
  telemetry: FlowTelemetry
  flows: FlowMeta[]
  search: TaskSearchResult | null
}> {
  const lists = await Promise.all(
    slugs.map(async (slug) => {
      const params = new URLSearchParams()
      if (includeArchived) params.set('archived', '1')
      params.set('view', 'summary')
      if (search) {
        params.set('q', search.query)
        const expand = search.limits
          .filter((l) => l.projectSlug === slug)
          .map((l) => `${l.id}:${l.limit}`)
        if (expand.length > 0) params.set('expand', expand.join(','))
      }
      const url = `/api/${slug}/tasks?${params}`
      // A parsed body still owes us the list. Without this the truncated-200
      // case reaches `.map` and reads as "Cannot read properties of undefined".
      const body = await readJson(url, (b) => Array.isArray(b.tasks))
      const found = body.search as TaskSearch | undefined
      return {
        tasks: (body.tasks as Task[]).map((t) => ({ ...t, projectSlug: slug })),
        apps: (Array.isArray(body.apps) ? (body.apps as string[]) : []).map((id) =>
          taskKey(slug, id),
        ),
        telemetry: (body.telemetry ?? {}) as FlowTelemetry,
        flows: Array.isArray(body.flows) ? (body.flows as FlowMeta[]) : [],
        found: found && {
          query: found.query,
          matches: Object.entries(found.matches).map(
            ([id, m]) => [taskKey(slug, id), m] as const,
          ),
        },
      }
    }),
  )
  const merged = lists.flatMap((l) => l.tasks)
  merged.sort((a, b) =>
    (b.updatedAt ?? b.createdAt).localeCompare(a.updatedAt ?? a.createdAt),
  )
  // Telemetry is global — every project's response carries the same map, so take
  // the first one that has any items.
  const telemetry =
    lists.map((l) => l.telemetry).find((t) => Object.keys(t).length > 0) ?? {}
  const found = lists.flatMap((l) => (l.found ? [l.found] : []))
  return {
    tasks: merged,
    appTasks: new Set(lists.flatMap((l) => l.apps)),
    telemetry,
    flows: lists.map((l) => l.flows).find((f) => f.length > 0) ?? [],
    search:
      found.length > 0
        ? { query: found[0].query, matches: new Map(found.flatMap((f) => f.matches)) }
        : null,
  }
}
