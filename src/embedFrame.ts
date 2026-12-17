import type { EmbedMessage } from '../widget/messages'

// The widget's panel holds this page in a frame of another origin, and the
// two talk only through these messages.
export const isFramed = () => window.parent !== window

// Sent to any origin, since the frame doesn't know the page's, and only a page
// lander lets frame the task can receive it.
export const tellWidget = (message: EmbedMessage) => window.parent.postMessage(message, '*')
