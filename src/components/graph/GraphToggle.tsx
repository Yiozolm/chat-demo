import { memo } from 'react'
import { useTranslate } from '../../i18n/index.js'
import { useChatStore } from '../../services/chat/store.js'
import { toggleGraphPanel, useGraphPanel } from './graphPanelState.js'
import styles from './GraphPanel.module.css'

export const GraphToggle = memo(function GraphToggle({
  sessionId,
  mobile = false,
}: {
  sessionId: string
  mobile?: boolean
}) {
  const t = useTranslate()
  const count = useChatStore(
    (state) =>
      state.sessionCache[sessionId]?.messages.reduce(
        (total, message) => total + Number(message.role === 'user'),
        0
      ) ?? 0
  )
  const streams = useChatStore(
    (state) =>
      Object.values(state.streaming).filter((entry) => entry.sessionId === sessionId).length
  )
  const expanded = useGraphPanel(
    (state) => state.activeTab === 'graph' && (mobile ? state.mobileOpen : state.open)
  )
  const label = [
    t('conversationGraph'),
    t('graphNodeCount', { count }),
    streams > 0 ? t('graphStreamCount', { count: streams }) : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <button
      className={styles.toggle}
      type="button"
      title={label}
      aria-label={label}
      aria-expanded={expanded}
      onClick={() => toggleGraphPanel(mobile)}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 18 18"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
        aria-hidden="true"
      >
        <path d="M9 5.5v3m-5 3V8.5h10v3" />
        <rect x="6.5" y="1.5" width="5" height="4" rx="1" />
        <rect x="1.5" y="11.5" width="5" height="4" rx="1" />
        <rect x="11.5" y="11.5" width="5" height="4" rx="1" />
      </svg>
      <span>{count}</span>
      {streams > 0 ? (
        <span className={styles.streamCount}>
          <i />
          {streams}
        </span>
      ) : null}
    </button>
  )
})
