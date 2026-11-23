import { useCallback, useEffect, useRef, useState } from 'react'
import {
  loadHooks,
  loadWatchers,
  setHookApproval,
  setTrustedBranch,
  setWatcherEnabled,
} from './api'
import { PanelHeader } from './panelHeader'
import { MonotonicRequestGate } from './requestOrder'
import type { Hook, ProjectHooks, Watcher } from './types'

// A project's hooks: the modules its tree declares under `.lander/hooks/`, and
// the two independent ways one comes to be allowed to run — a human approving
// that exact version, or the version being present on a branch the project
// trusts. The two are orthogonal, so they are two sections rather than one
// setting with an opposite: a hook can be approved by either, and the list comes
// first so nothing in it reads as a consequence of the branch setting.
//
// What is listed is what a commit reaches. An uncommitted hook is not pending
// approval — it is not a candidate at all — which is why nothing here offers to
// approve a working-tree file.

// The seven-character prefix a human would hand to `git show` to read the
// version in question.
function shortBlob(blob: string): string {
  return blob.slice(0, 7)
}

export function HookRow({
  hook,
  trustRootRef,
  busy,
  onSetApproval,
}: {
  hook: Hook
  trustRootRef: string | null
  busy: boolean
  onSetApproval: (hook: Hook, approved: boolean) => void
}) {
  const approvedByBranch = hook.state === 'approved' && hook.via === 'trust-root'
  // `searchTruncated` WEAKENS the claim — it means the walk back through this
  // path's history stopped at its limit, so "no approved version" is what was
  // found rather than what is true. The certain case is the one that gets to say
  // the hook will not run.
  const note =
    hook.state === 'approved'
      ? null
      : hook.reason === 'unapproved-version'
        ? `Not approved. An earlier approved version (${shortBlob(hook.runs ?? '')}) runs until this one is.`
        : hook.searchTruncated
          ? 'Not approved, and no approved earlier version was found in this path’s recent history.'
          : 'Not approved. This hook will not run.'
  return (
    <li className="hook-row">
      <div className="hook-row-head">
        <span className="hook-name">{hook.name}</span>
        <span className="hook-trigger">
          {hook.trigger} • {hook.by}
        </span>
        <span className="hook-blob">{shortBlob(hook.blob)}</span>
        {approvedByBranch ? (
          <span className="hook-state approved">
            On {trustRootRef ?? 'the trusted branch'}
          </span>
        ) : hook.state === 'approved' ? (
          <button
            type="button"
            className="hooks-button"
            disabled={busy}
            onClick={() => onSetApproval(hook, false)}
          >
            Withdraw
          </button>
        ) : (
          <button
            type="button"
            className="hooks-button hook-approve"
            disabled={busy}
            onClick={() => onSetApproval(hook, true)}
          >
            Approve
          </button>
        )}
      </div>
      <div className="hook-path">{hook.path}</div>
      {note && <div className="hook-note">{note}</div>}
    </li>
  )
}

// The branch setting. An empty field is not "approval disabled" — it is simply
// no branch named, with content approval unaffected either way.
export function TrustedBranch({
  hooks,
  busy,
  onSave,
}: {
  hooks: ProjectHooks
  busy: boolean
  onSave: (ref: string | null) => void
}) {
  const current = hooks.trustRoot.ref ?? ''
  const [draft, setDraft] = useState(current)
  // Follow the server's value when it changes underneath (a save, a reload, a
  // switch to another project) without stranding an edit in progress.
  useEffect(() => setDraft(current), [current])
  const dirty = draft.trim() !== current
  return (
    <section className="hooks-section">
      <h3 className="hooks-section-title">Trusted branch</h3>
      <p className="hooks-note">
        Hooks present on this branch will run on your computer without requiring
        individual approval.
      </p>
      <form
        className="hooks-branch-form"
        onSubmit={(e) => {
          e.preventDefault()
          onSave(draft.trim() || null)
        }}
      >
        <input
          className="hooks-branch-input"
          type="text"
          value={draft}
          placeholder="origin/main"
          aria-label="Trusted branch"
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="submit" className="hooks-button" disabled={busy || !dirty}>
          Save
        </button>
      </form>
      {hooks.trustRoot.ref && hooks.trustRoot.reason === 'unresolved-ref' && (
        <div className="hooks-note hooks-note-warn">
          No remote-tracking branch named {hooks.trustRoot.ref} in this checkout.
          It has to be a branch on a remote, like <code>origin/main</code> — a
          local branch is not one.
        </div>
      )}
      {hooks.trustRoot.commit && (
        <div className="hooks-note">
          Currently at {shortBlob(hooks.trustRoot.commit)}.
        </div>
      )}
    </section>
  )
}

