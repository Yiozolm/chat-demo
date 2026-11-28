import { useTranslate } from '../../i18n/index.js'
import clsx from 'clsx'
import { memo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { IconRefreshOutline16, IconWarningOutline16 } from '../base/icons.js'
import { getDerivedBranches } from '../../services/chat/branches.js'
import { describeReply } from '../../services/chat/describe.js'
import { canContinueReply } from '../../services/chat/reply.js'
import { continueReply, regenerateReply, useChatStore } from '../../services/chat/store.js'
import { stopReadAloud } from '../../services/speech/readAloud.js'
import type { AssistantMessage as AssistantMessageType } from '../../services/chat/types.js'
import { openSettings } from '../settings/settingsDialogState.js'
import { IconButton } from '../base/IconButton.js'
import { Button } from '../base/Button.js'
import { useGraphPanel } from '../graph/graphPanelState.js'
import { Markdown } from '../markdown/Markdown.js'
import { SiteThumbnails } from '../search/SiteLogo.js'
import { toggleSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import { ReadAloudButton } from './ReadAloudButton.js'
import { BranchCapsules, BranchComposer } from './BranchControls.js'
import { CopyButton } from './CopyButton.js'
import { ReplyArea } from './ReplyArea.js'
import { SelectionPopover } from './SelectionPopover.js'
import { useReplyView } from './useReplyView.js'
import {
  BranchSwitcher,
  type MessageVersions,
  type SelectMessageVersion,
} from './BranchSwitcher.js'
import styles from './AssistantMessage.module.css'

const TOP_UP_URL = 'https://platform.deepseek.com/top_up'

export const AssistantMessage = memo(function AssistantMessage({
  sessionId,
  message,
  isLast,
  streaming,
  versions,
  onSelectVersion,
}: {
  sessionId: string
  message: AssistantMessageType
  isLast: boolean
  streaming: boolean
  versions: MessageVersions
  onSelectVersion: SelectMessageVersion
}) {
  const t = useTranslate()
  const [composing, setComposing] = useState(false)
  const anchoredQuestions = useChatStore(
    useShallow((state) => {
      const session = state.sessionCache[sessionId]
      return session
        ? getDerivedBranches(session, message.id).flatMap((branch) =>
            branch.anchor?.parentMessageId === message.id ? [branch.question] : []
          )
        : []
    })
  )
  const view = useReplyView(message, streaming)
  const summaryEntry = `${message.id}-summary`
  const summaryOpen = useSearchPanel((state) => state.entry === summaryEntry)
  const showingSearch = useGraphPanel((state) => summaryOpen && state.activeTab === 'search')
  const notice = streaming ? null : describeReply(message)
  // 安全拒绝：已下发的思考与正文按协议丢弃，只显示模板答复。
  const refused = message.stopReason === 'refusal'
  const answer = refused ? null : view.answer
  const responseText = [answer?.text, notice?.presentation === 'response' ? notice.text : null]
    .filter(Boolean)
    .join('\n\n')
  const copyText = responseText || notice?.text
  const waiting = streaming && view.steps.length === 0 && !view.answer && !message.thinking
  return (
    <div className={styles.message} data-message-id={message.id}>
      <SelectionPopover
        sessionId={sessionId}
        parentId={message.id}
        anchoredQuestions={anchoredQuestions}
      >
        {refused ? null : (
          <ReplyArea
            message={message}
            view={view}
            streaming={streaming}
            hasResponse={!!responseText}
          />
        )}
        {answer ? (
          <Markdown
            className="ds-assistant-message-main-content"
            content={answer.markdown}
            loading={streaming}
            cacheKey={message.id}
            disableLink={false}
            sources={view.sources}
          />
        ) : null}
      </SelectionPopover>
      {waiting ? (
        <div className={styles.waiting}>
          {[0, 1, 2].map((index) => (
            <span key={index} className={styles.waitingDot} />
          ))}
        </div>
      ) : null}
      {notice?.presentation === 'response' ? (
        <Markdown
          className="ds-assistant-message-main-content"
          content={notice.text}
          loading={false}
          cacheKey={`${message.id}-template`}
          disableLink={false}
        />
      ) : notice ? (
        <div className={styles.notice}>
          <IconWarningOutline16 />
          <span>
            {notice.text}
            {notice.action === 'apiKey' ? (
              <>
                {' '}
                <button
                  type="button"
                  className={styles.noticeAction}
                  onClick={() => openSettings('data')}
                >
                  {t('changeApiKey')}
                </button>
              </>
            ) : null}
            {notice.action === 'topUp' ? (
              <>
                {' '}
                <a
                  className={styles.noticeAction}
                  href={TOP_UP_URL}
                  target="_blank"
                  rel="noreferrer"
                >
                  {t('topUp')}
                </a>
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      {!streaming && !refused && view.searchResults.length > 0 ? (
        <div
          className={clsx(styles.summary, showingSearch && styles.summaryActive)}
          onClick={() => toggleSearchPanel(summaryEntry, view.searchResults)}
        >
          <SiteThumbnails sources={view.searchResults} />
          <span>
            {t(
              view.searchResults.length === 1 ? 'messageSearchSummary' : 'messageSearchSummaries',
              { count: view.searchResults.length }
            )}
          </span>
        </div>
      ) : null}
      <div className={styles.bottom}>
        <BranchSwitcher versions={versions} disabled={false} onSelect={onSelectVersion} />
        {streaming ? null : (
          <div className={clsx(styles.actions, isLast && styles.alwaysShow)}>
            {copyText ? <CopyButton text={copyText} /> : null}
            {responseText && !refused ? (
              <ReadAloudButton messageId={message.id} text={responseText} />
            ) : null}
            <IconButton
              icon={<IconRefreshOutline16 />}
              tooltip={t('regenerate')}
              tooltipPlacement="bottom"
              disabled={refused}
              onClick={() => {
                stopReadAloud()
                regenerateReply(sessionId, message.id)
              }}
            />
          </div>
        )}
        <div className={clsx(styles.actions, styles.alwaysShow)}>
          <Button
            size="s"
            variant="outlined"
            aria-expanded={composing}
            onClick={() => setComposing((current) => !current)}
          >
            + {t('newBranch')}
          </Button>
        </div>
        {isLast && !streaming && canContinueReply(message) ? (
          <Button
            variant="outlined"
            size="s"
            className={styles.continueButton}
            onClick={() => {
              stopReadAloud()
              continueReply(sessionId, message.id)
            }}
          >
            {t('continueGenerating')}
          </Button>
        ) : null}
      </div>
      <BranchCapsules sessionId={sessionId} parentId={message.id} />
      {composing ? (
        <BranchComposer
          sessionId={sessionId}
          parentId={message.id}
          onClose={() => setComposing(false)}
        />
      ) : null}
    </div>
  )
})
