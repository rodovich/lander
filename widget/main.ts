// The lander widget, which runs only as the classic script the web server
// bundles at /widget.js: `document.currentScript` is null in a module.
import type { Gallery } from '../src/galleryContext'
import { describeElement } from './describeElement'
import { PREVIEW_PARAM, type EmbedMessage, type WidgetMessage } from './messages'
import { keepOwnPresses } from './ownPresses'
import { pickElement } from './picker'
import {
  clampPanelPosition,
  computePanelPosition,
  parsePanelPosition,
  type PanelPosition,
} from './position'
import styles from './widget.css?inline'

const script = document.currentScript as HTMLScriptElement
const embedUrl = script.dataset.embedUrl
if (!embedUrl) throw new Error('lander widget: the script tag has no data-embed-url')
const iconUrl = new URL('/favicon.svg', script.src)

const OPEN_KEY = 'lander-widget-open'
const POSITION_KEY = 'lander-widget-position'
// The page's styles reach only this element, which no ordinary page rule
// names, and the widget's styles stay in its shadow root. With the largest
// z-index there is, only the page's top layer, such as a modal <dialog>, can
// cover it.
const host = document.createElement('lander-widget')
const onOwnPress = keepOwnPresses(host)
const root = host.attachShadow({ mode: 'open' })
root.innerHTML = `
  <style>${styles}</style>
  <div class="panel" hidden></div>
  <button type="button" class="toggle" aria-label="lander" aria-expanded="false">
    <img alt="" src="${iconUrl}" />
  </button>
`
const panel = root.querySelector<HTMLElement>('.panel')!
const toggle = root.querySelector<HTMLButtonElement>('.toggle')!

// The frame runs from the start, closed or not, so the button can show the
// task's state, and closing the panel only hides it.
const frame = document.createElement('iframe')
frame.title = 'lander task'
// A cross-origin frame can write to the clipboard only if its embedder
// delegates the permission.
frame.allow = 'clipboard-write'
frame.src = embedUrl
panel.append(frame)
const embedOrigin = new URL(embedUrl).origin
let embedReady = false

function tellEmbed(message: WidgetMessage, target = frame) {
  target.contentWindow?.postMessage(message, embedOrigin)
}

// A second frame of the embed page shows attachment previews over the whole
// page, since the panel's frame can't draw outside the panel. It loads on the
// first preview and stays loaded, hidden, for the next. It shows only once its
// page is ready, so a page that never loads can't cover the app.
let previewFrame: HTMLIFrameElement | null = null
let previewReady = false
let pendingGallery: Gallery | null = null

function showPreview(gallery: Gallery) {
  if (!previewFrame) {
    const url = new URL(embedUrl!)
    url.searchParams.set(PREVIEW_PARAM, '1')
    previewFrame = document.createElement('iframe')
    previewFrame.className = 'preview'
    previewFrame.title = 'lander attachment preview'
    previewFrame.allow = 'clipboard-write'
    previewFrame.hidden = true
    previewFrame.src = url.href
    root.append(previewFrame)
  }
  if (!previewReady) {
    pendingGallery = gallery
    return
  }
  tellEmbed({ type: 'lander-widget-preview', gallery }, previewFrame)
  previewFrame.hidden = false
  // The preview's keys work only once its frame has focus.
  previewFrame.focus()
}

function hidePreview() {
  if (!previewFrame || previewFrame.hidden) return
  previewFrame.hidden = true
  if (previewReady) tellEmbed({ type: 'lander-widget-preview', gallery: null }, previewFrame)
  frame.focus()
}

// Picking hides the panel without closing it, so the embed keeps its place.
async function pick() {
  if (host.classList.contains('picking')) return
  host.classList.add('picking')
  const element = await pickElement(root, host, onOwnPress)
  host.classList.remove('picking')
  frame.focus()
  if (element) tellEmbed({ type: 'lander-widget-picked', reference: describeElement(element) })
}

// The embed shows the conversation only while the panel is open, and marks
// the task read only while it's also in view.
function reportView() {
  if (!embedReady) return
  const open = !panel.hidden
  const active = open && !document.hidden && document.hasFocus()
  tellEmbed({ type: 'lander-widget-view', open, active })
}

let panelPosition = parsePanelPosition(sessionStorage.getItem(POSITION_KEY))
let dragOrigin: {
  left: number
  top: number
  width: number
  height: number
  homeBottom: number
} | null = null

