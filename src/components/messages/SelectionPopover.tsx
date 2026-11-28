import clsx from 'clsx'
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useTranslate } from '../../i18n/index.js'
import { sendBranchQuestion, useChatStore } from '../../services/chat/store.js'
import type { UserMessage } from '../../services/chat/types.js'
import { VIEWPORT_PADDING, useDismiss } from '../base/anchored.js'
import { Button } from '../base/Button.js'
import { navigateToMessage } from '../graph/graphPanelState.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { PreserveReadingPositionContext } from './scrollContext.js'
import { captureTextAnchor, SELECTION_CONTROLS } from './textAnchor.js'
import { getAnchorAtPoint, useAnchorHighlights } from './useAnchorHighlights.js'
import styles from './SelectionPopover.module.css'

type SelectionAnchor = NonNullable<ReturnType<typeof captureTextAnchor>>

const placePopover = (popover: HTMLFormElement, range: Range) => {
  const viewport = window.visualViewport
  const padding = VIEWPORT_PADDING
  const viewportLeft = viewport?.offsetLeft ?? 0
  const viewportTop = viewport?.offsetTop ?? 0
  const viewportWidth = viewport?.width ?? window.innerWidth
  const viewportHeight = viewport?.height ?? window.innerHeight
  popover.style.maxWidth = `${Math.max(0, viewportWidth - padding * 2)}px`
  popover.style.maxHeight = `${Math.max(0, viewportHeight - padding * 2)}px`
  const { width, height } = popover.getBoundingClientRect()
  const selection = range.getBoundingClientRect()
  const top = selection.top - height - padding
  const left = selection.left + (selection.width - width) / 2
  popover.style.top = `${Math.max(
    viewportTop + padding,
    Math.min(
      top >= viewportTop + padding ? top : selection.bottom + padding,
      viewportTop + viewportHeight - height - padding
    )
  )}px`
  popover.style.left = `${Math.max(
    viewportLeft + padding,
    Math.min(left, viewportLeft + viewportWidth - width - padding)
  )}px`
  popover.style.visibility = 'visible'
}

export const SelectionPopover = ({
  sessionId,
  parentId,
  anchoredQuestions,
  children,
}: {
  sessionId: string
  parentId: string
  anchoredQuestions: readonly UserMessage[]
  children: ReactNode
}) => {
  const t = useTranslate()
  const [selection, setSelection] = useState<SelectionAnchor | null>(null)
  const [draft, setDraft] = useState('')
  const [hoveringAnchor, setHoveringAnchor] = useState(false)
  const contentRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLFormElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const capturedOnMouseUp = useRef(false)
  const { ranges, overlayRects } = useAnchorHighlights(contentRef, anchoredQuestions)
  const importing = useChatStore((state) => state.importingHistory)
  const preserveReadingPosition = useContext(PreserveReadingPositionContext)
  useDismiss(selection !== null, [popoverRef], () => setSelection(null), { captureEscape: true })

  useLayoutEffect(() => {
    const popover = popoverRef.current
    const content = contentRef.current
    if (!selection || !popover || !content) {
      return
    }
    const update = () => placePopover(popover, selection.range)
    update()
    inputRef.current?.focus({ preventScroll: true })
    const viewport = window.visualViewport
    const observer = new ResizeObserver(update)
    observer.observe(popover)
    observer.observe(content)
    viewport?.addEventListener('resize', update)
    viewport?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    window.addEventListener('scroll', update, { capture: true, passive: true })
    return () => {
      observer.disconnect()
      viewport?.removeEventListener('resize', update)
      viewport?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
      window.removeEventListener('scroll', update, true)
    }
  }, [selection])

  const capture = (target: EventTarget) => {
    const content = contentRef.current
    if (
      !content ||
      importing ||
      (target instanceof Element && target.closest(SELECTION_CONTROLS))
    ) {
      return false
    }
    const next = captureTextAnchor(content, parentId)
    if (!next) {
      return false
    }
    setDraft('')
    setSelection(next)
    return true
  }

  const send = (prompt: string, switchToBranch: boolean) => {
    const text = prompt.trim()
    if (!selection || !text || importing || !ensureApiKey()) {
      return
    }
    if (!switchToBranch) {
      preserveReadingPosition?.current?.()
    }
    const id = sendBranchQuestion(sessionId, parentId, text, {
      anchor: selection.anchor,
      switchToBranch,
    })
    if (id !== null) {
      window.getSelection()?.removeAllRanges()
      setSelection(null)
      if (switchToBranch) {
        navigateToMessage(sessionId, id)
      }
    }
  }

  return (
    <>
      <div className={styles.content}>
        <div
          ref={contentRef}
          className={clsx(hoveringAnchor && styles.anchorHover)}
          onMouseUp={(event) => {
            capturedOnMouseUp.current = event.button === 0 && capture(event.target)
          }}
          onKeyUp={(event) => {
            if (event.key !== 'Escape' && !event.nativeEvent.isComposing) {
              capture(event.target)
            }
          }}
          onMouseMove={(event) =>
            setHoveringAnchor(
              !!getAnchorAtPoint(event.target, event.clientX, event.clientY, ranges.current)
            )
          }
          onMouseLeave={() => setHoveringAnchor(false)}
          onClick={(event) => {
            if (capturedOnMouseUp.current || event.detail !== 1 || event.defaultPrevented) {
              return
            }
            const id = getAnchorAtPoint(event.target, event.clientX, event.clientY, ranges.current)
            if (id) {
              navigateToMessage(sessionId, id)
            }
          }}
        >
          {children}
        </div>
        {overlayRects?.size ? (
          <div className={styles.anchorOverlay} aria-hidden="true">
            {[...overlayRects].map(([key, rect]) => (
              <span key={key} style={rect} />
            ))}
          </div>
        ) : null}
      </div>
      {selection
        ? createPortal(
            <form
              ref={popoverRef}
              className={styles.popover}
              aria-label={t('selectionFollowUp')}
              onSubmit={(event) => {
                event.preventDefault()
                send(draft, false)
              }}
            >
              <div className={styles.preview} title={selection.anchor.quote}>
                {selection.anchor.quote}
              </div>
              <textarea
                ref={inputRef}
                rows={1}
                aria-label={t('selectionFollowUp')}
                placeholder={t('selectionFollowUpPlaceholder')}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault()
                    send(draft, false)
                  }
                }}
              />
              <div className={styles.actions}>
                <Button
                  size="s"
                  variant="outlined"
                  disabled={importing}
                  onClick={() => send(t('selectionExplainPrompt'), false)}
                >
                  {t('selectionExplain')}
                </Button>
                <Button
                  size="s"
                  variant="outlined"
                  disabled={importing}
                  onClick={() => send(t('selectionExamplePrompt'), false)}
                >
                  {t('selectionExample')}
                </Button>
              </div>
              <div className={styles.sendActions}>
                <Button
                  size="s"
                  variant="outlined"
                  disabled={importing || !draft.trim()}
                  onClick={() => send(draft, true)}
                >
                  {t('branchSendAndOpen')}
                </Button>
                <Button size="s" type="submit" disabled={importing || !draft.trim()}>
                  {t('selectionSendInBackground')}
                </Button>
              </div>
            </form>,
            document.body
          )
        : null}
    </>
  )
}
