import type { Attachment } from './types'

type PreviewKind =
  | 'image'
  | 'html'
  | 'markdown'
  | 'text'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'unknown'

export type ImageScale = 'auto' | '0.5x' | '1x' | '2x'

const IMAGE_SCALE_FACTORS: Record<Exclude<ImageScale, 'auto'>, number> = {
  '0.5x': 0.5,
  '1x': 1,
  '2x': 2,
}

export function imageScaleStyle(
  scale: ImageScale,
  naturalSize: { width: number; height: number } | null,
): { width: number; height: number } | undefined {
  if (scale === 'auto' || !naturalSize) return undefined
  const factor = IMAGE_SCALE_FACTORS[scale]
  return {
    width: naturalSize.width * factor,
    height: naturalSize.height * factor,
  }
}

const TEXT_FILE_NAME =
  /(?:^|\.)(?:c|cc|cpp|css|diff|env|go|h|hpp|ini|java|js|jsx|log|mjs|patch|py|rb|rs|sh|sql|toml|ts|tsx|xml|ya?ml)$/i
const HTML_FILE_NAME = /\.html?$/i
const MARKDOWN_FILE_NAME = /\.(?:md|markdown)$/i

export function previewKind(file: Attachment): PreviewKind {
  const mime = file.mime.toLowerCase().split(';', 1)[0].trim()
  if (mime.startsWith('image/')) return 'image'
  if (
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    ((mime === 'application/octet-stream' || mime === 'text/plain') &&
      HTML_FILE_NAME.test(file.name))
  )
    return 'html'
  if (
    mime === 'text/markdown' ||
    mime === 'text/x-markdown' ||
    ((mime === 'application/octet-stream' || mime === 'text/plain') &&
      MARKDOWN_FILE_NAME.test(file.name))
  )
    return 'markdown'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'
  if (mime === 'application/pdf') return 'pdf'
  if (
    mime.startsWith('text/') ||
    mime === 'application/json' ||
    mime === 'application/ld+json' ||
    mime === 'application/javascript' ||
    mime === 'application/xml' ||
    mime.endsWith('+json') ||
    mime.endsWith('+xml') ||
    TEXT_FILE_NAME.test(file.name)
  )
    return 'text'
  return 'unknown'
}

// Agent-written HTML runs in an iframe sandboxed without `allow-same-origin`, so
// it gets an opaque origin and can't reach the lander page or its UI token. The
// CSP closes the network: the page can't load the dev server's modules (which
// carry the token) or call the API, so a preview must be one self-contained file.
// A meta CSP only takes effect ahead of the content it governs, so it goes first
// — after any doctype, which must stay first to keep the page out of quirks mode.
export const HTML_PREVIEW_SANDBOX = 'allow-scripts'
const HTML_PREVIEW_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'unsafe-inline' data: blob:",
  'img-src data: blob:',
  'font-src data: blob:',
  'media-src data: blob:',
  'connect-src data: blob:',
  'worker-src data: blob:',
  'frame-src data: blob:',
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

export function sandboxedHtml(source: string): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`
  const doctype = /^﻿?\s*<!doctype[^>]*>/i.exec(source)
  return doctype
    ? doctype[0] + meta + source.slice(doctype[0].length)
    : meta + source
}

export function adjacentFileIndex(
  index: number,
  direction: -1 | 1,
  total: number,
): number {
  if (total <= 1) return 0
  return (index + direction + total) % total
}
