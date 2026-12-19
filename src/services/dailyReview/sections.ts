import {bindReviewDocument} from './documentLinks'
import { createMarkdownPreviewModel } from '@/services/markdownPreviewModel'
import type { ReviewMaterial } from './collector'

export interface ReviewDocument {
  id: string
  name: string
  text: string
  sourcePath?: string
  sections: Array<{ id: string; title: string; from: number; to: number }>
}

/** Inclusive line positions in the UI, exclusive array boundary for extraction. */
export function createReviewDocument(id: string, name: string, text: string, sourcePath?: string): ReviewDocument {
  // Allow exactly the heading boundaries shown by the document preview, including
  // Setext and indented ATX; a later visible chapter is never absorbed into this one.
  const headings = createMarkdownPreviewModel(text).toc
  const sections: ReviewDocument['sections'] = []
  const lineCount = text.split(/\r?\n/).length
  const open: Array<{ level: number; index: number }> = []
  for (const [index, heading] of headings.entries()) {
    while (open.length && open[open.length - 1].level >= heading.level) {
      open.pop()
    }
    const path = open.map(item => headings[item.index].text)
    sections.push({
      id: `${id}:${heading.line}`,
      title: [...path, heading.text].join(' › '),
      from: heading.line - 1,
      to: headings[index + 1] ? headings[index + 1].line - 1 : lineCount,
    })
    open.push({ level: heading.level, index: sections.length - 1 })
  }
  return { id, name, text, sections, ...(sourcePath ? { sourcePath } : {}) }
}

export function selectedReviewDocumentMaterials(
  document: ReviewDocument,
  selected: ReadonlySet<string>,
): ReviewMaterial[] {
  if (selected.has(document.id)) {
    return [bindReviewDocument<ReviewMaterial>({ id: document.id, kind: 'document', title: document.name, text: document.text },document.sourcePath)]
  }
  const lines = document.text.split(/\r?\n/)
  const results: ReviewMaterial[] = []
  let end = -1
  for (const section of document.sections) {
    if (!selected.has(section.id) || section.from < end) continue
    end = section.to
    results.push(bindReviewDocument<ReviewMaterial>({
      id: section.id,
      documentGroup: document.id,
      kind: 'document',
      title: `${document.name} › ${section.title}（${section.from + 1}–${section.to} 行）`,
      text: lines.slice(section.from, section.to).join('\n'),
    },document.sourcePath))
  }
  return results
}
