import clsx from 'clsx'
import { memo, useEffect, useRef } from 'react'
import { useIsMobile } from '../../app/viewport.js'
import { useTranslate } from '../../i18n/index.js'
import { setGraphAutoSummary, useSettings } from '../../services/settings.js'
import { IconCloseOutline16 } from '../base/icons.js'
import { IconButton } from '../base/IconButton.js'
import { SearchPanel } from '../search/SearchPanel.js'
import { closeSearchPanel, useSearchPanel } from '../search/searchPanelState.js'
import { ConversationGraph } from './ConversationGraph.js'
import { MergeComposer } from './MergeComposer.js'
import {
  GRAPH_MAX_WIDTH,
  GRAPH_MIN_WIDTH,
  clampGraphWidth,
  setGraphWidth,
  useGraphPanel,
} from './graphPanelState.js'
import styles from './GraphPanel.module.css'

export const GraphPanel = memo(function GraphPanel({ sessionId }: { sessionId: string }) {
  const t = useTranslate()
  const isMobile = useIsMobile()
  const open = useGraphPanel((state) =>
    isMobile ? state.mobileOpen || state.activeTab === 'search' : state.open
  )
  const width = useGraphPanel((state) => state.width)
  const maximized = useGraphPanel((state) => state.maximized)
  const activeTab = useGraphPanel((state) => state.activeTab)
  const graphAutoSummary = useSettings((state) => state.graphAutoSummary)
  const showMerge = useGraphPanel(
    (state) => state.multiSelectMode || state.selectedMergeIds.length > 0
  )
  const entry = useSearchPanel((state) => state.entry)
  const panelRef = useRef<HTMLElement>(null)
  const resize = useRef<{ start: number; width: number } | null>(null)
  const overlay = isMobile || maximized
  const searching = activeTab === 'search' && entry !== null

  const close = () => {
    if (searching) {
      closeSearchPanel()
    } else if (isMobile) {
      useGraphPanel.setState({ mobileOpen: false })
    } else {
      useGraphPanel.setState({ open: false, maximized: false })
    }
  }

  useEffect(() => {
    if (!open || !overlay) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) {
        return
      }
      if (searching) {
        closeSearchPanel()
      } else if (isMobile) {
        useGraphPanel.setState({ mobileOpen: false })
      } else {
        useGraphPanel.setState({ maximized: false })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, overlay, searching, isMobile])

  if (!open) {
    return null
  }
  return (
    <aside
      ref={panelRef}
      className={clsx(styles.panel, overlay && styles.overlay)}
      style={overlay ? undefined : { width }}
      aria-label={t(searching ? 'searchResult' : 'conversationGraph')}
    >
      {!overlay ? (
        <div
          className={styles.resize}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('graphResize')}
          aria-valuemin={GRAPH_MIN_WIDTH}
          aria-valuemax={GRAPH_MAX_WIDTH}
          aria-valuenow={width}
          tabIndex={0}
          onPointerDown={(event) => {
            const panel = panelRef.current
            if (event.button !== 0 || !panel) {
              return
            }
            event.currentTarget.setPointerCapture(event.pointerId)
            resize.current = { start: event.clientX, width: panel.getBoundingClientRect().width }
          }}
          onPointerMove={(event) => {
            const start = resize.current
            if (start && panelRef.current) {
              panelRef.current.style.width = `${clampGraphWidth(start.width + start.start - event.clientX)}px`
            }
          }}
          onPointerUp={(event) => {
            const start = resize.current
            if (start) {
              const next = clampGraphWidth(start.width + start.start - event.clientX)
              if (panelRef.current) {
                panelRef.current.style.width = `${next}px`
              }
              setGraphWidth(next)
              resize.current = null
            }
          }}
          onLostPointerCapture={() => {
            if (resize.current && panelRef.current) {
              panelRef.current.style.width = `${width}px`
            }
            resize.current = null
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault()
              const rendered = panelRef.current?.getBoundingClientRect().width ?? width
              setGraphWidth(rendered + (event.key === 'ArrowLeft' ? 20 : -20))
            }
          }}
        />
      ) : null}
      <div className={styles.header}>
        {entry ? (
          <div className={styles.tabs} role="group" aria-label={t('graphPanelTabs')}>
            <button
              type="button"
              aria-pressed={!searching}
              onClick={() =>
                useGraphPanel.setState((state) => ({
                  activeTab: 'graph',
                  mobileOpen: isMobile || state.mobileOpen,
                }))
              }
            >
              {t('conversationGraph')}
            </button>
            <button
              type="button"
              aria-pressed={searching}
              onClick={() => useGraphPanel.setState({ activeTab: 'search' })}
            >
              {t('searchResult')}
            </button>
          </div>
        ) : (
          <h2 className={styles.title}>{t('conversationGraph')}</h2>
        )}
        <div className={styles.actions}>
          {!searching ? (
            <IconButton
              className={clsx(graphAutoSummary && styles.autoSummaryActive)}
              aria-pressed={graphAutoSummary}
              tooltip={t(
                graphAutoSummary ? 'graphAutoSummaryOnTooltip' : 'graphAutoSummaryOffTooltip'
              )}
              onClick={() => setGraphAutoSummary(!graphAutoSummary)}
              icon={
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M8 2.2 9.4 6l3.8 1.4L9.4 8.8 8 12.6 6.6 8.8 2.8 7.4 6.6 6 8 2.2Z" />
                  <path d="M12.6 2.2v2.2m-1.1-1.1h2.2" />
                </svg>
              }
            />
          ) : null}
          {!isMobile ? (
            <IconButton
              tooltip={t(maximized ? 'graphRestore' : 'graphMaximize')}
              onClick={() => useGraphPanel.setState({ maximized: !maximized })}
              icon={
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 16 16"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.25"
                  aria-hidden="true"
                >
                  <path d={maximized ? 'M2 6h4V2m8 8h-4v4' : 'M2 6V2h4m4 12h4v-4'} />
                </svg>
              }
            />
          ) : null}
          <IconButton tooltip={t('close')} icon={<IconCloseOutline16 />} onClick={close} />
        </div>
      </div>
      {searching ? <SearchPanel /> : <ConversationGraph key={sessionId} sessionId={sessionId} />}
      {!searching && showMerge ? <MergeComposer key={sessionId} sessionId={sessionId} /> : null}
    </aside>
  )
})
