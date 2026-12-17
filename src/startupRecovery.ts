// Loaded as its own entry script, so it runs even when the app's module graph
// fails to link — a file caught mid-edit, or one importing an export another
// file hasn't gained yet. Short of a full reload, Vite's client reloads a page
// that failed to start only on a hot update that finds its error overlay up,
// which a link error in the browser never raises, so the page would stay blank
// through every later hot update. Reload it on the next one instead, by which
// time the edit in progress has usually settled. A page still loading hasn't
// failed yet: its entry runs before the load event.
if (import.meta.hot) {
  import.meta.hot.on('vite:beforeUpdate', () => {
    if (document.readyState === 'complete' && !('started' in document.documentElement.dataset))
      location.reload()
  })
}

// Called by each page's entry once its modules have linked and run. Kept on
// the document rather than in this module, which the entry may import as a
// second instance under another URL.
export function markStarted() {
  document.documentElement.dataset.started = ''
}
