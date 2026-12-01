import { useContext, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useTranslate } from '../../i18n/index.js'
import { sendMergedQuestion, useChatStore } from '../../services/chat/store.js'
import { Button } from '../base/Button.js'
import { PreserveReadingPositionContext } from '../messages/scrollContext.js'
import { ensureApiKey } from '../settings/settingsDialogState.js'
import {
  canSelectMergeReply,
  navigateToMessage,
  removeMergeReply,
  useGraphPanel,
} from './graphPanelState.js'
import { getSourceQuestionSnippet } from './graphPreview.js'
import styles from './MergeComposer.module.css'

export const MergeComposer = ({ sessionId }: { sessionId: string }) => {
  const t = useTranslate()
  const [draft, setDraft] = useState('')
  const selectedMergeIds = useGraphPanel((state) => state.selectedMergeIds)
  const summaryMode = useGraphPanel((state) => state.summaryMode)
  const importing = useChatStore((state) => state.importingHistory)
  const preserveReadingPosition = useContext(PreserveReadingPositionContext)
  const titles = useChatStore(
    useShallow((state) =>
      selectedMergeIds.map((id) =>
        getSourceQuestionSnippet(state.sessionCache[sessionId], id, summaryMode)
      )
    )
  )
  const eligible = useChatStore((state) =>
    selectedMergeIds.every((id) => canSelectMergeReply(state, sessionId, id))
  )
  const canSend = !importing && eligible && selectedMergeIds.length >= 2 && !!draft.trim()
  const send = (switchToBranch: boolean) => {
    if (!canSend || !ensureApiKey()) {
      return
    }
    if (!switchToBranch) {
      preserveReadingPosition?.current?.()
    }
    const id = sendMergedQuestion(sessionId, selectedMergeIds, draft.trim(), { switchToBranch })
    if (id !== null) {
      useGraphPanel.setState({ selectedMergeIds: [], multiSelectMode: false })
      if (switchToBranch) {
        navigateToMessage(sessionId, id)
      }
    }
  }

  return (
    <form
      className={styles.composer}
      aria-label={t('mergeSend')}
      onSubmit={(event) => {
        event.preventDefault()
        send(true)
      }}
    >
      <div className={styles.header}>
        <span role="status">{t('graphSelected', { count: selectedMergeIds.length })}</span>
        <Button
          size="s"
          variant="outlined"
          disabled={!selectedMergeIds.length}
          onClick={() => useGraphPanel.setState({ selectedMergeIds: [] })}
        >
          {t('mergeClearSelection')}
        </Button>
      </div>
      {selectedMergeIds.length ? (
        <ul className={styles.pills} aria-label={t('graphSelect')}>
          {selectedMergeIds.map((id, index) => {
            const question = titles[index] || t('graphQuestionFallback')
            const removeLabel = t('mergeRemoveSelection', { question })
            return (
              <li key={id}>
                <span title={question}>{question}</span>
                <button
                  type="button"
                  aria-label={removeLabel}
                  title={removeLabel}
                  onClick={() => removeMergeReply(id)}
                >
                  ×
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
      {selectedMergeIds.length < 2 || !eligible ? (
        <p className={styles.hint}>
          {t(eligible ? 'mergeMinimumSelection' : 'mergeSelectionUnavailable')}
        </p>
      ) : null}
      <textarea
        rows={2}
        aria-label={t('mergePromptPlaceholder')}
        placeholder={t('mergePromptPlaceholder')}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className={styles.actions}>
        <Button size="s" variant="outlined" disabled={!canSend} onClick={() => send(false)}>
          {t('mergeInBackground')}
        </Button>
        <Button size="s" type="submit" disabled={!canSend}>
          {t('mergeSend')}
        </Button>
      </div>
    </form>
  )
}
