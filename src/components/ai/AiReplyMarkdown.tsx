import { useLayoutEffect, useRef } from 'react'
import type { Root } from 'hast'
import { decorateStreamingProse, type ProseFadeSnapshot } from './streamingProseFade'
import ReactMarkdown, { type Options } from 'react-markdown'
import { assistantSvg } from '@/services/markdownHtml'
import { separateBareSvgProse } from '@/services/separateBareSvgProse'

type AiReplyMarkdownProps = Pick<Options, 'children' | 'components' | 'remarkPlugins' | 'rehypePlugins'> & { animateText?: boolean; fadeInitial?: boolean }

export function AiReplyMarkdown({ children, components, remarkPlugins, rehypePlugins, animateText = false, fadeInitial = false }: AiReplyMarkdownProps) {
  const source = separateBareSvgProse(children) ?? ''
  const previous = useRef<ProseFadeSnapshot | undefined>(undefined)
  let next: ProseFadeSnapshot | undefined
  const motionAllowed = animateText && typeof window !== 'undefined' && !document.hidden
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const proseFade = () => (tree: Root) => {
    next = decorateStreamingProse(tree, source, previous.current, fadeInitial, Date.now())
  }
  useLayoutEffect(() => {
    previous.current = next ?? { source, marks: [] }
  })
  // Convert only diagrams that pass the isolated SVG pipeline. Do not apply
  // the full document HTML parser to the reply or its surrounding text.
  return (
    <ReactMarkdown
      components={components}
      remarkPlugins={remarkPlugins}
      rehypePlugins={[assistantSvg, ...(rehypePlugins ?? []), ...(motionAllowed ? [proseFade] : [])]}
    >
      {source}
    </ReactMarkdown>
  )
}
