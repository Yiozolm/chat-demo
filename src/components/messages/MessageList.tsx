import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useIsMobile } from '../../app/viewport.js'
import {
  buildMessageVersions,
  getVisibleMessages,
  type MessageVersions,
} from '../../services/chat/branches.js'
import { selectMessageVersion, useChatStore } from '../../services/chat/store.js'
import type { Message, Session } from '../../services/chat/types.js'
import { useGraphPanel } from '../graph/graphPanelState.js'
import { closeSearchPanel } from '../search/searchPanelState.js'
import { AssistantMessage } from './AssistantMessage.js'
import { PreserveReadingPositionContext, ScrollToBottomContext } from './scrollContext.js'
import { UserMessage } from './UserMessage.js'
import styles from './MessageList.module.css'

/**
 * 会话共用可重试的附件上传失败入口，覆盖当前提问与历史消息中的附件。
 * 点击后按失败的回答重新补传附件并请求。
 */
const getUploadRetryId = (messages: Message[], streaming: boolean) => {
  const last = messages.at(-1)
  return !streaming &&
    last?.role === 'assistant' &&
    last.status === 'error' &&
    last.error?.kind === 'upload' &&
    last.error.retryable
    ? last.id
    : null
}
/** 距底部小于该值时视为在底部，流式内容增长时跟随 */
const STICKY_THRESHOLD = 40
const EMPTY_VERSIONS: MessageVersions = { ids: [], index: -1 }

