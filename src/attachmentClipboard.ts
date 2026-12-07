const ATTACHMENT_MIME = 'application/x-lander-attachment-mime'
const MIME_TYPE = /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/i

export async function copyAttachmentText(text: string, mime?: string): Promise<void> {
  if (mime && typeof document.execCommand === 'function') {
    // The copy event lets the paste handler read the MIME type synchronously
    // alongside the text, without asking for clipboard-read permission.
    let wrote = false
    const write = (event: ClipboardEvent) => {
      if (!event.clipboardData) return
      event.clipboardData.setData('text/plain', text)
      event.clipboardData.setData(ATTACHMENT_MIME, mime)
      event.preventDefault()
      wrote = true
    }
    document.addEventListener('copy', write, { once: true })
    try {
      if (document.execCommand('copy') && wrote) return
    } finally {
      document.removeEventListener('copy', write)
    }
  }
  await navigator.clipboard.writeText(text)
}

export function pastedTextAttachment(text: string, clipboard: Pick<DataTransfer, 'getData'>): File {
  const mime = clipboard.getData(ATTACHMENT_MIME).split(';', 1)[0].trim().toLowerCase()
  if (MIME_TYPE.test(mime) && mime !== 'text/plain' && mime !== 'application/octet-stream') {
    return new File([text], 'paste', { type: mime })
  }
  return new File([text], 'paste.txt', { type: 'text/plain' })
}