function applyPosition(position: PanelPosition | null) {
  if (!position) {
    panel.style.position = ''
    panel.style.left = ''
    panel.style.right = ''
    panel.style.top = ''
    panel.style.bottom = ''
    return
  }
  const rect = panel.getBoundingClientRect()
  const clamped = clampPanelPosition(position, {
    width: rect.width,
    height: rect.height,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  })
  panel.style.position = 'fixed'
  panel.style.left = clamped.x.edge === 'left' ? `${clamped.x.offset}px` : 'auto'
  panel.style.right = clamped.x.edge === 'right' ? `${clamped.x.offset}px` : 'auto'
  panel.style.top = clamped.y.edge === 'top' ? `${clamped.y.offset}px` : 'auto'
  panel.style.bottom = clamped.y.edge === 'bottom' ? `${clamped.y.offset}px` : 'auto'
}

function dragPanel(dx: number, dy: number) {
  if (panel.hidden) return
  if (!dragOrigin) {
    const rect = panel.getBoundingClientRect()
    const toggleRect = toggle.getBoundingClientRect()
    dragOrigin = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      homeBottom: window.innerHeight - toggleRect.top + 8,
    }
  }
  panelPosition = computePanelPosition({
    left: dragOrigin.left + dx,
    top: dragOrigin.top + dy,
    width: dragOrigin.width,
    height: dragOrigin.height,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    homeBottom: dragOrigin.homeBottom,
  })
  applyPosition(panelPosition)
}

function endPanelDrag() {
  if (!dragOrigin) return
  dragOrigin = null
  if (panelPosition) sessionStorage.setItem(POSITION_KEY, JSON.stringify(panelPosition))
  else sessionStorage.removeItem(POSITION_KEY)
}

function setOpen(open: boolean) {
  if (!open) dragOrigin = null
  panel.hidden = !open
  if (open) applyPosition(panelPosition)
  toggle.setAttribute('aria-expanded', String(open))
  sessionStorage.setItem(OPEN_KEY, open ? 'true' : '')
  reportView()
}

window.addEventListener('message', (event: MessageEvent<EmbedMessage | undefined>) => {
  if (event.origin !== embedOrigin) return
  const message = event.data
  if (previewFrame && event.source === previewFrame.contentWindow) {
    if (message?.type === 'lander-preview-ready') {
      previewReady = true
      if (pendingGallery) {
        const gallery = pendingGallery
        pendingGallery = null
        showPreview(gallery)
      } else hidePreview()
    } else if (message?.type === 'lander-preview-closed') hidePreview()
    return
  }
  if (event.source !== frame.contentWindow) return
  if (message?.type === 'lander-embed-preview') showPreview(message.gallery)
  else if (message?.type === 'lander-embed-pick') void pick()
  else if (message?.type === 'lander-embed-close') setOpen(false)
  else if (message?.type === 'lander-embed-drag') dragPanel(message.dx, message.dy)
  else if (message?.type === 'lander-embed-drag-end') endPanelDrag()
  else if (message?.type === 'lander-embed-ready') {
    embedReady = true
    reportView()
  } else if (message?.type === 'lander-embed-focus') setTimeout(reportView)
  else if (message?.type === 'lander-task-state') {
    toggle.classList.toggle('unread', message.unread === true)
    toggle.classList.toggle('riding', message.riding === true)
  }
})
window.addEventListener('focus', reportView)
// Clicking into the frame blurs this window before focus lands in the frame.
window.addEventListener('blur', () => setTimeout(reportView))
window.addEventListener('resize', () => {
  if (!panel.hidden && panelPosition) applyPosition(panelPosition)
})
document.addEventListener('visibilitychange', reportView)

onOwnPress(toggle, 'click', () => setOpen(!!panel.hidden))
// Focus stays in the app, so a popup there that closes when it loses focus
// stays open while the user opens the panel.
onOwnPress(toggle, 'mousedown', (event) => event.preventDefault())
// Clicks in the frame land in its own document and never reach this window.
// Listening without cancelling leaves the page's own handling untouched.
window.addEventListener(
  'pointerdown',
  (event) => {
    if (!panel.hidden && !event.composedPath().includes(host)) setOpen(false)
  },
  { capture: true },
)
window.addEventListener(
  'keydown',
  (event) => {
    if (event.key !== 'Escape' || !previewFrame || previewFrame.hidden) return
    event.preventDefault()
    event.stopImmediatePropagation()
    hidePreview()
  },
  { capture: true },
)
document.body.append(host)
setOpen(sessionStorage.getItem(OPEN_KEY) === 'true')
