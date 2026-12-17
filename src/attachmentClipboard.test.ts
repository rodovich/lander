import { describe, expect, it, vi } from 'vitest'
import { copyAttachmentText, pastedTextAttachment } from './attachmentClipboard'

describe('attachment text on the clipboard', () => {
  it('round-trips the name and MIME type alongside plain text', async () => {
    const data = new Map<string, string>()
    const document = new EventTarget()
    const execCommand = () => {
      const event = new Event('copy', { cancelable: true })
      Object.assign(event, { clipboardData: { setData: data.set.bind(data) } })
      return !document.dispatchEvent(event)
    }
    vi.stubGlobal('document', Object.assign(document, { execCommand }))
    try {
      const text = '{"count":42}'
      await copyAttachmentText(text, { name: 'counts.json', mime: 'application/json' })
      const getData = (type: string) => data.get(type) ?? ''
      expect(getData('text/plain')).toBe(text)
      const file = pastedTextAttachment(text, { getData })
      expect(file.name).toBe('counts.json')
      expect(file.type).toBe('application/json')
      expect(await file.text()).toBe(text)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps rich-text selections as plain text', () => {
    const getData = (type: string) => type === 'text/html' ? '<b>hello</b>' : ''
    const file = pastedTextAttachment('hello', { getData })
    expect(file.name).toBe('paste.txt')
    expect(file.type).toBe('text/plain')
  })

  it('keeps pasted text previewable when the source uses a generic binary type', () => {
    const getData = (type: string) =>
      type.endsWith('-name') ? 'fix.diff' : 'application/octet-stream'
    const file = pastedTextAttachment('a diff', { getData })
    expect(file.name).toBe('fix.diff')
    expect(file.type).toBe('text/plain')
  })
})