export const MessageList = ({ session, footer }: { session: Session; footer: React.ReactNode }) => {
  const isMobile = useIsMobile()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const streamingIds = useChatStore((state) => state.streaming)
  const scrollTarget = useGraphPanel((state) => state.scrollTargetMessageId)
  const stickyRef = useRef(true)
  const scrollTopRef = useRef(0)
  const preservedTopRef = useRef<number | null>(null)
  const restoreScrollRef = useRef<{ messageId: string; top: number } | null>(null)
  const messages = getVisibleMessages(session)
  const preserveReadingPosition = useContext(PreserveReadingPositionContext)
  useLayoutEffect(() => {
    if (!preserveReadingPosition) {
      return
    }
    preserveReadingPosition.current = () => {
      const scroll = scrollRef.current
      stickyRef.current = false
      if (scroll) {
        const top = scroll.scrollTop
        preservedTopRef.current = top
        scroll.scrollTo({ top, behavior: 'instant' })
      }
    }
    return () => {
      preserveReadingPosition.current = null
    }
  }, [preserveReadingPosition])
  const [previousVersions, setPreviousVersions] = useState(() =>
    buildMessageVersions(session, new Map())
  )
  const versions = useMemo(
    () => buildMessageVersions(session, previousVersions),
    [session, previousVersions]
  )
  if (versions !== previousVersions) {
    setPreviousVersions(versions)
  }
  const lastMessageId = messages.at(-1)?.id
  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el && stickyRef.current) {
      el.scrollTop = el.scrollHeight
      scrollTopRef.current = el.scrollTop
    }
  }, [])

  // 内容、键盘和输入框高度变化时，继续遵循当前跟随状态。
  useLayoutEffect(() => {
    const content = contentRef.current
    const scroll = scrollRef.current
    if (!content || !scroll) {
      return
    }
    const observer = new ResizeObserver(scrollToBottom)
    observer.observe(content)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [isMobile, scrollToBottom])

  // Background sends can add capsules above the reader without changing the visible branch.
  useLayoutEffect(() => {
    const top = preservedTopRef.current
    const scroll = scrollRef.current
    preservedTopRef.current = null
    if (top !== null && scroll) {
      scroll.scrollTo({ top, behavior: 'instant' })
      scrollTopRef.current = scroll.scrollTop
    }
  }, [session.messages])

  // 切换版本后将选择器留在原位置，避免回答长短变化导致操作区跳出视口。
  useLayoutEffect(() => {
    if (useGraphPanel.getState().scrollTargetMessageId !== null) {
      return
    }
    const anchor = restoreScrollRef.current
    const scroll = scrollRef.current
    if (anchor && scroll) {
      const switcher = scroll.querySelector<HTMLElement>(
        `[data-message-version="${CSS.escape(anchor.messageId)}"]`
      )
      if (switcher) {
        scroll.scrollTop += switcher.getBoundingClientRect().top - anchor.top
      }
      restoreScrollRef.current = null
      return
    }
    stickyRef.current = true
    scrollToBottom()
  }, [session.id, lastMessageId, scrollToBottom])

  useLayoutEffect(() => {
    const scroll = scrollRef.current
    if (scrollTarget === null || !scroll) {
      return
    }
    const element = scroll.querySelector<HTMLElement>(
      `[data-message-id="${CSS.escape(scrollTarget)}"]`
    )
    if (!element) {
      useGraphPanel.setState({ scrollTargetMessageId: null })
      return
    }
    restoreScrollRef.current = null
    stickyRef.current = false
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    scroll.scrollTo({
      top:
        scroll.scrollTop +
        element.getBoundingClientRect().top -
        scroll.getBoundingClientRect().top -
        16,
      behavior: reducedMotion ? 'instant' : 'smooth',
    })
    element.animate(
      [
        { backgroundColor: 'var(--dsw-alias-interactive-bg-hover)' },
        { backgroundColor: 'transparent' },
      ],
      { duration: 1400, easing: 'ease-out' }
    )
    useGraphPanel.setState({ scrollTargetMessageId: null })
  }, [scrollTarget, lastMessageId])

  useEffect(closeSearchPanel, [session.id, lastMessageId])

  const selectVersion = useCallback(
    (messageId: string, anchorTop: number) => {
      restoreScrollRef.current = { messageId, top: anchorTop }
      stickyRef.current = false
      closeSearchPanel()
      selectMessageVersion(session.id, messageId)
    },
    [session.id]
  )

  // 跨移动端断点时切换滚动层，并保持输入框及当前阅读位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) {
      return
    }
    if (stickyRef.current) {
      scrollToBottom()
    } else {
      el.scrollTop = scrollTopRef.current
    }
    const onScroll = () => {
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < STICKY_THRESHOLD
      // 仅在用户向上滚动时停止跟随底部，布局或内容增高时保持跟随状态。
      if (nearBottom) {
        stickyRef.current = true
      } else if (el.scrollTop < scrollTopRef.current) {
        stickyRef.current = false
      }
      scrollTopRef.current = el.scrollTop
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [isMobile, scrollToBottom])

  const lastIndex = messages.length - 1
  const uploadRetryId = getUploadRetryId(messages, Object.hasOwn(streamingIds, lastMessageId ?? ''))
  return (
    <ScrollToBottomContext.Provider value={scrollToBottom}>
      <div ref={isMobile ? undefined : scrollRef} className={styles.container}>
        <div ref={isMobile ? scrollRef : undefined} className={styles.scroll}>
          <div ref={contentRef} className={styles.column}>
            {messages.map((message, index) =>
              message.role === 'user' ? (
                <UserMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  retryUploadId={uploadRetryId}
                  isFirst={index === 0}
                  isLast={index === lastIndex || index === lastIndex - 1}
                  busy={Object.hasOwn(streamingIds, messages[index + 1]?.id ?? '')}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              ) : (
                <AssistantMessage
                  key={message.id}
                  sessionId={session.id}
                  message={message}
                  isLast={index === lastIndex}
                  streaming={Object.hasOwn(streamingIds, message.id)}
                  versions={versions.get(message.id) ?? EMPTY_VERSIONS}
                  onSelectVersion={selectVersion}
                />
              )
            )}
          </div>
        </div>
        {footer}
      </div>
    </ScrollToBottomContext.Provider>
  )
}
