import type { TextAnchor } from '../../services/chat/types.js'

export const SELECTION_CONTROLS = 'input, textarea, button, [contenteditable]'
const CONTEXT_SIZE = 32

const elementAt = (node: Node) => (node instanceof Element ? node : node.parentElement)

export const captureTextAnchor = (container: HTMLElement, parentMessageId: string) => {
  const selection = window.getSelection()
  if (!selection?.rangeCount || selection.isCollapsed) {
    return null
  }
  const range = selection.getRangeAt(0)
  const { startContainer, endContainer } = range
  if (
    !container.contains(startContainer) ||
    !container.contains(endContainer) ||
    [startContainer, endContainer].some((node) => {
      const element = elementAt(node)
      return !element?.closest('.ds-markdown') || element.closest(SELECTION_CONTROLS)
    })
  ) {
    return null
  }
  const before = range.cloneRange()
  before.selectNodeContents(container)
  before.setEnd(startContainer, range.startOffset)
  const text = container.textContent ?? ''
  const startOffset = before.toString().length
  const quote = range.toString()
  if (!quote.trim()) {
    return null
  }
  const endOffset = startOffset + quote.length
  const anchor: TextAnchor = {
    parentMessageId,
    quote,
    prefix: text.slice(Math.max(0, startOffset - CONTEXT_SIZE), startOffset),
    suffix: text.slice(endOffset, endOffset + CONTEXT_SIZE),
    startOffset,
  }
  return { anchor, range: range.cloneRange() }
}

export const buildAnchorTextMap = (container: HTMLElement) => {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const nodes: { node: Text; start: number; end: number }[] = []
  const chunks: string[] = []
  let end = 0
  let node = walker.nextNode()
  while (node instanceof Text) {
    const start = end
    end += node.length
    if (end > start) {
      nodes.push({ node, start, end })
      chunks.push(node.data)
    }
    node = walker.nextNode()
  }
  return { text: chunks.join(''), nodes }
}

const findQuote = (text: string, { quote, prefix, suffix, startOffset }: TextAnchor) => {
  if (!quote.trim()) {
    return -1
  }
  const first = text.indexOf(quote)
  let best = -1
  for (let match = first; match !== -1; match = text.indexOf(quote, match + 1)) {
    if (text.endsWith(prefix, match) && text.startsWith(suffix, match + quote.length)) {
      if (match === startOffset) {
        return match
      }
      best = best === -1 ? match : best
    }
  }
  if (best !== -1) {
    return best
  }
  return startOffset !== undefined && text.startsWith(quote, startOffset) ? startOffset : first
}

export const resolveTextAnchor = (
  { text, nodes }: ReturnType<typeof buildAnchorTextMap>,
  anchor: TextAnchor
) => {
  const start = findQuote(text, anchor)
  if (start < 0) {
    return null
  }
  const end = start + anchor.quote.length
  const first = nodes.find((entry) => entry.end > start)
  const last = nodes.find((entry) => entry.end >= end)
  if (!first || !last) {
    return null
  }
  const range = document.createRange()
  range.setStart(first.node, start - first.start)
  range.setEnd(last.node, end - last.start)
  return range
}
