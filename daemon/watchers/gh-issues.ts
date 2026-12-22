import { optionalNonEmpty, parseFlag, parseSince } from './args'
import { iso, PAGE_SIZE, paginate, parseRepo, type Login } from './github'
import { PermanentWatcherError, type BundledWatcher } from './types'

type Label = { name?: string } | string

type Issue = {
  number: number
  title: string
  html_url: string
  created_at: string
  user: Login | null
  labels?: Label[]
  pull_request?: unknown
}

// `after` is the inclusive created_at lower bound of the watched window; left
// unset when a baseline fits in under one page (without `since`), so older
// issues that later match a label or assignee filter can still fire, until a
// later poll overflows one page. `seen` holds issue numbers observed in the
// window.
type State = {
  after?: string
  seen: number[]
}

const MAX_PAGES = 10

function parseLabels(raw: string | undefined): string[] {
  if (raw === undefined) return []
  const labels = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (!labels.length) throw new PermanentWatcherError('labels must name at least one label')
  return labels
}

function labelNames(issue: Issue): string[] {
  return (issue.labels ?? [])
    .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
    .filter(Boolean)
}

function formatIssue(issue: Issue): string {
  const by = issue.user?.login ?? 'unknown'
  const labels = labelNames(issue)
  const meta = labels.length ? `by ${by}, labels: ${labels.join(', ')}` : `by ${by}`
  return `- #${issue.number}: ${issue.title} (${meta}) ${issue.html_url}`
}

const ghIssues: BundledWatcher = {
  meta: {
    name: 'gh-issues',
    description:
      'Fires when new issues are filed in a GitHub repository. Reads GitHub as you, with the token `gh auth token` prints.',
    args: {
      repo: { required: true, description: 'owner/repo' },
      labels: {
        description: 'Comma-separated label names; an issue must have all of them.',
      },
      author: {
        description: 'Only issues opened by this GitHub login.',
      },
      assignee: {
        description:
          'Only issues assigned to this GitHub login, "none" for unassigned, or "*" for any assignee.',
      },
      'exclude-bots': {
        description: '"true" to ignore issues opened by bot accounts.',
      },
      state: {
        description:
          'Which issues to consider: "open" (default) or "all" (also catches issues closed between polls).',
      },
      since: {
        description:
          'On the first run, report matching issues created after this ISO time immediately. Use the time you last checked the repo to catch issues filed before arming. Without since, the first run sets the baseline without firing.',
      },
    },
  },
  async run(ctx, args, prevState) {
    const repo = parseRepo(args.repo)
    const labels = parseLabels(args.labels)
    const author = optionalNonEmpty(args.author, 'author')
    const assignee = optionalNonEmpty(args.assignee, 'assignee')
    const excludeBots = parseFlag(args['exclude-bots'], 'exclude-bots')
    const stateArg = args.state ?? 'open'
    if (stateArg !== 'open' && stateArg !== 'all')
      throw new PermanentWatcherError('state must be "open" or "all"')
    const parsedSince = parseSince(args.since)

    const params = new URLSearchParams({
      state: stateArg,
      sort: 'created',
      direction: 'desc',
      per_page: String(PAGE_SIZE),
    })
    if (labels.length) params.set('labels', labels.join(','))
    if (author) params.set('creator', author)
    if (assignee) params.set('assignee', assignee)

    const prev = prevState as State | undefined
    const since = prev ? undefined : parsedSince
    const baseline = !prev && !since
    const after = prev ? prev.after : since

    const raw = await paginate<Issue>(
      ctx,
      (page) => {
        params.set('page', String(page))
        return `/repos/${repo}/issues?${params}`
      },
      {
        maxPages: baseline ? 1 : MAX_PAGES,
        stop:
          after === undefined
            ? undefined
            : (batch) => iso(batch[batch.length - 1].created_at) < after,
      },
    )

    const issues = raw.filter(
      (item) => !item.pull_request && (!excludeBots || item.user?.type !== 'Bot'),
    )
    const inWindow = issues.filter((i) => !after || iso(i.created_at) >= after)

    const fresh = baseline
      ? []
      : prev
        ? (() => {
            const before = new Set(prev.seen)
            return inWindow.filter((i) => !before.has(i.number))
          })()
        : issues.filter((i) => iso(i.created_at) > since!)

    const mergedSeen = [...new Set([...(prev?.seen ?? []), ...inWindow.map((i) => i.number)])]
    const shouldTrim = baseline ? raw.length >= PAGE_SIZE : raw.length > PAGE_SIZE
    let nextState: State
    if (shouldTrim) {
      const nextAfter = iso(raw[0].created_at)
      const trimmed = issues.filter((i) => iso(i.created_at) >= nextAfter).map((i) => i.number)
      nextState = { after: nextAfter, seen: trimmed }
    } else {
      nextState = after ? { after, seen: mergedSeen } : { seen: mergedSeen }
    }

    if (!fresh.length) return { fired: false, state: nextState }
    const ordered = [...fresh].reverse()
    const heading = ordered.length === 1 ? `New issue in ${repo}:` : `New issues in ${repo}:`
    const read =
      ordered.length === 1
        ? `Read it with \`gh issue view ${ordered[0].number} --repo ${repo} --comments\`.`
        : `Read one with \`gh issue view <number> --repo ${repo} --comments\`.`
    const truncated =
      !baseline &&
      raw.length === MAX_PAGES * PAGE_SIZE &&
      (!after || iso(raw[raw.length - 1].created_at) >= after)
    const lines = [
      heading,
      ...ordered.map(formatIssue),
      ...(truncated
        ? [`More than ${MAX_PAGES * PAGE_SIZE} items matched; older issues may have been omitted.`]
        : []),
      read,
    ]
    return { fired: true, state: nextState, message: lines.join('\n') }
  },
}

export default ghIssues
