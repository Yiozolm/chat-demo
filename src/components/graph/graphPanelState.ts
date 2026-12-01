import { create } from 'zustand'
import { getMessageIndex } from '../../services/chat/branches.js'
import { isUsableReply } from '../../services/chat/reply.js'
import {
  isReplyStreaming,
  selectConversationNode,
  useChatStore,
  type ChatState,
} from '../../services/chat/store.js'

type GraphPanelState = {
  open: boolean
  width: number
  maximized: boolean
  mobileOpen: boolean
  activeTab: 'graph' | 'search'
  summaryMode: boolean
  multiSelectMode: boolean
  selectedMergeIds: string[]
  scrollTargetMessageId: string | null
}

export const GRAPH_MIN_WIDTH = 280
export const GRAPH_MAX_WIDTH = 680
const DEFAULT_WIDTH = 380
const WIDTH_KEY = 'chat-demo:graph-width'
const SUMMARY_MODE_KEY = 'chat-demo:graph-summary-mode'
export const clampGraphWidth = (width: number) =>
  Number.isFinite(width)
    ? Math.min(GRAPH_MAX_WIDTH, Math.max(GRAPH_MIN_WIDTH, width))
    : DEFAULT_WIDTH

const readWidth = () => {
  try {
    return clampGraphWidth(Number(localStorage.getItem(WIDTH_KEY) ?? DEFAULT_WIDTH))
  } catch {
    return DEFAULT_WIDTH
  }
}

const readSummaryMode = () => {
  try {
    return localStorage.getItem(SUMMARY_MODE_KEY) !== 'false'
  } catch {
    return true
  }
}

export const useGraphPanel = create<GraphPanelState>(() => ({
  open: true,
  width: readWidth(),
  maximized: false,
  mobileOpen: false,
  activeTab: 'graph',
  summaryMode: readSummaryMode(),
  multiSelectMode: false,
  selectedMergeIds: [],
  scrollTargetMessageId: null,
}))

export const setSummaryMode = (summaryMode: boolean) => {
  useGraphPanel.setState({ summaryMode })
  try {
    localStorage.setItem(SUMMARY_MODE_KEY, String(summaryMode))
  } catch {
    // Storage may be unavailable, but switching still works for this tab.
  }
}

export const toggleSummaryMode = () => {
  setSummaryMode(!useGraphPanel.getState().summaryMode)
}

export const setGraphWidth = (width: number) => {
  const next = clampGraphWidth(width)
  useGraphPanel.setState({ width: next })
  try {
    localStorage.setItem(WIDTH_KEY, String(next))
  } catch {
    // Storage may be unavailable, but resizing still works for this tab.
  }
}

export const toggleGraphPanel = (mobile: boolean) => {
  useGraphPanel.setState((state) => {
    const opening = state.activeTab !== 'graph' || !(mobile ? state.mobileOpen : state.open)
    return mobile
      ? { mobileOpen: opening, activeTab: 'graph' }
      : { open: opening, maximized: false, activeTab: 'graph' }
  })
}

export const toggleMergeMode = () => {
  useGraphPanel.setState((state) =>
    state.multiSelectMode
      ? { multiSelectMode: false, selectedMergeIds: [] }
      : { multiSelectMode: true }
  )
}

export const canSelectMergeReply = (
  state: ChatState,
  sessionId: string,
  replyId: string | null
) => {
  const session = state.sessionCache[sessionId]
  return (
    !!session &&
    replyId !== null &&
    !isReplyStreaming(state, replyId) &&
    isUsableReply(getMessageIndex(session).get(replyId))
  )
}

export const toggleMergeReply = (sessionId: string, replyId: string) => {
  const state = useChatStore.getState()
  if (
    state.importingHistory ||
    state.activeId !== sessionId ||
    !canSelectMergeReply(state, sessionId, replyId)
  ) {
    return
  }
  useGraphPanel.setState((state) => ({
    multiSelectMode: true,
    selectedMergeIds: state.selectedMergeIds.includes(replyId)
      ? state.selectedMergeIds.filter((id) => id !== replyId)
      : [...state.selectedMergeIds, replyId],
  }))
}

export const removeMergeReply = (replyId: string) => {
  useGraphPanel.setState((state) => ({
    selectedMergeIds: state.selectedMergeIds.filter((id) => id !== replyId),
  }))
}

export const navigateToMessage = (sessionId: string, messageId: string) => {
  const state = useChatStore.getState()
  if (state.importingHistory || state.activeId !== sessionId) {
    return
  }
  selectConversationNode(sessionId, messageId)
  useGraphPanel.setState({ scrollTargetMessageId: messageId, mobileOpen: false, maximized: false })
}

export const activateGraphNode = (
  sessionId: string,
  questionId: string,
  replyId: string | null,
  modifier: boolean
) => {
  if (modifier || useGraphPanel.getState().multiSelectMode) {
    if (replyId !== null) {
      toggleMergeReply(sessionId, replyId)
    }
  } else {
    navigateToMessage(sessionId, replyId ?? questionId)
  }
}
