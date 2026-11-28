import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import clsx from 'clsx'
import { memo, useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { getMessageIndex } from '../../services/chat/branches.js'
import type { UserMessage } from '../../services/chat/types.js'
import {
  isReplyStreaming,
  regenerateReply,
  retryUpload,
  stopReplyById,
  useChatStore,
  type ChatState,
} from '../../services/chat/store.js'
import { IconLinkOutline14, IconRefreshOutline16, IconStopFill16 } from '../base/icons.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { activateGraphNode, canSelectMergeReply, toggleMergeReply } from './graphPanelState.js'
import { compactSnippet, getReplyStatusLabel } from './graphPreview.js'
import styles from './QANodeCard.module.css'

export type QANode = Node<
  {
    sessionId: string
    questionId: string
    replyId: string | null
    isActivePath: boolean
    hasAnchor: boolean
    isMerge: boolean
    mergeParentCount: number
    versionCount: number
    multiSelectMode: boolean
    isSelectedForMerge: boolean
  },
  'qa'
>

const SNIPPET_INTERVAL = 180
const SNIPPET_LIMIT = 90
const questionPreviews = new WeakMap<UserMessage, string>()

const getQuestionPreview = (question: UserMessage) => {
  const saved = questionPreviews.get(question)
  if (saved !== undefined) {
    return saved
  }
  const preview = compactSnippet(question.content, 72)
  questionPreviews.set(question, preview)
  return preview
}

const readMessage = (state: ChatState, sessionId: string, messageId: string | null) => {
  const session = state.sessionCache[sessionId]
  return session && messageId !== null ? getMessageIndex(session).get(messageId) : undefined
}

const readSnippet = (state: ChatState, sessionId: string, replyId: string | null) => {
  const reply = readMessage(state, sessionId, replyId)
  if (reply?.role !== 'assistant' || reply.stopReason === 'refusal') {
    return ''
  }
  const budget = SNIPPET_LIMIT * 3
  let text = ''
  for (const block of reply.blocks) {
    if (block.type === 'text') {
      text += block.text.slice(0, budget - text.length)
      if (text.length >= budget) {
        break
      }
    }
  }
  return compactSnippet(text, SNIPPET_LIMIT)
}

const useReplySnippet = (sessionId: string, replyId: string | null) => {
  const [snippet, setSnippet] = useState(() =>
    readSnippet(useChatStore.getState(), sessionId, replyId)
  )
  useEffect(() => {
    let candidate = readSnippet(useChatStore.getState(), sessionId, replyId)
    let timeout: ReturnType<typeof setTimeout> | undefined
    setSnippet(candidate)
    const commit = () => {
      clearTimeout(timeout)
      timeout = undefined
      setSnippet(candidate)
    }
    const unsubscribe = useChatStore.subscribe((state, previous) => {
      const message = readMessage(state, sessionId, replyId)
      const wasStreaming = isReplyStreaming(previous, replyId)
      const streaming = isReplyStreaming(state, replyId)
      if (message === readMessage(previous, sessionId, replyId) && wasStreaming === streaming) {
        return
      }
      const next = readSnippet(state, sessionId, replyId)
      if (wasStreaming && !streaming) {
        candidate = next
        commit()
      } else if (next !== candidate) {
        candidate = next
        if (streaming) {
          timeout ??= setTimeout(commit, SNIPPET_INTERVAL)
        } else {
          commit()
        }
      }
    })
    return () => {
      unsubscribe()
      clearTimeout(timeout)
    }
  }, [sessionId, replyId])
  return snippet
}

export const QANodeCard = memo(
  function QANodeCard({ data }: NodeProps<QANode>) {
    const {
      sessionId,
      questionId,
      replyId,
      isActivePath,
      hasAnchor,
      isMerge,
      mergeParentCount,
      versionCount,
      multiSelectMode,
      isSelectedForMerge,
    } = data
    const t = useTranslate()
    const question =
      useChatStore((state) => {
        const message = readMessage(state, sessionId, questionId)
        return message?.role === 'user' ? getQuestionPreview(message) : ''
      }) || t('graphQuestionFallback')
    const status = useChatStore((state) => {
      const reply = readMessage(state, sessionId, replyId)
      return reply?.role === 'assistant'
        ? getReplyStatusLabel(reply.status, reply.blocks.at(-1)?.type === 'thinking')
        : getReplyStatusLabel(undefined)
    })
    const retry = useChatStore((state) => {
      const reply = readMessage(state, sessionId, replyId)
      if (reply?.role !== 'assistant') {
        return null
      }
      if (reply.error?.kind === 'upload' && reply.error.retryable) {
        return 'upload'
      }
      return reply.status === 'error' || reply.status === 'stopped' ? 'regenerate' : null
    })
    const streaming = useChatStore((state) => isReplyStreaming(state, replyId))
    const mergeEligible = useChatStore((state) => canSelectMergeReply(state, sessionId, replyId))
    const snippet = useReplySnippet(sessionId, replyId)
    return (
      <div
        className={clsx(
          styles.card,
          isActivePath && styles.active,
          isSelectedForMerge && styles.selected
        )}
        title={multiSelectMode && !mergeEligible ? t('mergeReplyUnavailable') : undefined}
      >
        <Handle
          type="target"
          position={Position.Top}
          isConnectable={false}
          className={styles.port}
        />
        <div className={styles.top}>
          <button
            type="button"
            className={styles.question}
            title={mergeEligible ? question : t('mergeReplyUnavailable')}
            aria-label={t(multiSelectMode ? 'graphSelectNode' : 'graphJump', { question })}
            aria-disabled={multiSelectMode && !mergeEligible ? true : undefined}
            onClick={(event) => {
              event.stopPropagation()
              activateGraphNode(sessionId, questionId, replyId, event.ctrlKey || event.metaKey)
            }}
          >
            {question}
          </button>
          {multiSelectMode ? (
            <input
              type="checkbox"
              className={clsx('nodrag', styles.checkbox)}
              aria-label={t('graphSelectNode', { question })}
              checked={isSelectedForMerge}
              disabled={!mergeEligible}
              onClick={(event) => event.stopPropagation()}
              onChange={() => {
                if (replyId !== null) {
                  toggleMergeReply(sessionId, replyId)
                }
              }}
            />
          ) : null}
        </div>
        <p className={styles.snippet}>{snippet || t(status)}</p>
        <div className={styles.meta}>
          <span className={styles.status}>
            <i
              className={clsx(
                styles.dot,
                streaming && styles.live,
                status === 'graphReplyError' && styles.error
              )}
            />
            {t(status)}
          </span>
          {hasAnchor ? (
            <span title={t('graphAnchor')} aria-label={t('graphAnchor')}>
              <IconLinkOutline14 />
            </span>
          ) : null}
          {isMerge ? (
            <span title={t('graphMerge', { count: mergeParentCount })}>↳{mergeParentCount}</span>
          ) : null}
          {versionCount > 1 ? (
            <span title={t('graphVersions', { count: versionCount })}>×{versionCount}</span>
          ) : null}
          {replyId !== null && (streaming || retry) ? (
            <button
              type="button"
              className={clsx('nodrag', styles.action)}
              title={t(streaming ? 'graphStopReply' : 'retry')}
              aria-label={t(streaming ? 'graphStopReply' : 'retry')}
              onClick={(event) => {
                event.stopPropagation()
                if (streaming) {
                  stopReplyById(replyId)
                } else if (ensureApiKey()) {
                  if (retry === 'upload') {
                    retryUpload(sessionId, replyId)
                  } else {
                    regenerateReply(sessionId, replyId)
                  }
                }
              }}
            >
              {streaming ? <IconStopFill16 /> : <IconRefreshOutline16 />}
            </button>
          ) : null}
        </div>
        <Handle
          type="source"
          position={Position.Bottom}
          isConnectable={false}
          className={styles.port}
        />
      </div>
    )
  },
  (previous, next) => previous.data === next.data
)
