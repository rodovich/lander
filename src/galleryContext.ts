import { createContext } from 'react'
import type { Attachment } from './types'

export type Gallery = { files: Attachment[]; index: number }

// Opens a gallery's preview somewhere other than this document, in place of
// the gallery's own modal. A page provides one where its own modal would have
// too little room.
export const OpenGalleryContext = createContext<((gallery: Gallery) => void) | null>(null)
