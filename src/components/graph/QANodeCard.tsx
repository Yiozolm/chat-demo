import { Handle, Position, type Node, type NodeProps } from '@xyflow/react'
import clsx from 'clsx'
import { memo, useEffect, useState } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { getMessageIndex } from '../../services/chat/branches.js'
import { isUsableReply } from '../../services/chat/reply.js'
import { needsGraphSummary } from '../../services/chat/summary.js'
import type { UserMessage } from '../../services/chat/types.js'
import {
  isReplyStreaming,
  isReplySummarizing,
  isReplySummaryError,
  regenerateReply,
  retryUpload,
  stopReplyById,
  stopReplySummary,
  summarizeReply,
  useChatStore,
  type ChatState,
} from '../../services/chat/store.js'
import {
  IconLinkOutline14,
  IconLoadingOutline16,
  IconRefreshOutline16,
  IconStopFill16,
} from '../base/icons.js'
import { Tooltip } from '../base/Tooltip.js'
import { showToast } from '../base/toastState.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import {
  activateGraphNode,
  canSelectMergeReply,
  setSummaryMode,
  toggleMergeReply,
  useGraphPanel,
} from './graphPanelState.js'
import { compactSnippet, describeSummaryError, getReplyStatusLabel } from './graphPreview.js'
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

const SparkleIcon = ({ size = 12 }: { size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.35"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M8 2.2 9.4 6l3.8 1.4L9.4 8.8 8 12.6 6.6 8.8 2.8 7.4 6.6 6 8 2.2Z" />
    <path d="M12.6 2.2v2.2m-1.1-1.1h2.2" />
  </svg>
)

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
    const summaryMode = useGraphPanel((state) => state.summaryMode)
    const rawQuestion =
      useChatStore((state) => {
        const message = readMessage(state, sessionId, questionId)
        return message?.role === 'user' ? getQuestionPreview(message) : ''
      }) || t('graphQuestionFallback')
    const graphSummary = useChatStore((state) => {
      const reply = readMessage(state, sessionId, replyId)
      return reply?.role === 'assistant' ? reply.graphSummary : undefined
    })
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
    const summarizing = useChatStore((state) => isReplySummarizing(state, replyId))
    const summaryError = useChatStore((state) => isReplySummaryError(state, replyId))
    const summaryEligible = useChatStore((state) => {
      const questionMessage = readMessage(state, sessionId, questionId)
      const reply = readMessage(state, sessionId, replyId)
      return (
        questionMessage?.role === 'user' &&
        reply?.role === 'assistant' &&
        isUsableReply(reply) &&
        (Boolean(reply.graphSummary) || needsGraphSummary(questionMessage, reply))
      )
    })
    const mergeEligible = useChatStore((state) => canSelectMergeReply(state, sessionId, replyId))
    const snippet = useReplySnippet(sessionId, replyId)

    const showSummary = summaryMode && !streaming && graphSummary !== undefined
    const question = showSummary && graphSummary.question ? graphSummary.question : rawQuestion
    const bodyText = showSummary ? graphSummary.reply : snippet || t(status)
    const statusText = summarizing ? t('graphSummarizing') : t(status)
    const questionTitle =
      multiSelectMode && !mergeEligible
        ? t('mergeReplyUnavailable')
        : showSummary && graphSummary.question
          ? `${graphSummary.question}\n${rawQuestion}`
          : rawQuestion
    const summaryTooltip =
      showSummary && !(multiSelectMode && !mergeEligible) ? (
        <div className={styles.summaryTooltip}>
          {graphSummary.question ? (
            <div className={styles.summaryTooltipTitle}>{graphSummary.question}</div>
          ) : null}
          <div>{graphSummary.reply}</div>
        </div>
      ) : null

    const triggerSummary = (force: boolean) => {
      if (replyId === null || !ensureApiKey()) {
        return
      }
      if (!useGraphPanel.getState().summaryMode) {
        setSummaryMode(true)
      }
      void summarizeReply(sessionId, replyId, { force }).then((result) => {
        if (!result.ok && !result.aborted) {
          showToast({ key: describeSummaryError(result.error), type: 'error' })
        }
      })
    }

    const summaryActionLabel = summarizing
      ? t('graphStopSummary')
      : summaryError
        ? t('graphSummaryRetry')
        : graphSummary
          ? t('graphRegenerateSummary')
          : t('graphGenerateSummary')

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
            title={questionTitle}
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
        <Tooltip content={summaryTooltip} placement="top">
          <p className={clsx(styles.snippet, showSummary && styles.summarizedSnippet)}>
            {bodyText}
          </p>
        </Tooltip>
        <div className={styles.meta}>
          <span className={styles.status}>
            <i
              className={clsx(
                styles.dot,
                (streaming || summarizing) && styles.live,
                !summarizing && status === 'graphReplyError' && styles.error
              )}
            />
            {statusText}
          </span>
          {showSummary && !summarizing ? (
            <span
              className={styles.summaryBadge}
              title={t('graphSummarized')}
              aria-label={t('graphSummarized')}
            >
              <SparkleIcon size={11} />
            </span>
          ) : null}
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
          {replyId !== null && (streaming || retry || summaryEligible) ? (
            <div className={styles.actions}>
              {!streaming && summaryEligible ? (
                <button
                  type="button"
                  className={clsx(
                    'nodrag',
                    styles.action,
                    summarizing && styles.spinning,
                    summaryError && styles.actionError,
                    graphSummary && !summarizing && !summaryError && styles.revealAction
                  )}
                  title={summaryActionLabel}
                  aria-label={summaryActionLabel}
                  onClick={(event) => {
                    event.stopPropagation()
                    if (summarizing) {
                      stopReplySummary(replyId)
                    } else {
                      triggerSummary(Boolean(graphSummary))
                    }
                  }}
                >
                  {summarizing ? <IconLoadingOutline16 /> : <SparkleIcon size={12} />}
                </button>
              ) : null}
              {streaming || retry ? (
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