// The list section, and what to say when there is nothing in it. "No hooks" and
// "nothing could be read" are different facts and read differently.
//
// No heading of its own: the panel's title is this section's, and repeating it
// directly above the list reads as a stutter. The trusted-branch section below
// needs one because it follows something.
export function HooksList({
  hooks,
  busy,
  onSetApproval,
}: {
  hooks: ProjectHooks
  busy: boolean
  onSetApproval: (hook: Hook, approved: boolean) => void
}) {
  return (
    <section className="hooks-section">
      {hooks.reason === 'not-a-repo' ? (
        <p className="hooks-note">
          This project is not a git repository, so it declares no hooks.
        </p>
      ) : hooks.hooks.length === 0 ? (
        <p className="hooks-note">
          This project declares no hooks. A hook is a committed module at{' '}
          <code>.lander/hooks/&lt;trigger&gt;/&lt;by&gt;/&lt;name&gt;.js</code>.
        </p>
      ) : (
        <ul className="hook-list">
          {hooks.hooks.map((hook) => (
            <HookRow
              key={hook.path}
              hook={hook}
              trustRootRef={hooks.trustRoot.ref}
              busy={busy}
              onSetApproval={onSetApproval}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

// The bundled watchers, which are the user's rather than the project's: a
// watcher runs with the same credentials whichever project's task arms it.
export function WatcherSettings({
  watchers,
  busy,
  onSetEnabled,
}: {
  watchers: Watcher[]
  busy: boolean
  onSetEnabled: (watcher: Watcher, enabled: boolean) => void
}) {
  return (
    <section className="hooks-section">
      <h3 className="hooks-section-title">Watchers</h3>
      <p className="hooks-note">
        A task can wait on one of these with <code>lander ride --watch</code> only
        while it is enabled. These settings apply to every project.
      </p>
      <ul className="watcher-setting-list">
        {watchers.map((watcher) => (
          <li key={watcher.name}>
            <label className="watcher-setting">
              <input
                type="checkbox"
                checked={watcher.enabled}
                disabled={busy}
                onChange={(e) => onSetEnabled(watcher, e.target.checked)}
              />
              <span className="hook-name">{watcher.name}</span>
              <span className="watcher-setting-description">{watcher.description}</span>
            </label>
          </li>
        ))}
      </ul>
    </section>
  )
}

// The panel proper: loads the navbar's project's hooks, and reloads after every
// change, since approving a version can change what a different path resolves to.
export function HooksPanel({
  slug,
  onClose,
}: {
  slug: string
  onClose: () => void
}) {
  const [hooksState, setHooksState] = useState<{
    slug: string
    data: ProjectHooks | null
    error: string | null
  } | null>(null)
  const [watchers, setWatchers] = useState<Watcher[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const reloadOrderRef = useRef(new MonotonicRequestGate())
  const slugRef = useRef(slug)
  slugRef.current = slug

  const reload = useCallback(async () => {
    const requestOrder = reloadOrderRef.current
    const request = requestOrder.begin()
    try {
      const loaded = await loadHooks(slug)
      if (slug !== slugRef.current) return
      if (!requestOrder.settle(request)) return
      setHooksState({ slug, data: loaded, error: null })
    } catch (e) {
      if (slug !== slugRef.current) return
      if (!requestOrder.settle(request)) return
      setHooksState({
        slug,
        data: null,
        error: e instanceof Error ? e.message : String(e),
      })
    }
  }, [slug])

  useEffect(() => {
    void reload()
    return () => reloadOrderRef.current.invalidate()
  }, [reload])

  const reloadWatchers = useCallback(async () => {
    try {
      setWatchers(await loadWatchers())
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void reloadWatchers()
  }, [reloadWatchers])

  const act = async (run: () => Promise<unknown>) => {
    setBusy(true)
    setError(null)
    try {
      await run()
      await Promise.all([reload(), reloadWatchers()])
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const currentHooks = hooksState?.slug === slug ? hooksState : null
  const hooks = currentHooks?.data ?? null
  const hooksError = currentHooks?.error ?? null
  const shownError = hooksError ?? error

  return (
    <>
      <PanelHeader title="Hooks" onClose={onClose} />
      <div className="hooks-panel">
        {shownError && <div className="error">{shownError}</div>}
        {hooks ? (
          <>
            <HooksList
              hooks={hooks}
              busy={busy}
              onSetApproval={(hook, approved) =>
                void act(() => setHookApproval(slug, hook, approved))
              }
            />
            <TrustedBranch
              hooks={hooks}
              busy={busy}
              onSave={(ref) => void act(() => setTrustedBranch(slug, ref))}
            />
          </>
        ) : (
          !hooksError && <div className="spinner" aria-hidden />
        )}
        {watchers.length > 0 && (
          <WatcherSettings
            watchers={watchers}
            busy={busy}
            onSetEnabled={(watcher, enabled) =>
              void act(() => setWatcherEnabled(watcher.name, enabled))
            }
          />
        )}
      </div>
    </>
  )
}
