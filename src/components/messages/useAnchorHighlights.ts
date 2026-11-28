import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { UserMessage } from '../../services/chat/types.js'
import { buildAnchorTextMap, resolveTextAnchor } from './textAnchor.js'

const HIGHLIGHT_NAME = 'chat-text-anchor'
type AnchorRange = { id: string; range: Range }
type OverlayRect = { left: number; top: number; width: number; height: number }

const getNativeHighlight = () => {
  if (!('highlights' in CSS) || typeof Highlight !== 'function') {
    return undefined
  }
  const registry = CSS.highlights
  const existing = registry.get(HIGHLIGHT_NAME)
  if (existing) {
    return existing
  }
  const highlight = new Highlight()
  registry.set(HIGHLIGHT_NAME, highlight)
  return highlight
}

const measureRects = (container: HTMLElement, ranges: AnchorRange[]) => {
  const bounds = container.getBoundingClientRect()
  const rects = new Map<string, OverlayRect>()
  for (const { range } of ranges) {
    for (const rect of range.getClientRects()) {
      const left = Math.max(rect.left, bounds.left)
      const top = Math.max(rect.top, bounds.top)
      const width = Math.min(rect.right, bounds.right) - left
      const height = Math.min(rect.bottom, bounds.bottom) - top
      if (width > 0 && height > 0) {
        const relative = { left: left - bounds.left, top: top - bounds.top, width, height }
        rects.set(JSON.stringify(relative), relative)
      }
    }
  }
  return rects
}

export const useAnchorHighlights = (
  containerRef: RefObject<HTMLDivElement>,
  questions: readonly UserMessage[]
) => {
  const ranges = useRef<AnchorRange[]>([])
  const [overlayRects, setOverlayRects] = useState<ReadonlyMap<string, OverlayRect>>()
  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container || questions.length === 0) {
      setOverlayRects(undefined)
      return
    }
    const highlight = getNativeHighlight()
    const clear = () => {
      for (const { range } of ranges.current) {
        highlight?.delete(range)
      }
      ranges.current = []
    }
    const update = () => {
      clear()
      const textMap = buildAnchorTextMap(container)
      for (const { id, anchor } of questions) {
        const range = anchor ? resolveTextAnchor(textMap, anchor) : null
        if (range) {
          highlight?.add(range)
          ranges.current.push({ id, range })
        }
      }
      setOverlayRects(highlight ? undefined : measureRects(container, ranges.current))
    }
    update()
    let frame = 0
    const scheduleUpdate = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    }
    const observer = new MutationObserver(scheduleUpdate)
    observer.observe(container, { subtree: true, childList: true, characterData: true })
    const resize = highlight ? undefined : new ResizeObserver(scheduleUpdate)
    if (resize) {
      resize.observe(container)
      container.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true })
    }
    return () => {
      observer.disconnect()
      resize?.disconnect()
      container.removeEventListener('scroll', scheduleUpdate, true)
      cancelAnimationFrame(frame)
      clear()
    }
  }, [containerRef, questions])
  return { ranges, overlayRects }
}

export const getAnchorAtPoint = (
  target: EventTarget,
  x: number,
  y: number,
  ranges: AnchorRange[]
) => {
  if (
    !(target instanceof Element) ||
    !target.closest('.ds-markdown') ||
    target.closest('a, input, textarea, button')
  ) {
    return undefined
  }
  return ranges.find(({ range }) =>
    Array.from(range.getClientRects()).some(
      (rect) =>
        rect.width > 0 &&
        rect.height > 0 &&
        x >= rect.left &&
        x < rect.right &&
        y >= rect.top &&
        y < rect.bottom
    )
  )?.id
}
