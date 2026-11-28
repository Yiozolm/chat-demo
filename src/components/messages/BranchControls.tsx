import clsx from 'clsx'
import { memo, useContext, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useTranslate } from '../../i18n/index.js'
import { getDerivedBranches } from '../../services/chat/branches.js'
import { isReplyStreaming, sendBranchQuestion, useChatStore } from '../../services/chat/store.js'
import { Button } from '../base/Button.js'
import { IconLinkOutline14 } from '../base/icons.js'
import { navigateToMessage, useGraphPanel } from '../graph/graphPanelState.js'
import { compactSnippet, getReplyStatusLabel } from '../graph/graphPreview.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import { PreserveReadingPositionContext } from './scrollContext.js'
import styles from './BranchControls.module.css'

type Branch = ReturnType<typeof getDerivedBranches>[number]
const NO_BRANCHES: readonly Branch[] = []

const BranchCapsule = memo(function BranchCapsule({
  sessionId,
  branch,
}: {
  sessionId: string
  branch: Branch
}) {
  const t = useTranslate()
  const streaming = useChatStore((state) => isReplyStreaming(state, branch.replyId))
  const preview = compactSnippet(branch.question.content, 52) || t('graphQuestionFallback')
  const status = t(getReplyStatusLabel(branch.status))
  const quote = branch.anchor?.quote.trim() ?? ''
  const excerpt = quote.length > 160 ? `${quote.slice(0, 159)}…` : quote
  return (
    <button
      type="button"
      className={styles.capsule}
      title={
        excerpt
          ? `${preview} · ${status}\n${t('branchQuoteExcerpt', { quote: excerpt })}`
          : `${preview} · ${status}`
      }
      onClick={() => navigateToMessage(sessionId, branch.replyId ?? branch.questionId)}
    >
      <i
        className={clsx(
          styles.dot,
          streaming && styles.live,
          branch.status === 'error' && styles.error
        )}
      />
      {branch.anchor ? <IconLinkOutline14 /> : null}
      <span>{preview}</span>
      <small>{status}</small>
    </button>
  )
})

export const BranchCapsules = memo(function BranchCapsules({
  sessionId,
  parentId,
}: {
  sessionId: string
  parentId: string
}) {
  const t = useTranslate()
  const branches = useChatStore(
    useShallow((state) => {
      const session = state.sessionCache[sessionId]
      return session ? getDerivedBranches(session, parentId) : NO_BRANCHES
    })
  )
  if (branches.length === 0) {
    return null
  }
  return (
    <div className={styles.capsules} role="group" aria-label={t('derivedBranches')}>
      {branches.map((branch) => (
        <BranchCapsule key={branch.questionId} sessionId={sessionId} branch={branch} />
      ))}
    </div>
  )
})

export const BranchComposer = ({
  sessionId,
  parentId,
  onClose,
}: {
  sessionId: string
  parentId: string
  onClose: () => void
}) => {
  const t = useTranslate()
  const [draft, setDraft] = useState('')
  const importing = useChatStore((state) => state.importingHistory)
  const preserveReadingPosition = useContext(PreserveReadingPositionContext)
  const canSend = !importing && !!draft.trim()
  const send = (switchToBranch: boolean) => {
    if (!canSend || !ensureApiKey()) {
      return
    }
    if (!switchToBranch) {
      preserveReadingPosition?.current?.()
    }
    const id = sendBranchQuestion(sessionId, parentId, draft, { switchToBranch })
    if (id !== null) {
      onClose()
      if (switchToBranch) {
        useGraphPanel.setState({ scrollTargetMessageId: id })
      }
    }
  }
  return (
    <form
      className={styles.composer}
      onSubmit={(event) => {
        event.preventDefault()
        send(false)
      }}
    >
      <textarea
        rows={2}
        autoFocus
        aria-label={t('branchQuestionPlaceholder')}
        placeholder={t('branchQuestionPlaceholder')}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) {
            return
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            send(false)
          } else if (event.key === 'Escape') {
            event.preventDefault()
            onClose()
          }
        }}
      />
      <div className={styles.actions}>
        <Button size="s" variant="outlined" onClick={onClose}>
          {t('cancel')}
        </Button>
        <Button size="s" variant="outlined" disabled={!canSend} onClick={() => send(true)}>
          {t('branchSendAndOpen')}
        </Button>
        <Button size="s" type="submit" disabled={!canSend}>
          {t('branchSendInBackground')}
        </Button>
      </div>
    </form>
  )
}
